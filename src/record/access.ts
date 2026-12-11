import { closeSync, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { openSqlite } from "./sqlite.js";

export function fileStat(path: string): Stats | undefined {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export const RECORD_SIDECARS = ["-wal", "-shm", "-journal"] as const;

export function hasSqliteHeader(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(16);
    return fstatSync(fd).size >= 512
      && readSync(fd, header, 0, header.length, 0) === header.length
      && header.toString("latin1") === "SQLite format 3\0";
  } finally { closeSync(fd); }
}

/** SQLite may remove sidecars when opening an empty or truncated main file. */
export function refuseTruncatedRecordWithSidecars(record: string): void {
  const file = fileStat(record);
  if (file && file.size < 512 && RECORD_SIDECARS.some(suffix => fileStat(record + suffix))) {
    throw new Error("The MEX database is incomplete. Run mex doctor backups.");
  }
}

export const restoreMarker = (record: string): string => join(dirname(record), ".record-restore.pending");

export class RecordRestorePending extends Error {
  constructor() { super("A database restore is unfinished. Run mex doctor backups for recovery instructions."); }
}

const recordAccessPath = (record: string): string => join(dirname(record), ".record-access");

function validateRecordAccess(path: string, file: Stats | undefined): void {
  if ((file && (!file.isFile() || file.nlink !== 1 || file.size !== 0
    || (process.platform !== "win32" && (file.mode & 0o077))))
    || RECORD_SIDECARS.some(suffix => fileStat(path + suffix))) {
    throw new Error("Unsafe database access lock.");
  }
}

export function prepareRecordAccess(record: string): { wasMissing: boolean; changedAtMs: number } {
  const path = recordAccessPath(record);
  let file = fileStat(path);
  const wasMissing = !file;
  if (!file) {
    try { closeSync(openSync(path, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    file = fileStat(path);
  }
  if (!file) throw new Error("The database access lock is missing.");
  validateRecordAccess(path, file);
  return { wasMissing, changedAtMs: file.ctimeMs };
}

function refusePendingRestore(record: string): void {
  if (fileStat(restoreMarker(record))) throw new RecordRestorePending();
}

/** Shared by live handles, exclusive for replacement. Mirrors native/record/access.go.
 * The empty lock file is a rollback-mode SQLite database. Keeping it separate from the
 * record lets SQLite arbitrate access even if the record header or WAL is damaged.
 */
export function lockRecordAccess(record: string, mode: "shared" | "write" | "exclusive", timeout: number): () => void {
  const path = recordAccessPath(record);
  if (mode === "write") prepareRecordAccess(record);
  else {
    const file = fileStat(path);
    validateRecordAccess(path, file);
    if (!file) {
      if (mode === "exclusive") throw new Error("The database access lock is missing.");
      refusePendingRestore(record);
      return () => {};
    }
  }
  const exclusive = mode === "exclusive";
  const db = exclusive ? openSqlite(`${pathToFileURL(path).href}?mode=rw`) : openSqlite(path, true);
  try {
    db.exec(`PRAGMA busy_timeout=${timeout}`);
    // BEGIN EXCLUSIVE can otherwise create a disk journal even without writes.
    db.exec(exclusive ? "PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE" : "BEGIN; SELECT count(*) FROM sqlite_schema");
    if (!exclusive) refusePendingRestore(record);
    return () => { if (db.isOpen) db.close(); };
  } catch (error) { db.close(); throw error; }
}
