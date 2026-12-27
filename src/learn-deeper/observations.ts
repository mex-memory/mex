import type { DatabaseSync } from "node:sqlite";
import { learningRunPrefix } from "../record/learning-rows.js";
import { Observation } from "./triage.js";

// Bound each read and the idle project cache. An approved run may need more
// than one writer page before its oldest checked observations can be dropped.
const MAX_ROWS = 10_000;
const ACTIVE = "observation-pages";
const DEFAULT_DAYS = 730;
const DAY = 86_400_000;

export interface StoredObservation extends Observation { normId?: string; forgotten: boolean }

export function readObservations(db: DatabaseSync, project: string, after: string, unbackedOnly = false): StoredObservation[] {
  return observationPage(db, project, after, undefined, unbackedOnly).items;
}

/** Use the last row, never an offset. Other work may add rows while this job waits. */
export function observationPage(db: DatabaseSync, project: string, after: string,
  cursor?: { at: string; id: string }, unbackedOnly = false) {
  const rows = db.prepare(`SELECT id,at,payload,norm_id,forgotten FROM learning_observations
    WHERE project_id=? AND at>=? AND (?=0 OR (norm_id IS NULL AND forgotten=0))
    ${cursor ? "AND (at<? OR (at=? AND id>?))" : ""}
    ORDER BY at DESC,id LIMIT ?`).all(project, after, Number(unbackedOnly),
    ...(cursor ? [cursor.at, cursor.at, cursor.id] : []), MAX_ROWS + 1);
  const last = rows.length > MAX_ROWS ? rows[MAX_ROWS - 1] : undefined;
  if (last) rows.pop();
  const items = rows.reverse().flatMap(row => {
    try {
      const parsed = Observation.safeParse(JSON.parse(String(row.payload)));
      return parsed.success ? [{ ...parsed.data, normId: typeof row.norm_id === "string" ? row.norm_id : undefined,
        forgotten: row.forgotten === 1 }] : [];
    } catch { return []; }
  });
  return { items, next: last && { at: String(last.at), id: String(last.id) } };
}

export function observationCutoff(now: number, setting?: string | null): string {
  const days = Number(setting);
  return new Date(now - (Number.isInteger(days) && days >= 1 && days <= DEFAULT_DAYS ? days : DEFAULT_DAYS) * DAY).toISOString();
}

/** The caller holds the publication or job writer transaction. A replay cannot restore a forgotten observation. */
/** Returns the ids this call added, so a cancelled run can take them back out. */
export function saveObservations(db: DatabaseSync, project: string, observations: readonly Observation[], cutoff: string, fullRun?: string): string[] {
  // The marker is cleared with the run's other temporary rows, even on failure
  // or cancellation. Concurrent weekly work must not evict an active page.
  if (fullRun && observations.length) db.prepare("INSERT OR IGNORE INTO settings(scope,key,value) VALUES(?,?,'true')")
    .run(project, learningRunPrefix(fullRun) + ACTIVE);
  const insert = db.prepare(`INSERT INTO learning_observations(project_id,id,at,payload)
    VALUES(?,?,?,?) ON CONFLICT(project_id,id) DO NOTHING`);
  const added: string[] = [];
  for (const observation of observations) if (observation.at >= cutoff) {
    if (insert.run(project, observation.id, observation.at, JSON.stringify(observation)).changes) added.push(observation.id);
  }
  db.prepare("DELETE FROM learning_observations WHERE project_id=? AND at<?").run(project, cutoff);
  trimObservations(db, project);
  return added;
}

export function trimObservations(db: DatabaseSync, project: string): void {
  if (db.prepare("SELECT 1 FROM settings WHERE scope=? AND key GLOB ? LIMIT 1")
    .get(project, learningRunPrefix("*") + ACTIVE)) return;
  db.prepare(`DELETE FROM learning_observations WHERE project_id=? AND id IN (
    SELECT id FROM learning_observations WHERE project_id=? ORDER BY at DESC,id LIMIT -1 OFFSET ?
  )`).run(project, project, MAX_ROWS);
}

export function supportObservations(db: DatabaseSync, project: string, normId: string, ids: readonly string[]): void {
  const update = db.prepare(`UPDATE learning_observations SET norm_id=?
    WHERE project_id=? AND id=? AND forgotten=0 AND (norm_id IS NULL OR norm_id=?)`);
  for (const id of ids) update.run(normId, project, id, normId);
}

export function forgetObservations(db: DatabaseSync, project: string, normId: string): void {
  db.prepare("UPDATE learning_observations SET forgotten=1 WHERE project_id=? AND norm_id=?").run(project, normId);
}

export function clearObservations(db: DatabaseSync, project?: string): void {
  if (project === undefined) db.prepare("DELETE FROM learning_observations").run();
  else db.prepare("DELETE FROM learning_observations WHERE project_id=?").run(project);
}
