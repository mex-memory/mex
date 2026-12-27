import { fileStat, hasSqliteHeader, lockRecordAccess, RecordRestorePending, restoreMarker } from "./access.js";
import { checkRecord, checkRecordSidecars, listRecordBackups, RecordSchemaNewer, regularFile, sqliteBusy, type RecordBackup } from "./backups.js";
import { recordLocation, type LocationOptions } from "./location.js";
import { interruptedRecordRestore } from "./restore.js";
import { openSqlite } from "./sqlite.js";

const messages = {
  RECORD_DB_MISSING: "The MEX database is missing.",
  RECORD_DB_BUSY: "The MEX database is busy. Try again shortly.",
  RECORD_DB_NEWER: "The database was written by a newer version of MEX. Upgrade MEX to read it.",
  RECORD_DB_UNREADABLE: "MEX could not read the database or it failed the integrity check.",
  RECORD_RESTORE_PENDING: "A database restore was interrupted. Finish it to reopen the database.",
} as const;

export type RecordDatabaseHealth = { readable: true } | {
  readable: false;
  code: keyof typeof messages;
  message: string;
  copies: RecordBackup[];
  copiesUnavailable?: true;
  pendingRestore?: { date: string; requestId: string };
};

/** On-demand diagnostic. It observes committed WAL data and verifies SQLite pages
 * without initializing or repairing the record. Copy dates are newest first.
 */
export function recordDatabaseHealth(options: LocationOptions = {}): RecordDatabaseHealth {
  const location = recordLocation({ ...options, create: false });
  const failure = (code: keyof typeof messages): RecordDatabaseHealth => {
    const result: Extract<RecordDatabaseHealth, { readable: false }> = { readable: false, code, message: messages[code], copies: [] };
    try { result.copies = listRecordBackups(options); }
    catch { result.copiesUnavailable = true; }
    if (code === "RECORD_RESTORE_PENDING") {
      try { result.pendingRestore = interruptedRecordRestore(location); } catch { /* The marker needs inspection. */ }
    }
    return result;
  };
  try {
    if (fileStat(restoreMarker(location.record))) return failure("RECORD_RESTORE_PENDING");
    if (!regularFile(location.record)) return failure("RECORD_DB_MISSING");
    const unlock = lockRecordAccess(location.record, "shared", 10);
    try {
      if (!hasSqliteHeader(location.record)) return failure("RECORD_DB_UNREADABLE");
      checkRecordSidecars(location.record);
      const db = openSqlite(location.record, true);
      try {
        db.exec("PRAGMA busy_timeout=10; BEGIN");
        checkRecord(db);
      } finally { db.close(); }
    } finally { unlock(); }
    return { readable: true };
  } catch (error) {
    if (error instanceof RecordRestorePending) return failure("RECORD_RESTORE_PENDING");
    if (error instanceof RecordSchemaNewer) return failure("RECORD_DB_NEWER");
    if (sqliteBusy(error)) return failure("RECORD_DB_BUSY");
    return failure("RECORD_DB_UNREADABLE");
  }
}
