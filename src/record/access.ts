import { closeSync, lstatSync, openSync } from "node:fs";
import { join, dirname } from "node:path";
import { openSqlite } from "./sqlite.js";

export function fileStat(path: string): ReturnType<typeof lstatSync> | undefined {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export const restoreMarker = (record: string): string => join(dirname(record), ".record-restore.pending");

export class RecordRestorePending extends Error {
  constructor() { super("A database restore is unfinished. Run mex doctor backups for recovery instructions."); }
}

/** Shared by live handles, exclusive for replacement. Mirrors native/record/access.go.
 * The empty lock file is a rollback-mode SQLite database. Keeping it separate from the
 * record lets SQLite arbitrate access even if the record header or WAL is damaged.
 */
export function lockRecordAccess(record: string, mode: "shared" | "exclusive", timeout: number): () => void {
  const path = join(dirname(record), ".record-access");
  if (!fileStat(path)) {
    try { closeSync(openSync(path, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const file = fileStat(path);
  if (!file?.isFile() || file.nlink !== 1 || file.size !== 0) throw new Error("Unsafe database access lock.");
  const db = openSqlite(path, mode === "shared");
  try {
    db.exec(`PRAGMA busy_timeout=${timeout}`);
    db.exec(mode === "shared" ? "BEGIN; SELECT count(*) FROM sqlite_schema" : "BEGIN EXCLUSIVE");
    if (mode === "shared" && fileStat(restoreMarker(record))) throw new RecordRestorePending();
    return () => { if (db.isOpen) db.close(); };
  } catch (error) { db.close(); throw error; }
}
