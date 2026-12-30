/**
 * Code facts age as the code moves on. Over the newest 400 landed changes of Hono, novu, django,
 * flask and requests, pairs re-mined before each change were right 274 times in 346 hints (0.79),
 * against 168 in 220 (0.76) for pairs mined once before them: equal or better precision and 63%
 * more correct hints (scripts/measure-change-together.ts). So the background process re-reads a
 * project's history when the checkout its facts came from has a new HEAD, at most once per
 * REMINE_MS. Only projects already mined (by `mex`) are refreshed.
 */
import { runGit } from "../../git-run.js";
import type { RecordWriter } from "../../record/index.js";
import type { EnqueueOptions, EnqueueResult } from "../../record/jobs.js";
import { automaticWorkEnabled } from "../../controls/index.js";
import { readFactFile } from "../facts.js";
import type { CodeFactsFile } from "./job.js";

/** The shortest gap between two re-reads of one project's history. */
export const REMINE_MS = 10 * 60_000;
/** Projects checked per pass; the background process passes once a minute. */
const MAX_PROJECTS = 32;

export type HeadReader = (checkout: string) => string | undefined;
const readHead: HeadReader = checkout => {
  const result = runGit({ args: ["-C", checkout, "rev-parse", "-q", "--verify", "HEAD"] });
  if (result.kind !== "ok") return undefined;
  return result.stdout.trim() || undefined;
};

/** Bumped when the entries made from the same facts change, so the next run proposes them again. */
export const ENTRIES_VERSION = 3;
/** Project setting: `{head, version, complete}` of the last time code facts were proposed as entries. */
export const ENTRIES_KEY = "code-facts.entries";

export interface EntriesProposed { head?: string; version?: number; complete?: boolean; }
type SettingsReader = { setting(scope: string, key: string): string | undefined };
export function readEntriesProposed(writer: SettingsReader, projectId: string): EntriesProposed | undefined {
  try {
    const value = JSON.parse(writer.setting(projectId, ENTRIES_KEY) ?? "null") as Record<string, unknown> | null;
    if (!value || typeof value !== "object") return undefined;
    const version = typeof value.version === "number" ? value.version : undefined;
    return {
      head: typeof value.head === "string" ? value.head : undefined,
      version,
      // Current receipts must say complete:true. Older receipts omitted the flag.
      complete: version === ENTRIES_VERSION ? value.complete === true : value.complete !== false,
    };
  } catch { return undefined; }
}

/** A newer ENTRIES_VERSION receipt owns the project, at any HEAD or checkout. */
export function newerEntriesProducer(writer: SettingsReader, projectId: string): boolean {
  const version = readEntriesProposed(writer, projectId)?.version;
  return typeof version === "number" && version > ENTRIES_VERSION;
}
const GENERATED_SIGNALS = new Set(["marker", "gitattributes", "history"]);

/** A repo-relative file path the miner could have written. Empty, absolute and `..` paths are not. */
function cachedPath(path: unknown): path is string {
  if (typeof path !== "string" || !path) return false;
  if (/[\\\x00-\x1f\u007f]/u.test(path) || path.startsWith("/") || /^[A-Za-z]:/u.test(path)) return false;
  return path.split("/").every(part => part.length > 0 && part !== "." && part !== "..");
}

/** Cached `generated` rows, or undefined when the v1 file is missing, malformed, or uses an unknown signal. */
export function cachedGenerated(facts: unknown): Array<{ path: string; signal: string }> | undefined {
  if (!facts || typeof facts !== "object") return undefined;
  const generated = (facts as { generated?: unknown }).generated;
  if (!Array.isArray(generated)) return undefined;
  const rows: Array<{ path: string; signal: string }> = [];
  for (const item of generated) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const path = (item as { path?: unknown }).path;
    const signal = (item as { signal?: unknown }).signal;
    if (!cachedPath(path) || typeof signal !== "string" || !GENERATED_SIGNALS.has(signal)) return undefined;
    rows.push({ path, signal });
  }
  return rows;
}

/** Old caches may still list files classified only from history co-change. */
function cacheHasHistoryHints(facts: { generated?: unknown }): boolean {
  return cachedGenerated(facts)?.some(item => item.signal === "history") === true;
}

/** True when this version can reuse the cached facts without reading `generated` unsafely. */
export function cacheReady(facts: CodeFactsFile): boolean {
  return cachedGenerated(facts) !== undefined && !cacheHasHistoryHints(facts)
    && Array.isArray(facts.change_together) && Array.isArray(facts.layer_rules);
}

/**
 * The HEAD whose entries this process should leave alone: proposed in full by this
 * version. A future ENTRIES_VERSION owns the whole project and is checked separately.
 */
export function entriesProposedAt(writer: SettingsReader, projectId: string): string | undefined {
  const value = readEntriesProposed(writer, projectId);
  if (!value?.head || typeof value.version !== "number") return undefined;
  if (value.version > ENTRIES_VERSION) return value.head;
  return value.version === ENTRIES_VERSION && value.complete ? value.head : undefined;
}
/**
 * Entries this version still needs to propose: none yet (facts mined before entries existed),
 * an older ENTRIES_VERSION, a receipt for a different HEAD, or a same-HEAD run that failed
 * or stayed incomplete. A future ENTRIES_VERSION is left alone, even when incomplete.
 */
function entriesNeedRetry(writer: SettingsReader, projectId: string, factsHead: string): boolean {
  const value = readEntriesProposed(writer, projectId);
  if (typeof value?.version === "number" && value.version > ENTRIES_VERSION) return false;
  return value?.version === undefined || value.version < ENTRIES_VERSION || value.complete !== true || value.head !== factsHead;
}

/**
 * Queue a code-facts job for every project whose mined checkout has moved on, or whose facts
 * this version hasn't yet proposed as entries. Returns how many were queued.
 */
export function queueStaleCodeFacts(
  writer: RecordWriter,
  queue: (writer: RecordWriter, options: EnqueueOptions) => EnqueueResult,
  now = Date.now(),
  head: HeadReader = readHead,
): number {
  let queued = 0;
  const rows = writer.db.prepare("SELECT DISTINCT project_id FROM checkouts WHERE state='on' AND provisional IS NULL LIMIT ?")
    .all(MAX_PROJECTS) as Array<{ project_id: string }>;
  for (const { project_id: projectId } of rows) {
    // A newer producer owns the project. Skip before the cache, HEAD, or a second checkout can schedule a rewrite.
    if (newerEntriesProducer(writer, projectId)) continue;
    const facts = readFactFile<CodeFactsFile>(writer.location, projectId, "code-facts.json");
    if (!facts?.checkout || facts.skipped || !facts.head) continue;
    const built = Date.parse(facts.built_at);
    if (!Number.isFinite(built) || now - built < REMINE_MS) continue;
    const checkout = writer.db.prepare("SELECT state FROM checkouts WHERE project_id=? AND path=?").get(projectId, facts.checkout) as { state: string } | undefined;
    if (checkout?.state !== "on" || !automaticWorkEnabled(writer, projectId, now)) continue;
    const current = head(facts.checkout);
    if (!current || (current === facts.head && !entriesNeedRetry(writer, projectId, facts.head) && cacheReady(facts))) continue;
    if (!queue(writer, { kind: "code-facts", projectId, params: { checkout: facts.checkout } }).existing) queued++;
  }
  return queued;
}
