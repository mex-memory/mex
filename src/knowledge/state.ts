import { createHash } from "node:crypto";
import { RecordReader, type RecordWriter } from "../record/index.js";
import { EntryIdSchema, isLearnedEntry, KNOWLEDGE_LIMITS, KnowledgeError, serializeEntry, validateEntry, type KnowledgeEntry } from "./entry.js";
import { LEARNED_TRIAL_LABEL } from "../learn-deeper/trial-outcomes.js";

const RETIRED = "knowledge.retired.";
export const KEPT_PREFIX = "knowledge.kept.";
/**
 * What MEX keeps of an item when it's retired: its one line for the Forgotten
 * list, and for a trial the whole entry as it was, so the person can restore it.
 */
export interface KeptItem { one_line: string; kind: string; trial?: true; raw?: string }
export type Retirement = NonNullable<KnowledgeEntry["mex"]["retired"]>;
export interface Tombstone { id: string; retired: Retirement; claim_hash: string; }

/** Bounded local metadata reads, including when a corrupt row has a huge value. */
export function localSettings(reader: RecordReader | RecordWriter, scope: string, prefix: string, maxValueBytes = 32768): Array<{ key: string; value: string }> {
  const result: Array<{ key: string; value: string }> = [];
  let after = "", bytes = 0;
  while (true) {
    const sql = "SELECT CASE WHEN length(key)<=256 THEN key ELSE NULL END key,CASE WHEN length(CAST(value AS BLOB))<=? THEN value ELSE NULL END value FROM settings WHERE scope=? AND key LIKE ? AND key>? ORDER BY key LIMIT 64";
    const page = reader instanceof RecordReader ? reader.all<{ key: string | null; value: string | null }>(sql, maxValueBytes, scope, `${prefix}%`, after)
      : reader.db.prepare(sql).all(maxValueBytes, scope, `${prefix}%`, after) as Array<{ key: string | null; value: string | null }>;
    for (const row of page) {
      if (result.length >= KNOWLEDGE_LIMITS.entries || row.key === null || row.value === null) throw new KnowledgeError("STORE_LIMIT", "Local knowledge state exceeds its scan limit.");
      bytes += Buffer.byteLength(row.value);
      if (bytes > KNOWLEDGE_LIMITS.scanBytes) throw new KnowledgeError("STORE_LIMIT", "Local knowledge state exceeds its byte limit.");
      result.push({ key: row.key, value: row.value });
    }
    if (page.length < 64) return result;
    after = result.at(-1)!.key;
  }
}

export function retiredClaimHashes(reader: RecordReader | RecordWriter, projectId: string): Set<string> {
  return new Set(localSettings(reader, projectId, RETIRED, 8192).map(row => {
    try {
      const marker = JSON.parse(row.value) as Tombstone;
      if (row.key !== RETIRED + marker.id || !EntryIdSchema.safeParse(marker.id).success || !/^sha256:[a-f0-9]{64}$/u.test(marker.claim_hash)) throw new Error("Invalid tombstone");
      return marker.claim_hash;
    } catch { throw new KnowledgeError("INVALID_STATE", "A retirement record is invalid."); }
  }));
}

/** Local suppression survives restored entry files and follows project-ID promotion. */
export function retiredIds(reader: RecordReader | undefined, projectId: string): Set<string> {
  if (!reader) return new Set();
  const rows = reader.all<{ key: string }>(
    "SELECT key FROM settings WHERE scope=? AND key LIKE 'knowledge.retired.%' ORDER BY key LIMIT ?",
    projectId, KNOWLEDGE_LIMITS.entries + 1,
  );
  if (rows.length > KNOWLEDGE_LIMITS.entries) throw new KnowledgeError("STORE_LIMIT", "Knowledge tombstones exceed the scan limit.");
  return new Set(rows.map(row => row.key.slice(RETIRED.length)));
}

export function claimHash(text: string): string {
  return `sha256:${createHash("sha256").update(text.normalize("NFKC").trim().replace(/\s+/gu, " ")).digest("hex")}`;
}

export function tombstone(writer: RecordWriter, projectId: string, id: string): Tombstone | undefined {
  const value = writer.setting(projectId, RETIRED + id);
  if (value === undefined) return undefined;
  try {
    const parsed = JSON.parse(value) as Tombstone;
    if (parsed.id !== id || !/^sha256:[a-f0-9]{64}$/u.test(parsed.claim_hash)
      || !parsed.retired || typeof parsed.retired.reason !== "string" || typeof parsed.retired.by !== "string"
      || !/^\d{4}-\d{2}-\d{2}$/u.test(parsed.retired.at)) throw new Error("Invalid tombstone");
    return parsed;
  } catch { throw new KnowledgeError("INVALID_STATE", "The entry's local retirement record is invalid; it remains hidden."); }
}

/** Must be called in the writer's transaction. Only a dropped trial can come back, through restoreDropped. */
export function saveTombstone(writer: RecordWriter, projectId: string, entry: KnowledgeEntry, retired: Retirement): Tombstone {
  if (!EntryIdSchema.safeParse(entry.mex.id).success) throw new KnowledgeError("INVALID_ID", "Invalid entry id.");
  validateEntry({ ...entry, mex: { ...entry.mex, status: "retired", retired } });
  const fresh = writer.setting(projectId, RETIRED + entry.mex.id) === undefined;
  const marker = saveHashedTombstone(writer, projectId, { id: entry.mex.id, retired, claim_hash: claimHash(entry.text) });
  if (fresh) saveKept(writer, projectId, entry);
  return marker;
}

function saveKept(writer: RecordWriter, projectId: string, entry: KnowledgeEntry): void {
  const trial = entry.mex.status === "active" && isLearnedEntry(entry.mex) && Boolean(entry.mex.source.label?.startsWith(LEARNED_TRIAL_LABEL));
  const kept: KeptItem = { one_line: entry.mex.one_line, kind: entry.mex.kind, ...(trial ? { trial: true as const, raw: serializeEntry(entry) } : {}) };
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(projectId, KEPT_PREFIX + entry.mex.id, JSON.stringify(kept));
}

/** A trial the person dropped (not one they marked wrong) that MEX kept whole. */
export function restorableTrial(kept: KeptItem | undefined, marker: { retired?: { by?: unknown } } | undefined): kept is KeptItem & { raw: string } {
  return Boolean(kept?.trial && kept.raw && marker?.retired?.by === "mex forget");
}

/** The kept copy of a retired item, or undefined when none was kept or it can't be read. */
export function readKept(value: string | undefined | null): KeptItem | undefined {
  if (!value || Buffer.byteLength(value) > KNOWLEDGE_LIMITS.entryBytes + 4096) return undefined;
  try {
    const parsed = JSON.parse(value) as KeptItem;
    if (typeof parsed?.one_line !== "string" || typeof parsed.kind !== "string") return undefined;
    if (parsed.raw !== undefined && (typeof parsed.raw !== "string" || parsed.trial !== true)) return undefined;
    return parsed;
  } catch { return undefined; }
}
/** Hint expiry can finish even if the disposable hint copy is already missing. */
export function saveHashedTombstone(writer: RecordWriter, projectId: string, marker: Tombstone): Tombstone {
  if (!EntryIdSchema.safeParse(marker.id).success || !/^sha256:[a-f0-9]{64}$/u.test(marker.claim_hash)
    || !marker.retired.reason.trim() || marker.retired.reason.length > 2048 || !marker.retired.by.trim()
    || !/^\d{4}-\d{2}-\d{2}$/u.test(marker.retired.at)) throw new KnowledgeError("INVALID_STATE", "Invalid retirement metadata.");
  writer.db.prepare("INSERT OR IGNORE INTO settings(scope,key,value) VALUES(?,?,?)")
    .run(projectId, RETIRED + marker.id, JSON.stringify(marker));
  return tombstone(writer, projectId, marker.id)!;
}
