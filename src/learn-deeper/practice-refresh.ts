/**
 * Recompute stored process checks after a learn run. Personal notes are the
 * live copy. A shared team file keeps the verdict it was shared with.
 * A missing sample does not change a verdict: failing to read is not evidence
 * the team stopped.
 */
import { isDeepStrictEqual } from "node:util";
import { isLearnedEntry, parseEntry, serializeEntry, type KnowledgeEntry } from "../knowledge/entry.js";
import { carryPracticePublication, type GateContext } from "../knowledge/gate.js";
import { isLearned } from "../knowledge/native-select.js";
import { publishNotes, snapshotNotes, type NoteSnapshot } from "../knowledge/personal-store.js";
import type { RecordWriter } from "../record/index.js";
import { Stopped } from "./forge.js";
import type { PinnedTree } from "./git.js";
import { LEARN_KIND } from "./plan.js";
import { derivePracticeCheck, towncrierDirectory } from "./practice-derive.js";
import { fetchPracticeSample } from "./practice-sample.js";
import { PRACTICE_TIME, handInProcessRule, practiceAfterSample, uncheckedPractice, type MergedPull, type PracticeRecord } from "./practice.js";

const UNTIL_KEY = "learning.practice.until";
const gapLine = "Recent merged pull requests could not be read, so process rules keep their last check.";

function shownAtHandIn(entry: KnowledgeEntry): boolean {
  return handInProcessRule({
    learned: isLearned(entry), kind: entry.mex.kind, oneLine: entry.mex.one_line, when: entry.mex.when,
  });
}

/**
 * Score saved notes on `pulls`. A missing sample (`undefined`) does not change a
 * verdict. A note hand-in would show still gains an unchecked field when its
 * text names no check. A check already stored is kept; the text is not read over it.
 */
export function rescorePracticeNotes(files: ReadonlyMap<string, string>, pulls: readonly MergedPull[] | undefined, until: string, at: string,
  fragmentDirectory?: string): {
  files: Map<string, string>; changes: Array<{ id: string; from: string; to: string }>;
} {
  const next = new Map(files);
  const changes: Array<{ id: string; from: string; to: string }> = [];
  for (const [id, raw] of files) {
    let entry;
    try { entry = parseEntry(raw); }
    catch { continue; }
    const previous = entry.mex.practice;
    const process = shownAtHandIn(entry);
    if (entry.mex.status === "retired" && !previous?.check) continue;
    if (!previous?.check && !process) continue;
    const derived = previous?.check || entry.mex.status === "retired" ? undefined : derivePracticeCheck(entry.mex.one_line, fragmentDirectory);
    let scored: PracticeRecord;
    if (previous?.check) {
      if (!pulls) continue;
      scored = practiceAfterSample(previous, pulls, until, at);
    } else if (derived) {
      scored = practiceAfterSample(uncheckedPractice(derived), pulls, until, at);
    } else if (process && !previous) {
      scored = { verdict: "unchecked" };
    } else continue;
    if (previous && isDeepStrictEqual(scored, previous)) continue;
    try {
      next.set(id, serializeEntry({ ...entry, mex: { ...entry.mex, practice: scored } }));
      if (!previous || scored.verdict !== previous.verdict) changes.push({ id, from: previous?.verdict ?? "absent", to: scored.verdict });
    } catch { /* Keep the note that was already saved. */ }
  }
  return { files: next, changes };
}

function needsSample(files: ReadonlyMap<string, string>, fragmentDirectory?: string): boolean {
  for (const raw of files.values()) {
    try {
      const entry = parseEntry(raw);
      if (entry.mex.practice?.check) return true;
      if (entry.mex.status !== "retired" && shownAtHandIn(entry) && derivePracticeCheck(entry.mex.one_line, fragmentDirectory)) return true;
    } catch { /* A note that does not parse is not scored. */ }
  }
  return false;
}

/** The learn job's stored window, not the clock now. A later job of the same kind wins. */
export function storedLearningUntil(writer: RecordWriter, project: string): string | undefined {
  const row = writer.db.prepare(
    "SELECT params FROM jobs WHERE project_id=? AND kind=? ORDER BY updated_at DESC LIMIT 1",
  ).get(project, LEARN_KIND) as { params: string } | undefined;
  if (!row) return undefined;
  try {
    const until = (JSON.parse(row.params) as { until?: unknown }).until;
    return typeof until === "string" && PRACTICE_TIME.test(until) ? until : undefined;
  } catch { return undefined; }
}

function remember(writer: RecordWriter, project: string, until: string): void {
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(project, UNTIL_KEY, until);
}

type PracticeClient = {
  anonymous: boolean;
  repo: { host: string; slug: string };
  graphql: (query: string, variables: Record<string, unknown>) => Promise<unknown>;
};

/** One sample per learning window. Later steps of the same run reuse the marker. */
export async function refreshLearnedPractice(input: {
  writer: RecordWriter; project: string; until: string; at: string; gaps: Set<string>;
  tree?: Pick<PinnedTree, "read">;
  onNote?: (id: string, before: string, after: string) => void;
  onPublication?: GateContext["onPublication"];
  client?: PracticeClient | (() => Promise<PracticeClient | undefined>);
  signal?: AbortSignal;
}): Promise<void> {
  let before: NoteSnapshot;
  try { before = snapshotNotes(input.writer, input.project); }
  catch { return; }
  const fragmentDirectory = [...before.files.values()].some(raw => /\btowncrier\b/iu.test(raw))
    ? towncrierDirectory(await input.tree?.read("pyproject.toml"))
    : undefined;
  const sampleNeeded = needsSample(before.files, fragmentDirectory) && input.writer.setting(input.project, UNTIL_KEY) !== input.until;
  let sample: MergedPull[] | undefined;
  if (sampleNeeded) {
    try {
      const client = typeof input.client === "function" ? await input.client() : input.client;
      if (client && !client.anonymous) sample = await fetchPracticeSample(client.graphql, client.repo, input.until, input.signal);
    } catch { sample = undefined; }
  }
  // Pausing must not consume this window or replace the previous check.
  if (input.signal?.aborted) throw new Stopped();
  // A failed read is not evidence the team stopped. Record the window and leave stored verdicts.
  if (sampleNeeded && !sample) {
    input.gaps.add(gapLine);
    remember(input.writer, input.project, input.until);
  }
  const scored = rescorePracticeNotes(before.files, sample, input.until, input.at, fragmentDirectory);
  const changed = [...scored.files].some(([id, raw]) => raw !== before.files.get(id));
  try {
    if (changed) publishNotes(input.writer, input.project, before, scored.files, () => {
      for (const [id, raw] of scored.files) {
        const original = before.files.get(id);
        if (original !== undefined && raw !== original && isLearnedEntry(parseEntry(raw).mex)) {
          input.onNote?.(id, original, raw);
          carryPracticePublication(input.writer, input.project, id, original, raw, input.onPublication);
        }
      }
    });
  } catch {
    input.gaps.add("A process rule's check against recent merges could not be saved.");
  }
  if (sample) remember(input.writer, input.project, input.until);
}
