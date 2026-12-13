import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliEntryPath } from "../hooks/shim/launcher.js";
import { VERSION } from "../version.js";
import { openRecord, openRecordReadOnly, type RecordReader, type RecordWriter } from "./index.js";
import { recordLocation, type LocationOptions } from "./location.js";
import { enqueueJob, hasPendingWork, helperWork, ownerId, processAlive, recoverInterruptedJobs, releaseJobs, requeueReadyJobs, runOneBatch, type EnqueueOptions, type EnqueueResult, type StuckJob } from "./jobs.js";
import { decodeMemoryRestart, encodeMemoryRestart, MEMORY_HOLD_REASON, MEMORY_RESTART_KEY, nextMemoryRestart } from "./memory-restart.js";
import { checkpointLearningRows } from "./learning-rows.js";
import "./job-kinds.js";
import { sendUsageReports } from "../telemetry/reporting.js";
import { indexPending, queueBehindHead, queuePendingRefreshes } from "../file-index/pending.js";
import { queueWorkingSetRequests, workingSetPending } from "../working-set/job.js";
import { queueStaleCodeFacts } from "../repo-start/history/freshness.js";
import { judgePending, queuePendingJudgements } from "../judge/pending.js";
import { filterPending, queuePendingFilters } from "../filter/pending.js";
import { nativePending, queuePendingNative } from "../knowledge/native-pending.js";
import { queuePendingFailPass } from "../knowledge/fail-pass-job.js";
import { queuePendingSetupRefresh, setupRefreshPending } from "../repo-start/refresh.js";
import { BackgroundGraph } from "../graph/background-warm.js";
import { compactReviewNeeded, reviewManagedCompaction } from "../compaction/control.js";
import { compactOffersPending, publishCompactOffers } from "../compaction/notices.js";
import { ledgerPending, settlePendingLedger } from "../ledger/background.js";
import { queueStopChecks, stopChecksPending } from "../learn-deeper/stop-check.js";
import { queueDueWeekly, weeklyWakeDue } from "../learn-deeper/weekly-schedule.js";
import { LEARN_KIND } from "../learn-deeper/plan.js";
import { backgroundUninstalled } from "./background-stop.js";
import { helperForHome } from "./process-identity.js";
import { BackgroundHubHost } from "../hub/machine/host.js";
import { clearBoundForPid } from "../hub/machine/state.js";
import { HookSettingsWatch } from "../install/hook-watch.js";
import { backgroundPreference } from "../settings/values.js";
import { backupDate, recordBackupDue, RECORD_BACKUP_TIMEOUT_MS } from "./backups.js";

/**
 * The background process: started on demand, one per user, runs jobs batch by batch.
 * It talks to everything else only through record.db (job rows, requests, the lease).
 * Its only listener is the Hub, on a separate thread, started when `mex hub` or an open tab
 * asks for it (background.hub_until) and stopped when nobody has. Hooks never wait on it,
 * and everything works without it: pending work runs in the foreground (`mex jobs run`) or
 * at the next start, and `mex hub` serves from the terminal.
 */

export const BACKGROUND_DEFAULTS = {
  idleMs: 15 * 60_000,
  memoryMb: 1024,
  /** A lease whose heartbeat is older than this is taken over. */
  leaseMs: 15_000,
  heartbeatMs: 3_000,
  pollMs: 1_000,
  /** How long a new process waits for an old one to hand over. */
  takeoverMs: 30_000,
} as const;
export const LOG_LIMIT_BYTES = 1024 * 1024;

export interface BackgroundSettings {
  idleMs: number; memoryMb: number; leaseMs: number; heartbeatMs: number; pollMs: number; takeoverMs: number;
}
interface LeaseRow { owner: string | null; pid: number | null; version: string | null; started_at: string | null; heartbeat_at: string | null; request: "exit" | null; hub_until: string | null; }

function envNumber(name: string): number | undefined {
  const value = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}
type SettingsReader = Pick<RecordReader, "setting">;
function setting(reader: SettingsReader, key: string): string | undefined { return reader.setting("background", key); }

/** Settings live in record.db (scope `background`); MEX_BACKGROUND_* variables override them for tests. */
export function backgroundSettings(writer?: SettingsReader): BackgroundSettings {
  const minutes = writer ? Number(setting(writer, "idle_minutes")) : NaN;
  const memory = writer ? Number(setting(writer, "memory_mb")) : NaN;
  return {
    idleMs: envNumber("MEX_BACKGROUND_IDLE_MS") ?? (minutes > 0 ? minutes * 60_000 : BACKGROUND_DEFAULTS.idleMs),
    memoryMb: envNumber("MEX_BACKGROUND_MEMORY_MB") ?? (memory > 0 ? memory : BACKGROUND_DEFAULTS.memoryMb),
    leaseMs: envNumber("MEX_BACKGROUND_LEASE_MS") ?? BACKGROUND_DEFAULTS.leaseMs,
    heartbeatMs: envNumber("MEX_BACKGROUND_HEARTBEAT_MS") ?? BACKGROUND_DEFAULTS.heartbeatMs,
    pollMs: envNumber("MEX_BACKGROUND_POLL_MS") ?? BACKGROUND_DEFAULTS.pollMs,
    takeoverMs: envNumber("MEX_BACKGROUND_TAKEOVER_MS") ?? BACKGROUND_DEFAULTS.takeoverMs,
  };
}

/** Global/terminal off and the separate background setting all hold automatic work. */
export function backgroundEnabled(writer?: SettingsReader): boolean {
  return backgroundAllowed(writer) && backgroundPreference(writer) === "on";
}

/** Turning off scheduled work leaves the dashboard and jobs started by a person available. */
export function backgroundAllowed(writer?: SettingsReader, env = process.env): boolean {
  if (env.MEX_OFF === "1" || env.MEX_BACKGROUND === "0") return false;
  return !writer || (writer.setting("global", "enabled") !== "false" && !backgroundUninstalled(writer));
}

function manualJobs(writer: RecordWriter): Set<string> {
  // Deep analysis was always started explicitly, including jobs queued by older versions.
  const rows = writer.db.prepare(`SELECT id FROM jobs WHERE state IN ('queued','waiting','running')
    AND (kind=? OR request='cancel' OR id IN (SELECT key FROM settings WHERE scope='manual-job'))`).all(LEARN_KIND);
  return new Set(rows.map(row => String(row.id)));
}

function mayStartHelper(writer: RecordWriter, env = process.env): boolean {
  return backgroundAllowed(writer, env) && (backgroundPreference(writer) === "on"
    || hubWanted(lease(writer), Date.now()) || manualJobs(writer).size > 0);
}

function hubWanted(row: LeaseRow, now: number): boolean {
  return row.hub_until !== null && Date.parse(row.hub_until) > now;
}

/** A leftover launcher may arrive after purge. Automatic background startup never initializes a record. */
function backgroundRecordAvailable(options: LocationOptions, env = process.env): boolean {
  const reader = openRecordReadOnly(options);
  if (!reader) return false;
  try { return !reader.diagnostic && backgroundAllowed(reader, env); }
  finally { reader.close(); }
}
/** True inside MEX's own background process (and the agent runs it starts): never trigger MEX from there. */
export function insideBackground(): boolean { return process.env.MEX_BACKGROUND === "1"; }

const LEASE_QUERY = "SELECT owner,pid,version,started_at,heartbeat_at,request,hub_until FROM background WHERE id=1";
function lease(writer: RecordWriter): LeaseRow {
  return writer.db.prepare(LEASE_QUERY).get() as unknown as LeaseRow;
}
export function readBackgroundLease(reader: Pick<RecordReader, "get">): LeaseRow | undefined {
  return reader.get<LeaseRow>(LEASE_QUERY);
}
export function leaseLive(row: LeaseRow, settings: Pick<BackgroundSettings, "leaseMs">, at = Date.now(), alive = processAlive): boolean {
  if (!row.owner || !row.heartbeat_at) return false;
  if (row.pid && !alive(row.pid)) return false;
  return at - Date.parse(row.heartbeat_at) < settings.leaseMs;
}

/**
 * A history read can block the helper, and its heartbeats, for this long: the
 * synchronous git call in the history job. Past that, a live pid may belong to
 * an unrelated program, so the command line is checked once.
 */
const HELPER_BLOCK_MS = 120_000;
let heldIdentity: { pid: number; heartbeat: string; at: number; keep: boolean } | undefined;

/**
 * A same-version helper that is still alive keeps this home even when a long
 * git read has blocked its heartbeat. A dead pid, and a different version, do not.
 * A pid that has been quiet longer than that read is kept only when it is this
 * home's helper, or when its command line cannot be read.
 */
function helperStillRunning(row: LeaseRow, home: string, now = Date.now(), alive = processAlive): boolean {
  if (!row.owner || !row.pid || row.version !== VERSION || row.request === "exit" || !alive(row.pid)) return false;
  const beat = row.heartbeat_at ? Date.parse(row.heartbeat_at) : Number.NaN;
  const quiet = Number.isFinite(beat) ? now - beat : Number.POSITIVE_INFINITY;
  if (quiet <= HELPER_BLOCK_MS || !home) return true;
  const cached = heldIdentity;
  if (cached && cached.pid === row.pid && cached.heartbeat === (row.heartbeat_at ?? "") && now - cached.at < 5_000) return cached.keep;
  const who = helperForHome(row.pid, home, process.argv[1] ?? "", { alive });
  const keep = who === "ours" || who === "unknown";
  heldIdentity = { pid: row.pid, heartbeat: row.heartbeat_at ?? "", at: now, keep };
  return keep;
}

function statusHome(reader: StatusReader): string {
  const location = (reader as { location?: { home?: unknown } }).location;
  return typeof location?.home === "string" ? location.home : "";
}

/** What the live helper is doing. `running` on the status stays "the process is up". */
export type BackgroundActivity = "job" | "waiting" | "hub" | "graph" | "idle";
export interface BackgroundStatus {
  running: boolean; pid?: number; version?: string; startedAt?: string; enabled: boolean; hold?: string;
  activity?: BackgroundActivity; jobsRunning?: number; /** Epoch ms when an idle helper exits. */
  stopsAt?: number;
  /** Waiting jobs that do not keep the helper up, newest first. */
  stuck?: readonly StuckJob[];
}
type StatusReader = RecordWriter | Pick<RecordReader, "get" | "setting">;
const ACTIVITY_KEY = "activity";

/** Last moment the helper had something to do. Ignored once its lease is dead. */
function readActivity(reader: StatusReader): { at?: number; busy?: "graph" } {
  const raw = reader.setting("background", ACTIVITY_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { at?: unknown; busy?: unknown };
    const at = typeof parsed.at === "string" ? Date.parse(parsed.at) : NaN;
    return { ...(Number.isFinite(at) ? { at } : {}), ...(parsed.busy === "graph" ? { busy: "graph" as const } : {}) };
  } catch { return {}; }
}

export function backgroundStatus(reader: StatusReader, now = Date.now()): BackgroundStatus {
  const row = "get" in reader ? reader.get<LeaseRow>(LEASE_QUERY) : lease(reader);
  const settings = backgroundSettings(reader);
  const enabled = backgroundEnabled(reader);
  const hold = decodeMemoryRestart(reader.setting("background", MEMORY_RESTART_KEY), now).hold ? MEMORY_HOLD_REASON : undefined;
  // A live same-version helper is up even when git has blocked its heartbeat.
  if (!row || (!leaseLive(row, settings, now) && !helperStillRunning(row, statusHome(reader), now))) return { running: false, enabled, ...(hold ? { hold } : {}) };
  const work = helperWork(reader, now, settings.idleMs);
  const noted = readActivity(reader);
  const hubOpen = row.hub_until !== null && Date.parse(row.hub_until) > now;
  let activity: BackgroundActivity;
  let stopsAt: number | undefined;
  if (work.running > 0) activity = "job";
  else if (work.occupied) activity = "waiting";
  else if (hubOpen) activity = "hub";
  else if (noted.busy === "graph") activity = "graph";
  else {
    activity = "idle";
    const last = noted.at ?? (row.started_at ? Date.parse(row.started_at) : NaN);
    if (Number.isFinite(last)) stopsAt = last + settings.idleMs;
  }
  return {
    running: true, enabled, pid: row.pid ?? undefined, version: row.version ?? undefined, startedAt: row.started_at ?? undefined,
    activity, jobsRunning: work.running, ...(stopsAt !== undefined ? { stopsAt } : {}),
    ...(activity === "idle" && work.stuck.length ? { stuck: work.stuck } : {}),
  };
}

/** One sentence for `mex jobs`, `mex status` and `mex doctor`. A live process is not the same as a job in progress. */
export function describeBackground(status: BackgroundStatus | undefined, now = Date.now()): string {
  if (!status) return "Background: not started yet.";
  if (!status.enabled) return "Background: off · run waiting jobs here with `mex jobs run`";
  if (!status.running && status.hold) return `Background: ${status.hold}`;
  if (!status.running) return "Background: not running. It starts when work is waiting; `mex jobs run` runs it here.";
  const count = status.jobsRunning ?? 1;
  switch (status.activity) {
    case "job": return count === 1 ? "Background: running a job." : `Background: running ${count} jobs.`;
    case "waiting": return "Background: up, with work waiting.";
    case "hub": return "Background: running while the MEX dashboard is open.";
    case "graph": return "Background: working on the code map.";
    default: {
      const base = status.stopsAt === undefined ? "Background: idle. It stops after 15 minutes with nothing to do."
        : status.stopsAt > now ? `Background: idle. It stops at ${new Date(status.stopsAt).toLocaleTimeString()}.`
          : "Background: idle. It stops on the next check.";
      return idleWithWaiting(base, status.stuck);
    }
  }
}

/** The idle sentence plus the jobs that are waiting on a person or a setting. */
function idleWithWaiting(base: string, stuck: readonly StuckJob[] | undefined): string {
  if (!stuck?.length) return base;
  const shown = stuck.slice(0, 4).map((job) => `${job.label} is waiting: ${job.reason}`);
  const extra = stuck.length - shown.length;
  const more = extra === 0 ? "" : extra === 1 ? " 1 more is waiting." : ` ${extra} more are waiting.`;
  return `${base} ${shown.join(" ")}${more}`;
}

/** `running` here means a job is in progress. `process` says whether the helper is up. */
export function backgroundReport(status: BackgroundStatus | undefined): {
  running: boolean; enabled: boolean; process: "up" | "down"; activity: BackgroundActivity | "down"; working: boolean;
  pid?: number; startedAt?: string; version?: string; hold?: string; jobsRunning?: number; stopsAt?: string;
  waitingOn?: { label: string; reason: string }[];
} {
  if (!status) return { running: false, enabled: true, process: "down", activity: "down", working: false };
  const activity = status.running ? status.activity ?? "idle" : "down";
  const working = activity === "job" || activity === "waiting" || activity === "hub" || activity === "graph";
  return {
    running: activity === "job", enabled: status.enabled, process: status.running ? "up" : "down", activity, working,
    ...(status.pid !== undefined ? { pid: status.pid } : {}),
    ...(status.version ? { version: status.version } : {}),
    ...(status.startedAt ? { startedAt: status.startedAt } : {}),
    ...(status.hold ? { hold: status.hold } : {}),
    ...(status.running && status.jobsRunning !== undefined ? { jobsRunning: status.jobsRunning } : {}),
    ...(activity === "idle" && status.stopsAt !== undefined ? { stopsAt: new Date(status.stopsAt).toISOString() } : {}),
    ...(activity === "idle" && status.stuck?.length ? { waitingOn: status.stuck.map((job) => ({ label: job.label, reason: job.reason })) } : {}),
  };
}

// ── The marker the CLI checks cheaply ──

/** A file next to the record that says "jobs are waiting", so any `mex` command can restart the process without opening the database. */
export function pendingMarker(options: LocationOptions = {}): string {
  return join(recordLocation({ ...options, create: false }).home, "jobs-pending");
}
export function markPending(writer: RecordWriter): void {
  try { writeFileSync(join(writer.location.home, "jobs-pending"), ""); } catch { /* best effort */ }
}
function clearPending(writer: RecordWriter): void {
  try { unlinkSync(join(writer.location.home, "jobs-pending")); } catch { /* already gone */ }
}

/** The batch just parked a job on a person or a setting, rather than doing work that can continue. */
function batchParked(writer: RecordWriter): boolean {
  try {
    const latest = writer.db.prepare("SELECT state, wait_hold FROM jobs ORDER BY updated_at DESC, rowid DESC LIMIT 1")
      .get() as { state: string; wait_hold: string | null } | undefined;
    return latest?.state === "waiting" && latest.wait_hold !== "soon";
  } catch { return false; }
}

/** Queue a job and leave the marker, so the next `mex` command or session start runs it. */
export function queueJob(writer: RecordWriter, options: EnqueueOptions): EnqueueResult {
  const result = enqueueJob(writer, options);
  markPending(writer);
  return result;
}

// ── Starting it ──

export interface EnsureOptions extends LocationOptions {
  /** The script to run with `__background`; defaults to the running CLI. */
  entry?: string;
  /** Extra arguments after the entry (the CLI passes `__background`). */
  args?: string[];
  /** Start even with no pending work (demos and tests). */
  force?: boolean;
  /** An older dashboard this CLI reached on the recorded helper's port. */
  handover?: { pid: number; version: string };
  env?: NodeJS.ProcessEnv;
}
export type EnsureResult =
  | { started: true; pid: number; replacing?: string }
  | { started: false; reason: "inside-background" | "disabled" | "running" | "starting" | "no-work" | "no-entry" | "failed" };
/** A process spawned less than this long ago counts as starting. */
const STARTING_MS = 10_000;

/**
 * Make sure the background process runs when work is waiting. Returns at once and never
 * waits for the process; safe to call from any command or a session start.
 */
export function ensureBackground(options: EnsureOptions = {}): EnsureResult {
  const env = options.env ?? process.env;
  if (!backgroundAllowed(undefined, env)) return { started: false, reason: "disabled" };
  if (insideBackground()) return { started: false, reason: "inside-background" };
  let writer: RecordWriter | undefined;
  try {
    if (!backgroundRecordAvailable(options, env)) return { started: false, reason: "disabled" };
    writer = openRecord({ ...options, existingOnly: true });
    if (!mayStartHelper(writer, env)) return { started: false, reason: "disabled" };
    const settings = backgroundSettings(writer);
    const row = lease(writer);
    // Ask what work is waiting before taking the write lock. That look can open its own transactions.
    if (helperStillRunning(row, writer.location.home) || (leaseLive(row, settings) && row.version === VERSION)) return { started: false, reason: "running" };
    if (!options.force && !backgroundWorkWaiting(writer)) {
      clearPending(writer);
      return { started: false, reason: "no-work" };
    }
    const claimed = claimLaunch(writer, settings, env, options.handover);
    if (claimed.kind !== "go") return { started: false, reason: claimed.kind };
    const launched = launchBackground(writer, options, settings, claimed.at);
    if (!launched.started) return launched;
    return { ...launched, ...(claimed.replacing ? { replacing: claimed.replacing } : {}) };
  } catch {
    return { started: false, reason: "failed" };
  } finally { try { writer?.close(); } catch { /* observation only */ } }
}

function openLog(home: string): number {
  const file = join(home, "background.log");
  try { if (statSync(file).size > LOG_LIMIT_BYTES) renameSync(file, `${file}.1`); } catch { /* new log */ }
  return openSync(file, "a");
}
/**
 * One timestamped line in the background log from outside the worker, such as a failed review read.
 * Diagnostics must never break the caller, so every failure is swallowed.
 */
export function appendBackgroundLog(home: string, message: string): void {
  let fd: number | undefined;
  try {
    fd = openLog(home);
    writeSync(fd, `${new Date().toISOString()} ${message}
`);
  } catch { /* the home or log may be unwritable */ } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
  }
}
function log(message: string): void {
  try { process.stdout.write(`${new Date().toISOString()} ${message}\n`); } catch { /* log is best effort */ }
}

/** Jobs, or the other durable requests the background loop drains. */
export function backgroundWorkWaiting(writer: RecordWriter): boolean {
  return hasPendingWork({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never })
    || indexPending(writer.location.directory) || judgePending(writer.location.directory) || stopChecksPending(writer.location.directory)
    || filterPending(writer.location.directory, writer) || workingSetPending(writer.location.directory) || nativePending(writer.location.directory)
    || setupRefreshPending(writer.location.directory) || ledgerPending(writer.location.directory) || compactReviewNeeded(writer)
    || compactOffersPending(writer.location.directory) || weeklyWakeDue(writer.location.home);
}

/** Below this, Node cannot load the worker, so a memory stop would kill the next process before it can run. */
const HEAP_FLOOR_MB = 256;

/** The default helper arguments, with this home on the command line so another home is a different command. */
function launchArgs(args: string[] | undefined, home: string): string[] {
  const chosen = args ?? ["__background"];
  if (chosen.length === 1 && chosen[0] === "__background") return ["__background", home];
  return chosen;
}

/**
 * Reserve the start before the process exists. Two commands can both see a free
 * lease; the write lock lets only one of them launch.
 */
function claimLaunch(writer: RecordWriter, settings: BackgroundSettings, env: NodeJS.ProcessEnv, handover?: EnsureOptions["handover"]):
  { kind: "go"; at: string; replacing?: string } | { kind: "running" | "starting" | "disabled" } {
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    if (!mayStartHelper(writer, env)) { writer.db.exec("COMMIT"); return { kind: "disabled" }; }
    const row = lease(writer);
    if (helperStillRunning(row, writer.location.home) || (leaseLive(row, settings) && row.version === VERSION)) {
      writer.db.exec("COMMIT");
      return { kind: "running" };
    }
    const spawned = writer.db.prepare("SELECT spawned_at FROM background WHERE id=1").get() as { spawned_at: string | null };
    // The claim is written before the process exists, so a second start in this window does not launch another helper.
    if (spawned.spawned_at && Date.now() - Date.parse(spawned.spawned_at) < STARTING_MS) {
      writer.db.exec("COMMIT");
      return { kind: "starting" };
    }
    let replacing: string | undefined;
    if (leaseLive(row, settings) || (row.owner && handover && row.pid === handover.pid && row.version === handover.version)) {
      // Version handshake: ask the old process to finish its batch and hand over.
      writer.db.prepare("UPDATE background SET request='exit' WHERE id=1 AND owner=?").run(row.owner);
      replacing = row.version ?? "unknown";
    }
    const at = new Date().toISOString();
    writer.db.prepare("UPDATE background SET spawned_at=? WHERE id=1").run(at);
    writer.db.exec("COMMIT");
    return { kind: "go", at, ...(replacing ? { replacing } : {}) };
  } catch (error) {
    try { writer.db.exec("ROLLBACK"); } catch { /* closed */ }
    throw error;
  }
}

function claimSpawnSlot(writer: RecordWriter): string | "starting" {
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    const spawned = writer.db.prepare("SELECT spawned_at FROM background WHERE id=1").get() as { spawned_at: string | null };
    if (spawned.spawned_at && Date.now() - Date.parse(spawned.spawned_at) < STARTING_MS) {
      writer.db.exec("COMMIT");
      return "starting";
    }
    const at = new Date().toISOString();
    writer.db.prepare("UPDATE background SET spawned_at=? WHERE id=1").run(at);
    writer.db.exec("COMMIT");
    return at;
  } catch (error) {
    try { writer.db.exec("ROLLBACK"); } catch { /* closed */ }
    throw error;
  }
}

function releaseClaim(writer: RecordWriter, at: string): void {
  try { writer.db.prepare("UPDATE background SET spawned_at=NULL WHERE id=1 AND spawned_at=?").run(at); }
  catch { /* the next start waits out this short claim */ }
}

function launchBackground(writer: RecordWriter, options: EnsureOptions, settings: BackgroundSettings, claimedAt?: string): EnsureResult {
  const entry = cliEntryPath(options.entry ?? process.argv[1]);
  if (!entry || !mayStartHelper(writer, options.env)) {
    if (claimedAt) releaseClaim(writer, claimedAt);
    return { started: false, reason: entry ? "disabled" : "no-entry" };
  }
  let at = claimedAt;
  if (!at) {
    const claimed = claimSpawnSlot(writer);
    if (claimed === "starting") return { started: false, reason: "starting" };
    at = claimed;
  }
  let logFd: number | undefined;
  try {
    logFd = openLog(writer.location.home);
    // The RSS cap can be lower than this floor. The worker still stops as soon as it is over that cap.
    const heapMb = Math.max(settings.memoryMb, HEAP_FLOOR_MB);
    const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, entry, ...launchArgs(options.args, writer.location.home)], {
      detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd],
      // Never the folder `mex` ran in: on Windows a process's working folder can't be deleted or renamed.
      cwd: writer.location.home,
      env: { ...(options.env ?? process.env), MEX_BACKGROUND: "1", ...(options.home ? { MEX_RECORD_HOME: options.home } : {}) },
    });
    child.on("error", () => { /* reported through the lease never appearing */ });
    child.unref();
    if (!child.pid) { releaseClaim(writer, at); return { started: false, reason: "failed" }; }
    writer.db.prepare("UPDATE background SET spawned_at=? WHERE id=1 AND spawned_at=?").run(new Date().toISOString(), at);
    return { started: true, pid: child.pid };
  } catch {
    releaseClaim(writer, at);
    return { started: false, reason: "failed" };
  } finally { if (logFd !== undefined) try { closeSync(logFd); } catch { /* already closed */ } }
}

function jobProgressMark(writer: RecordWriter): string {
  const row = writer.db.prepare("SELECT coalesce(sum(batch),0) AS batches, coalesce(sum(results),0) AS results FROM jobs").get() as { batches: number; results: number };
  const saved = writer.db.prepare("SELECT count(*) AS n FROM job_results").get() as { n: number };
  return `${row.batches}:${row.results}:${saved.n}`;
}

/**
 * The script a memory stop may start again. Only the detached worker qualifies:
 * `node <cli> __background`, or a direct entry that was given its own script.
 * An ordinary command, and an in-process caller, have nothing to hand to.
 */
export function backgroundSuccessor(argv: readonly string[], entry?: string): { entry: string; args: string[] } | undefined {
  const script = entry || (argv[2] === "__background" ? argv[1] : undefined);
  if (!script) return undefined;
  return { entry: script, args: argv[2] === "__background" ? ["__background"] : argv.slice(2) };
}

const saveRestart = (writer: RecordWriter, value: string) => {
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background',?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(MEMORY_RESTART_KEY, value);
};

/** The idle clock and code-map work live in this process. Status commands only see the record. */
function saveActivity(writer: RecordWriter, at: number, busy: "graph" | null): void {
  const value = JSON.stringify({ at: new Date(at).toISOString(), ...(busy ? { busy } : {}) });
  if (writer.setting("background", ACTIVITY_KEY) === value) return;
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background',?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(ACTIVITY_KEY, value);
}

// ── Running it ──

export interface RunOptions extends LocationOptions {
  settings?: Partial<BackgroundSettings>;
  /** Test seam for the memory reading, in bytes. */
  memory?: () => number;
  clock?: () => number;
  /** Script the process was started from. The detached worker sets it so a memory stop can hand off. */
  entry?: string;
  /** Test seam. Replaces the real spawn. Return a pid when the successor starts. */
  startSuccessor?: (entry: string, args: readonly string[]) => number | undefined;
}
export type ExitReason = "lease-held" | "handover" | "idle" | "memory" | "lease-lost" | "disabled" | "home-missing" | "error";

/** The background process's main loop. Resolves with why it stopped. */
export async function runBackground(options: RunOptions = {}): Promise<ExitReason> {
  if (!backgroundAllowed()) return "disabled";
  const home = options.home ?? process.env.MEX_RECORD_HOME;
  const locationOptions = { ...options, ...(home ? { home } : {}) };
  if (!backgroundRecordAvailable(locationOptions)) return "disabled";
  const writer = openRecord({ ...locationOptions, existingOnly: true });
  const homeExists = () => existsSync(writer.location.home);
  const settings = { ...backgroundSettings(writer), ...options.settings };
  const clock = options.clock ?? Date.now;
  const memory = options.memory ?? (() => process.memoryUsage().rss);
  const self = ownerId("background");
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let heartbeat: NodeJS.Timeout | undefined;
  let shutdownPoll: NodeJS.Timeout | undefined;
  let held = false;
  let graph: BackgroundGraph | undefined;
  let hookWatch: HookSettingsWatch | undefined;
  let backupChild: ChildProcess | undefined;
  let backupDay: string | undefined;
  let startedAt = clock();
  let progressAtStart = "";
  let marked = false;
  let clearedHold = false;
  let hubTimer: NodeJS.Timeout | undefined;
  let stopping = false;
  const hub = new BackgroundHubHost({ home, cache: options.cache, log });
  const stamp = () => new Date(clock()).toISOString();
  const shutdown = new AbortController();
  const checkUninstall = () => {
    if (backgroundUninstalled(writer)) shutdown.abort();
  };

  /** true: acquired; false: an older version is handing over, keep trying; "duplicate": a same-version process already runs. */
  const tryAcquire = (): boolean | "duplicate" | "disabled" => {
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      if (!mayStartHelper(writer)) { writer.db.exec("COMMIT"); return "disabled"; }
      const row = lease(writer);
      // A stale heartbeat is not a free lease while that same version is still alive.
      if (row.owner !== self && helperStillRunning(row, writer.location.home, clock())) { writer.db.exec("COMMIT"); return "duplicate"; }
      const handingOver = row.request === "exit" && !!row.pid && processAlive(row.pid);
      if ((leaseLive(row, settings, clock()) || handingOver) && row.owner !== self) {
        writer.db.exec("COMMIT");
        return row.version === VERSION && row.request !== "exit" ? "duplicate" : false;
      }
      writer.db.prepare("UPDATE background SET owner=?,pid=?,version=?,started_at=?,heartbeat_at=?,request=NULL,spawned_at=NULL WHERE id=1")
        .run(self, process.pid, VERSION, stamp(), stamp());
      writer.db.exec("COMMIT");
      return true;
    } catch (error) { try { writer.db.exec("ROLLBACK"); } catch { /* closed */ } throw error; }
  };
  const beat = (): boolean => {
    const changed = writer.db.prepare("UPDATE background SET heartbeat_at=? WHERE id=1 AND owner=?").run(stamp(), self).changes;
    return Number(changed) === 1;
  };
  const release = () => {
    if (heartbeat) clearInterval(heartbeat);
    if (shutdownPoll) clearInterval(shutdownPoll);
    if (held && homeExists()) {
      try { writer.db.prepare("UPDATE background SET owner=NULL,pid=NULL,heartbeat_at=NULL,request=NULL WHERE id=1 AND owner=?").run(self); } catch { /* lease expires */ }
      held = false;
    }
  };
  /** Decide before the lease is dropped. The spawn itself runs after release, so the next process can take it. */
  const prepareMemoryHandoff = (): (() => void) | undefined => {
    const successor = backgroundSuccessor(process.argv, options.entry);
    // No script means this is not the detached worker. In-process callers must not spawn one.
    if (!successor) return undefined;
    try { releaseJobs(writer, self); } catch { /* a dead owner is recovered by the next process */ }
    if (!backgroundWorkWaiting(writer)) return undefined;
    const now = clock();
    const decision = nextMemoryRestart(decodeMemoryRestart(writer.setting("background", MEMORY_RESTART_KEY), now), {
      now, startedAt, progressed: marked && jobProgressMark(writer) !== progressAtStart, pending: true,
    });
    saveRestart(writer, encodeMemoryRestart(decision.state));
    const clearReason = writer.db.prepare("UPDATE jobs SET reason=NULL WHERE reason=?");
    if (decision.held) {
      writer.db.prepare("UPDATE jobs SET reason=? WHERE state='queued' AND (reason IS NULL OR reason=?)").run(MEMORY_HOLD_REASON, MEMORY_HOLD_REASON);
      log("memory restarts paused");
      return undefined;
    }
    if (!decision.spawn) return undefined;
    clearReason.run(MEMORY_HOLD_REASON);
    return () => {
      log("handoff after memory");
      if (options.startSuccessor) {
        const pid = options.startSuccessor(successor.entry, successor.args);
        if (pid) writer.db.prepare("UPDATE background SET spawned_at=? WHERE id=1").run(stamp());
        return;
      }
      launchBackground(writer, { entry: successor.entry, args: successor.args, env: process.env, home: writer.location.home }, settings);
    };
  };
  const stop = async (reason: ExitReason): Promise<ExitReason> => {
    stopping = true;
    log(`stopping: ${reason}`);
    backupChild?.kill();
    try { graph?.stop(); } catch { /* closing */ }
    if (hubTimer) clearInterval(hubTimer);
    try { await hub.stop(reason === "handover" ? "updated" : undefined); } catch { /* the thread ends with the process */ }
    try { if (held && homeExists()) clearBoundForPid(writer, process.pid, "background"); } catch { /* readers check the pid and the handshake */ }
    hookWatch?.close();
    let handoff: (() => void) | undefined;
    if (reason === "memory") try { handoff = prepareMemoryHandoff(); } catch { /* work stays queued for the next command */ }
    release();
    try { handoff?.(); } catch { /* the lease is free; the next command can start the process */ }
    let uninstalled = false;
    try { uninstalled = homeExists() && backgroundUninstalled(writer); } catch { /* closing */ }
    const { home: recordHome, directory } = writer.location;
    try { writer.close(); } catch { /* closing */ }
    // An uninstall with "delete all data" from a page this process served: delete it now the record is closed.
    if (uninstalled) {
      try { if ((await import("../install/purge-home.js")).purgeIfAsked({ home: recordHome, directory })) return "home-missing"; }
      catch (error) { log(`purge: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); }
    }
    return reason;
  };

  try {
    if (!mayStartHelper(writer)) return stop("disabled");
    const deadline = clock() + settings.takeoverMs;
    for (let acquired = tryAcquire(); acquired !== true; acquired = tryAcquire()) {
      if (acquired === "disabled") return stop("disabled");
      if (acquired === "duplicate" || clock() >= deadline) return stop("lease-held");
      await sleep(Math.min(250, settings.pollMs));
    }
    held = true;
    startedAt = clock();
    progressAtStart = jobProgressMark(writer);
    marked = true;
    log(`started pid ${process.pid}, version ${VERSION}`);
    heartbeat = setInterval(() => { try { if (!homeExists() || !beat()) held = false; } catch { /* next beat */ } }, settings.heartbeatMs);
    heartbeat.unref();
    shutdownPoll = setInterval(() => { try { checkUninstall(); } catch { /* retry on the next poll */ } }, 100);
    shutdownPoll.unref();
    // The Hub is checked on its own timer, so `mex hub` gets an answer between the awaits of a long batch.
    const hubUntil = writer.db.prepare("SELECT hub_until FROM background WHERE id=1");
    let ticking = false;
    const tickHub = () => {
      if (ticking || !held || !homeExists()) return;
      ticking = true;
      void Promise.resolve().then(() => {
        if (!stopping) return hub.tick(hubUntil.get()?.hub_until as string | null, clock(), settings.idleMs);
      })
        .catch(() => { /* next tick */ }).finally(() => { ticking = false; });
    };
    tickHub();
    hubTimer = setInterval(tickHub, Math.min(100, settings.pollMs));
    hubTimer.unref();
    const recovered = recoverInterruptedJobs(writer, self, processAlive, true);
    checkpointLearningRows(writer.db, true);
    if (recovered) log(`recovered ${recovered} interrupted job${recovered === 1 ? "" : "s"}`);
    let hubWasOpen = false;
    let lastWork = clock();
    // One admit on start, so a setting that changed is tried even during a backoff.
    let admitBlocked = true;
    const remember = (busy: "graph" | null) => {
      try { saveActivity(writer, lastWork, busy); } catch { /* status falls back to when the process started */ }
    };
    remember(null);
    let lastTelemetry = -Infinity;
    let lastFreshness = -Infinity;
    for (;;) {
      if (!homeExists()) return stop("home-missing");
      if (shutdown.signal.aborted || !backgroundAllowed(writer)) return stop("disabled");
      if (!held || !beat()) return stop("lease-lost");
      const row = lease(writer);
      if (row.request === "exit") return stop("handover");
      if (memory() > settings.memoryMb * 1024 * 1024) return stop("memory");
      if (!backgroundEnabled(writer)) {
        graph?.stop();
        graph = undefined;
        hookWatch?.close();
        hookWatch = undefined;
        hubWasOpen = false;
        backupChild?.kill();
        const only = manualJobs(writer);
        if (only.size) {
          requeueReadyJobs(writer, undefined, { admitBlocked, only });
          admitBlocked = false;
          if (await runOneBatch(writer, self, { only, signal: shutdown.signal }) === "ran") {
            lastWork = clock();
            remember(null);
            continue;
          }
        }
        if (hubWanted(lease(writer), clock())) lastWork = clock();
        else if (!helperWork(writer, clock(), settings.idleMs, only).occupied && clock() - lastWork >= settings.idleMs) return stop("idle");
        remember(null);
        await sleep(settings.pollMs);
        continue;
      }
      graph ??= new BackgroundGraph(writer, queueJob, log, shutdown.signal);
      hookWatch ??= new HookSettingsWatch(writer, locationOptions, clock);
      const hubOpenForGuard = hubWanted(row, clock());
      try { await hookWatch.check(hubOpenForGuard && !hubWasOpen); } catch { /* guard checks never stop background jobs */ }
      hubWasOpen = hubOpenForGuard;
      const now = new Date(clock());
      const day = backupDate(now);
      if (day !== backupDay && !backupChild) {
        backupDay = day;
        const entry = fileURLToPath(new URL("./record-backup-worker.js", import.meta.url));
        if (recordBackupDue(writer.location.directory, now) && existsSync(entry)) {
          // Keep SQLite and integrity verification off the helper's jobs and heartbeat loop.
          try {
            const child = spawn(process.execPath, [entry, writer.location.home, day], {
              stdio: ["ignore", "inherit", "inherit"], windowsHide: true,
            });
            backupChild = child;
            const timeout = setTimeout(() => { log(`record backup ${day}: timeout`); child.kill(); }, RECORD_BACKUP_TIMEOUT_MS);
            timeout.unref();
            child.once("error", () => log(`record backup ${day}: worker unavailable`));
            child.once("close", () => { clearTimeout(timeout); backupChild = undefined; });
          } catch { log(`record backup ${day}: worker unavailable`); }
        }
      }
      // One pass under the cap means this process is doing the work. Drop the pause line.
      // The restart count stays, so a stop in the next few seconds still refuses to chain.
      if (!clearedHold) {
        clearedHold = true;
        const state = decodeMemoryRestart(writer.setting("background", MEMORY_RESTART_KEY), clock());
        if (state.hold) saveRestart(writer, encodeMemoryRestart({ ...state, hold: false }));
        writer.db.prepare("UPDATE jobs SET reason=NULL WHERE reason=?").run(MEMORY_HOLD_REASON);
      }
      // A rule file agents load already says something the code no longer holds: rewrite it first,
      // before usage reports, graph work and model batches, so the next session reads the new file.
      let staleRules = 0;
      try { staleRules = queuePendingNative(writer); } catch { /* the pass below retries */ }
      if (staleRules > 0 && await runOneBatch(writer, self, { signal: shutdown.signal }) === "ran" && !batchParked(writer)) {
        lastWork = clock();
        remember(null);
      }
      if (clock() - lastTelemetry >= 60_000) {
        lastTelemetry = clock();
        try { await sendUsageReports(writer, clock()); } catch { /* Usage reporting never stops product jobs. */ }
      }
      const admit = admitBlocked;
      admitBlocked = false;
      requeueReadyJobs(writer, undefined, { admitBlocked: admit });
      // Files the hook saw edited land in the graph warm, then get re-parsed.
      try { await graph.collect(); } catch { /* the next pass reads them */ }
      queuePendingRefreshes(writer);
      try { await graph.run(clock()); } catch (error) { log(`graph: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); }
      if (shutdown.signal.aborted || !backgroundAllowed(writer)) return stop("disabled");
      if (!backgroundEnabled(writer)) continue;
      // Hooks request work with bounded files; only Node owns model jobs.
      try { queueStopChecks(writer, queueJob, clock()); } catch { /* a later pass retries */ }
      try { queuePendingJudgements(writer, queueJob, clock()); } catch { /* a later pass retries */ }
      try { queuePendingFilters(writer, queueJob); } catch { /* a later pass retries */ }
      // MEX's rule files carry a note the code changed: rebuild them between sessions.
      try { queuePendingNative(writer); } catch { /* a later pass retries */ }
      // A session started: re-read package files, rule files and agent memory for additions.
      try { queuePendingSetupRefresh(writer); } catch { /* a later start asks again */ }
      // Code facts follow new commits: re-read a project's history once its HEAD has moved.
      if (clock() - lastFreshness >= 60_000) {
        lastFreshness = clock();
        checkpointLearningRows(writer.db, true);
        try { queueStaleCodeFacts(writer, queueJob, clock()); } catch { /* a missed pass waits for the next one */ }
        // Commands that failed and then passed in a session become recipes.
        try { queuePendingFailPass(writer, queueJob); } catch { /* a missed pass waits for the next one */ }
        // An index built before a commit made outside a session is refreshed, so folder counts settle again.
        try { queueBehindHead(writer); } catch { /* a missed pass waits for the next one */ }
        // Decisions that cite a commit come into force when it lands; a decision-like commit is offered at the next start.
        try { (await import("../knowledge/decisions.js")).decisionPass(writer); } catch { /* a missed pass waits for the next one */ }
        try { await settlePendingLedger(writer, clock()); } catch { /* retry unacknowledged settlements */ }
        try { await reviewManagedCompaction(writer); } catch { /* leave changed settings for explicit review */ }
        try { publishCompactOffers(writer); } catch { /* a later pass retries */ }
        try { queueDueWeekly(writer, queueJob, clock()); } catch { /* a missed pass waits for the next one */ }
      }
      // Session starts that found their working set missing or behind.
      queueWorkingSetRequests(writer);
      if (shutdown.signal.aborted || !backgroundAllowed(writer)) return stop("disabled");
      if (!backgroundEnabled(writer)) continue;
      const outcome = await runOneBatch(writer, self, { signal: shutdown.signal });
      const work = helperWork(writer, clock(), settings.idleMs);
      // Parking a job on a person or a setting is not work this process can finish.
      const parked = outcome === "ran" && !work.occupied && batchParked(writer);
      if (outcome === "ran" && !parked) { lastWork = clock(); remember(null); continue; }
      const hubOpen = row.hub_until !== null && Date.parse(row.hub_until) > clock();
      if (!work.occupied && !hubOpen && !graph.busy) {
        // A blocked job stays queued for the next start, so the marker stays too.
        if (!hasPendingWork({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never })) clearPending(writer);
        remember(null);
        if (clock() - lastWork >= settings.idleMs) return stop("idle");
      } else if (hubOpen || graph.busy) {
        lastWork = clock();
        remember(graph.busy ? "graph" : null);
      } else remember(null);
      await graph.sleep(settings.pollMs);
    }
  } catch (error) {
    log(`error: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    return stop(homeExists() ? "error" : "home-missing");
  }
}

/** An open Hub tab keeps the process alive until `untilMs`. The Hub itself uses `keepHubOpen`, which never shortens it. */
export function noteHubActivity(writer: RecordWriter, untilMs: number): void {
  writer.db.prepare("UPDATE background SET hub_until=? WHERE id=1").run(new Date(untilMs).toISOString());
}

/**
 * Without the background process: run pending batches in this process until nothing can
 * run or the time budget is spent. Used by `mex jobs run` and when the process can't start.
 */
export async function runPendingInForeground(writer: RecordWriter, budgetMs = 60_000, onBatch?: () => void): Promise<number> {
  const self = ownerId("foreground");
  recoverInterruptedJobs(writer, self);
  queueDueWeekly(writer, queueJob);
  const end = Date.now() + budgetMs;
  let batches = 0;
  let admitBlocked = true;
  while (Date.now() < end) {
    // The same durable requests work when the detached process cannot start.
    queueStopChecks(writer, queueJob);
    queuePendingJudgements(writer, queueJob);
    queuePendingFilters(writer, queueJob);
    queuePendingNative(writer);
    queuePendingSetupRefresh(writer);
    try { queuePendingFailPass(writer, queueJob); } catch { /* the background retries */ }
    const admit = admitBlocked;
    admitBlocked = false;
    requeueReadyJobs(writer, undefined, { admitBlocked: admit });
    if (await runOneBatch(writer, self) === "idle") break;
    batches++;
    onBatch?.();
  }
  return batches;
}

/** The marker check the CLI runs after a command: no database open unless the marker exists. */
export function restartIfPending(options: EnsureOptions = {}): EnsureResult | undefined {
  if (insideBackground()) return undefined;
  try {
    const marker = pendingMarker(options);
    if (!existsSync(marker) && !weeklyWakeDue(dirname(marker))) return undefined;
  } catch { return undefined; }
  return ensureBackground(options);
}
