import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { displayPath } from "./project.js";
import { JOB_STATES, type JobState, type RecordWriter, type RecordReader } from "./index.js";
import { recordCounterIn } from "../telemetry/store.js";
import { automaticWorkEnabled, checkoutOn } from "../controls/index.js";
import { ModelWaitError, modelJobReady, modelWaitUntil, recoverModelBatches, withModelJob } from "../model-runner/budget-queue.js";
import { clearByMs, holdForModelWait, soonStillWaits, withWaitUntil, type WaitHold } from "./wait-hold.js";
import { readUsageLimit, type UsageLimitPause } from "../learn-deeper/usage-limit.js";
import { checkpointLearningRows, clearFinishedLegacyReplies } from "./learning-rows.js";
import { MEMORY_HOLD_REASON } from "./memory-restart.js";
import { ownerId, ownerPid, processAlive } from "./owner.js";

/**
 * One job model for the whole machine, stored in record.db `jobs` / `job_results`.
 *
 * A job kind does its work in batches. The runner commits a batch's results, its
 * checkpoint, its cost and the job's next state in one transaction, so a process
 * killed at any point redoes at most the batch in flight and never leaves half a
 * batch recorded. Rules for job kinds:
 *  - `runBatch` returns what the batch produced and the next checkpoint; the runner
 *    writes it. A kind with `sideEffects: "idempotent"` may also change things
 *    outside the job rows (files, other tables), and must make each batch safe to
 *    run twice from the same checkpoint.
 *  - A batch that throws counts as a failure. The same cause three times in a row
 *    stops the job as failed, with the cause in plain words.
 *  - A batch can ask to wait (usage window, logged out, offline...) with one reason
 *    and a hold: `soon` clears by itself and names the time it clears by, anything
 *    else needs a person or the environment. A `soon` wait with no time is stored
 *    as blocked. `ready` says when the job can continue. The runner requeues it.
 */

export const TERMINAL_STATES: readonly JobState[] = ["done", "done with gaps", "failed", "cancelled"];
export { ownerId, ownerPid, processAlive } from "./owner.js";

/** Every allowed transition, in one place. Anything else is refused. */
export const JOB_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  queued: ["running", "paused", "cancelled"],
  running: ["queued", "done", "done with gaps", "failed", "waiting", "paused", "cancelled"],
  paused: ["queued", "cancelled"],
  waiting: ["queued", "paused", "cancelled"],
  failed: ["queued", "cancelled"],
  done: [],
  "done with gaps": [],
  cancelled: [],
};
export function canTransition(from: JobState, to: JobState): boolean {
  return JOB_TRANSITIONS[from]?.includes(to) ?? false;
}

export const MAX_SAME_FAILURES = 3;

/** The job needs an external change before another attempt can help. */
export class JobPermanentError extends Error {}

export interface JobRow {
  id: string; project_id: string | null; kind: string; state: JobState; reason: string | null;
  progress: string | null; checkpoint: string | null; tokens_used: number; tokens_estimate: number | null;
  created_at: string; updated_at: string; params: string; batch: number; results: number; failures: number;
  request: "pause" | "cancel" | null; owner: string | null; finished_at: string | null;
  /** Set only while waiting. `soon` keeps the helper up; `blocked` and null do not. */
  wait_hold?: WaitHold | null;
}

export interface BatchContext<P = unknown, C = unknown> {
  job: JobRow; params: P; checkpoint: C | undefined; writer: RecordWriter;
  signal?: AbortSignal;
  /** An explicit command may skip an idle delay, never consent or model admission. Not persisted. */
  immediate?: boolean;
  /**
   * Say what the batch is doing now, in plain words ("4,210 of 12,306 files"). Kept on the
   * job (at most once a second) so `mex jobs` shows it, and passed to a runner watching live.
   */
  progress?: (text: string) => void;
}
export interface BatchResult<C = unknown> {
  checkpoint: C;
  /** What this batch finished or skipped, kept in job_results. */
  summary?: string;
  /** Results added by this batch. */
  results?: number;
  /** Model tokens this batch spent. */
  tokens?: number;
  /** What the job is doing now, in plain words ("batch 3 of 10"). Shown only while it is active. */
  progress?: string;
  done?: boolean;
  /** Finished, but some parts couldn't be done. */
  gaps?: boolean;
  /** Stop and wait, with one reason in plain words. */
  wait?: string;
  /**
   * `soon` is a backoff, lock, or lease, and it carries `until`: the epoch ms it
   * clears by. Anything else, including a `soon` wait that names no time, waits
   * on a person or the environment and does not keep the helper up.
   */
  hold?: WaitHold;
  /** When a `soon` wait clears. Epoch ms. A time already on the checkpoint is used when this is omitted. */
  until?: number;
}
export interface JobKind<P = unknown, C = unknown> {
  name: string;
  /** Plain words for lists: "Usage refresh". */
  label: string;
  /** Project jobs run at most one at a time per project; machine jobs have no project. */
  scope: "project" | "machine";
  /** At most one running job of this kind on the machine (learning jobs). */
  machineExclusive?: boolean;
  sideEffects: "none" | "idempotent";
  /** Reconcile side effects before the job can report cancellation. Called outside the job transaction. */
  cancel?(job: JobRow, writer: RecordWriter): number;
  runBatch(context: BatchContext<P, C>): Promise<BatchResult<C>> | BatchResult<C>;
  /** For a waiting job: true when it can continue. Default: continue on the next pass. */
  ready?(job: JobRow, writer: RecordWriter): boolean;
  /** A queued prerequisite that must finish before this job can be claimed. */
  blockedBy?(job: JobRow, reader: Pick<RecordReader, "all">): string | undefined;
  /** Optional owned recovery metadata for a batch whose runner died. */
  interrupted?(job: JobRow, writer: RecordWriter, backgroundStartup: boolean): Pick<Partial<JobRow>, "checkpoint" | "progress">;
  /**
   * Called inside the state change when the job first reaches a terminal state (done, failed, cancelled),
   * to drop data the run kept only while it ran. Must be fast; a throw is ignored.
   */
  ended?(job: JobRow, db: DatabaseSync): void;
  display?(job: JobRow, reader: Pick<RecordReader, "all">): { used?: number; summary?: string };
  details?(job: JobRow, reader: Pick<RecordReader, "all">): string | undefined;
  /**
   * Whether this unfinished job already serves a new request, so no second
   * one is queued. Default: any unfinished job of the kind serves it.
   */
  joins?(open: JobRow, params: P): boolean;
  /** A reserved kind is registered but never queued: queuing it is refused with this reason. */
  reserved?: string;
  /**
   * Run before other queued work. For quick work agents are waiting on, such as rewriting a rule file
   * that already tells them something false: a model batch ahead of it can take tens of seconds.
   */
  urgent?(job: JobRow): boolean;
}

const kinds = new Map<string, JobKind<any, any>>();
export function registerJobKind<P, C>(kind: JobKind<P, C>): void { kinds.set(kind.name, kind as JobKind<any, any>); }
export function jobKind(name: string): JobKind | undefined { return kinds.get(name); }
export function registeredJobKinds(): string[] { return [...kinds.keys()]; }

function now(): string { return new Date().toISOString(); }
export function inJobTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    checkpointLearningRows(db);
    return value;
  }
  catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; }
}
function getJob(db: DatabaseSync, id: string): JobRow | undefined {
  return db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow | undefined;
}

export class JobTransitionError extends Error {
  constructor(readonly from: JobState, readonly to: JobState) { super(`A ${from} job can't become ${to}.`); }
}
/** The only place a job's state changes. Must run inside a write transaction. */
function setState(db: DatabaseSync, job: JobRow, to: JobState, fields: Partial<JobRow> = {}): JobRow {
  if (job.state !== to && !canTransition(job.state, to)) throw new JobTransitionError(job.state, to);
  const next: JobRow = { ...job, ...fields, state: to, updated_at: now() };
  if (TERMINAL_STATES.includes(to)) { next.finished_at = next.updated_at; next.owner = null; next.request = null; }
  if (TERMINAL_STATES.includes(to) && !TERMINAL_STATES.includes(job.state)) {
    db.prepare("DELETE FROM settings WHERE scope='manual-job' AND key=?").run(job.id);
    try { kinds.get(job.kind)?.ended?.(next, db); } catch { /* cleanup is best effort; the state change stands */ }
  }
  if (to === "queued" || to === "paused" || to === "waiting") next.owner = null;
  // Only `soon` means the wait clears by itself. A forgotten hold must not pin the helper.
  if (to === "waiting") {
    if (next.wait_hold !== "soon" && next.wait_hold !== "blocked") next.wait_hold = "blocked";
  } else next.wait_hold = null;
  db.prepare(`UPDATE jobs SET state=?,reason=?,wait_hold=?,progress=?,checkpoint=?,tokens_used=?,tokens_estimate=?,updated_at=?,
    batch=?,results=?,failures=?,request=?,owner=?,finished_at=? WHERE id=?`).run(
    next.state, next.reason, next.wait_hold, next.progress, next.checkpoint, next.tokens_used, next.tokens_estimate, next.updated_at,
    next.batch, next.results, next.failures, next.request, next.owner, next.finished_at, next.id);
  return next;
}

export interface EnqueueOptions {
  kind: string;
  projectId?: string | null;
  params?: unknown;
  /** Reserve this job for a foreground caller before the insert is visible. */
  owner?: string;
  tokensEstimate?: number;
  /** This work was requested by a person and can run with automatic background work off. */
  manual?: boolean;
  /** Runs inside the insert transaction, before any other process can claim the new job. Not called when one is already open. */
  seed?: (db: DatabaseSync, jobId: string, createdAt: string) => void;
}
export type EnqueueResult = { job: JobRow; existing: boolean };
/**
 * Queue a job. A project job whose kind already has an unfinished job for that project
 * returns that job instead of a second one ("Already running in another window"),
 * unless the kind's `joins` says that job does not serve this request.
 */
export function enqueueJob(writer: RecordWriter, options: EnqueueOptions): EnqueueResult {
  return inJobTransaction(writer.db, () => enqueueJobIn(writer, options));
}

/** Compose several inserts with the state that authorizes them in one write transaction. */
export function enqueueJobIn(writer: RecordWriter, options: EnqueueOptions): EnqueueResult {
  const kind = kinds.get(options.kind);
  if (!kind) throw new Error(`Unknown job kind: ${options.kind}`);
  if (kind.reserved) throw new Error(kind.reserved);
  const projectId = kind.scope === "project" ? options.projectId ?? null : null;
  if (kind.scope === "project" && !projectId) throw new Error(`${kind.label} needs a project.`);
  const unfinished = writer.db.prepare(`SELECT * FROM jobs WHERE kind=? AND project_id IS ? AND state NOT IN ('done','done with gaps','failed','cancelled')
    ORDER BY created_at, rowid LIMIT 64`).all(kind.name, projectId) as unknown as JobRow[];
  const open = unfinished.find(row => { try { return kind.joins ? kind.joins(row, options.params) : true; } catch { return true; } });
  if (open) {
    if (options.manual) markManualJob(writer, open.id);
    return { job: open, existing: true };
  }
  const ts = now();
  const id = randomUUID();
  options.seed?.(writer.db, id, ts);
  writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,progress,checkpoint,tokens_used,tokens_estimate,created_at,updated_at,params,owner)
    VALUES(?,?,?,?,NULL,NULL,0,?,?,?,?,?)`).run(id, projectId, kind.name, options.owner ? "running" : "queued", options.tokensEstimate ?? null, ts, ts,
    JSON.stringify(options.params ?? {}), options.owner ?? null);
  const job = getJob(writer.db, id)!;
  if (options.manual) markManualJob(writer, id);
  return { job, existing: false };
}

/** Publish a foreground step without releasing ownership until the caller has finished. */
export function updateForegroundJob(writer: RecordWriter, id: string, owner: string, checkpoint: unknown, state: "running" | "done" | "cancelled"): void {
  inJobTransaction(writer.db, () => {
    const job = getJob(writer.db, id);
    if (job?.state === "running" && job.owner === owner) {
      setState(writer.db, job, state, { checkpoint: JSON.stringify(checkpoint), progress: null });
    }
  });
}

type JobExpectation = Pick<JobRow, "state" | "params"> & Partial<Pick<JobRow, "reason" | "checkpoint">>;

function markManualJob(writer: RecordWriter, id: string): void {
  writer.db.prepare("INSERT OR IGNORE INTO settings(scope,key,value) VALUES('manual-job',?,'true')").run(id);
}

/** Queue a paused, waiting or failed job after a person asked to resume it. Learned results, position and progress stay. */
function resumeManualJob(writer: RecordWriter, job: JobRow): JobRow {
  markManualJob(writer, job.id);
  return setState(writer.db, job, "queued", { failures: 0, reason: null, request: null });
}

/** Pause, cancel or resume. A view can also check its revision under the write lock. */
export function requestJob(writer: RecordWriter, id: string, action: "pause" | "cancel" | "resume", expected?: JobExpectation | ((job: JobRow) => void), approvedParams?: string, approvedCheckpoint?: string): JobRow {
  const requested = inJobTransaction(writer.db, () => {
    const job = getJob(writer.db, id);
    if (!job) throw new Error("That job no longer exists.");
    if (typeof expected === "function") expected(job);
    else if (expected && (job.state !== expected.state || job.params !== expected.params || "reason" in expected && job.reason !== expected.reason
      || "checkpoint" in expected && job.checkpoint !== expected.checkpoint)) return job;
    if (job.request === "cancel" && kinds.get(job.kind)?.cancel) return job;
    if (action === "resume") {
      if (job.state === "paused" || job.state === "waiting" || job.state === "failed") {
        // Resuming a failed job starts its failure count again; learned results and position stay.
        if (approvedParams !== undefined) {
          if (!expected) throw new Error("Updated job parameters require the approved snapshot.");
          writer.db.prepare("UPDATE jobs SET params=? WHERE id=?").run(approvedParams, id);
          job.params = approvedParams;
          if (approvedCheckpoint !== undefined) job.checkpoint = approvedCheckpoint;
        }
        return resumeManualJob(writer, job);
      }
      if (job.state === "running" && job.request === "pause") {
        markManualJob(writer, id);
        return setState(writer.db, job, "running", { request: null });
      }
      throw new Error(`A ${job.state} job can't be resumed.`);
    }
    // A failed job can still be cancelled (or resumed); the others are final.
    if (job.state === "done" || job.state === "done with gaps" || job.state === "cancelled") throw new Error(`The job is already ${job.state}.`);
    if (job.state === "running") return setState(writer.db, job, "running", { request: action });
    if (action === "cancel" && kinds.get(job.kind)?.cancel) {
      return setState(writer.db, job, "queued", { request: "cancel", reason: null, finished_at: null });
    }
    if (action === "pause") return setState(writer.db, job, "paused");
    return setState(writer.db, job, "cancelled", { reason: null });
  });
  if (action !== "cancel" || requested.state !== "queued" || requested.request !== "cancel") return requested;
  const owned = claim(writer, ownerId("foreground"), new Set([id]));
  return owned ? finishCancellation(writer, owned, kinds.get(owned.kind)!) : getJob(writer.db, id) ?? requested;
}

/**
 * Resume a waiting job with newly approved params. The locked row must still
 * match state, params, reason and checkpoint. An optional checkpoint rewrite is
 * applied in the same transaction.
 */
export function resumeApprovedJob(writer: RecordWriter, id: string, expected: {
  state: "waiting"; params: string; reason: string | null; checkpoint: string | null;
}, approvedParams: string, approvedCheckpoint?: string): JobRow {
  return requestJob(writer, id, "resume", expected, approvedParams, approvedCheckpoint);
}

/**
 * A job left running by a runner that died goes back to the queue. Its last committed
 * checkpoint is where it resumes, so at most the batch in flight is redone.
 */
export function recoverInterruptedJobs(writer: RecordWriter, self: string, alive = processAlive, backgroundStartup = false): number {
  return inJobTransaction(writer.db, () => {
    if (backgroundStartup) clearFinishedLegacyReplies(writer.db, TERMINAL_STATES);
    const running = writer.db.prepare("SELECT * FROM jobs WHERE state='running'").all() as unknown as JobRow[];
    let recovered = 0;
    for (const job of running) {
      if (job.owner === self) continue;
      const pid = job.owner ? ownerPid(job.owner) : undefined;
      if (pid !== undefined && pid !== process.pid && alive(pid)) continue;
      if (job.request === "cancel") {
        setState(writer.db, job, kinds.get(job.kind)?.cancel ? "queued" : "cancelled", { reason: null });
      }
      else {
        const interrupted = kinds.get(job.kind)?.interrupted;
        const fields = job.request !== "pause" || backgroundStartup ? interrupted?.(job, writer, backgroundStartup) : undefined;
        if (job.request === "pause") setState(writer.db, job, "paused", { ...fields, request: null });
        else setState(writer.db, job, "queued", fields);
      }
      recovered++;
    }
    return recovered;
  });
}

/**
 * Waiting jobs whose condition cleared go back to the queue.
 * `admitBlocked` is the first pass of a helper start: a blocked wait is tried
 * once even during its backoff, so a setting that changed is picked up. Ceiling
 * and "MEX is off" still stay put. A `soon` wait is never forced early.
 */
export function requeueReadyJobs(writer: RecordWriter, jobId?: string, options?: { admitBlocked?: boolean; only?: ReadonlySet<string> }): number {
  recoverModelBatches(writer);
  const waiting = (jobId === undefined
    ? writer.db.prepare("SELECT * FROM jobs WHERE state='waiting'").all()
    : writer.db.prepare("SELECT * FROM jobs WHERE state='waiting' AND id=?").all(jobId)) as unknown as JobRow[];
  let moved = 0;
  for (const job of waiting) {
    if (options?.only && !options.only.has(job.id)) continue;
    const kind = kinds.get(job.kind);
    let ready = false;
    const blocked = job.wait_hold === "blocked" || job.wait_hold == null;
    if (job.request === "cancel" && kind?.cancel) {
      ready = Date.now() - Date.parse(job.updated_at) >= 5_000;
    } else if (options?.admitBlocked && blocked) {
      try { ready = !!kind && modelJobReady(writer, job.id, job.batch, job.reason, job.project_id); }
      catch { ready = false; }
    } else try { ready = kind ? modelJobReady(writer, job.id, job.batch, job.reason, job.project_id) && (kind.ready ? kind.ready(job, writer) : true) : false; } catch { ready = false; }
    if (!ready) continue;
    inJobTransaction(writer.db, () => {
      const current = getJob(writer.db, job.id);
      if (current?.state === "waiting" && current.updated_at === job.updated_at && current.request === job.request
        && current.reason === job.reason && current.checkpoint === job.checkpoint && current.params === job.params
        && current.batch === job.batch) {
        setState(writer.db, current, "queued", { reason: null });
        moved++;
      }
    });
  }
  return moved;
}

/**
 * Claim the next job this runner may run, honouring the concurrency rules: one running
 * job per project, and one running job per machine for machine-exclusive kinds.
 */
function claim(writer: RecordWriter, self: string, only?: ReadonlySet<string>): JobRow | undefined {
  return inJobTransaction(writer.db, () => {
    const queued = writer.db.prepare("SELECT * FROM jobs WHERE state='queued' ORDER BY updated_at,created_at,rowid").all() as unknown as JobRow[];
    const urgent = (job: JobRow) => { try { return kinds.get(job.kind)?.urgent?.(job) === true; } catch { return false; } };
    // Urgent work first; each group keeps queue order (the sort is stable).
    queued.sort((a, b) => Number(urgent(b)) - Number(urgent(a)));
    const reader: Pick<RecordReader, "all"> = { all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never };
    for (const job of queued) {
      if (only && !only.has(job.id)) continue;
      const kind = kinds.get(job.kind);
      if (!kind) continue; // A kind from a newer MEX: leave it for that version.
      if (self.startsWith("background:") && !(job.request === "cancel" && kind.cancel) && !automaticWorkEnabled(writer, job.project_id)) continue;
      if (job.project_id) {
        const busy = writer.db.prepare("SELECT 1 FROM jobs WHERE state='running' AND project_id=? AND id!=?").get(job.project_id, job.id);
        if (busy) continue;
      }
      if (kind.machineExclusive) {
        const busy = writer.db.prepare("SELECT 1 FROM jobs WHERE state='running' AND kind=? AND id!=?").get(job.kind, job.id);
        if (busy) continue;
      }
      if (kind.blockedBy?.(job, reader)) continue;
      return setState(writer.db, job, "running", { owner: self });
    }
    return undefined;
  });
}

/** Why a queued job isn't running, in plain words, for callers that queue work. */
export function blockedReason(reader: Pick<RecordReader, "all">, job: JobRow): string | undefined {
  const kind = kinds.get(job.kind);
  const prerequisite = kind?.blockedBy?.(job, reader);
  if (prerequisite) return prerequisite;
  if (job.project_id) {
    const other = reader.all<JobRow & { root_path: string | null }>(`SELECT jobs.*,projects.root_path FROM jobs LEFT JOIN projects ON projects.id=jobs.project_id
      WHERE jobs.state='running' AND jobs.project_id=? AND jobs.id!=? LIMIT 1`, job.project_id, job.id)[0];
    if (other) return `Waiting: ${kinds.get(other.kind)?.label ?? "another job"} is running in ${projectName(other.root_path)}`;
  }
  if (kind?.machineExclusive) {
    const other = reader.all<JobRow & { root_path: string | null }>(`SELECT jobs.*,projects.root_path FROM jobs LEFT JOIN projects ON projects.id=jobs.project_id
      WHERE jobs.state='running' AND jobs.kind=? AND jobs.id!=? LIMIT 1`, job.kind, job.id)[0];
    if (other) return `Waiting: ${kind.label.toLowerCase()} is running${other.root_path ? ` in ${projectName(other.root_path)}` : ""}`;
  }
  return undefined;
}

export type BatchOutcome = "ran" | "idle";
export interface RunOptions {
  /** Run only these jobs (a command finishing its own work). */
  only?: ReadonlySet<string>;
  /** Run the selected work now rather than waiting for idle. */
  immediate?: boolean;
  /** Live progress of the batch, as the job reports it. */
  onProgress?: (job: JobRow, text: string) => void;
  signal?: AbortSignal;
}
const PROGRESS_WRITE_MS = 1_000;

/** Put a running job back in the queue; for a runner that stops early and hands its jobs on. */
export function releaseJobs(writer: RecordWriter, self: string): number {
  return inJobTransaction(writer.db, () => {
    const mine = writer.db.prepare("SELECT * FROM jobs WHERE state='running' AND owner=?").all(self) as unknown as JobRow[];
    for (const job of mine) setState(writer.db, job, "queued", { owner: null, progress: null });
    return mine.length;
  });
}

function finishCancellation(writer: RecordWriter, job: JobRow, kind: JobKind): JobRow {
  let tokens = job.tokens_used;
  let reason: string | undefined;
  try { tokens = Math.max(tokens, kind.cancel!(job, writer)); }
  catch { reason = "Waiting to remove the rules saved by this run"; }
  return inJobTransaction(writer.db, () => {
    const current = getJob(writer.db, job.id)!;
    if (current.state !== "running" || current.owner !== job.owner || current.request !== "cancel") return current;
    return reason
      ? setState(writer.db, current, "waiting", { reason, wait_hold: "soon", checkpoint: stampWait(current.checkpoint, Date.now() + 5_000) })
      : setState(writer.db, current, "cancelled", { tokens_used: tokens, results: 0, reason: null, progress: null });
  });
}

/**
 * Run one batch of one job. Returns "idle" when nothing could run. Never throws for a
 * job's own failure; storage errors propagate to the runner, which stops safely.
 */
export async function runOneBatch(writer: RecordWriter, self: string, options: RunOptions = {}): Promise<BatchOutcome> {
  if (options.signal?.aborted) return "idle";
  const job = claim(writer, self, options.only);
  if (!job) return "idle";
  const kind = kinds.get(job.kind)!;
  if (job.request === "cancel" && kind.cancel) {
    finishCancellation(writer, job, kind);
    return "ran";
  }
  let written = -Infinity;
  const progress = (text: string) => {
    options.onProgress?.(job, text);
    if (Date.now() - written < PROGRESS_WRITE_MS) return;
    written = Date.now();
    try { writer.db.prepare("UPDATE jobs SET progress=? WHERE id=? AND owner=? AND state='running'").run(text.slice(0, 200), job.id, self); }
    catch { /* progress is only shown, never relied on */ }
  };
  let result: BatchResult | undefined;
  let failure: { reason: string; permanent: boolean } | undefined;
  let modelHold: ModelWaitError | undefined;
  let usage: "jobs.completed" | "jobs.failed" | undefined;
  try {
    result = await withModelJob({ jobId: job.id, batch: job.batch, projectId: job.project_id, recordHome: writer.location.home }, () => kind.runBatch({
      job, writer, progress, immediate: options.immediate, signal: options.signal,
      params: JSON.parse(job.params || "{}"),
      checkpoint: job.checkpoint === null ? undefined : JSON.parse(job.checkpoint),
    }));
  } catch (error) {
    if (error instanceof ModelWaitError) modelHold = error;
    else failure = { reason: plainCause(error), permanent: error instanceof JobPermanentError };
  }
  const cleanup = inJobTransaction(writer.db, () => {
    const current = getJob(writer.db, job.id);
    // Taken over while this batch ran (this runner was presumed dead): discard the batch.
    if (!current || current.owner !== self || current.state !== "running") return;
    if (options.signal?.aborted) {
      setState(writer.db, current, "queued", { progress: null });
      return;
    }
    if (current.request === "cancel" && kind.cancel) return current;
    if (modelHold) {
      if (current.request === "cancel") setState(writer.db, current, "cancelled", { reason: null });
      else if (current.request === "pause") setState(writer.db, current, "paused", { request: null });
      else {
        const base = holdForModelWait(modelHold.reason);
        const until = base === "soon" ? finiteTime(modelHold.until) ?? modelWaitUntil(writer, modelHold.reason) : undefined;
        const hold = base === "soon" && until !== undefined ? "soon" : "blocked";
        setState(writer.db, current, "waiting", {
          reason: modelHold.message, wait_hold: hold,
          ...(hold === "soon" && until !== undefined ? { checkpoint: stampWait(current.checkpoint, until) } : {}),
        });
      }
      return;
    }
    if (failure !== undefined) {
      const { reason, permanent } = failure;
      const failures = current.reason === reason ? current.failures + 1 : 1;
      if (permanent && current.request === "cancel") {
        setState(writer.db, current, "cancelled", { reason: null, failures });
        return;
      }
      if (permanent || failures >= MAX_SAME_FAILURES) {
        setState(writer.db, current, "failed", { reason, failures });
        usage = "jobs.failed";
      }
      else if (current.request === "cancel") setState(writer.db, current, "cancelled", { reason: null, failures });
      else if (current.request === "pause") setState(writer.db, current, "paused", { reason, failures, request: null });
      else setState(writer.db, current, "queued", { reason, failures });
      return;
    }
    const r = result!;
    if (r.wait && !r.done) {
      // Waiting isn't a batch: nothing is recorded and the position doesn't move.
      // A soon wait with no clear-by time is blocked, so it cannot pin the helper.
      const until = r.hold === "soon" ? finiteTime(r.until) ?? clearByMs(r.checkpoint) : undefined;
      const hold = r.hold === "soon" && until !== undefined ? "soon" : "blocked";
      const checkpoint = hold === "soon" && until !== undefined ? withWaitUntil(r.checkpoint, until) : r.checkpoint;
      const waitFields: Partial<JobRow> = { checkpoint: JSON.stringify(checkpoint ?? null), progress: r.progress ?? current.progress, failures: 0 };
      if (current.request === "cancel") setState(writer.db, current, "cancelled", { ...waitFields, reason: null });
      else if (current.request === "pause") setState(writer.db, current, "paused", { ...waitFields, reason: null, request: null });
      else setState(writer.db, current, "waiting", { ...waitFields, reason: r.wait, wait_hold: hold });
      return;
    }
    writer.db.prepare("INSERT INTO job_results(job_id,batch,summary) VALUES(?,?,?)").run(current.id, current.batch, r.summary ?? "");
    const fields: Partial<JobRow> = {
      checkpoint: JSON.stringify(r.checkpoint ?? null), batch: current.batch + 1,
      results: current.results + Math.max(0, Math.floor(r.results ?? 0)),
      tokens_used: current.tokens_used + Math.max(0, Math.floor(r.tokens ?? 0)),
      progress: r.progress ?? current.progress, failures: 0, reason: null,
    };
    if (r.done) {
      setState(writer.db, current, r.gaps ? "done with gaps" : "done", { ...fields, progress: null });
      usage = "jobs.completed";
    }
    else if (current.request === "cancel") setState(writer.db, current, "cancelled", fields);
    else if (current.request === "pause") setState(writer.db, current, "paused", { ...fields, request: null });
    else setState(writer.db, current, "queued", fields);
  });
  if (cleanup) finishCancellation(writer, cleanup, kind);
  if (usage && job.kind !== "telemetry") recordCounterIn(writer, usage);
  return "ran";
}

function finiteTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Put the clear-by time on the checkpoint the row already holds. */
function stampWait(checkpoint: string | null, until: number): string {
  let parsed: unknown = null;
  if (checkpoint) { try { parsed = JSON.parse(checkpoint); } catch { parsed = null; } }
  return JSON.stringify(withWaitUntil(parsed, until));
}

/** Plain, single-line, bounded cause. Never a stack trace. */
export function plainCause(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split(/\r?\n/)[0]!.trim() || "The job stopped with an unknown error.";
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

/** Work that a runner could do now or later: queued or waiting jobs of known kinds. */
export function hasPendingWork(reader: Pick<RecordReader, "all">): boolean {
  const rows = reader.all<{ kind: string }>("SELECT DISTINCT kind FROM jobs WHERE state IN ('queued','waiting','running')");
  return rows.some((row) => kinds.has(row.kind));
}

export interface StuckJob { label: string; reason: string }
export interface HelperWork { running: number; occupied: boolean; stuck: StuckJob[] }

type WorkRow = {
  id: string; state: string; kind: string; reason: string | null; wait_hold: string | null;
  project_id: string | null; request: string | null; checkpoint: string | null;
};
type WorkSource = {
  all?<T>(sql: string, ...args: (string | number | null)[]): T[];
  db?: DatabaseSync;
  setting?(scope: string, key: string): string | undefined;
};

/**
 * True when this background runner would claim the queued job. Unknown when the
 * checkouts cannot be read: the helper stays up rather than stopping early.
 * A kind this version does not know is left for a newer one and still counts.
 */
function backgroundMayClaim(source: WorkSource, row: WorkRow, now: number): boolean {
  const kind = kinds.get(row.kind);
  if (!kind) return true;
  if (row.request === "cancel" && kind.cancel) return true;
  if (typeof source.setting !== "function") return true;
  try {
    if (process.env.MEX_OFF === "1" || source.setting("global", "enabled") === "false") return false;
    if (!row.project_id) return true;
    const rows = typeof source.all === "function"
      ? source.all<{ state: unknown; off_until: unknown }>("SELECT state,off_until FROM checkouts WHERE project_id=?", row.project_id)
      : source.db
        ? source.db.prepare("SELECT state,off_until FROM checkouts WHERE project_id=?").all(row.project_id) as { state: unknown; off_until: unknown }[]
        : undefined;
    if (!rows) return true;
    return rows.some(checkout => checkoutOn(checkout, now));
  } catch { return true; }
}

const DEFAULT_IDLE_MS = 15 * 60_000;

/**
 * What should keep the helper process up. A running job does. A queued job does
 * only when this helper is allowed to start it. A wait does only when its hold
 * is `soon` and its clear-by time, plus the idle window, is still ahead.
 * `blocked`, a legacy row, a `soon` wait with no time, and a queued job with
 * automatic work off stay for the next start and do not count. If the rows
 * cannot be read, assume something is in progress so a schema problem cannot
 * stop the helper early.
 */
export function helperWork(source: WorkSource, now = Date.now(), idleMs = DEFAULT_IDLE_MS, only?: ReadonlySet<string>): HelperWork {
  try {
    const sql = `SELECT id, state, kind, reason, wait_hold, project_id, request, checkpoint FROM jobs WHERE state IN ('queued','running','waiting') ORDER BY updated_at DESC`;
    const rows = typeof source.all === "function"
      ? source.all<WorkRow>(sql)
      : source.db
        ? source.db.prepare(sql).all() as WorkRow[]
        : null;
    if (!rows) return { running: 0, occupied: true, stuck: [] };
    let running = 0;
    let occupied = false;
    const stuck: StuckJob[] = [];
    for (const row of rows) {
      if (only && !only.has(row.id)) continue;
      const label = kinds.get(row.kind)?.label ?? "A job";
      if (row.state === "running") { running++; occupied = true; continue; }
      if (row.state === "queued") {
        if (backgroundMayClaim(source, row, now)) { occupied = true; continue; }
        stuck.push({ label, reason: row.reason?.trim() || "MEX is off here." });
        continue;
      }
      if (row.wait_hold === "soon" && soonStillWaits(row.checkpoint, now, idleMs)) { occupied = true; continue; }
      if (row.reason) stuck.push({ label, reason: row.reason });
    }
    return { running, occupied, stuck };
  } catch {
    return { running: 0, occupied: true, stuck: [] };
  }
}

// ── Listing ──

export interface JobListItem {
  /** Position in the list, newest first: what `mex jobs pause 2` refers to. */
  position: number;
  kind: string; label: string; state: JobState;
  project: { name: string; path: string } | null;
  /** The waiting reason or the failure cause. */
  reason: string | null;
  usageLimit?: UsageLimitPause;
  /** What it's doing; only for queued, running, paused and waiting jobs. */
  doing: string | null;
  batches: number; results: number;
  tokens: { used: number };
  summary?: string;
  details?: readonly string[];
  createdAt: string; updatedAt: string; finishedAt: string | null;
  /** Pause or cancel asked and not yet applied (the job stops after its current batch). */
  pending: "pause" | "cancel" | null;
}

export function projectName(path: string | null): string {
  if (!path) return "this machine";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function runnerGone(owner: string | null): boolean {
  const pid = owner ? ownerPid(owner) : undefined;
  return pid === undefined || (pid !== process.pid && !processAlive(pid));
}

export function listJobs(reader: Pick<RecordReader, "all">, limit = 50, options: {
  latest?: boolean; details?: boolean; live?: boolean; position?: number; projectId?: string; terminal?: boolean;
} = {}): Array<JobListItem & { id: string }> {
  const rows = reader.all<JobRow & { root_path: string | null; position: number }>(`WITH numbered AS (
    SELECT jobs.*, row_number() OVER (ORDER BY created_at DESC,id DESC) AS position,
      row_number() OVER (PARTITION BY project_id,kind ORDER BY created_at DESC,id DESC) AS latest FROM jobs
  )
    SELECT numbered.*,projects.root_path FROM numbered LEFT JOIN projects ON projects.id=numbered.project_id
    WHERE (?=0 OR latest=1) AND (?=0 OR state IN ('queued','running','waiting'))
      AND (? IS NULL OR position=?) AND (? IS NULL OR project_id=?)
    ORDER BY position LIMIT ?`, Number(!!options.latest), Number(!!options.live), options.position ?? null, options.position ?? null,
      options.projectId ?? null, options.projectId ?? null, limit);
  return rows.map(row => jobListItem(reader, row, row.position, options));
}

/** Project one known row using the same labels, activity and costs as the jobs list. */
export function jobListItem(reader: Pick<RecordReader, "all">, row: JobRow & { root_path: string | null }, position: number,
  options: { details?: boolean; terminal?: boolean } = {}): JobListItem & { id: string } {
  const kind = kinds.get(row.kind);
  const active = !TERMINAL_STATES.includes(row.state);
  let detail: ReturnType<NonNullable<JobKind["display"]>> | undefined;
  try { detail = kind?.display?.(row, reader); } catch { /* the base state remains readable */ }
  let notes: readonly string[] | undefined;
  if (options.details) {
    try { notes = kind?.details?.(row, reader)?.split(/\r?\n/u).filter(Boolean); } catch { /* old jobs may have no details */ }
  }
  let summary = detail?.summary;
  if (options.terminal && !summary && (row.state === "done" || row.state === "done with gaps")) {
    if (row.kind === "file-index") summary = `${count(row.results)} ${row.results === 1 ? "file" : "files"}`;
    if (row.kind === "code-facts") summary = `${count(row.results)} ${row.results === 1 ? "fact" : "facts"} from git history`;
    if (row.kind === "graph-build") {
      const result = reader.all<{ summary: string }>("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1", row.id)[0]?.summary;
      summary = result?.split(";")[0]?.replace(/^(?:Code map (?:built|refreshed): |The code map was )/u, "");
    }
  }
  const usageLimit = readUsageLimit(row);
  let reason = row.reason;
  if (options.terminal && row.state === "waiting" && reason === "Waiting: MEX is off here"
    && process.env.MEX_OFF !== "1"
    && reader.all<{ value: string }>("SELECT value FROM settings WHERE scope='global' AND key='enabled'")[0]?.value !== "false"
    && (!row.project_id || reader.all<{ state: string; off_until: string | null }>(
      "SELECT state,off_until FROM checkouts WHERE project_id=?", row.project_id).some(checkout => checkoutOn(checkout)))) {
    reason = "resumes when picked up";
  }
  return {
    id: row.id,
    position,
    kind: row.kind,
    label: row.kind === "learn-deeper" ? "Deep analysis" : kind?.label ?? "Unknown job (needs a newer MEX)",
    state: row.state,
    project: row.project_id ? { name: projectName(row.root_path ? displayPath(row.root_path) : null), path: row.root_path ? displayPath(row.root_path) : "" } : null,
    reason,
    ...(usageLimit ? { usageLimit } : {}),
    doing: !active ? null : row.state === "running" && runnerGone(row.owner)
      ? "interrupted; resumes from its last batch when the background process starts again"
      : row.progress ?? (options.terminal && row.state === "queued" ? blockedReason(reader, row) ?? null : null),
    batches: row.batch, results: row.results,
    tokens: { used: detail?.used ?? row.tokens_used },
    ...(summary ? { summary } : {}),
    ...(notes?.length ? { details: notes } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at,
    pending: row.state === "running" || row.state === "queued" && row.request === "cancel" ? row.request : null,
  };
}

function count(n: number): string { return n.toLocaleString("en-US"); }
export function jobTokenDetails(item: JobListItem): string[] {
  const parts: string[] = [];
  if (item.tokens.used) parts.push(`${count(item.tokens.used)} tokens`);
  return [...parts, ...(item.details ?? [])];
}

export function describeJob(item: JobListItem): string {
  const where = item.project ? `${item.project.name} (${item.project.path})` : "this machine";
  const parts: string[] = [item.state];
  if (item.state === "waiting" && item.reason) parts[0] = `waiting: ${item.reason}`;
  if (item.state === "failed" && item.reason) parts[0] = `failed: ${item.reason}`;
  if (item.state === "queued" && item.reason) parts[0] = item.reason === MEMORY_HOLD_REASON ? item.reason : `queued (last try: ${item.reason})`;
  if (item.pending) parts.push(item.pending === "pause" ? "pausing after this batch" : "cancelling after this batch");
  if (item.doing?.startsWith("interrupted")) parts[0] = item.doing;
  else if (item.doing) parts.push(item.doing);
  const finished = TERMINAL_STATES.includes(item.state);
  parts.push(`${count(item.results)} result${item.results === 1 ? "" : "s"}${finished ? "" : " so far"}`);
  if (item.summary) parts.push(item.summary);
  return `${String(item.position).padStart(2)}  ${item.label} · ${where}\n    ${parts.join(" · ")}`;
}

export { JOB_STATES };
