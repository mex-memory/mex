import type { RecordReader, RecordWriter } from "../record/index.js";
import type { JobRow } from "../record/jobs.js";
import type { Caller } from "./caller.js";
import type { SetupRun } from "./facts.js";
import type { FinishJob } from "./finish.js";
import type { HookSummary } from "./free-setup.js";

export const REPO_SETUP = "repo-setup";
export const SETUP_LIMIT = 64;
export const SETTING_UP = "Already setting up · see it here";
export const DISK_FULL = "Not enough disk space to finish setup";
export const BUSY_RETRYING = "MEX is busy, retrying…";
export const BUSY_FAILED = "Couldn't save; try again";

export interface SetupJobParams {
  path: string;
  git: boolean;
  caller: Caller;
  source: "browser" | "terminal";
  install: boolean;
  /** The browser click that started it, shared by every repo picked together. */
  group?: string;
  skip?: string[];
}

export interface SetupCheckpoint {
  next: "hooks" | "register" | "protect" | "queue" | "read" | "finish" | "children";
  hooks?: HookSummary;
  hooksAt?: string;
  repoId?: string;
  head?: string;
  hidden?: boolean;
  jobs?: FinishJob[];
  found?: SetupRun["found"];
  /** The first few rule files found, for the setup card. */
  ruleFiles?: string[];
  commandsSaved?: boolean;
  changed?: boolean;
  busyRetry?: boolean;
  /** Why the commands and rules step is incomplete, in words for the person. */
  gaps?: string;
  finishedAt?: string;
}

export const FIRST_SETUP_STEP: SetupCheckpoint = { next: "hooks" };
export const setupParams = (job: JobRow) => JSON.parse(job.params) as SetupJobParams;
export const setupCheckpoint = (job: JobRow) => job.checkpoint ? JSON.parse(job.checkpoint) as SetupCheckpoint : FIRST_SETUP_STEP;

/** Store the child identities before releasing the transaction that created them. */
export function saveSetupCheckpointIn(writer: RecordWriter, id: string, owner: string | null, checkpoint: SetupCheckpoint) {
  const update = writer.db.prepare("UPDATE jobs SET checkpoint=? WHERE id=? AND owner=? AND state='running'")
    .run(JSON.stringify(checkpoint), id, owner);
  if (update.changes !== 1) throw new Error("This MEX process no longer owns setup.");
}

export function setupChildren(writer: RecordWriter, checkpoint: SetupCheckpoint): JobRow[] {
  return (checkpoint.jobs ?? []).flatMap(({ id }) => {
    const row = writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow | undefined;
    return row ? [row] : [];
  });
}

export function jobActive(job: JobRow): boolean {
  return ["queued", "running", "waiting", "paused"].includes(job.state);
}

export function setupForPath(writer: RecordWriter, path: string): JobRow | undefined {
  return writer.db.prepare(`SELECT * FROM jobs WHERE kind=? AND json_extract(params,'$.path')=? AND state!='cancelled'
    ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(REPO_SETUP, path) as unknown as JobRow | undefined;
}

export function setupStillGoing(writer: RecordWriter, job: JobRow): boolean {
  return jobActive(job) || setupChildren(writer, setupCheckpoint(job)).some(jobActive);
}

/** Browser-created children see the same inputs as the terminal's final wait. */
export function setupPrerequisite(job: JobRow, read: Pick<RecordReader, "all">): string | undefined {
  const params = JSON.parse(job.params) as { setupRun?: string; setup?: { runId: string } };
  const runId = params.setupRun ?? params.setup?.runId;
  if (!runId) return;
  const setup = read.all<JobRow>("SELECT * FROM jobs WHERE id=?", runId)[0];
  if (!setup) return;
  const checkpoint = setupCheckpoint(setup);
  // The parent queues atomically, then finishes recording repo inputs before
  // any child reads them. If setup was explicitly stopped, free the children.
  if ((jobActive(setup) || setup.state === "failed") && checkpoint.next !== "children") return "Waiting for MEX to read commands and rules";
  if (job.kind === "file-index") return;
  const index = checkpoint.jobs?.find(child => child.kind === "file-index");
  const state = index && read.all<{ state: string }>("SELECT state FROM jobs WHERE id=?", index.id)[0]?.state;
  if (state === "failed" || state === "queued" || state === "running" || state === "waiting" || state === "paused") {
    return "Waiting for MEX to finish reading files";
  }
}
