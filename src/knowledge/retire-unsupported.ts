import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { automaticCheckoutEnabled } from "../controls/index.js";
import type { RecordWriter } from "../record/index.js";
import { realPath } from "../record/project.js";
import { newerEntriesProducer } from "../repo-start/history/freshness.js";
import { KNOWLEDGE_LIMITS, parseEntry, serializeEntry, type KnowledgeEntry } from "./entry.js";
import { containedDirectory, readEntryRevision } from "./files.js";
import { publishNotes, recoverNotes, snapshotNotes } from "./personal-store.js";
import { ownsEntryId, producer } from "./producers.js";
import { tombstone } from "./state.js";
import { isUnsupportedInference } from "./unsupported.js";

/** Distinct from a producer sweep so a later code-facts refresh cannot revive the id. */
export const UNSUPPORTED_RETIREMENT = Object.freeze({
  reason: "Unsupported automatic code-fact (v1).",
  by: "mex knowledge retire-unsupported.v1",
});

const GATE = "knowledge.gate.";
const NOTE = /^mx_[a-z0-9]{6,64}\.md$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const RECEIPT_BYTES = 256 << 10;
const FACTS = producer("code-facts");
const digestText = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const sqlField = (row: unknown, name: string): unknown =>
  row && typeof row === "object" ? (row as Record<string, unknown>)[name] : undefined;
const sqlInteger = (value: unknown): number | undefined => {
  const n = typeof value === "bigint" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

type Receipt = { raw: string; hash: string };
type Plan = { id: string; raw: string; revision: string; after: string; receipt: Receipt; finish: boolean };
type NoteFile = { content: string; size: number; revision: string };

function invalidReceiptJson(writer: RecordWriter, raw: string): boolean {
  try {
    if (sqlInteger(sqlField(writer.db.prepare("SELECT json_valid(?) AS valid").get(raw), "valid")) !== 1) return true;
    return !!writer.db.prepare(`SELECT 1 AS duplicate FROM json_tree(?)
      WHERE key IS NOT NULL GROUP BY parent, key HAVING COUNT(*) > 1 LIMIT 1`).get(raw);
  } catch { return true; }
}

function publication(writer: RecordWriter, project: string, id: string): Receipt | undefined {
  const raw = sqlField(writer.db.prepare(`SELECT CASE WHEN length(CAST(value AS BLOB))<=? THEN value ELSE NULL END AS value
    FROM settings WHERE scope=? AND key=?`).get(RECEIPT_BYTES, project, GATE + id), "value");
  if (typeof raw !== "string" || !raw || Buffer.byteLength(raw) > RECEIPT_BYTES || invalidReceiptJson(writer, raw)) return;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const hash = (value as { hash?: unknown }).hash, evidence = (value as { evidence?: unknown }).evidence;
    if (typeof hash !== "string" || !HASH.test(hash) || !Array.isArray(evidence) || evidence.length > 32
      || !evidence.every(ref => typeof ref === "string" ? ref.length > 0 && ref.length <= 512 : Number.isFinite(ref))) return;
    return { raw, hash };
  } catch { return; }
}

function exactFile(file: { content: string; size: number; revision: string }): boolean {
  return file.size === Buffer.byteLength(file.content);
}

function inverse(entry: KnowledgeEntry): KnowledgeEntry | undefined {
  if (entry.mex.status !== "retired" || entry.mex.retired?.by !== UNSUPPORTED_RETIREMENT.by
    || entry.mex.retired.reason !== UNSUPPORTED_RETIREMENT.reason) return;
  const { retired: _retired, ...mex } = entry.mex;
  try { return { text: entry.text, mex: { ...mex, status: "active" } }; } catch { return; }
}

function candidate(writer: RecordWriter, project: string, id: string, date: string, file: NoteFile): Plan | undefined {
  if (tombstone(writer, project, id) || !exactFile(file)) return;
  let entry: KnowledgeEntry;
  try { entry = parseEntry(file.content); } catch { return; }
  if (entry.mex.id !== id || entry.mex.source.producer !== "code-facts" || serializeEntry(entry) !== file.content) return;
  const receipt = publication(writer, project, id);
  if (!receipt) return;
  if (entry.mex.status === "active" && isUnsupportedInference(entry) && receipt.hash === "sha256:" + file.revision) {
    const after = serializeEntry({
      ...entry,
      mex: { ...entry.mex, status: "retired", retired: { ...UNSUPPORTED_RETIREMENT, at: date } },
    });
    if (Buffer.byteLength(after) > KNOWLEDGE_LIMITS.entryBytes) return;
    return { id, raw: file.content, revision: file.revision, after, receipt, finish: false };
  }
  const original = inverse(entry);
  if (!original || !isUnsupportedInference(original)) return;
  const restored = serializeEntry(original);
  if (receipt.hash !== digestText(restored) || receipt.hash === "sha256:" + file.revision) return;
  return { id, raw: file.content, revision: file.revision, after: file.content, receipt, finish: true };
}

function scan(writer: RecordWriter, project: string, dir: string, date: string, signal?: AbortSignal): { plans: Plan[]; bytes: number } | undefined {
  const names = readdirSync(dir).sort();
  if (names.length > KNOWLEDGE_LIMITS.entries) return;
  const plans: Plan[] = [];
  let bytes = 0;
  for (const name of names) {
    if (signal?.aborted) return;
    if (!NOTE.test(name)) return;
    const id = name.slice(0, -3);
    const file = readEntryRevision(join(dir, name));
    if (!file) return;
    bytes += file.size;
    if (bytes > KNOWLEDGE_LIMITS.scanBytes) return;
    const plan = candidate(writer, project, id, date, file);
    if (plan) plans.push(plan);
  }
  return { plans, bytes };
}

function pendingPublication(writer: RecordWriter, project: string): boolean {
  const parent = containedDirectory(writer.location.home, ["projects", project]);
  if (!parent) return false;
  try { lstatSync(join(parent, "notes.pending")); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}

/** Receipt ids name contained note files. Receipt JSON is never a path. */
function receiptId(key: string): string | undefined {
  if (!key.startsWith(GATE)) return;
  const id = key.slice(GATE.length);
  return ownsEntryId(id, FACTS) ? id : undefined;
}

/**
 * Read-only skip for a settled store. True means take the writer lock and run
 * the full scan: a candidate, pending recovery, or an incomplete preflight.
 * False means no owned unsupported inference needs repair.
 */
function repairNeeded(writer: RecordWriter, project: string, date: string, signal?: AbortSignal): boolean {
  if (pendingPublication(writer, project)) return true;
  // A newer code-facts.entries version owns the project at any HEAD.
  if (newerEntriesProducer(writer, project)) return false;
  const dir = containedDirectory(writer.location.home, ["projects", project, "notes"]);
  if (!dir) return false;
  const rows = writer.db.prepare(`SELECT CASE WHEN length(key)<=256 THEN key ELSE NULL END AS key,
    length(CAST(value AS BLOB)) AS bytes
    FROM settings WHERE scope=? AND key GLOB 'knowledge.gate.mx_fact*' ORDER BY key LIMIT ?`)
    .all(project, KNOWLEDGE_LIMITS.entries + 1);
  if (!Array.isArray(rows) || rows.length > KNOWLEDGE_LIMITS.entries) return true;
  let receiptBytes = 0, fileBytes = 0, files = 0;
  for (const row of rows) {
    if (signal?.aborted) return false;
    const key = sqlField(row, "key"), bytes = sqlInteger(sqlField(row, "bytes"));
    if (typeof key !== "string" || bytes === undefined || bytes > RECEIPT_BYTES) return true;
    receiptBytes += bytes;
    if (receiptBytes > KNOWLEDGE_LIMITS.scanBytes) return true;
    const id = receiptId(key);
    if (!id) continue;
    const file = readEntryRevision(join(dir, id + ".md"));
    if (!file) continue;
    files++;
    fileBytes += file.size;
    if (files > KNOWLEDGE_LIMITS.entries || fileBytes > KNOWLEDGE_LIMITS.scanBytes) return true;
    if (candidate(writer, project, id, date, file)) return true;
  }
  return false;
}

/**
 * Retire exact local untouched unsupported inferences. Missing or malformed
 * receipts, user edits, BOMs, team files and unrelated notes are left alone.
 * A newer code-facts.entries version owns the notes and gate receipts at any
 * HEAD, even when an older mined receipt still matches. Pending publications
 * are still recovered. A failed or incomplete scan writes nothing and stays
 * retryable.
 */
export function retireUnsupportedInferences(
  writer: RecordWriter, project: string, checkout: string, signal?: AbortSignal, now = new Date(),
): number {
  if (signal?.aborted || !automaticCheckoutEnabled(writer, project, checkout) || realPath(checkout) !== checkout) return 0;
  const date = now.toISOString().slice(0, 10);
  try { if (!repairNeeded(writer, project, date, signal)) return 0; }
  catch { /* Incomplete preflight falls through to the locked scan. */ }
  let locked = false;
  try {
    writer.db.exec("BEGIN IMMEDIATE");
    locked = true;
    recoverNotes(writer, project, true);
    if (!automaticCheckoutEnabled(writer, project, checkout) || realPath(checkout) !== checkout) {
      writer.db.exec("ROLLBACK");
      locked = false;
      return 0;
    }
    // Re-check under the write lock: a newer producer may have taken over after preflight.
    if (newerEntriesProducer(writer, project)) {
      writer.db.exec("ROLLBACK");
      locked = false;
      return 0;
    }
    const dir = containedDirectory(writer.location.home, ["projects", project, "notes"]);
    if (!dir) {
      writer.db.exec("ROLLBACK");
      locked = false;
      return 0;
    }
    const scanned = scan(writer, project, dir, date, signal);
    if (!scanned) {
      writer.db.exec("ROLLBACK");
      locked = false;
      return 0;
    }
    const { plans } = scanned;
    if (!plans.length) {
      writer.db.exec("ROLLBACK");
      locked = false;
      return 0;
    }
    let projected = scanned.bytes;
    for (const item of plans) {
      if (!item.finish) projected += Buffer.byteLength(item.after) - Buffer.byteLength(item.raw);
    }
    if (projected > KNOWLEDGE_LIMITS.scanBytes) {
      writer.db.exec("ROLLBACK");
      locked = false;
      return 0;
    }
    const retiring = plans.filter(item => !item.finish);
    if (newerEntriesProducer(writer, project)) throw new Error("newer");
    for (const item of plans) {
      if (signal?.aborted) throw new Error("aborted");
      const current = readEntryRevision(join(dir, item.id + ".md"));
      const receipt = publication(writer, project, item.id);
      if (!current || current.revision !== item.revision || !receipt || receipt.raw !== item.receipt.raw) throw new Error("changed");
    }
    const updateReceipts = () => {
      if (newerEntriesProducer(writer, project)) throw new Error("newer");
      for (const item of plans) {
        const nextHash = digestText(item.after);
        if (!writer.db.prepare("UPDATE settings SET value=json_set(value,'$.hash',?) WHERE scope=? AND key=? AND value=?")
          .run(nextHash, project, GATE + item.id, item.receipt.raw).changes) throw new Error("receipt");
      }
    };
    if (retiring.length) {
      const snapshot = snapshotNotes(writer, project);
      const next = new Map(snapshot.files);
      for (const item of retiring) next.set(item.id, item.after);
      publishNotes(writer, project, snapshot, next, updateReceipts, {
        locked: true,
        recoveryTargets: plans.map(item => item.id),
        validate: () => {
          if (newerEntriesProducer(writer, project)) throw new Error("newer");
          for (const item of plans) {
            const current = readEntryRevision(join(dir, item.id + ".md"));
            const receipt = publication(writer, project, item.id);
            if (!current || current.revision !== item.revision || !receipt || receipt.raw !== item.receipt.raw) {
              throw new Error("changed");
            }
          }
        },
      });
      locked = false;
      return plans.length;
    }
    updateReceipts();
    writer.db.exec("COMMIT");
    locked = false;
    return plans.length;
  } catch {
    if (locked) try { writer.db.exec("ROLLBACK"); } catch { /* The transaction already ended. */ }
    return 0;
  }
}
