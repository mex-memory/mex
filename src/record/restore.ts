import { closeSync, constants, copyFileSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { repairControlMirrors } from "../controls/mirrors.js";
import { fileStat, lockRecordAccess, restoreMarker } from "./access.js";
import {
  BACKUP_DIRECTORY, backupFailure, checkRecord, privateDirectory, regularFile,
  sqliteBusy, syncDirectory, syncPath, validBackupDate, verifyRecordBackup,
} from "./backups.js";
import { writeHookCheckouts } from "./hook-checkouts.js";
import { recordLocation, type LocationOptions, type RecordLocation } from "./location.js";
import { openSqlite } from "./sqlite.js";

const RECOVERY_DIRECTORY = "record-recovery";
const SIDECARS = ["-wal", "-shm", "-journal"] as const;
const RESTORE_WAIT_MS = 5_000;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/u;

export interface RecordRestoreRequest { date: string; requestId?: string }
type RestoreIntent = Required<RecordRestoreRequest>;
export type RecordRestoreResult =
  | { status: "restored" | "already-restored"; date: string; recoveryDirectory: string }
  | { status: "busy"; date: string };

export function interruptedRecordRestore(location: RecordLocation): RestoreIntent | undefined {
  const marker = restoreMarker(location.record);
  if (!regularFile(marker, true)) return undefined;
  if (fileStat(marker)!.size > 80) throw new Error("The database recovery marker is invalid.");
  const match = /^(\S+) (\S+)\n$/u.exec(readFileSync(marker, "utf8"));
  if (!match || !validBackupDate(match[1]) || !REQUEST_ID.test(match[2])) {
    throw new Error("The database recovery marker is invalid.");
  }
  return { date: match[1], requestId: match[2] };
}

function openCurrent(location: RecordLocation) {
  return openSqlite(`${pathToFileURL(location.record).href}?mode=rw`);
}

/** Ask the lease owner to hand over at its next batch boundary. A broken record
 * may be unable to carry the request, so the separate lock remains authoritative.
 */
function requestHandoff(location: RecordLocation): void {
  if (!regularFile(location.record)) return;
  try {
    const unlock = lockRecordAccess(location.record, "shared", 0);
    try {
      const db = openCurrent(location);
      try {
        db.prepare("UPDATE background SET request='exit' WHERE id=1 AND owner IS NOT NULL AND pid<>?")
          .run(process.pid);
      } finally { db.close(); }
    } finally { unlock(); }
  } catch { /* A busy writer or a damaged database may prevent the advisory request. */ }
}

async function lockForRestore(location: RecordLocation, waitMs: number): Promise<(() => void) | undefined> {
  const deadline = performance.now() + waitMs;
  let requested = false;
  for (;;) {
    try { return lockRecordAccess(location.record, "exclusive", 0); }
    catch (error) { if (!sqliteBusy(error)) throw error; }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return undefined;
    if (!requested) {
      requested = true;
      requestHandoff(location);
    }
    await delay(Math.min(50, remaining));
  }
}

/** An older MEX or an external SQLite client may already have the live file open. */
function checkLegacyHandles(location: RecordLocation): void {
  if (!regularFile(location.record)) return;
  // A writable SQLite probe can checkpoint or discard a damaged WAL at close.
  // Read the existing header first and leave an unreadable record's files alone.
  const reader = openSqlite(location.record, true);
  try { reader.prepare("PRAGMA user_version").get(); }
  catch (error) {
    if (backupFailure(error) === "integrity") return;
    throw error;
  } finally { reader.close(); }
  const db = openCurrent(location);
  try {
    db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; PRAGMA user_version; ROLLBACK");
  } catch (error) {
    if (backupFailure(error) !== "integrity") throw error;
    // Corruption can prevent SQLite from opening its own transaction.
  } finally { db.close(); }
}

function stageCopy(source: string, candidate: string): void {
  if (!regularFile(source, true)) throw new Error("The requested database copy is missing.");
  if (regularFile(candidate, true)) unlinkSync(candidate);
  // The source is a closed, standalone copy. Verify the staged bytes before moving the live files.
  copyFileSync(source, candidate, constants.COPYFILE_EXCL);
  const db = openSqlite(candidate);
  try {
    checkRecord(db);
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") {
      throw new Error("The requested copy is not a standalone database.");
    }
    if (Number(db.prepare("PRAGMA user_version").get()?.user_version) >= 3) {
      db.exec(`BEGIN IMMEDIATE;
        UPDATE background SET owner=NULL,pid=NULL,version=NULL,started_at=NULL,heartbeat_at=NULL,
          request=NULL,hub_until=NULL,spawned_at=NULL;
        UPDATE jobs SET owner=NULL WHERE state='running';
        COMMIT`);
    }
  } finally { db.close(); }
  syncPath(candidate);
}

function beginRestore(location: RecordLocation, recovery: string, intent: RestoreIntent): void {
  const temporary = join(recovery, "intent");
  if (regularFile(temporary, true)) unlinkSync(temporary);
  writeFileSync(temporary, `${intent.date} ${intent.requestId}\n`, { flag: "wx", mode: 0o600 });
  syncPath(temporary);
  syncDirectory(recovery);
  renameSync(temporary, restoreMarker(location.record));
  syncDirectory(location.directory);
}

function finishRestore(location: RecordLocation, recovery: string, candidate: string, complete: string): void {
  if (regularFile(candidate, true)) {
    // Refuse unexpected paths before moving anything. A previous attempt may
    // already have moved any prefix of these files into the recovery directory.
    const files = [...SIDECARS, ""].map(suffix => ({
      live: location.record + suffix, saved: join(recovery, "record.db" + suffix),
    }));
    for (const { live, saved } of files) {
      if (regularFile(live) && regularFile(saved)) throw new Error("The live database changed during recovery.");
    }
    for (const { live, saved } of files) {
      if (regularFile(live)) renameSync(live, saved);
    }
    syncDirectory(recovery);
    syncDirectory(location.directory);
    renameSync(candidate, location.record);
    syncDirectory(recovery);
    syncDirectory(location.directory);
  } else if (!regularFile(location.record, true)) {
    throw new Error("The staged database is missing. Keep the files in the recovery directory for inspection.");
  }

  const db = openCurrent(location);
  try {
    writeHookCheckouts(db, location.directory);
    repairControlMirrors(db, location);
  } finally { db.close(); }
  if (!regularFile(complete, true)) closeSync(openSync(complete, "wx", 0o600));
  syncPath(complete);
  syncDirectory(recovery);
  unlinkSync(restoreMarker(location.record));
  syncDirectory(location.directory);
}

/** Explicit recovery. Callers must obtain confirmation before invoking it.
 * Reusing a request ID for the same date resumes an interruption or returns the
 * receipt. An explicit new request ID allows choosing that date again.
 */
export async function restoreRecordBackup(request: RecordRestoreRequest, options: LocationOptions & {
  waitMs?: number;
} = {}): Promise<RecordRestoreResult> {
  const { date, requestId = date } = request;
  if (!validBackupDate(date)) throw new Error("Choose a copy date in YYYY-MM-DD format.");
  if (!REQUEST_ID.test(requestId)) throw new Error("Invalid database restore request ID.");
  const waitMs = options.waitMs ?? RESTORE_WAIT_MS;
  if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > RESTORE_WAIT_MS) throw new Error("Invalid database restore wait.");
  const location = recordLocation({ ...options, create: false });
  const copies = join(location.directory, BACKUP_DIRECTORY);
  const source = join(copies, `${date}.db`);
  const root = join(location.directory, RECOVERY_DIRECTORY);
  const recovery = join(root, `${date}-${requestId}`);
  const complete = join(recovery, "complete");
  const pending = interruptedRecordRestore(location);
  if (pending && (pending.date !== date || pending.requestId !== requestId)) {
    throw new Error("Finish the interrupted database restore first. Run mex doctor backups.");
  }
  if (!pending) {
    if (privateDirectory(root) && privateDirectory(recovery) && regularFile(complete, true)) {
      return { status: "already-restored", date, recoveryDirectory: recovery };
    }
    if (!privateDirectory(copies) || !regularFile(source, true)) throw new Error("The requested database copy is missing.");
  }
  const unlock = await lockForRestore(location, waitMs);
  if (!unlock) return { status: "busy", date };
  const candidate = join(recovery, "replacement.db");
  let staging = false;
  try {
    const currentIntent = interruptedRecordRestore(location);
    if (currentIntent && (currentIntent.date !== date || currentIntent.requestId !== requestId)) {
      throw new Error("Finish the interrupted database restore first. Run mex doctor backups.");
    }
    privateDirectory(root, true);
    privateDirectory(recovery, true);
    if (!currentIntent) {
      if (regularFile(complete, true)) return { status: "already-restored", date, recoveryDirectory: recovery };
      if (!privateDirectory(copies)) throw new Error("The requested database copy is missing.");
      staging = true;
      stageCopy(source, candidate);
      checkLegacyHandles(location);
      beginRestore(location, recovery, { date, requestId });
    } else if (regularFile(candidate, true)) verifyRecordBackup(candidate);
    finishRestore(location, recovery, candidate, complete);
    return { status: "restored", date, recoveryDirectory: recovery };
  } catch (error) {
    if (sqliteBusy(error) && !fileStat(restoreMarker(location.record))) return { status: "busy", date };
    throw error;
  } finally {
    try {
      if (staging && !fileStat(restoreMarker(location.record)) && !fileStat(complete)) {
        for (const name of ["replacement.db", ...SIDECARS.map(suffix => "replacement.db" + suffix), "intent"]) {
          const file = join(recovery, name);
          if (regularFile(file)) unlinkSync(file);
        }
        rmdirSync(recovery);
      }
    } catch { /* Unpublished staging remains private if cleanup fails. */ }
    finally { unlock(); }
  }
}
