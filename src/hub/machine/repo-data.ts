import type { MachineRepoActionRequest } from "@mex/hub-contracts/machine";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { queueIndexBuild } from "../../file-index/command.js";
import { indexDirectory } from "../../file-index/store.js";
import { queueGraphBuild } from "../../graph/queue.js";
import { restoreNativeFiles } from "../../knowledge/native-journal.js";
import { ensureBackground } from "../../record/background.js";
import type { RecordWriter } from "../../record/index.js";
import { requestJob, type JobRow } from "../../record/jobs.js";
import type { LocationOptions } from "../../record/location.js";
import { waitForRecordWriter } from "../../record/writer-wait.js";
import { restoreExcludeBlocks } from "../../repo-start/exclude.js";
import { restoreFolderMarkers } from "../../repo-start/folder.js";
import { machinePath } from "./machine-projects.js";
import { HubRequestError } from "./security.js";
import { checkoutExists } from "./settings-values.js";

/** A repo removed with its data kept. Running `mex` in it again registers it and clears this. */
export const REPO_REMOVED_KEY = "repo.removed";
const CACHE_JOBS = ["file-index", "graph-build", "graph-refresh", "graph-verify"];
const OPEN_STATES = "('queued','waiting','running','paused')";
const STOP_WAIT_MS = 15_000;

export interface RepoActionOptions {
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  stopWaitMs?: number;
}

const projectPattern = /^[gf]-[a-f0-9]{24}$/u;

function missing(): HubRequestError {
  return new HubRequestError(404, "REPO_NOT_FOUND", "This repo isn’t set up with MEX", "Reload Settings; it may have been removed in another tab or the terminal.");
}

/** Never follow a link or junction out of MEX's own folders. */
function assertPlainTree(path: string, budget = { left: 200_000 }): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new HubRequestError(409, "UNSAFE_PATH", "MEX kept this folder", "It contains a link to somewhere else, so MEX didn’t delete anything. Remove it by hand.");
  if (--budget.left < 0) throw new HubRequestError(409, "UNSAFE_PATH", "MEX kept this folder", "It holds too many files to check. Remove it by hand.");
  if (stat.isDirectory()) for (const name of readdirSync(path)) assertPlainTree(join(path, name), budget);
}

function inside(base: string, path: string): boolean {
  const rel = relative(resolve(base), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function removeTree(base: string, path: string): void {
  if (!inside(base, path) || resolve(base) === resolve(path)) throw new HubRequestError(409, "UNSAFE_PATH", "MEX kept this folder", "It is outside MEX’s own folder.");
  assertPlainTree(path);
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

function openJobs(writer: RecordWriter, repoId: string, kinds?: string[]): JobRow[] {
  const filter = kinds ? ` AND kind IN (${kinds.map(() => "?").join(",")})` : "";
  return writer.db.prepare(`SELECT * FROM jobs WHERE project_id=? AND state IN ${OPEN_STATES}${filter} LIMIT 256`)
    .all(repoId, ...(kinds ?? [])) as unknown as JobRow[];
}

/**
 * Ask each open job of the repo to stop, through the same job request `mex jobs` uses,
 * then wait for running ones to let go of the store. A job that won't stop is named, not killed.
 */
export async function stopRepoJobs(location: LocationOptions, repoId: string, kinds: string[] | undefined, options: RepoActionOptions = {}): Promise<number> {
  const sleep = options.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  let stopped = 0;
  {
    const writer = await waitForRecordWriter(location);
    try {
      for (const job of openJobs(writer, repoId, kinds)) {
        if (job.request === "cancel") continue;
        try { requestJob(writer, job.id, "cancel"); stopped++; }
        catch { /* It finished meanwhile. */ }
      }
    } finally { writer.close(); }
  }
  const deadline = performance.now() + (options.stopWaitMs ?? STOP_WAIT_MS);
  for (;;) {
    const writer = await waitForRecordWriter(location);
    let running: JobRow[];
    try { running = openJobs(writer, repoId, kinds).filter(job => job.state === "running"); } finally { writer.close(); }
    if (!running.length) return stopped;
    if (performance.now() >= deadline) {
      throw new HubRequestError(409, "JOB_STILL_RUNNING", "This repo’s work is still stopping",
        "MEX asked it to stop and it hasn’t yet. Try again in a minute; nothing was deleted.");
    }
    await sleep(250);
  }
}

function checkoutPaths(writer: RecordWriter, repoId: string): string[] {
  return (writer.db.prepare("SELECT path FROM checkouts WHERE project_id=? ORDER BY path LIMIT 64").all(repoId) as Array<{ path: string }>)
    .map(row => String(row.path)).filter(path => machinePath(path));
}

function requireRepo(writer: RecordWriter, repoId: string): void {
  if (!projectPattern.test(repoId) || !writer.project(repoId)) throw missing();
}

function megabytes(bytes: number): string {
  return bytes >= 1_000_000 ? `${Math.round(bytes / 100_000) / 10} MB` : bytes >= 1_000 ? `${Math.round(bytes / 1_000)} KB` : `${bytes} B`;
}

function treeBytes(path: string): number {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  let bytes = 0;
  for (const name of readdirSync(path)) bytes += treeBytes(join(path, name));
  return bytes;
}

/** Clear the code map and file index, then queue their rebuild. Knowledge is untouched. */
async function clearCache(location: LocationOptions, repoId: string, options: RepoActionOptions): Promise<string> {
  {
    const writer = await waitForRecordWriter(location);
    try { requireRepo(writer, repoId); } finally { writer.close(); }
  }
  await stopRepoJobs(location, repoId, CACHE_JOBS, options);
  const writer = await waitForRecordWriter(location);
  try {
    const directory = indexDirectory(writer.location.directory, repoId);
    const bytes = treeBytes(directory);
    removeTree(writer.location.directory, directory);
    const checkouts = checkoutPaths(writer, repoId).filter(checkoutExists);
    for (const checkout of checkouts) {
      queueIndexBuild(writer, repoId, checkout, true);
      queueGraphBuild(writer, repoId, checkout);
    }
    if (checkouts.length) ensureBackground({ home: writer.location.home, env: options.env });
    return checkouts.length
      ? `Cleared ${megabytes(bytes)}. MEX is rebuilding the code map and file index; this takes a few minutes.`
      : `Cleared ${megabytes(bytes)}. MEX rebuilds it when this repo’s folder is back.`;
  } finally { writer.close(); }
}

/** Rows that point at the repo or its jobs. Usage history keeps its numbers without the repo. */
function deleteRecords(writer: RecordWriter, repoId: string): void {
  const db = writer.db;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map(row => String(row.name));
  const keys = (table: string) => db.prepare(`PRAGMA foreign_key_list("${table.replace(/"/gu, '""')}")`).all() as Array<{ table: string; from: string }>;
  const columns = (table: string) => db.prepare(`PRAGMA table_info("${table.replace(/"/gu, '""')}")`).all() as Array<{ name: string; notnull: number }>;
  const quoted = (name: string) => `"${name.replace(/"/gu, '""')}"`;
  const jobs = `(SELECT id FROM jobs WHERE project_id=${"?"})`;
  // Children of jobs first, then rows of the repo, then the repo itself.
  for (const table of tables) {
    if (table === "jobs") continue;
    for (const key of keys(table).filter(key => key.table === "jobs")) {
      const nullable = columns(table).find(column => column.name === key.from)?.notnull === 0;
      db.prepare(nullable ? `UPDATE ${quoted(table)} SET ${quoted(key.from)}=NULL WHERE ${quoted(key.from)} IN ${jobs}`
        : `DELETE FROM ${quoted(table)} WHERE ${quoted(key.from)} IN ${jobs}`).run(repoId);
    }
  }
  for (const table of tables) {
    if (table === "projects" || table === "checkouts") continue;
    const column = columns(table).find(column => column.name === "project_id");
    if (!column) continue;
    const keepNumbers = column.notnull === 0 && (table === "model_calls" || table === "model_batches");
    db.prepare(keepNumbers ? `UPDATE ${quoted(table)} SET project_id=NULL WHERE project_id=?` : `DELETE FROM ${quoted(table)} WHERE project_id=?`).run(repoId);
  }
  db.prepare("DELETE FROM settings WHERE scope=?").run(repoId);
}

/**
 * Stop MEX in one repo only: put back the files MEX wrote in its checkouts and forget the checkouts,
 * so hooks there do nothing. Keeping data leaves notes and records for a later `mex` there.
 */
async function removeRepo(location: LocationOptions, repoId: string, keepData: boolean, options: RepoActionOptions): Promise<string> {
  let paths: string[];
  {
    const writer = await waitForRecordWriter(location);
    try { requireRepo(writer, repoId); paths = checkoutPaths(writer, repoId); } finally { writer.close(); }
  }
  await stopRepoJobs(location, repoId, undefined, options);
  const writer = await waitForRecordWriter(location);
  try {
    requireRepo(writer, repoId);
    const within = (path: string) => paths.some(checkout => inside(checkout, path));
    const conflicts = new Set<string>();
    for (const undone of [restoreNativeFiles(writer, within), restoreExcludeBlocks(writer, within), restoreFolderMarkers(writer, within)]) {
      for (const path of undone.conflicts) conflicts.add(path);
    }
    let bytes = 0;
    const home = writer.location.home, directory = writer.location.directory;
    const folders = [...new Set([join(home, "projects", repoId), join(directory, "projects", repoId)].map(path => resolve(path)))];
    if (!keepData) {
      for (const folder of folders) { assertPlainTree(folder); bytes += treeBytes(folder); }
    }
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      writer.db.prepare("DELETE FROM checkouts WHERE project_id=?").run(repoId);
      if (keepData) {
        writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
          .run(repoId, REPO_REMOVED_KEY, new Date().toISOString());
      } else {
        deleteRecords(writer, repoId);
        writer.db.prepare("DELETE FROM projects WHERE id=?").run(repoId);
      }
      writer.db.exec("COMMIT");
    } catch (error) { writer.db.exec("ROLLBACK"); throw error; }
    writer.writeHookCheckouts();
    if (!keepData) for (const folder of folders) removeTree(folder.startsWith(resolve(directory)) ? directory : home, folder);
    const edited = conflicts.size ? ` ${conflicts.size} ${conflicts.size === 1 ? "file was" : "files were"} edited since MEX wrote ${conflicts.size === 1 ? "it" : "them"}, so MEX left ${conflicts.size === 1 ? "it" : "them"} as ${conflicts.size === 1 ? "it is" : "they are"}.` : "";
    return (keepData
      ? "MEX stopped in this repo. Its data is kept; run mex there to bring it back."
      : `MEX stopped in this repo and deleted its data (${megabytes(bytes)}).`) + edited;
  } finally { writer.close(); }
}

export function runRepoAction(location: LocationOptions, repoId: string, request: MachineRepoActionRequest, options: RepoActionOptions = {}): Promise<string> {
  return request.action === "clearCache" ? clearCache(location, repoId, options) : removeRepo(location, repoId, request.keepData === true, options);
}
