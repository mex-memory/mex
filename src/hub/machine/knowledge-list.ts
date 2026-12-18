import { createHash } from "node:crypto";
import {
  MachineKnowledgeAudienceSchema, MachineKnowledgeKindSchema, MachineKnowledgeStatusSchema, MachineKnowledgeSourceSchema,
  type MachineKnowledgeItemSchema, type MachineKnowledgePageSchema,
} from "@mex/hub-contracts/machine";
import { z } from "zod";
import { EntryIdSchema, KNOWLEDGE_LIMITS } from "../../knowledge/entry.js";
import { compareRecallItems, recallWords, type RecallItem } from "../../knowledge/store.js";
import { openRecordReadOnly } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import type { KnowledgeData } from "./knowledge.js";
import type { KnowledgeSearch, RecallRanking } from "./knowledge-search.js";
import { PROJECT_ID, type Audience, type KnowledgeRow, type KnowledgeSnapshot } from "./knowledge-snapshot.js";
import { readStore } from "./read.js";
import { HubRequestError } from "./security.js";

const querySchema = z.object({
  repo: z.string().regex(PROJECT_ID).optional(),
  q: z.string().trim().max(KNOWLEDGE_LIMITS.queryCharacters).default(""),
  kind: MachineKnowledgeKindSchema.optional(),
  audience: MachineKnowledgeAudienceSchema.optional(),
  status: MachineKnowledgeStatusSchema.or(z.literal("proposed")).optional(),
  source: MachineKnowledgeSourceSchema.optional(),
  trial: z.literal("true").optional(),
  area: z.string().min(1).max(512).optional(),
  cursor: z.string().min(1).max(384).optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/u).transform(Number).pipe(z.number().max(100)).optional(),
});
const cursorSchema = z.object({
  generation: z.string(),
  filter: z.string(),
  after: z.string().min(1).max(120),
}).strict();
type Item = z.infer<typeof MachineKnowledgeItemSchema>;

export function badKnowledgeRequest(detail: string) {
  return new HubRequestError(400, "INVALID_REQUEST", "Invalid Knowledge request", detail);
}

export function knowledgeMissing(detail = "That item may have been forgotten or moved.") {
  return new HubRequestError(404, "INVALID_REQUEST", "Knowledge item unavailable", detail);
}

export const knowledgeChanged = () => new HubRequestError(409, "KNOWLEDGE_CHANGED", "Knowledge changed", "Start again at the first page.");

export const repoMissing = () => new HubRequestError(404, "INVALID_REQUEST", "Repo not found", "Choose a repo registered with mex.");

export function ensureRepo(location: LocationOptions, repoId: string | undefined) {
  if (repoId === undefined) return;
  if (!PROJECT_ID.test(repoId)) throw badKnowledgeRequest("Choose a registered repo.");
  if (!readStore(openRecordReadOnly, location, (reader) => reader?.project(repoId))) {
    throw repoMissing();
  }
}

export function parseKnowledgeKey(key: string): { repoId: string; audience: Audience; id: string } {
  const [repoId, audience, id, ...rest] = key.split(":");
  if (rest.length || !PROJECT_ID.test(repoId) || !MachineKnowledgeAudienceSchema.safeParse(audience).success || !EntryIdSchema.safeParse(id).success) {
    throw badKnowledgeRequest("Choose an item with a valid ID.");
  }
  return { repoId, audience: audience as Audience, id };
}

export const emptyStatusCounts = () => ({ upToDate: 0, codeChanged: 0, outOfDate: 0, notChecked: 0 });

export function* scopedRows(snapshot: KnowledgeSnapshot | undefined, repo?: string) {
  if (!snapshot) return;
  if (repo) yield* snapshot.projects.get(repo)?.rows.values() ?? [];
  else for (const project of snapshot.projects.values()) yield* project.rows.values();
}

export function partialNotes(snapshot: KnowledgeSnapshot | undefined, repo?: string, usage = snapshot?.usagePartial) {
  const notes: Array<{ repoId?: string; note: string }> = [];
  if (snapshot?.partial) notes.push({ note: snapshot.partial });
  if (usage) notes.push({ note: usage });
  for (const [repoId, project] of snapshot?.projects ?? []) {
    if (project.partial && (!repo || repo === repoId)) notes.push({ repoId, note: project.partial });
  }
  return notes.length ? notes : undefined;
}

export function itemSummary({ key, id, repoId, audience, kind, oneLine, scope, revision, checkout, status, lastUsedAt, origin, trial, proposal, givenIn7Days, useCount30Days }: KnowledgeRow): Item {
  return { key, id, repoId, audience, kind, oneLine, scope, revision, checkout, status, lastUsedAt, origin, trial, proposal, givenIn7Days, useCount30Days };
}

export function compareRows(a: KnowledgeRow, b: KnowledgeRow): number {
  return (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? "") || a.oneLine.localeCompare(b.oneLine) || a.key.localeCompare(b.key);
}

const ordered = new WeakMap<KnowledgeSnapshot, Map<string, KnowledgeRow[]>>();
function orderedRows(snapshot: KnowledgeSnapshot | undefined, repo?: string): readonly KnowledgeRow[] {
  if (!snapshot) return [];
  let cache = ordered.get(snapshot);
  if (!cache) ordered.set(snapshot, cache = new Map());
  const key = repo ?? "";
  let rows = cache.get(key);
  if (!rows) {
    rows = [...scopedRows(snapshot, repo)].sort(compareRows);
    cache.set(key, rows);
  }
  return rows;
}

const levels = { onlyYou: "personal", team: "team", hint: "hint" } as const;

/**
 * Merge each repo's recall results into one list: every repo keeps recall's
 * own order, and at each step the repo whose next result has the best score
 * goes next. Results without a score (recall's plain order, when its ranker
 * finds nothing) follow the scored ones, taken in recall's plain order.
 */
export function mergeRecallRankings(ranked: RecallRanking | undefined, level: (repoId: string, id: string) => Pick<RecallItem, "level" | "created" | "id"> | undefined): string[] {
  const queues = [...ranked ?? []].map(([repoId, hits]) => ({ repoId, hits, next: 0 }));
  const merged: string[] = [];
  const head = (queue: typeof queues[number]) => queue.hits[queue.next];
  for (;;) {
    let best: typeof queues[number] | undefined;
    for (const queue of queues) {
      const hit = head(queue);
      if (!hit) continue;
      if (!best) { best = queue; continue; }
      const current = head(best)!;
      // A missing score (recall's plain order) ranks below any score.
      const score = hit.score ?? -Infinity, bestScore = current.score ?? -Infinity;
      const mine = level(queue.repoId, hit.id), theirs = level(best.repoId, current.id);
      const better = score !== bestScore ? score > bestScore
        : plainBefore(mine, theirs) || !plainBefore(theirs, mine) && queue.repoId < best.repoId;
      if (better) best = queue;
    }
    if (!best) return merged;
    merged.push(`${best.repoId}:${head(best)!.id}`);
    best.next++;
  }
}

function plainBefore(a: Pick<RecallItem, "level" | "created" | "id"> | undefined, b: Pick<RecallItem, "level" | "created" | "id"> | undefined): boolean {
  if (!a || !b) return Boolean(a);
  return compareRecallItems(a, b) < 0;
}

/**
 * A search orders its matches the way mex recall does: recall's own results
 * first, merged across repos by score, then the other matches (a word still
 * being typed) in recall's plain order. Out-of-date matches are left out, as
 * recall leaves them out, unless the person filters for them.
 */
function searchOrder(matches: readonly KnowledgeRow[], ranked: RecallRanking | undefined) {
  const recallRow = (row: KnowledgeRow) => ({ level: levels[row.audience], created: row.created, id: row.id });
  const byRepoId = new Map(matches.map(row => [`${row.repoId}:${row.id}`, row]));
  const merged = mergeRecallRankings(ranked, (repoId, id) => { const row = byRepoId.get(`${repoId}:${id}`); return row && recallRow(row); });
  const rank = new Map(merged.map((key, index) => [key, index]));
  const position = (row: KnowledgeRow) => rank.get(`${row.repoId}:${row.id}`) ?? Infinity;
  return (a: KnowledgeRow, b: KnowledgeRow) => position(a) - position(b)
    || compareRecallItems(recallRow(a), recallRow(b)) || a.key.localeCompare(b.key);
}

export async function readKnowledgePage(data: KnowledgeData, query: Record<string, string>, search?: KnowledgeSearch): Promise<z.infer<typeof MachineKnowledgePageSchema>> {
  const parsed = querySchema.safeParse(query);
  if (!parsed.success) throw badKnowledgeRequest("Check the search, filters, and page size.");
  const { repo, q, kind, audience, status, area, source, trial, cursor, limit = 50 } = parsed.data;
  ensureRepo(data.location, repo);
  const { snapshot, generation, generatedAt, updatingSince } = data.get();
  const filter = createHash("sha256").update(JSON.stringify([repo, q, kind, audience, status, area, source, trial])).digest("base64url");
  const words = recallWords(q);
  const counts: z.infer<typeof MachineKnowledgePageSchema>["counts"] = { status: emptyStatusCounts(), kind: {}, audience: {} };
  let after: KnowledgeRow | undefined;
  if (cursor) {
    const decoded = decodeCursor(cursor);
    if (decoded.generation !== generation) throw knowledgeChanged();
    if (decoded.filter !== filter) throw badKnowledgeRequest("The page cursor belongs to a different search.");
    const { repoId } = parseKnowledgeKey(decoded.after);
    after = snapshot?.projects.get(repoId)?.rows.get(decoded.after);
    if (!after) throw badKnowledgeRequest("Start again at the first page.");
  }
  const searching = Boolean(q) && words.length > 0;
  const matches: KnowledgeRow[] = [];
  let total = 0, heldBack = 0;
  for (const row of orderedRows(snapshot, repo)) {
    // A suggested rule awaits a decision. It has no saved code check yet.
    if (Boolean(row.proposal) !== (status === "proposed")) continue;
    if (!row.proposal) counts.status[row.status]++;
    counts.kind[row.kind] = (counts.kind[row.kind] ?? 0) + 1;
    counts.audience[row.audience] = (counts.audience[row.audience] ?? 0) + 1;
    if (kind && row.kind !== kind || audience && row.audience !== audience && !(audience === "onlyYou" && row.audience === "hint") || area && !row.scope.includes(area)) continue;
    if (status && status !== "proposed" && row.status !== status || source && row.origin !== source || trial && !row.trial) continue;
    // Recall's words, but a word may still be half typed: "check" also finds "checkout".
    if (q && row.id !== q && (!words.length || !words.every((word) => row.search.includes(" " + word)))) continue;
    if (searching && !row.proposal && row.status === "outOfDate" && status !== "outOfDate" && row.id !== q) { heldBack++; continue; }
    total++;
    if (searching) matches.push(row);
    else if (matches.length <= limit && (!after || compareRows(row, after) > 0)) matches.push(row);
  }
  // Rank only the repos with a match, in one worker; all repos merge by recall's score.
  const order = searching ? searchOrder(matches, await search?.ranked(generation, [...new Set(matches.map(row => row.repoId))], q)) : compareRows;
  const sorted = searching ? matches.sort(order).filter(row => !after || order(row, after) > 0).slice(0, limit + 1) : matches;
  const page = sorted.slice(0, limit);
  return {
    items: page.map((row) => ({ ...itemSummary(row), givenIn7Days: row.givenIn7Days ?? 0, useCount30Days: row.useCount30Days ?? 0 })),
    total, counts, generatedAt, updatingSince, partial: partialNotes(snapshot, repo),
    ...(searching ? { heldBack } : {}),
    nextCursor: sorted.length > limit
      ? Buffer.from(JSON.stringify({ generation, filter, after: page.at(-1)!.key })).toString("base64url") : null,
  };
}

function decodeCursor(cursor: string): z.infer<typeof cursorSchema> {
  try { return cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))); }
  catch { throw badKnowledgeRequest("The page cursor is invalid."); }
}
