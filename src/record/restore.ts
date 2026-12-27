import { closeSync, constants, copyFileSync, lstatSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { repairControlMirrors } from "../controls/mirrors.js";
import { fileStat, hasSqliteHeader, lockRecordAccess, prepareRecordAccess, RECORD_SIDECARS, restoreMarker } from "./access.js";
import {
  BACKUP_DIRECTORY, backupFailure, checkRecord, checkRecordSidecars, privateDirectory, regularFile,
  sqliteBusy, sqliteCode, syncDirectory, syncPath, validBackupDate, verifyRecordBackup,
} from "./backups.js";
import { writeHookCheckouts } from "./hook-checkouts.js";
import { recordLocation, type LocationOptions, type RecordLocation } from "./location.js";
import { openSqlite } from "./sqlite.js";

const RECOVERY_DIRECTORY = "record-recovery";
const RESTORE_WAIT_MS = 5_000;
// A reader that found no lock file keeps its handle until it closes, not just while
// opening. Hooks give up within 10 s (native/internal/hook/deadline.go), so wait past that.
const LOCKLESS_READER_GRACE_MS = 11_000;
const SQLITE_READONLY = 8;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/u;

export interface RecordRestoreRequest { date: string; requestId?: string }
type RestoreIntent = Required<RecordRestoreRequest> & { replacement: string };
export type RecordRestoreResult =
  | { status: "restored" | "already-restored"; date: string; recoveryDirectory: string }
  | { status: "busy"; date: string };

function readRestoreIntent(location: RecordLocation): RestoreIntent | undefined {
  const marker = restoreMarker(location.record);
  let text: string;
  try {
    if (!regularFile(marker, true)) return undefined;
    const stat = lstatSync(marker);
    if (stat.size > 128) throw new Error("The database recovery marker is invalid.");
    text = readFileSync(marker, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const match = /^(\S+) (\S+) (\d{1,20}:\d{1,20})\n$/u.exec(text);
  if (!match || !validBackupDate(match[1]) || !REQUEST_ID.test(match[2])) {
    throw new Error("The database recovery marker is invalid.");
  }
  return { date: match[1], requestId: match[2], replacement: match[3] };
}

export function interruptedRecordRestore(location: RecordLocation): Required<RecordRestoreRequest> | undefined {
  const intent = readRestoreIntent(location);
  if (intent) return { date: intent.date, requestId: intent.requestId };
}

function openCurrent(location: RecordLocation) {
  return openSqlite(`${pathToFileURL(location.record).href}?mode=rw`);
}

/** Ask the lease owner to hand over at its next batch boundary. A broken record
 * may be unable to carry the request, so the separate lock remains authoritative.
 */
function requestHandoff(location: RecordLocation): boolean {
  try {
    const unlock = lockRecordAccess(location.record, "write", 0);
    try {
      if (!regularFile(location.record) || !hasSqliteHeader(location.record)) return true;
      checkRecordSidecars(location.record);
      if (fileStat(location.record + "-journal")) return true;
      const db = openCurrent(location);
      try {
        db.prepare("UPDATE background SET request='exit' WHERE id=1 AND owner IS NOT NULL AND pid<>?")
          .run(process.pid);
      } finally { db.close(); }
    } finally { unlock(); }
    return true;
  } catch (error) {
    // An active transaction may outlast the first advisory request.
    return !sqliteBusy(error);
  }
}

async function lockForRestore(location: RecordLocation, waitMs: number, source?: string): Promise<(() => void) | undefined> {
  const deadline = performance.now() + waitMs;
  let requested = !source;
  let nextRequest = -Infinity;
  let verified = false;
  for (;;) {
    try { return lockRecordAccess(location.record, "exclusive", 0); }
    catch (error) { if (!sqliteBusy(error)) throw error; }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return undefined;
    if (source && !requested && performance.now() >= nextRequest) {
      if (!verified) {
        verifyRecordBackup(source);
        verified = true;
      }
      requested = requestHandoff(location);
      nextRequest = performance.now() + 250;
    }
    await delay(Math.min(50, remaining));
  }
}

/** An older MEX or an external SQLite client may already have the live file open. */
function checkLegacyHandles(location: RecordLocation): void {
  if (!regularFile(location.record)) return;
  checkRecordSidecars(location.record);
  const journal = fileStat(location.record + "-journal");
  if (!hasSqliteHeader(location.record)) {
    // An empty file with no sidecars could be a legacy writer's first open.
    // SQLite can discard orphaned sidecars even when opened read-only.
    if (fileStat(location.record)!.size !== 0
      || RECORD_SIDECARS.some(suffix => fileStat(location.record + suffix))) return;
  }
  const reader = openSqlite(location.record, true);
  try { reader.prepare("PRAGMA user_version").get(); }
  catch (error) {
    if (backupFailure(error) === "integrity" || (journal && sqliteCode(error) === SQLITE_READONLY)) return;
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

function removeStagedCopy(candidate: string): void {
  for (const suffix of ["", ...RECORD_SIDECARS]) {
    const file = candidate + suffix;
    if (regularFile(file, true)) unlinkSync(file);
  }
}

function stageCopy(source: string, candidate: string): void {
  if (!regularFile(source, true)) throw new Error("The requested database copy is missing.");
  removeStagedCopy(candidate);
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

function replacementIdentity(path: string): string {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

function beginRestore(location: RecordLocation, recovery: string, intent: RestoreIntent): void {
  const temporary = join(recovery, "intent");
  if (regularFile(temporary, true)) unlinkSync(temporary);
  writeFileSync(temporary, `${intent.date} ${intent.requestId} ${intent.replacement}\n`, { flag: "wx", mode: 0o600 });
  syncPath(temporary);
  syncDirectory(recovery);
  renameSync(temporary, restoreMarker(location.record));
  syncDirectory(location.directory);
}

function finishRestore(location: RecordLocation, recovery: string, candidate: string, complete: string, intent: RestoreIntent): void {
  if (regularFile(candidate, true)) {
    if (replacementIdentity(candidate) !== intent.replacement) throw new Error("The staged database changed during recovery.");
    // Refuse unexpected paths before moving anything. A previous attempt may
    // already have moved any prefix of these files into the recovery directory.
    const files = [...RECORD_SIDECARS, ""].map(suffix => ({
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
  } else {
    if (!regularFile(location.record, true) || replacementIdentity(location.record) !== intent.replacement) {
      throw new Error("The staged database is missing. Keep the files in the recovery directory for inspection.");
    }
    verifyRecordBackup(location.record);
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
  sleep?: (ms: number) => Promise<void>;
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
  const { wasMissing, changedAtMs } = prepareRecordAccess(location.record);
  // Give opens that saw no lock time to finish. A retry or concurrent restore
  // must also honor the grace period if a peer just created the lock.
  const age = wasMissing ? 0 : Math.max(0, Date.now() - changedAtMs);
  if (age < LOCKLESS_READER_GRACE_MS) await (options.sleep ?? delay)(LOCKLESS_READER_GRACE_MS - age);
  const unlock = await lockForRestore(location, waitMs, pending ? undefined : source);
  if (!unlock) return { status: "busy", date };
  const candidate = join(recovery, "replacement.db");
  let staging = false;
  try {
    let currentIntent = readRestoreIntent(location);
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
      currentIntent = { date, requestId, replacement: replacementIdentity(candidate) };
      beginRestore(location, recovery, currentIntent);
    } else if (regularFile(candidate, true)) verifyRecordBackup(candidate);
    finishRestore(location, recovery, candidate, complete, currentIntent);
    return { status: "restored", date, recoveryDirectory: recovery };
  } catch (error) {
    if (sqliteBusy(error) && !fileStat(restoreMarker(location.record))) return { status: "busy", date };
    throw error;
  } finally {
    try {
      if (staging && !fileStat(restoreMarker(location.record)) && !fileStat(complete)) {
        removeStagedCopy(candidate);
        const temporary = join(recovery, "intent");
        if (regularFile(temporary, true)) unlinkSync(temporary);
        rmdirSync(recovery);
      }
    } catch { /* Unpublished staging remains private if cleanup fails. */ }
    finally { unlock(); }
  }
}
