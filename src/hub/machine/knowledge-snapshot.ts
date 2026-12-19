import { lstatSync, opendirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { ENTRY_KINDS, EntryIdSchema, isLearnedEntry, KNOWLEDGE_LIMITS, KnowledgeError, parseEntry, type EntryKind } from "../../knowledge/entry.js";
import { containedDirectory, personalReadGuard, readEntryRevision } from "../../knowledge/files.js";
import { assertNoSecrets, hasSecret, stripHidden } from "../../knowledge/gates.js";
import { learnedRefused } from "../../knowledge/mutations.js";
import { recallWords } from "../../knowledge/store.js";
import { LEARNED_TRIAL_LABEL } from "../../learn-deeper/trial-outcomes.js";
import { localHintReader } from "../../knowledge/hints.js";
import { openHooksReadOnly, openRecordReadOnly, recordLocation, type RecordReader } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { absolutePath, realPath } from "../../record/project.js";
import { registeredProjectIds } from "./home-metrics.js";
import { knowledgeRanking, useKey, useWindow, USAGE_UNAVAILABLE, type UseWindow } from "./knowledge-usage.js";
import {
  activeCheckouts, checkCoverage, checkoutCollation, currentKnowledgeVerdict, knowledgeEditedAt, knowledgeKey, knowledgeStatus, mostRecentCheckout, readStore,
  type CheckCoverage,
} from "./read.js";

export const PROJECT_ID = /^[gf]-[a-f0-9]{24}$/u;
export const RETIRED_PREFIX = "knowledge.retired.";
// Two generations, Home's snapshot and request work all share the Hub worker heap.
const METADATA_BYTES = 16 << 20;
const MAX_SCANNED_ITEMS = 20_000;
const SCAN_NOTE = "Some items are missing because this repo reached the reading limit.";
const READ_NOTE = "Some items in this repo couldn’t be read.";

export type Audience = "onlyYou" | "team" | "hint";
export type Status = ReturnType<typeof knowledgeStatus>;
export interface KnowledgeRow {
  key: string;
  id: string;
  repoId: string;
  audience: Audience;
  kind: EntryKind;
  oneLine: string;
  scope: string[];
  revision: string;
  /** The entry's created day, for recall's order. */
  created: string;
  editedAt?: number;
  checkout?: string;
  status: Status;
  /** What the item's own checks can show, so a held verdict reads as up to date only with exact evidence. */
  coverage: CheckCoverage;
  search: string;
  origin: "notes" | "reviews" | "code" | "ruleFiles" | "memory";
  trial: boolean;
  proposal?: boolean;
  givenIn7Days?: number;
  useCount30Days?: number;
  lastUsedAt: string | null;
}

export interface RetiredRow {
  id: string; repoId: string; audience: Audience; at: string; reason?: string; disposition?: "forgotten" | "dropped";
  oneLine?: string; kind?: EntryKind; restorable?: true;
}

export function itemOrigin(entry: ReturnType<typeof parseEntry>): KnowledgeRow["origin"] {
  switch (entry.mex.source.type) {
    case "person": return "notes";
    case "review": return "reviews";
    case "rule-file": return "ruleFiles";
    case "agent-memory": return "memory";
    default: return "code";
  }
}

export function itemTrial(entry: ReturnType<typeof parseEntry>) {
  return entry.mex.status === "active" && Boolean(entry.mex.source.label?.startsWith(LEARNED_TRIAL_LABEL));
}

/** Proposed entries can carry definitions, but the evaluator skips them until approval. */
export function itemChecks(entry: ReturnType<typeof parseEntry>) {
  return entry.mex.status === "active" ? entry.mex.checks : [];
}

/** Only a personal Deep analysis suggestion can be approved in Knowledge. */
export function itemProposal(audience: Audience, entry: ReturnType<typeof parseEntry>) {
  return audience === "onlyYou" && entry.mex.status === "proposed" && isLearnedEntry(entry.mex);
}

/** What the Forgotten list may show of an item's one line: never a possible secret. */
export function retiredLine(oneLine: unknown, kind: unknown): Pick<RetiredRow, "oneLine" | "kind"> {
  const clean = typeof oneLine === "string" ? stripHidden(oneLine).replace(/\s+/gu, " ").trim().slice(0, 1024) : "";
  return {
    ...(clean ? { oneLine: hasSecret(clean) ? "Hidden because it may contain a secret." : clean } : {}),
    ...(ENTRY_KINDS.includes(kind as EntryKind) ? { kind: kind as EntryKind } : {}),
  };
}

export function retirementDetails({ reason, by }: { reason?: unknown; by?: unknown }, trial = false): Pick<RetiredRow, "reason" | "disposition"> {
  const clean = typeof reason === "string" ? stripHidden(reason).trim() : "";
  return {
    disposition: by === "mex learn" || clean === "Dropped on the learn-deeper review list" || trial && by === "mex forget" ? "dropped" : "forgotten",
    reason: clean ? hasSecret(clean) ? "Reason hidden because it may contain a secret." : clean.slice(0, 512) : undefined,
  };
}

interface ProjectKnowledge {
  rows: Map<string, KnowledgeRow>;
  retired: RetiredRow[];
  /** One lines of local items retired by a marker whose file is still on disk. */
  retiredLines?: Map<string, Pick<RetiredRow, "oneLine" | "kind">>;
  partial?: string;
  watch: string[];
  bytes: number;
}

export interface KnowledgeSnapshot {
  generatedAt: string;
  projects: Map<string, ProjectKnowledge>;
  partial?: string;
  usage?: UseWindow;
  usagePartial?: string;
}

export { knowledgeKey } from "./read.js";
export const midnight = (day: string) => `${day}T00:00:00.000Z`;

export function registeredCheckout(reader: RecordReader, repoId: string, path: string): boolean {
  try {
    return reader.get<{ path: string }>("SELECT path FROM checkouts WHERE project_id=? AND path=?", repoId, path) !== undefined
      && !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && absolutePath(path) === realPath(path);
  } catch { return false; }
}

export function representativeCheckout(reader: RecordReader, hooks: RecordReader | undefined, repoId: string, now: number) {
  return mostRecentCheckout(hooks, repoId, activeCheckouts(reader, repoId, now).filter((path) => registeredCheckout(reader, repoId, path)));
}

export function isRetired(reader: RecordReader, repoId: string, id: string): boolean {
  return reader.get("SELECT 1 FROM settings WHERE scope=? AND key=?", repoId, RETIRED_PREFIX + id) !== undefined;
}

async function projectKnowledge(
  reader: RecordReader, hooks: RecordReader | undefined, location: LocationOptions, home: string,
  repoId: string, now: number, available: number, env: NodeJS.ProcessEnv | undefined, signal: AbortSignal,
): Promise<ProjectKnowledge> {
  const checkout = representativeCheckout(reader, hooks, repoId, now);
  const rows = new Map<string, KnowledgeRow>();
  const retired = new Map<string, RetiredRow>();
  const retiredLines = new Map<string, Pick<RetiredRow, "oneLine" | "kind">>();
  const watch: string[] = [];
  const teamIds = new Set<string>();
  let bytes = 0, seen = 0, consumed = 0, partial: string | undefined;

  const hints = checkout && localHintReader(reader, repoId, { ...location, projectPath: checkout, env }, now);
  const add = async (parts: string[], base: string, audience: Audience) => {
    try {
      const directory = containedDirectory(base, parts);
      if (!directory) {
        const parent = containedDirectory(base, parts.slice(0, -1));
        if (parent) watch.push(parent);
        return;
      }
      const verifyNotes = personalReadGuard(directory);
      await scan(directory, audience, audience === "team");
      verifyNotes();
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      // A rotating notes directory is handled by the last-good snapshot.
      if (error instanceof KnowledgeError && ["STORE_BUSY", "STORE_CHANGED"].includes(error.code)) throw error;
      if (error instanceof KnowledgeError && error.code === "STORE_LIMIT") partial = SCAN_NOTE;
      else partial ??= READ_NOTE;
    }
  };

  function keepLine(id: string, entry: ReturnType<typeof parseEntry>) {
    const line = retiredLine(entry.mex.one_line, entry.mex.kind);
    const cost = 128 + 2 * (line.oneLine?.length ?? 0);
    if (consumed + cost > available) throw new KnowledgeError("STORE_LIMIT", SCAN_NOTE);
    consumed += cost;
    retiredLines.set(id, line);
  }

  async function scan(directory: string, audience: Audience, nested: boolean): Promise<void> {
    watch.push(directory);
    const identity = lstatSync(directory, { bigint: true });
    const handle = opendirSync(directory);
    try {
      let child: Dirent | null;
      while ((child = handle.readSync())) {
        if (++seen > MAX_SCANNED_ITEMS || consumed >= available || bytes >= KNOWLEDGE_LIMITS.scanBytes) throw new KnowledgeError("STORE_LIMIT", SCAN_NOTE);
        if (seen % 128 === 0) {
          await setImmediate(undefined, { signal });
          const current = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
          if (current?.ino !== identity.ino || current.dev !== identity.dev || realPath(directory) !== absolutePath(directory)) {
            throw new KnowledgeError("STORE_CHANGED", "Knowledge storage changed while being read.");
          }
        }
        if (child.isSymbolicLink()) { partial ??= READ_NOTE; continue; }
        const name = child.name;
        if (nested && child.isDirectory() && ENTRY_KINDS.some((kind) => kind === name)) {
          const inner = containedDirectory(directory, [child.name]);
          if (inner) await scan(inner, audience, false);
          continue;
        }
        if (!child.isFile() || !child.name.endsWith(".md")) continue;
        const id = child.name.slice(0, -3);
        if (!EntryIdSchema.safeParse(id).success) continue;
        const key = knowledgeKey(repoId, audience, id);
        if (audience === "team" && teamIds.has(id)) {
          rows.delete(key);
          retired.delete(key);
          partial ??= READ_NOTE;
          continue;
        }
        if (audience === "team") teamIds.add(id);
        try {
          const path = join(directory, name);
          const stat = lstatSync(path, { throwIfNoEntry: false });
          if (!stat) continue;
          const remaining = KNOWLEDGE_LIMITS.scanBytes - bytes;
          if (stat.size > KNOWLEDGE_LIMITS.entryBytes) { partial ??= READ_NOTE; continue; }
          if (stat.size > remaining) throw new KnowledgeError("STORE_LIMIT", SCAN_NOTE);
          bytes += stat.size;
          const found = readEntryRevision(path, Math.min(remaining, KNOWLEDGE_LIMITS.entryBytes));
          if (!found) continue;
          bytes += Math.max(0, found.size - stat.size);
          let entry = parseEntry(found.content);
          if (entry.mex.id !== id) { partial ??= READ_NOTE; continue; }
          if (entry.mex.status === "retired") {
            if (audience === "team" || (audience === "onlyYou" && !isRetired(reader, repoId, id))) {
              if (consumed + 256 > available) throw new KnowledgeError("STORE_LIMIT", SCAN_NOTE);
              retired.set(key, { id, repoId, audience, at: midnight(entry.mex.retired!.at), ...retirementDetails(entry.mex.retired!),
                ...retiredLine(entry.mex.one_line, entry.mex.kind) });
              consumed += 256;
            } else if (audience === "onlyYou") keepLine(id, entry);
            continue;
          }
          if (isRetired(reader, repoId, id)) {
            if (audience === "onlyYou") keepLine(id, entry);
            continue;
          }
          if (audience === "hint") {
            const hint = hints && hints(entry);
            if (!hint) continue;
            entry = hint.entry;
          } else assertNoSecrets(entry);
          const proposal = itemProposal(audience, entry);
          if (proposal && learnedRefused(reader, repoId, entry, found.content)) continue;
          const coverage = checkCoverage(itemChecks(entry));
          const status = proposal ? "notChecked" : knowledgeStatus(undefined, coverage);
          const oneLine = stripHidden(entry.mex.one_line);
          const search = " " + [...new Set(recallWords(stripHidden([entry.text, oneLine, entry.mex.kind, ...entry.mex.scope].join(" "))))].join(" ") + " ";
          const scope = entry.mex.scope;
          const cost = 512 + 2 * (oneLine.length + search.length) + scope.reduce((sum, glob) => sum + 24 + 2 * glob.length, 0);
          if (consumed + cost > available) throw new KnowledgeError("STORE_LIMIT", SCAN_NOTE);
          consumed += cost;
          rows.set(key, { key, id, repoId, audience, kind: entry.mex.kind, oneLine, scope, revision: found.revision, created: entry.mex.created,
            editedAt: knowledgeEditedAt(entry.mex.source), ...(proposal ? { proposal: true } : {}),
            ...(audience === "team" ? { checkout } : {}), status, coverage, search, origin: itemOrigin(entry), trial: itemTrial(entry), lastUsedAt: null });
        } catch (error) {
          if (error instanceof KnowledgeError && ["STORE_LIMIT", "STORE_BUSY", "STORE_CHANGED"].includes(error.code)) throw error;
          partial ??= READ_NOTE;
        }
      }
    } finally { handle.closeSync(); }
  }

  await add(["projects", repoId, "notes"], home, "onlyYou");
  if (checkout) {
    await add([".mex", "learned"], checkout, "team");
    await add(["projects", repoId, "hints"], home, "hint");
  }
  // Old revisions can leave a saved verdict behind after checks have been removed.
  const checkable = [...rows.values()].filter(row => !row.proposal && row.status !== "noCheck");
  if (checkout && hooks && checkable.length) {
    try {
      const ids = [...new Set(checkable.map(({ id }) => id))];
      const saved = hooks.all<{ entry_id: string; verdict: string; checked_at: string }>(`SELECT entry_id,verdict,checked_at
        FROM verdicts WHERE project_id=? AND checkout=? ${checkoutCollation} AND entry_id IN (SELECT value FROM json_each(?)) LIMIT ?`,
      repoId, checkout, JSON.stringify(ids), MAX_SCANNED_ITEMS);
      const verdicts = new Map(saved.map((value) => [value.entry_id, value]));
      for (const row of checkable) {
        const verdict = currentKnowledgeVerdict(verdicts.get(row.id), row.editedAt);
        row.status = knowledgeStatus(verdict?.verdict, row.coverage);
      }
    } catch { partial ??= "Recent checks couldn’t be read."; }
  }
  return { rows, retired: [...retired.values()], retiredLines, watch, partial, bytes: consumed };
}

export async function takeKnowledgeSnapshot(
  location: LocationOptions, previous: KnowledgeSnapshot | undefined, now: () => number,
  signal: AbortSignal, env?: NodeJS.ProcessEnv, only?: ReadonlySet<string>,
): Promise<KnowledgeSnapshot> {
  await setImmediate(undefined, { signal });
  const { home } = recordLocation({ ...location, create: false });
  const projects = only ? new Map(previous?.projects) : new Map<string, ProjectKnowledge>();
  const ids = only ?? readStore(openRecordReadOnly, location, registeredProjectIds);
  let used = [...projects.values()].reduce((sum, project) => sum + project.bytes, 0);
  for (const id of ids) {
    await setImmediate(undefined, { signal });
    if (!PROJECT_ID.test(id)) continue;
    used -= projects.get(id)?.bytes ?? 0;
    projects.delete(id);
    let project: ProjectKnowledge | undefined;
    let reader: RecordReader | undefined;
    let hooks: RecordReader | undefined;
    try {
      reader = openRecordReadOnly(location);
      if (reader?.diagnostic) throw new Error(reader.diagnostic);
      if (reader?.project(id)) {
        try { hooks = openHooksReadOnly(location); } catch { /* Knowledge files are still readable. */ }
        project = await projectKnowledge(reader, hooks?.diagnostic ? undefined : hooks, location, home,
          id, now(), METADATA_BYTES - used, env, signal);
      }
    } catch {
      if (signal.aborted) throw signal.reason;
      const prior = previous?.projects.get(id);
      if (prior && prior.bytes <= METADATA_BYTES - used) project = { ...prior, partial: READ_NOTE };
      else project = { rows: new Map(), retired: [], watch: [], partial: READ_NOTE, bytes: 0 };
    } finally {
      hooks?.close();
      reader?.close();
    }
    if (project) {
      used += project.bytes;
      projects.set(id, project);
    }
  }
  let usage = previous?.usage;
  let usagePartial = previous?.usagePartial;
  try {
    usage = readStore(openHooksReadOnly, location, (hooks) => useWindow(hooks, now()));
    const ranking = knowledgeRanking(location, usage);
    usagePartial = ranking.partial;
    for (const id of ids) {
      const project = projects.get(id);
      if (!project || project.rows === previous?.projects.get(id)?.rows) continue;
      for (const row of project.rows.values()) {
        const use = ranking.items.get(useKey(row));
        if (use) Object.assign(row, use);
      }
    }
  } catch { usagePartial = USAGE_UNAVAILABLE; }
  return { generatedAt: new Date(now()).toISOString(), projects, usage, usagePartial };
}
