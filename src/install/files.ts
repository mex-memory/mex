import { createHash, randomBytes } from "node:crypto";
import { gitRefusedSentence, gitSlowSentence, runGit } from "../git-run.js";
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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

/** A settings directory can itself belong to a dotfiles repo. Never edit tracked files. */
export function assertUntracked(path: string): void {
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
    throw new Error(gitRefusedSentence(result.stderr, `change ${path}`));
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
  try {
    writeFileSync(temporary, Buffer.from(desired.data, "base64"), { flag: "wx", mode: desired.mode });
    chmodSync(temporary, desired.mode);
    if (!equalSnapshot(readSnapshot(path), expected)) throw new Error(`File changed during installation: ${path}`);
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
