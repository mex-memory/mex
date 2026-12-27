import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const reviewReadPrefix = "learning.review-read.";

export function clearReviewRead(db: DatabaseSync, project?: string): void {
  if (project) db.prepare("DELETE FROM settings WHERE scope=? AND key GLOB ?").run(project, reviewReadPrefix + "*");
  else db.prepare("DELETE FROM settings WHERE key GLOB ?").run(reviewReadPrefix + "*");
}

const pendingKey = "learning.deep.cleanup";
const changed = new WeakSet<DatabaseSync>();

export const learningRunPrefix = (jobId: string) => `learning.deep.v2.${jobId}.`;
/** A model reply that could not be read. A run row, so it ends with its job. */
export const UNPARSED_REPLY = "recent.unparsed";
const legacyReplyPrefix = "learning.deep.recent.unparsed.";

function scheduleCheckpoint(db: DatabaseSync): void {
  db.prepare("INSERT INTO settings VALUES('global',?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(pendingKey, randomUUID());
  changed.add(db);
}

/** Keep the deletion and checkpoint intent in the same transaction. */
export function clearLearningRows(db: DatabaseSync, project: string, jobId: string, ending = false): boolean {
  const prefix = learningRunPrefix(jobId);
  // The final '.' sorts immediately before '/', letting the primary key bound the delete.
  const deleted = db.prepare("DELETE FROM settings WHERE scope=? AND key>=? AND key<?")
    .run(project, prefix, prefix.slice(0, -1) + "/");
  // The terminal hook runs before the job's new state reaches the database.
  const legacy = ending && db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, legacyReplyPrefix + jobId);
  if (!deleted.changes && (!legacy || !legacy.changes)) return false;
  scheduleCheckpoint(db);
  return true;
}

/** Older builds left a second copy outside the run. Only reclaim confirmed finished jobs. */
export function clearFinishedLegacyReplies(db: DatabaseSync, terminal: readonly string[]): void {
  const rows = db.prepare(`SELECT s.scope,s.key FROM jobs j JOIN settings s
    ON s.scope=j.project_id AND s.key=? || j.id
    WHERE j.kind IN ('learn-deeper','learn-deeper-weekly') AND j.state IN (${terminal.map(() => "?").join(",")})`)
    .all(legacyReplyPrefix, ...terminal);
  if (!rows.length) return;
  const remove = db.prepare("DELETE FROM settings WHERE scope=? AND key=?");
  for (const row of rows) remove.run(row.scope, row.key);
  scheduleCheckpoint(db);
}

/**
 * Drop every kept unreadable model reply, whatever job it belongs to, and the
 * copies an earlier build kept outside the run rows. Uninstall calls this so
 * no raw model text stays behind an open job.
 */
export function clearUnparsedReplies(db: DatabaseSync): boolean {
  const deleted = db.prepare("DELETE FROM settings WHERE key GLOB ? OR key GLOB ?")
    .run(`learning.deep.v2.*.${UNPARSED_REPLY}`, legacyReplyPrefix + "*");
  if (!deleted.changes) return false;
  scheduleCheckpoint(db);
  return true;
}

/** Run outside the write transaction. A reader holding an old snapshot can delay truncation. */
export function checkpointLearningRows(db: DatabaseSync, retry = false): void {
  if (!changed.delete(db) && !retry) return;
  try {
    const pending = db.prepare("SELECT value FROM settings WHERE scope='global' AND key=?").get(pendingKey)?.value;
    if (pending === undefined) return;
    const timeout = Number(db.prepare("PRAGMA busy_timeout").get()!.timeout);
    db.exec("PRAGMA busy_timeout=0");
    try {
      if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0) {
        // Another writer may have scheduled a newer deletion after the checkpoint.
        db.prepare("DELETE FROM settings WHERE scope='global' AND key=? AND value=?").run(pendingKey, pending);
      }
    } finally { db.exec(`PRAGMA busy_timeout=${timeout}`); }
  } catch { /* A later background pass retries the durable intent. */ }
}
