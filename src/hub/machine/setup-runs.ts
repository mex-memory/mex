import { MachineSetupRunActionSchema, MachineSetupRunsSchema, MachineSetupStartRequestSchema, MachineSetupStartSchema,
  type MachineSetupRun, type MachineSetupStart } from "@mex/hub-contracts/machine";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { skippedFolderFromError } from "../../file-index/discover.js";
import type { IndexJobParams } from "../../file-index/job.js";
import { ensureBackground, markPending } from "../../record/background.js";
import { openRecordReadOnly, WRITER_TIMEOUT_MS, type RecordReader, type RecordWriter } from "../../record/index.js";
import { enqueueJobIn, inJobTransaction, requestJob, type JobRow } from "../../record/jobs.js";
import { recordLocation, type LocationOptions, type RecordLocation } from "../../record/location.js";
import { absolutePath } from "../../record/project.js";
import { recordBusy, waitForRecordWriter } from "../../record/writer-wait.js";
import { displayPath } from "../../repo-start/place.js";
import { readFactFile, type SetupRun } from "../../repo-start/facts.js";
import { setupDiskFull } from "../../repo-start/setup-errors.js";
import {
  BUSY_FAILED, BUSY_RETRYING, DISK_FULL, REPO_SETUP, SETTING_UP, SETUP_LIMIT, jobActive, setupCheckpoint, setupForPath,
  setupParams, setupStillGoing, type SetupJobParams,
} from "../../repo-start/setup-job-state.js";
import { setupPlace } from "../../repo-start/setup-path.js";
import { HubRequestError } from "./security.js";
import { safeSetupLine, setupRevision } from "./setup-snapshot.js";

type Read = Pick<RecordReader, "all" | "get">;
type RunStep = MachineSetupRun["steps"][number];
type Selection = MachineSetupStart["repos"][number];
const REQUESTS = "repo-setup-request";
const OFF_EVERYWHERE = "mex is off everywhere. Run `mex on --all` in a terminal, then try again.";
const OFF_BY_ENV = "MEX_OFF=1 is turning mex off. Remove it, open mex again, then try again.";
const JOBS = "SELECT * FROM jobs WHERE kind='repo-setup' AND state!='cancelled'";
const norm = (value: number) => value.toLocaleString("en-US");

function jobs(read: Read, parent: JobRow): JobRow[] {
  const ids = (setupCheckpoint(parent).jobs ?? []).map(job => job.id);
  return read.all<JobRow>("SELECT * FROM jobs WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
}

function stepState(row: JobRow | undefined, missing: RunStep["state"] = "pending"): RunStep["state"] {
  if (!row) return missing;
  switch (row.state) {
    case "done": return "done";
    case "failed": return "failed";
    case "done with gaps": return "gaps";
    case "running": return "running";
    case "cancelled": return "skipped";
    default: return "pending";
  }
}

function safeFailure(row: JobRow): string {
  if (row.reason === DISK_FULL || row.reason === BUSY_RETRYING || row.reason === BUSY_FAILED) return row.reason;
  if (row.state === "paused") return "Setup is paused. Try again to continue.";
  if (row.kind === REPO_SETUP) return row.reason && safeSetupLine(row.reason) || "mex couldn't finish setup. Try again.";
  if (row.kind === "file-index" && skippedFolderFromError(row.reason ?? "")) {
    const message = safeSetupLine(row.reason!);
    if (message) return message;
  }
  switch (row.kind) {
    case "file-index": return "mex couldn't read the repo’s files. Check that you can open the folder, then try again.";
    case "code-facts": return "mex couldn't read the repo’s Git history. Check that Git can open the repo, then try again.";
    default: return "mex couldn't finish the code map. Try again.";
  }
}

function ahead(read: Read, row: JobRow): number {
  const result = read.get<{ count: number }>(`SELECT count(*) AS count FROM jobs
    WHERE kind=? AND (state='running' OR state='queued' AND (
      updated_at<? OR updated_at=? AND (created_at<? OR created_at=? AND rowid<(SELECT rowid FROM jobs WHERE id=?))
    ))`, REPO_SETUP, row.updated_at, row.updated_at, row.created_at, row.created_at, row.id);
  return result?.count ?? 0;
}

function repoFileProgress(text?: string | null) {
  const match = /^(\d[\d,]*) of (\d[\d,]*) files$/u.exec(text ?? "");
  if (match) return { done: Number(match[1]!.replaceAll(",", "")), total: Number(match[2]!.replaceAll(",", "")) };
}

function gapDetails(read: Read, row: JobRow | undefined, fallback: string) {
  if (row?.state !== "done with gaps") return {};
  const result = read.get<{ summary: string }>("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1", row.id);
  return { details: [result?.summary && safeSetupLine(result.summary) || fallback] };
}

function projectRun(read: Read, row: JobRow) {
  const params = setupParams(row);
  const checkpoint = setupCheckpoint(row);
  const children = jobs(read, row);
  const index = children.find(job => job.kind === "file-index");
  const facts = children.find(job => job.kind === "code-facts");
  const graph = children.find(job => job.kind === "graph-build");
  const problem = (row.state === "failed" || row.state === "paused" || row.reason && row.state === "waiting" && [DISK_FULL, BUSY_RETRYING].includes(row.reason))
    ? row : children.find(child => child.state === "failed" || child.state === "waiting" && child.reason === DISK_FULL);
  const folder = problem?.kind === "file-index" ? skippedFolderFromError(problem.reason ?? "") : undefined;
  const visibleFolder = folder && safeSetupLine(folder);
  const omitted = index ? (JSON.parse(index.params) as IndexJobParams).setup?.skip ?? [] : [];
  const skipped = omitted.length;
  const canSkip = visibleFolder && visibleFolder === folder && skipped < 32;
  const skippedDetails = omitted.slice(0, 7).flatMap(path => {
    const visible = safeSetupLine(path);
    return visible && visible === path ? ["Skipped " + visible + "."] : [];
  });
  if (skipped > skippedDetails.length) skippedDetails.push(`Skipped ${norm(skipped - skippedDetails.length)} more.`);
  const localState = stepState(row);
  const progress = repoFileProgress(index?.progress);
  const mapProgress = repoFileProgress(graph?.progress);
  const hookNames = checkpoint.hooks?.names;
  const ruleFiles = (checkpoint.ruleFiles ?? []).filter(path => safeSetupLine(path) === path);
  const moreRules = (checkpoint.found?.rule_files ?? 0) - ruleFiles.length;
  if (ruleFiles.length && moreRules > 0) ruleFiles.push(`${norm(moreRules)} more`);
  const readFiles = index?.state === "done" || index?.state === "done with gaps";
  const readFacts = facts?.state === "done" || facts?.state === "done with gaps";
  const steps: RunStep[] = [
    { kind: "agents", state: checkpoint.hooks ? checkpoint.hooks.off || checkpoint.hooks.slow ? "gaps" : checkpoint.hooks.names?.length ? "done" : "skipped"
      : checkpoint.next === "hooks" ? localState : checkpoint.next === "children" ? "skipped" : "pending",
      text: checkpoint.hooks?.off ? "mex couldn't connect your agents" : checkpoint.hooks?.slow ? "The agent connection is still starting"
        : hookNames?.length ? `Set up hooks for ${hookNames.join(" and ")}`
        : checkpoint.hooks?.absent ? "No supported agents found" : checkpoint.hooks || params.source === "terminal" && checkpoint.next === "children" ? "Agent connection wasn’t verified for this run" : "Checking your agents" },
    { kind: "files", state: skipped && index?.state === "done" ? "gaps" : stepState(index),
      text: readFiles ? `Read ${norm(index.results)} files` : "Reading repo files",
      ...(skipped && readFiles ? { details: skippedDetails } : gapDetails(read, index, "Some files couldn’t be read.")),
      ...(progress ? { progress } : {}) },
    { kind: "rules", state: checkpoint.next === "children" || row.state === "done" && checkpoint.found ? checkpoint.gaps ? "gaps" : "done"
      : ["read", "finish"].includes(checkpoint.next) ? localState : "pending",
      text: checkpoint.found
        ? `Found ${norm(checkpoint.found.recipes)} ${checkpoint.found.recipes === 1 ? "command" : "commands"} and ${norm(checkpoint.found.rule_files)} rule ${checkpoint.found.rule_files === 1 ? "file" : "files"}${checkpoint.gaps ? ". " + (safeSetupLine(checkpoint.gaps) ?? "Some findings are missing.") : ""}`
        : "Reading commands and rule files",
      ...(ruleFiles.length ? { details: ruleFiles } : {}) },
    { kind: "facts", state: stepState(facts, !params.git || index && !facts ? "skipped" : "pending"),
      text: !facts && !params.git ? "Git history skipped. Needs a Git repo."
        : !facts && index ? "Git history wasn’t read for this setup."
        : readFacts ? `Learned ${norm(facts.results)} code facts` : "Reading Git history for code facts",
      ...(readFacts ? { count: facts.results } : {}), ...gapDetails(read, facts, "Some code facts couldn’t be read.") },
    { kind: "codeMap", state: stepState(graph, index && !graph ? "skipped" : "pending"),
      text: graph && ["done", "done with gaps"].includes(graph.state) ? "Drew the code map"
        : !graph && index ? "The code map wasn’t built for this setup." : "Drawing the code map, so agents know what calls what",
      ...gapDetails(read, graph, "Some files couldn’t be added to the code map."),
      ...(mapProgress ? { progress: mapProgress } : {}) },
  ];
  const activeChildren = children.some(jobActive);
  const hasStarted = row.batch > 0 || row.checkpoint !== null;
  const state: MachineSetupRun["state"] = problem?.state === "failed" ? (folder ? "needsYou" : "failed")
    : problem?.state === "waiting" || row.state === "paused" ? "waiting"
    : row.state === "queued" && !hasStarted ? "queued"
    : activeChildren || jobActive(row) ? "running"
    : row.state === "done with gaps" || skipped || children.some(child => child.state !== "done") ? "doneWithGaps" : "done";
  const run: MachineSetupRun = {
    runId: row.id, groupId: params.group ?? null, path: params.path, displayPath: displayPath(params.path), name: basename(params.path), git: params.git,
    repoId: checkpoint.repoId ?? null, state, steps,
    ...(checkpoint.found ? { findings: { commands: checkpoint.found.recipes, ruleFiles: checkpoint.found.rule_files } } : {}),
    ...(state === "queued" ? { ahead: ahead(read, row) } : {}),
    ...(problem ? { problem: { message: safeFailure(problem), ...(visibleFolder ? { folder: visibleFolder } : {}),
      actions: problem.reason === BUSY_RETRYING ? [] : canSkip ? ["retry", "skipFolder"] : ["retry"] } } : {}),
    ...(checkpoint.changed ? { note: "The repo changed during setup. mex read the changed files again." } : {}),
    revision: setupRevision([row.id, row.state, row.batch, row.reason, row.failures, row.params, row.checkpoint,
      children.map(child => [child.id, child.state, child.batch, child.reason, child.failures, child.params, child.updated_at])]),
    startedAt: row.created_at, updatedAt: [row.updated_at, ...children.map(child => child.updated_at)].sort().at(-1)!,
  };
  return { run, problem, index };
}

function readWriter(writer: RecordWriter): Read {
  return {
    all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never,
    get: (sql, ...args) => writer.db.prepare(sql).get(...args) as never,
  };
}

type EarlierCheckout = { path: string; repoId: string; git: number; createdAt: string };

function terminalRunsBeforeSetupJobs(read: Read, location: RecordLocation, path?: string): JobRow[] {
  // A helper upgrading from the old terminal setup may inherit its queued
  // project jobs before there has ever been a repo-setup row for the checkout.
  const rows = read.all<EarlierCheckout>(`SELECT checkouts.path, projects.id AS repoId, projects.kind='git' AS git,
      min(jobs.created_at) AS createdAt
    FROM jobs JOIN checkouts ON checkouts.project_id=jobs.project_id AND checkouts.path=json_extract(jobs.params,'$.checkout')
      JOIN projects ON projects.id=jobs.project_id JOIN settings ON scope='manual-job' AND key=jobs.id
    WHERE jobs.kind IN ('file-index','code-facts','graph-build') AND jobs.state IN ('queued','running','waiting','paused')
      AND (? IS NULL OR checkouts.path=?) AND NOT EXISTS (
        SELECT 1 FROM jobs AS setup WHERE setup.kind=? AND setup.state!='cancelled'
          AND json_extract(setup.params,'$.path')=checkouts.path)
    GROUP BY checkouts.path,projects.id ORDER BY createdAt DESC, checkouts.path LIMIT ?`, path ?? null, path ?? null, REPO_SETUP, SETUP_LIMIT);
  return rows.flatMap(checkout => {
    const facts = readFactFile<SetupRun>(location, checkout.repoId, "setup.json");
    if (!facts || facts.checkout && facts.checkout !== checkout.path) return [];
    const siblings = read.all<JobRow>(`SELECT * FROM jobs WHERE project_id=? AND json_extract(params,'$.checkout')=?
      AND kind IN ('file-index','code-facts','graph-build') AND state NOT IN ('failed','cancelled')
      ORDER BY created_at DESC, rowid DESC LIMIT 12`, checkout.repoId, checkout.path);
    const anchor = siblings.find(jobActive);
    if (!anchor) return [];
    const params: SetupJobParams = { path: checkout.path, source: "terminal", git: Boolean(checkout.git), caller: facts.caller, install: false };
    const childIds = (["file-index", "code-facts", "graph-build"] as const).flatMap(kind => {
      const child = siblings.find(job => job.kind === kind && jobActive(job)) ?? siblings.find(job => job.kind === kind);
      return child ? [{ kind, id: child.id }] : [];
    });
    return [{
      ...anchor, id: "terminal-" + setupRevision([checkout.repoId, checkout.path]), kind: REPO_SETUP, state: "done",
      reason: null, created_at: facts.last_run, params: JSON.stringify(params),
      checkpoint: JSON.stringify({ next: "children", repoId: checkout.repoId, found: facts.found, jobs: childIds }),
    }];
  });
}

function recentOnly(run: MachineSetupRun): boolean {
  return run.state === "done" || run.state === "doneWithGaps" || run.state === "failed";
}

export function readSetupRuns(location: LocationOptions) {
  const reader = openRecordReadOnly(location);
  try {
    // All in-progress rows are admitted before recent history. Terminal rows
    // stay visible while one of the jobs they left behind is still active.
    const rows = reader?.all<JobRow>(`WITH candidates AS (
        SELECT jobs.*, rowid AS sequence, (
          state IN ('queued','running','waiting','paused')
          OR EXISTS (SELECT 1 FROM json_each(jobs.checkpoint,'$.jobs') AS child JOIN jobs AS dependency
            ON dependency.id=json_extract(child.value,'$.id') WHERE dependency.state IN ('queued','running','waiting','paused'))
        ) AS in_progress FROM jobs WHERE kind=? AND state!='cancelled'
      ) SELECT * FROM candidates
      ORDER BY in_progress DESC, created_at DESC, sequence DESC LIMIT ?`, REPO_SETUP, SETUP_LIMIT) ?? [];
    const runs = reader ? [...terminalRunsBeforeSetupJobs(reader, recordLocation({ ...location, create: false })), ...rows]
      .map(row => projectRun(reader, row).run)
      .sort((a, b) => Number(recentOnly(a)) - Number(recentOnly(b)) || b.startedAt.localeCompare(a.startedAt))
      .slice(0, SETUP_LIMIT).sort((a, b) => b.startedAt.localeCompare(a.startedAt)) : [];
    return MachineSetupRunsSchema.parse({ runs });
  } finally { reader?.close(); }
}

export function startSetupRuns(writer: RecordWriter, body: unknown, env: NodeJS.ProcessEnv): MachineSetupStart {
  const parsed = MachineSetupStartRequestSchema.safeParse(body);
  if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid setup request", "Choose up to 32 repo folders.");
  const { requestId, repos } = parsed.data;
  const replay = () => writer.setting(REQUESTS, requestId);
  const cached = replay();
  if (cached) return MachineSetupStartSchema.parse(JSON.parse(cached));
  // Nothing runs while MEX is off everywhere, so a queued setup would wait without saying why.
  const off = env.MEX_OFF === "1" ? OFF_BY_ENV : writer.setting("global", "enabled") === "false" ? OFF_EVERYWHERE : undefined;
  if (off) return { repos: repos.map(({ path }) => ({ path, outcome: "refused", reason: off })) };
  const places = repos.map(({ path, withoutGit }) => setupPlace(path, withoutGit === true));
  const result = inJobTransaction(writer.db, () => {
    const existing = replay();
    if (existing) return MachineSetupStartSchema.parse(JSON.parse(existing));
    let active = Number(writer.db.prepare(`SELECT count(*) AS n FROM jobs WHERE kind=? AND state IN ('queued','running','waiting','paused')`).get(REPO_SETUP)?.n ?? 0);
    const start = { repos: repos.map(({ path, rerunFor }, i): Selection => {
      const place = places[i]!;
      if (typeof place === "string") return { path, outcome: "refused", reason: place };
      const checkout = writer.db.prepare("SELECT project_id FROM checkouts WHERE path=?").get(place.root);
      const repoId = checkout && String(checkout.project_id);
      // A new symlink or a missing nested repo must not redirect a repeat to a
      // different checkout. Keep Windows drive and folder case equivalent.
      if (rerunFor && (repoId !== rerunFor || place.root !== absolutePath(path))) {
        return { path, outcome: "refused", reason: "The repo folder changed. Reopen setup to check its location." };
      }
      const previous = setupForPath(writer, place.root);
      if (!previous) {
        const [earlier] = terminalRunsBeforeSetupJobs(readWriter(writer), writer.location, place.root);
        if (earlier) return { path, outcome: "alreadySettingUp", reason: SETTING_UP,
          runId: earlier.id, repoId: setupCheckpoint(earlier).repoId };
      }
      if (previous && setupStillGoing(writer, previous)) {
        const reason = setupParams(previous).source === "terminal" ? SETTING_UP : "Already in the queue";
        return { path, outcome: "alreadySettingUp", reason, runId: previous.id, repoId: setupCheckpoint(previous).repoId };
      }
      const recorded = repoId && !rerunFor && readFactFile<SetupRun>(writer.location, repoId, "setup.json");
      if (!rerunFor && repoId && (recorded && (recorded.checkout === undefined || recorded.checkout === place.root)
        || previous && (previous.state === "done" || previous.state === "done with gaps"))) {
        return { path, outcome: "alreadySetUp", reason: "Already set up", repoId };
      }
      if (previous?.state === "failed") {
        return { path, outcome: "alreadySettingUp", reason: "Setup needs your attention. Open it to try again.",
          runId: previous.id, repoId: setupCheckpoint(previous).repoId };
      }
      if (active >= SETUP_LIMIT) return { path, outcome: "refused", reason: "The setup queue is full. Try again when a repo finishes." };
      const params: SetupJobParams = {
        path: place.root, git: place.kind === "git", caller: "person", source: "browser", install: env.MEX_INSTALL_AUTO !== "0", group: requestId,
      };
      const { job } = enqueueJobIn(writer, { kind: REPO_SETUP, manual: true, params });
      active++;
      return { path, outcome: "queued", runId: job.id };
    }) };
    const result = MachineSetupStartSchema.parse(start);
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(REQUESTS, requestId, JSON.stringify(result));
    return result;
  });
  if (result.repos.some(repo => repo.outcome === "queued")) markPending(writer);
  return result;
}

export function changeSetupRun(writer: RecordWriter, runId: string, body: unknown): MachineSetupRun {
  const parsed = MachineSetupRunActionSchema.safeParse(body);
  if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid setup action", "Open the current setup card first.");
  const read = readWriter(writer);
  const find = () => read.get<JobRow>(`${JOBS} AND id=?`, runId);
  const parent = find();
  if (!parent) throw new HubRequestError(404, "INVALID_REQUEST", "Setup run not found", "Open the current setup list.");
  const current = projectRun(read, parent);
  const conflict = () => new HubRequestError(409, "REVISION_CONFLICT", "This setup changed", "Open the current setup card and try again.");
  const { action, expectedRevision } = parsed.data;
  const problem = current.problem;
  if (current.run.revision !== expectedRevision || !problem || !current.run.problem?.actions.includes(action)) throw conflict();
  let updatedParams;
  if (action === "skipFolder") {
    const params = JSON.parse(problem.params) as IndexJobParams;
    if (!params.setup || !current.run.problem.folder || params.setup.skip.length >= 32) throw conflict();
    updatedParams = JSON.stringify({ ...params, setup: { ...params.setup, skip: [...params.setup.skip, current.run.problem.folder] } });
  }
  requestJob(writer, problem.id, "resume", () => {
    const latest = find();
    if (!latest || projectRun(read, latest).run.revision !== expectedRevision) throw conflict();
    if (action === "skipFolder") {
      const params = setupParams(latest);
      const next = { ...params, skip: [...(params.skip ?? []), current.run.problem!.folder!] };
      writer.db.prepare("UPDATE jobs SET params=? WHERE id=?").run(JSON.stringify(next), runId);
    }
  }, updatedParams);
  markPending(writer);
  return projectRun(read, find() ?? parent).run;
}

export function kickSetup(location: LocationOptions, env: NodeJS.ProcessEnv, entry?: string) {
  ensureBackground({ ...location, env, entry });
}

export async function withSetupWriter<T>(location: LocationOptions, use: (writer: RecordWriter) => T): Promise<T> {
  const deadline = performance.now() + WRITER_TIMEOUT_MS;
  while (true) {
    const writer = await waitForRecordWriter(location);
    try { return use(writer); }
    catch (error) { if (!recordBusy(error) || performance.now() >= deadline) throw error; }
    finally { writer.close(); }
    await delay(Math.min(100, Math.max(0, deadline - performance.now())));
  }
}

export function setupWriteError(error: unknown): unknown {
  if (recordBusy(error)) return new HubRequestError(503, "MEX_BUSY", BUSY_FAILED, BUSY_RETRYING);
  if (setupDiskFull(error)) return new HubRequestError(503, "MEX_BUSY", DISK_FULL, "Free up some space, then try again.");
  return error;
}
