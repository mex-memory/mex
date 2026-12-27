import type { DatabaseSync } from "node:sqlite";
import { closeSync, fsyncSync, mkdirSync, openSync, opendirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileStat, hasSqliteHeader, lockRecordAccess, RECORD_SIDECARS, RecordRestorePending } from "./access.js";
import { recordLocation, type LocationOptions } from "./location.js";
import { RECORD_SCHEMA_VERSION } from "./schema.js";
import { openSqlite, recordSqlite } from "./sqlite.js";

export const BACKUP_DIRECTORY = "record-backups";
export const RECORD_BACKUP_LIMIT = 7;
export const RECORD_BACKUP_TIMEOUT_MS = 60_000;
const DIRECTORY_LIMIT = 128;
const SQLITE_BUSY = 5, SQLITE_LOCKED = 6, SQLITE_CORRUPT = 11, SQLITE_FULL = 13, SQLITE_NOTADB = 26;

export type RecordBackup = { date: string };
export type BackupFailure = "busy" | "disk-full" | "integrity" | "timeout" | "unavailable";
export type BackupOutcome = "created" | "already-attempted" | BackupFailure;

class BackupIntegrityError extends Error {}
class BackupTimeout extends Error {}

export function backupDate(now = new Date()): string { return now.toISOString().slice(0, 10); }

export function validBackupDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return false;
  const time = Date.parse(date);
  return Number.isFinite(time) && backupDate(new Date(time)) === date;
}

export function sqliteCode(error: unknown): number {
  return Number((error as { errcode?: number }).errcode) & 0xff;
}

export function sqliteBusy(error: unknown): boolean {
  return [SQLITE_BUSY, SQLITE_LOCKED].includes(sqliteCode(error));
}

export function backupFailure(error: unknown): BackupFailure {
  if (sqliteBusy(error) || error instanceof RecordRestorePending) return "busy";
  if (sqliteCode(error) === SQLITE_FULL || ["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException).code ?? "")) return "disk-full";
  if ([SQLITE_CORRUPT, SQLITE_NOTADB].includes(sqliteCode(error)) || error instanceof BackupIntegrityError) return "integrity";
  return error instanceof BackupTimeout ? "timeout" : "unavailable";
}

export function privateDirectory(path: string, create = false): boolean {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const stat = fileStat(path);
  if (!stat) return false;
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o077))) {
    throw new Error("Unsafe MEX database recovery directory.");
  }
  return true;
}

export function regularFile(path: string, privateOnly = false): boolean {
  const stat = fileStat(path);
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || (privateOnly && process.platform !== "win32" && (stat.mode & 0o077))) {
    throw new Error("Unsafe MEX database recovery file.");
  }
  return true;
}

export function checkRecordSidecars(path: string): void {
  for (const suffix of RECORD_SIDECARS) regularFile(path + suffix);
}

export function syncPath(path: string, directory = false): void {
  const fd = openSync(path, directory ? "r" : "r+");
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

export function syncDirectory(path: string): void {
  // Windows does not let Node open a directory for fsync.
  if (process.platform !== "win32") syncPath(path, true);
}

function scan(directory: string): { copies: string[]; attempts: string[] } {
  const copies: string[] = [], attempts: string[] = [];
  if (!privateDirectory(directory)) return { copies, attempts };
  const dir = opendirSync(directory);
  try {
    let count = 0;
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (++count > DIRECTORY_LIMIT) throw new Error("Too many entries in the MEX backup directory.");
      const match = /^(\d{4}-\d{2}-\d{2})\.(db|attempt)$/u.exec(entry.name);
      if (!entry.isFile() || !match || !validBackupDate(match[1]) || !regularFile(join(directory, entry.name), true)) continue;
      (match[2] === "db" ? copies : attempts).push(match[1]);
    }
  } finally { dir.closeSync(); }
  return { copies: copies.sort().reverse(), attempts: attempts.sort().reverse() };
}

export function listRecordBackups(options: LocationOptions = {}): RecordBackup[] {
  const { directory } = recordLocation({ ...options, create: false });
  return scan(join(directory, BACKUP_DIRECTORY)).copies.slice(0, RECORD_BACKUP_LIMIT).map(date => ({ date }));
}

export function lastRecordBackupAttempt(options: LocationOptions = {}): { date: string; result: string } | undefined {
  const directory = join(recordLocation({ ...options, create: false }).directory, BACKUP_DIRECTORY);
  const [date] = scan(directory).attempts;
  if (!date) return undefined;
  const path = join(directory, `${date}.attempt`);
  const stat = fileStat(path);
  if (!stat || stat.size > 32 || !regularFile(path, true)) return undefined;
  const result = readFileSync(path, "utf8").trim();
  return { date, result: /^(created|busy|disk-full|integrity|timeout|unavailable)$/u.test(result) ? result : "unfinished" };
}

export function recordBackupDue(recordDirectory: string, now = new Date()): boolean {
  try {
    const directory = join(recordDirectory, BACKUP_DIRECTORY);
    return !privateDirectory(directory) || !fileStat(join(directory, `${backupDate(now)}.attempt`));
  } catch { return false; }
}

function assertRecordSchema(db: DatabaseSync): void {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (version > RECORD_SCHEMA_VERSION) throw new RecordSchemaNewer();
  if (!(version >= 1)) throw new BackupIntegrityError("Missing record schema.");
  db.prepare("SELECT scope, key, value FROM settings LIMIT 1").get();
  db.prepare("SELECT id FROM projects LIMIT 1").get();
  if (version >= 3) db.prepare("SELECT id FROM background LIMIT 1").get();
}

export class RecordSchemaNewer extends Error {
  constructor() { super("The database was written by a newer version of MEX. Upgrade MEX to read it."); }
}

export function checkRecord(db: DatabaseSync): void {
  assertRecordSchema(db);
  if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
    throw new BackupIntegrityError("The database failed SQLite's integrity check.");
  }
}

export function verifyRecordBackup(path: string): void {
  if (!regularFile(path, true)) throw new Error("The requested database copy is missing.");
  // A published copy is standalone, so even a stray sidecar must never influence it.
  const db = openSqlite(`${pathToFileURL(path).href}?immutable=1`, true);
  try { checkRecord(db); }
  finally { db.close(); }
}

async function onlineCopy(source: DatabaseSync, target: string): Promise<void> {
  const deadline = Date.now() + RECORD_BACKUP_TIMEOUT_MS;
  const { backup } = recordSqlite();
  await backup(source, target, { rate: 128, progress: () => {
    if (Date.now() >= deadline) throw new BackupTimeout();
  } });
}

function finishCopy(path: string): void {
  const db = openSqlite(path);
  try {
    if (db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") {
      throw new BackupIntegrityError("The database copy depends on a journal.");
    }
    checkRecord(db);
  } finally { db.close(); }
  syncPath(path);
}

function removeStaging(directory: string, date: string): void {
  for (const suffix of ["", ...RECORD_SIDECARS]) {
    const file = join(directory, `${date}.partial${suffix}`);
    if (regularFile(file)) unlinkSync(file);
  }
}

/** Run in the background's short-lived child. Each UTC date is claimed once,
 * including skips. Tests can inject a failed SQLite copy without filling a disk.
 */
export async function runRecordBackup(options: LocationOptions & {
  now?: Date; copy?: (source: DatabaseSync, target: string) => Promise<void>;
} = {}): Promise<BackupOutcome> {
  let claim: number | undefined, outcome: BackupOutcome = "unavailable";
  let staging: string | undefined;
  let unlock: (() => void) | undefined;
  const date = backupDate(options.now);
  try {
    const location = recordLocation({ ...options, create: false });
    if (!regularFile(location.record)) return outcome;
    const directory = join(location.directory, BACKUP_DIRECTORY);
    privateDirectory(directory, true);
    const target = join(directory, `${date}.db`);
    if (regularFile(target, true)) return "already-attempted";
    try { claim = openSync(join(directory, `${date}.attempt`), "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "already-attempted";
      throw error;
    }
    // Prune abandoned temporary files and old receipts without looking outside this directory.
    // Do this even on days when a pending restore keeps the database locked.
    const before = scan(directory);
    for (const old of before.attempts.slice(RECORD_BACKUP_LIMIT)) {
      if (old === date) continue;
      removeStaging(directory, old);
      unlinkSync(join(directory, `${old}.attempt`));
    }
    unlock = lockRecordAccess(location.record, "shared", 0);
    // Repair any overage from a process interrupted just after publication.
    for (const old of before.copies.slice(RECORD_BACKUP_LIMIT)) unlinkSync(join(directory, `${old}.db`));
    if (!hasSqliteHeader(location.record)) throw new BackupIntegrityError("Missing SQLite header.");
    checkRecordSidecars(location.record);
    const source = openSqlite(location.record, true);
    try {
      // Pin a committed WAL snapshot before handing work to SQLite's online backup.
      source.exec("BEGIN");
      assertRecordSchema(source);
      if (source.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
        // A read transaction in rollback mode would delay foreground commits.
        return "unavailable";
      }
      const temporary = join(directory, `${date}.partial`);
      closeSync(openSync(temporary, "wx", 0o600));
      staging = directory;
      await (options.copy ?? onlineCopy)(source, temporary);
    } finally { source.close(); }

    const temporary = join(directory, `${date}.partial`);
    finishCopy(temporary);
    // The only published name is reached after verification and flush.
    renameSync(temporary, target);
    const { copies } = scan(directory);
    for (const old of copies.slice(RECORD_BACKUP_LIMIT)) unlinkSync(join(directory, `${old}.db`));
    syncDirectory(directory);
    outcome = "created";
  } catch (error) { outcome = backupFailure(error); }
  finally {
    if (staging) try { removeStaging(staging, date); } catch { /* Never a published copy. */ }
    if (claim !== undefined) {
      try { writeFileSync(claim, `${outcome}\n`); } catch { /* The background log can still report it. */ }
      try { closeSync(claim); } catch { /* Best effort. */ }
    }
    unlock?.();
  }
  return outcome;
}
