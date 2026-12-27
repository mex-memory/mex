import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { gitRefusedSentence, gitSlowSentence, runGit } from "../git-run.js";
import { gitRefusedLongPath, longPathLimitSentence } from "../record/git-checkout.js";
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

export interface Snapshot { data: string | null; mode: number; }
export const MAX_SETTINGS_BYTES = 1 << 20;
export const MAX_RUNTIME_BYTES = 32 << 20;
export function samePath(a: string, b: string): boolean {
  const fold = (value: string) => process.platform === "win32" ? value.replace(/[A-Z]/g, letter => letter.toLowerCase()) : value;
  return fold(resolve(a)) === fold(resolve(b));
}

/** Canonicalize the existing parent, never the leaf (a link there is refused). */
export function installPath(path: string): string {
  let parent = dirname(resolve(path));
  const suffix = [basename(path)];
  while (true) {
    try { return join(realpathSync.native(parent), ...suffix); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(parent) === parent) throw error;
      suffix.unshift(basename(parent)); parent = dirname(parent);
    }
  }
}

/**
 * MEX's home as the install spells it: the real path of what exists (`installPath`). The record folds
 * Windows paths to lower case, so hook commands built from it must go through here to match the file.
 */
export function installHome(home: string): string {
  try { return dirname(installPath(join(home, "placeholder"))); } catch { return home; }
}

export function readSnapshot(path: string, maxBytes = MAX_RUNTIME_BYTES): Snapshot {
  if (!samePath(installPath(path), path)) throw new Error(`Installation path was redirected: ${path}`);
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { data: null, mode: 0o600 }; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error(`Not a bounded, private regular file: ${path}`);
  const fd = openSync(path, "r");
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > maxBytes) throw new Error(`File changed while reading: ${path}`);
    return { data: readFileSync(fd).toString("base64"), mode: stat.mode & 0o777 };
  } finally { closeSync(fd); }
}

export function snapshotBytes(snapshot: Snapshot): Buffer | null { return snapshot.data === null ? null : Buffer.from(snapshot.data, "base64"); }
function sameMode(a: number, b: number): boolean { return process.platform === "win32" ? (a & 0o200) === (b & 0o200) : a === b; }
export function equalSnapshot(a: Snapshot, b: Snapshot): boolean {
  return a.data === b.data && (a.data === null || sameMode(a.mode, b.mode));
}

/**
 * A file MEX writes for itself (the hook binary, its launcher, the fallback) is
 * journaled by content hash: uninstall only has to recognise it to delete it.
 * Copying an 11 MB binary into the record on every install grew it without bound.
 * There is deliberately no `data` field, so an older MEX refuses the row
 * instead of reading it as "the file was absent".
 */
export interface Digest { sha256: string; size: number; mode: number; }
export type Recorded = Snapshot | Digest;
export function isDigest(value: Recorded): value is Digest { return "sha256" in value; }
export function digest(snapshot: Snapshot): Recorded {
  if (snapshot.data === null) return snapshot;
  const bytes = Buffer.from(snapshot.data, "base64");
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, mode: snapshot.mode };
}
export function matchesRecorded(current: Snapshot, recorded: Recorded): boolean {
  if (!isDigest(recorded)) return equalSnapshot(current, recorded);
  if (current.data === null || !sameMode(current.mode, recorded.mode)) return false;
  const mine = digest(current) as Digest;
  return mine.size === recorded.size && mine.sha256 === recorded.sha256;
}

type UntrackedAnswer =
  | { kind: "clear" }
  | { kind: "tracked" }
  | { kind: "refused"; stderr: string }
  | { kind: "slow" };

/** Filled by prepareUntracked for one restore. A later check of the same path must not reuse it. */
let untrackedCache: Map<string, UntrackedAnswer> | undefined;

/** Drop the restore's git answers. The next check asks again. */
export function clearUntrackedCache(): void { untrackedCache = undefined; }

const PATH_BUDGET = 6_000;

function pathKey(value: string): string {
  const text = resolve(value);
  return process.platform === "win32" ? text.replaceAll("/", "\\").toLowerCase() : text;
}

function existingDir(path: string): string {
  let parent = dirname(path);
  while (true) {
    try { if (lstatSync(parent).isDirectory()) return parent; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const up = dirname(parent);
    if (up === parent) return parent;
    parent = up;
  }
}

/** The work tree that contains path, when a `.git` file or directory is visible above it. */
function workTree(path: string): string | undefined {
  let dir = existingDir(path);
  while (true) {
    try {
      const git = lstatSync(join(dir, ".git"));
      if (git.isFile() || git.isDirectory()) {
        try { return realpathSync(dir); } catch { return dir; }
      }
    } catch { /* not this directory */ }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

function listedKeys(cwd: string, stdout: string): Set<string> {
  const keys = new Set<string>();
  for (const name of stdout.split(/\0|\r?\n/u)) {
    if (!name) continue;
    const absolute = name.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(name) ? name : join(cwd, ...name.split(/[\\/]/u));
    const key = pathKey(absolute);
    keys.add(key);
    // A tracked file also answers for each directory above it.
    let parent = dirname(resolve(absolute));
    const root = pathKey(cwd);
    while (pathKey(parent) !== root && dirname(parent) !== parent) {
      keys.add(pathKey(parent));
      parent = dirname(parent);
    }
  }
  return keys;
}

function covers(listed: Set<string>, path: string): boolean {
  const key = pathKey(path);
  if (listed.has(key)) return true;
  const prefix = key.endsWith(sep) ? key : key + sep;
  for (const item of listed) if (item.startsWith(prefix)) return true;
  return false;
}

function remember(paths: readonly string[], answer: UntrackedAnswer): void {
  // The journal and a later check can disagree on the case of the same Windows path.
  for (const path of paths) untrackedCache?.set(pathKey(path), answer);
}

function askUntracked(cwd: string, repo: boolean, paths: readonly string[]): void {
  const result = runGit({ args: ["-C", cwd, "ls-files", "-z", "--", ...paths], maxBuffer: 1024 * 1024 });
  if (result.kind === "unanswered") { remember(paths, { kind: "slow" }); return; }
  if (result.kind === "missing") { remember(paths, { kind: "clear" }); return; }
  if (result.kind === "exit" && result.status === 128 && /not a git repository/i.test(result.stderr)) {
    remember(paths, { kind: "clear" });
    return;
  }
  if (result.kind === "ok" || (result.kind === "exit" && result.status === 1)) {
    const listed = listedKeys(cwd, result.stdout);
    for (const path of paths) untrackedCache?.set(pathKey(path), covers(listed, path) ? { kind: "tracked" } : { kind: "clear" });
    return;
  }
  // One folder that is not a repository must not make a different folder's file look refused.
  if (!repo || result.kind !== "exit") return;
  remember(paths, { kind: "refused", stderr: result.stderr });
}

/**
 * Ask once whether these files are tracked. A later assertUntracked for one of
 * them uses that answer. An unanswered git is stored as unanswered, not as free to edit.
 */
export function prepareUntracked(paths: readonly string[]): void {
  if (!untrackedCache) untrackedCache = new Map();
  const groups = new Map<string, { cwd: string; repo: boolean; paths: string[] }>();
  for (const path of paths) {
    if (untrackedCache.has(pathKey(path))) continue;
    let tree: string | undefined;
    let cwd: string;
    try {
      tree = workTree(path);
      cwd = tree ?? existingDir(path);
    } catch { continue; }
    const key = tree ?? "\0none";
    const group = groups.get(key) ?? { cwd, repo: tree !== undefined, paths: [] };
    if (!group.paths.includes(path)) group.paths.push(path);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    let batch: string[] = [];
    let length = group.cwd.length + 40;
    const flush = () => { if (batch.length) { askUntracked(group.cwd, group.repo, batch); batch = []; length = group.cwd.length + 40; } };
    for (const path of group.paths) {
      if (batch.length && length + path.length + 1 > PATH_BUDGET) flush();
      batch.push(path);
      length += path.length + 1;
    }
    flush();
  }
}

function refusedEdit(stderr: string, path: string, length: number): Error {
  if (gitRefusedLongPath(stderr)) return new Error(longPathLimitSentence(length));
  return new Error(gitRefusedSentence(stderr, `change ${path}`));
}

function applyUntracked(path: string, answer: UntrackedAnswer): void {
  if (answer.kind === "clear") return;
  if (answer.kind === "tracked") throw new Error(`MEX will not edit a tracked file: ${path}`);
  if (answer.kind === "refused") throw refusedEdit(answer.stderr, path, dirname(path).length);
  throw new Error(gitSlowSentence(`change ${path}`));
}

const git = promisify(execFile);

export async function installationTracking(path: string, signal?: AbortSignal): Promise<"tracked" | "untracked" | "outside"> {
  let parent = dirname(path);
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    if (dirname(parent) === parent) throw new Error("The installation parent is unavailable.");
    parent = dirname(parent);
  }
  try {
    await git("git", ["-C", parent, "ls-files", "--error-unmatch", "--", path], {
      timeout: 1500, maxBuffer: 128 << 10, windowsHide: true, signal, env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
    });
    return "tracked";
  } catch (error) {
    const result = error as { code?: number; stderr?: string };
    if (result.code === 1) return "untracked";
    if (result.code === 128 && /not a git repository/i.test(result.stderr ?? "")) return "outside";
    throw error;
  }
}

/** A settings directory can itself belong to a dotfiles repo. Never edit tracked files. */
export function assertUntracked(path: string): void {
  const prepared = untrackedCache?.get(pathKey(path));
  if (prepared) { applyUntracked(path, prepared); return; }
  let parent = dirname(path);
  while (true) {
    try { lstatSync(parent); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; parent = dirname(parent); }
  }
  // A slow git used to be reported as "could not check" and the whole install stopped.
  // One longer look still gets the real answer. A miss is not "untracked".
  const result = runGit({ args: ["-C", parent, "ls-files", "--error-unmatch", "--", path] });
  if (result.kind === "ok") throw new Error(`MEX will not edit a tracked file: ${path}`);
  if (result.kind === "missing") return;
  if (result.kind === "exit") {
    if (result.status === 1) return;
    if (result.status === 128 && /not a git repository/i.test(result.stderr)) return;
    throw refusedEdit(result.stderr, path, parent.length);
  }
  throw new Error(gitSlowSentence(`change ${path}`));
}

/** Compare again immediately before replacement, and preserve permissions. */
export function replaceFile(path: string, expected: Snapshot, desired: Snapshot): void {
  if (!equalSnapshot(readSnapshot(path), expected)) throw new Error(`File changed before installation could write it: ${path}`);
  if (desired.data === null) { if (expected.data !== null) unlinkSync(path); return; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!samePath(installPath(path), path)) throw new Error(`Installation path was redirected: ${path}`);
  const temporary = join(dirname(path), `.mex-install-${process.pid}-${randomBytes(8).toString("hex")}`);
  let created = false;
  try {
    const fd = openSync(temporary, "wx", desired.mode);
    created = true;
    try { writeFileSync(fd, Buffer.from(desired.data, "base64")); }
    finally { closeSync(fd); }
    chmodSync(temporary, desired.mode);
    if (!equalSnapshot(readSnapshot(path), expected)) throw new Error(`File changed during installation: ${path}`);
    renameSync(temporary, path);
  } catch (error) {
    if (created) {
      try { unlinkSync(temporary); } catch { /* Keep the original write failure. */ }
    }
    // Jobs compare consecutive causes. A new scratch name each time would defeat their retry limit.
    if (error instanceof Error && (error as NodeJS.ErrnoException).path === temporary) {
      error.message = error.message.replaceAll(temporary, () => `temporary file for ${path}`);
    }
    throw error;
  }
}
