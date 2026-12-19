import type { MachineHome } from "@mex/hub-contracts/machine";
import { setImmediate } from "node:timers/promises";
import { learnedRefused } from "../../knowledge/mutations.js";
import { isLearnedEntry, KNOWLEDGE_LIMITS, type KnowledgeEntry } from "../../knowledge/entry.js";
import { containedDirectory } from "../../knowledge/files.js";
import { entryInventory } from "../../knowledge/inventory.js";
import { learnedTrialKey } from "../../learn-deeper/pipeline.js";
import { retiredIds } from "../../knowledge/state.js";
import { openHooksReadOnly, openRecordReadOnly, recordLocation, type RecordReader } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { registeredProjectIds } from "./home-metrics.js";
import {
  activeCheckouts, checkCoverage, checkoutCollation, currentKnowledgeVerdict, emptyStatusCounts, knowledgeEditedAt, knowledgeStatus, mostRecentCheckout, readStore,
} from "./read.js";
import { compareReview, emptyReview, projectReview, REVIEW_BYTES, REVIEW_PROJECT_BYTES, REVIEW_READ_NOTE, type ProjectReview, type ReviewPoint } from "./review-snapshot.js";

export const NEEDS_LIMIT = 20;
export const HOME_SNAPSHOT_BUDGET_MS = 5_000;


type NeedsCount = MachineHome["needsCount"][string];
type Knowledge = MachineHome["knowledge"][string];
type Kind = keyof Knowledge["byKind"];
type ScopedEntry = { id: string; kind: Kind; level: "onlyYou" | "team"; coverage: ReturnType<typeof checkCoverage>; editedAt?: number };
interface ProjectSnapshot {
  review: ProjectReview;
  knowledge?: Knowledge;
}

export interface HomeSnapshot {
  generatedAt: string;
  review: { cards: ReviewPoint[]; partial?: string };
  projects: Map<string, ProjectSnapshot>;
}

function readKnowledge(reader: RecordReader, hooks: RecordReader | undefined, project: string, home: string, checkout: string | undefined, checkTime: () => void): Knowledge {
  const scan = entryInventory(retiredIds(reader, project), checkTime);
  const entries: ScopedEntry[] = [];
  const collect = (level: ScopedEntry["level"]) => ({ mex: { id, kind, checks, source } }: KnowledgeEntry) => {
    entries.push({ id, kind, level, coverage: checkCoverage(checks), editedAt: knowledgeEditedAt(source) });
  };
  let proposals = 0;
  scan(containedDirectory(home, ["projects", project, "notes"]), 0, collect("onlyYou"), (entry, raw) => {
    if (isLearnedEntry(entry.mex) && !learnedRefused(reader, project, entry, raw)) proposals++;
  });
  if (checkout) scan(containedDirectory(checkout, [".mex", "learned"]), 1, collect("team"));

  // A cached verdict for a checkless note must not advance the last code check.
  const ids = new Set(entries.filter(entry => entry.coverage !== "none").map(({ id }) => id));
  const verdictRows = hooks && checkout && ids.size ? hooks.all<{ entry_id: string; verdict: string; checked_at: string }>(`SELECT entry_id,verdict,checked_at FROM verdicts
    WHERE project_id=? AND checkout=? ${checkoutCollation} AND entry_id IN (SELECT value FROM json_each(?)) LIMIT ?`,
    project, checkout, JSON.stringify([...ids]), KNOWLEDGE_LIMITS.entries + 1) : [];
  if (verdictRows.length > KNOWLEDGE_LIMITS.entries) throw new Error("Home verdict scan limit exceeded");
  const verdicts = new Map(verdictRows.map(row => [row.entry_id, row]));
  const prefix = learnedTrialKey("");
  const trialIds = new Set(reader.all<{ id: string }>(`SELECT substr(key,?) AS id FROM settings
    WHERE scope=? AND key GLOB ? AND value='trial' LIMIT ?`,
  prefix.length + 1, project, prefix + "*", KNOWLEDGE_LIMITS.entries + 1).map(({ id }) => id));
  let latest = -Infinity;
  const knowledge: Knowledge = { ...emptyStatusCounts(), total: entries.length, onlyYou: 0, team: 0, byKind: {}, onTrial: 0, proposals };
  for (const { id, kind, level, coverage, editedAt } of entries) {
    checkTime();
    const saved = coverage !== "none" ? currentKnowledgeVerdict(verdicts.get(id), editedAt) : undefined;
    const field = knowledgeStatus(saved?.verdict, coverage);
    if (saved) {
      const time = Date.parse(saved.checked_at);
      if (time > latest) latest = time;
    }
    if (level === "onlyYou" && trialIds.has(id)) knowledge.onTrial!++;
    knowledge[level]++;
    knowledge[field]++;
    (knowledge.byKind[kind] ??= emptyStatusCounts())[field]++;
  }
  if (Number.isFinite(latest)) knowledge.checkedAt = new Date(latest).toISOString();
  return knowledge;
}

/** Project failures retain that project's last sample. Only small aggregates survive each iteration. */
export async function takeHomeSnapshot(
  location: LocationOptions, previous: HomeSnapshot | undefined, now: () => number, signal: AbortSignal, only?: string, env?: NodeJS.ProcessEnv,
): Promise<HomeSnapshot> {
  const budgetSignal = AbortSignal.timeout(HOME_SNAPSHOT_BUDGET_MS);
  const remaining = AbortSignal.any([signal, budgetSignal]);
  const deadline = performance.now() + HOME_SNAPSHOT_BUDGET_MS;
  const checkTime = () => {
    if (performance.now() >= deadline) throw new Error("Home snapshot read timed out");
    remaining.throwIfAborted();
  };
  await setImmediate(undefined, { signal });
  const start = now();
  const resolved = recordLocation({ ...location, create: false });
  const { home } = resolved;
  const projects = only ? new Map(previous?.projects) : new Map<string, ProjectSnapshot>();
  let ids: string[];
  let partial: string | undefined;
  try {
    ids = readStore(openRecordReadOnly, location, (reader) => only ? (reader?.project(only) ? [only] : []) : registeredProjectIds(reader));
  } catch {
    return {
      generatedAt: previous?.generatedAt ?? new Date(start).toISOString(),
      review: { cards: previous?.review.cards ?? [], partial: REVIEW_READ_NOTE },
      projects: previous?.projects ?? projects,
    };
  }
  if (only) projects.delete(only);
  let available = REVIEW_BYTES;
  for (const { review } of projects.values()) available -= review.bytes;
  for (const id of ids) {
    await setImmediate(undefined, { signal });
    const prior = previous?.projects.get(id);
    const budget = Math.min(available, REVIEW_PROJECT_BYTES);
    let reader: RecordReader | undefined;
    let hooks: RecordReader | undefined;
    let review: ProjectReview;
    let knowledge = prior?.knowledge;
    let knowledgeIncomplete = true;
    try {
      checkTime();
      reader = openRecordReadOnly(location);
      if (!reader || reader.diagnostic) throw new Error("Home record unavailable");
      const paths = activeCheckouts(reader, id, start);
      let hooksUnavailable = false;
      try { hooks = openHooksReadOnly(location); } catch { hooksUnavailable = true; }
      const usableHooks = hooks?.diagnostic ? undefined : hooks;
      try {
        if (hooksUnavailable || hooks?.diagnostic) throw new Error("Home could not read checks");
        knowledge = readKnowledge(reader, usableHooks, id, home, mostRecentCheckout(usableHooks, id, paths), checkTime);
        knowledgeIncomplete = false;
      }
      catch { /* Keep the last good Knowledge counts. */ }
      review = await projectReview(reader, usableHooks, id, resolved, paths, start, budget, remaining, prior?.review, env);
    } catch {
      if (signal.aborted) throw signal.reason;
      review = prior && prior.review.bytes <= budget ? { ...prior.review, partial: REVIEW_READ_NOTE } : emptyReview(REVIEW_READ_NOTE);
    } finally { hooks?.close(); reader?.close(); }
    available -= review.bytes;
    if (knowledgeIncomplete) {
      partial ??= REVIEW_READ_NOTE;
      if (knowledge) knowledge = { ...knowledge, updatingSince: knowledge.updatingSince ?? new Date(start).toISOString() };
    }
    projects.set(id, { review, knowledge });
  }
  if (only) partial ??= previous?.review.partial;
  const cards = [...projects.values()].flatMap(({ review }) => [...review.cards.values()]).sort(compareReview);
  return { generatedAt: new Date(now()).toISOString(), review: { cards, partial }, projects };
}

export function snapshotFields(snapshot: HomeSnapshot | undefined, updatingSince: string | undefined) {
  const needsCount: Record<string, NeedsCount> = Object.create(null);
  const knowledge: Record<string, Knowledge> = Object.create(null);
  for (const [id, project] of snapshot?.projects ?? []) {
    if (project.review.oldest) needsCount[id] = { count: project.review.cards.size, oldest: project.review.oldest };
    if (project.knowledge) knowledge[id] = updatingSince ? { ...project.knowledge, updatingSince } : project.knowledge;
  }
  const needs = (snapshot?.review.cards ?? []).slice(0, NEEDS_LIMIT)
    .map(({ row }) => ({ id: row.cardId, repoId: row.repoId, rule: row.claim, waitingSince: row.createdAt }));
  return { needs, needsCount, knowledge };
}
