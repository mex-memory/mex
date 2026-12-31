import { existsSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { openRecordReadOnly } from "../record/index.js";
import { ENTRY_KINDS, EntryIdSchema, KNOWLEDGE_LIMITS, KnowledgeError, parseEntry, reviewGuidanceOnly, serializeEntry, type EntryKind, type KnowledgeEntry } from "./entry.js";
import { containedDirectory, readEntryFile, personalReadGuard, scopePathExists } from "./files.js";
import { knowledgeProject, type KnowledgeOptions, type KnowledgeProject } from "./context.js";
import { references, type References } from "./references.js";
import { gateEntry, gateStoredEntry } from "./gates.js";
import { entryLabel, KNOWLEDGE_PRIORITY, type KnowledgeLevel } from "./labels.js";
import { expandTeam, teamEntries, type TeamEntry } from "./team.js";
import { readHints, type HintEntry } from "./hints.js";
import { aidsEnabled, rankNative } from "./native-rank.js";
import { withPersonalNoteChecks } from "./personal-checks.js";
import { cachedVerdicts, currentVerdicts, type Verdict } from "./check.js";
import { proposalFromEntry, proposeNote, proposeSync, type GateResult } from "./gate.js";
import { isLearned } from "./native-select.js";
import { isAgentCaller } from "../repo-start/caller.js";
import { producerEntryId } from "./producers.js";
import { isUnsupportedInference } from "./unsupported.js";
export type { KnowledgeOptions } from "./context.js";

export interface PersonalEntry { level: "personal"; label: string; entry: KnowledgeEntry; }
export type StoredEntry = PersonalEntry | TeamEntry | HintEntry;
/** savedBy: the agent that ran `mex note` for the person; its notes are labelled as the agent's, never "you said". */
export interface NoteInput { text: string; kind?: EntryKind; scope?: string[]; oneLine?: string; savedBy?: "claude-code" | "codex"; }
/** A decision that cites a commit is proposed until that commit lands on the default branch. */
export interface DecisionInput { commit?: NonNullable<KnowledgeEntry["mex"]["commit"]>; supersedes?: string[]; }
function readDirectory(project: KnowledgeProject): string | undefined {
  if (!existsSync(project.location.home)) return undefined;
  return containedDirectory(project.location.home, ["projects", project.projectId, "notes"]);
}
function display(entry: KnowledgeEntry): PersonalEntry {
  return { level: "personal", label: entryLabel(entry, "personal"), entry };
}
/** A reserved id namespace marks setup's entries without changing manifest provenance. */
export function isSetupRecipe(entry: KnowledgeEntry): boolean {
  return /^mx_setup[a-f0-9]{24}$/u.test(entry.mex.id) && entry.mex.kind === "recipe" && entry.mex.source.type === "config";
}

/**
 * Every package's test and build, within a bound. A package's commands sit in
 * a rule file that loads only for that package, so they cost nothing until the
 * agent works there; the bound keeps a very large monorepo's setup quick.
 */
export const MAX_SETUP_RECIPES = 120;

/**
 * A setup recipe's checks: the complete command check first, then only supporting
 * keys for what the command selects (a workspace package's declared name).
 */
function setupRecipeChecks(entry: KnowledgeEntry): boolean {
  const [command, ...keys] = entry.mex.checks;
  return command?.kind === "command" && command.role === "complete" && keys.length <= 1
    && keys.every(check => check.kind === "key" && check.role === "supporting" && check.target.member === undefined
      && check.target.file === command.target.file && typeof check.saw.value === "string"
      && (check.target.pointer === "/name" || (check.target.pointer === "/package/name"
        && command.target.pointer === "/package/name" && command.target.file.endsWith("/Cargo.toml")
        && command.target.run.endsWith(` -p ${check.saw.value}`))));
}

/** Refresh only setup-owned personal entries. */
export function refreshSetupRecipes(entries: KnowledgeEntry[], options: KnowledgeOptions, retireMissing = true, now = new Date()): GateResult[] {
  if (entries.length > MAX_SETUP_RECIPES || entries.some(entry => !isSetupRecipe(entry) || entry.mex.status !== "active" || !setupRecipeChecks(entry))) {
    throw new KnowledgeError("INVALID_ENTRY", `Setup requires at most ${MAX_SETUP_RECIPES} recipes with complete command checks.`);
  }
  return proposeSync(entries.map(entry => proposalFromEntry(entry, "setup-recipe")), {
    ...options, now, ...(retireMissing ? { sweep: { producer: "setup-recipe" } } : {}),
  });
}

/** Explicit note creation uses the same gates and personal store as setup. */
export function note(input: NoteInput & DecisionInput, options: KnowledgeOptions, now = new Date()): PersonalEntry {
  const at = now.toISOString();
  const created = at.slice(0, 10);
  const entry: KnowledgeEntry = {
    mex: {
      id: producerEntryId("note"), kind: input.kind ?? "rule", scope: input.scope ?? ["**"],
      source: { type: "person", ref: input.savedBy ? `mex note by ${input.savedBy} ${at}` : `mex note ${at}`, quote: input.text }, evidence: "person",
      one_line: input.oneLine ?? input.text.trim().replace(/\s+/gu, " "), checks: [], status: input.commit ? "proposed" : "active", created,
      ...(input.commit ? { commit: input.commit } : {}), ...(input.supersedes?.length ? { supersedes: input.supersedes } : {}),
    }, text: input.text.trim().replace(/\r\n/g, "\n"),
  };
  serializeEntry(entry);
  // Resolve the project before checks, so a slow git cannot write the note under a guessed id.
  const project = knowledgeProject(options);
  if (!input.commit) {
    const gated = gateEntry(entry, references(project.root));
    // The producer gate still verifies the original person quote against the typed text.
    entry.mex.checks = withPersonalNoteChecks(gated, project, options).mex.checks;
  }
  const result = proposeNote(proposalFromEntry(entry, "note", { sourceText: input.text }), entry, { ...options, now });
  if (result.status === "accepted") return expandPersonal(result.entryId, options);
  if (result.status === "review") throw new KnowledgeError("CONTRADICTION", "That note conflicts with an existing entry. Run mex review.");
  if (result.reason === "secret") throw new KnowledgeError("SECRET_FOUND", "The entry contains a possible secret and was withheld.");
  if (result.reason === "quote-not-found") throw new KnowledgeError("UNVERIFIED_SOURCE", "The person quote was not found in the supplied typed text.");
  if (result.reason === "checks-unavailable") throw new KnowledgeError("CHECKS_UNAVAILABLE", "The check evaluator gave no answer.");
  if (result.reason === "duplicate-entry") {
    const detail = result.detail ?? "";
    throw new KnowledgeError("DUPLICATE_ENTRY", detail.startsWith("That command is already recorded:") ? detail : "That note matches an existing entry.");
  }
  if (result.reason === "duplicate-rule-line") throw new KnowledgeError("DUPLICATE_RULE_LINE", "That note matches an existing repository rule.");
  if (result.reason === "forgotten") throw new KnowledgeError("RETIRED_ENTRY", "That note matches an entry you retired.");
  throw new KnowledgeError("INVALID_ENTRY", result.detail ?? "The note could not be saved.");
}
export function recallWords(text: string): string[] { return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []; }
function load(directory: string, id: string): KnowledgeEntry | undefined {
  const content = readEntryFile(join(directory, `${id}.md`));
  if (content === undefined) return undefined;
  const entry = parseEntry(content);
  if (entry.mex.id !== id) throw new KnowledgeError("INVALID_ENTRY", "Entry id does not match its filename.");
  return entry.mex.status === "active" ? entry : undefined;
}
/** proposed: also read a decision that isn't in force yet (to show or retire it, never to edit its claim). */
export function personalSnapshot(id: string, options: KnowledgeOptions, project = knowledgeProject(options), source?: References, gated = true, proposed = false) {
  if (!EntryIdSchema.safeParse(id).success) throw new KnowledgeError("INVALID_ID", "Expected a stable entry id such as mx_7f3k2a.");
  const directory = readDirectory(project);
  const content = directory && !project.retired.has(id) && readEntryFile(join(directory, `${id}.md`));
  if (!directory || !content) throw new KnowledgeError("NOT_FOUND", "No active personal note has that id in this project.");
  const entry = parseEntry(content);
  if (entry.mex.id !== id) throw new KnowledgeError("INVALID_ENTRY", "Entry id does not match its filename.");
  if (entry.mex.status !== "active" && !(proposed && entry.mex.status === "proposed")) throw new KnowledgeError("NOT_FOUND", "No active personal note has that id in this project.");
  return { ...display(gated ? gateStoredEntry(entry, source ?? references(project.root)) : entry), directory, content };
}
export function expandPersonal(id: string, options: KnowledgeOptions, project = knowledgeProject(options), source?: References): PersonalEntry {
  const { level, label, entry } = personalSnapshot(id, options, project, source, true, true);
  return { level, label, entry };
}
export function expand(id: string, options: KnowledgeOptions): StoredEntry {
  if (!EntryIdSchema.safeParse(id).success) throw new KnowledgeError("INVALID_ID", "Expected a stable entry id such as mx_7f3k2a.");
  const project = knowledgeProject(options);
  if (project.retired.has(id)) throw new KnowledgeError("NOT_FOUND", "No active entry has that id in this project.");
  try { return expandPersonal(id, options, project); }
  catch (error) { if (!(error instanceof KnowledgeError) || error.code !== "NOT_FOUND") throw error; }
  try {
    const team = expandTeam(id, options);
    if (team) return team;
  } catch (error) {
    // Shared mined copies can fail the team evidence gate; a person can still audit an unsupported one.
    if (!(error instanceof KnowledgeError) || error.code !== "TEAM_EVIDENCE") throw error;
    return auditUnsupportedTeam(id, project, error);
  }
  const hint = readHints(options).entries.find(item => item.entry.mex.id === id);
  if (hint) return hint;
  // Agent expand never receives a retired unsupported note; a person can still audit the gated copy.
  if (!options.consumerAgent) {
    const retired = retiredUnsupportedAudit(id, project);
    if (retired) return retired;
  }
  throw new KnowledgeError("NOT_FOUND", "No active entry has that id in this project.");
}
function teamLearnedFile(project: KnowledgeProject, id: string): string | undefined {
  const learned = containedDirectory(project.root, [".mex", "learned"]);
  if (!learned) return undefined;
  const direct = readEntryFile(join(learned, `${id}.md`));
  if (direct !== undefined) return direct;
  for (const kind of ENTRY_KINDS) {
    const folder = containedDirectory(project.root, [".mex", "learned", kind]);
    const content = folder && readEntryFile(join(folder, `${id}.md`));
    if (content) return content;
  }
  return undefined;
}
/** Team evidence can refuse a shared mined copy; human expand still returns the gated bytes. */
function auditUnsupportedTeam(id: string, project: KnowledgeProject, fallback: KnowledgeError): TeamEntry {
  const content = teamLearnedFile(project, id);
  if (!content) throw fallback;
  const parsed = parseEntry(content);
  if (parsed.mex.id !== id) throw new KnowledgeError("INVALID_ENTRY", "Team entry id does not match its filename.");
  if (parsed.mex.status !== "active" || !isUnsupportedInference(parsed)) throw fallback;
  const entry = gateStoredEntry(parsed, references(project.root));
  return { level: "team", label: entryLabel(entry, "team"), branch: "unknown", entry };
}
/** A retired unsupported note stays out of agent delivery; a person can still read the gated copy. */
function retiredUnsupportedAudit(id: string, project: KnowledgeProject): StoredEntry | undefined {
  const directory = readDirectory(project);
  if (directory) {
    const check = personalReadGuard(directory);
    const content = readEntryFile(join(directory, `${id}.md`));
    check();
    if (content) {
      const parsed = parseEntry(content);
      if (parsed.mex.id !== id) throw new KnowledgeError("INVALID_ENTRY", "Entry id does not match its filename.");
      if (parsed.mex.status === "retired" && isUnsupportedInference(parsed)) {
        return display(gateStoredEntry(parsed, references(project.root)));
      }
    }
  }
  const content = teamLearnedFile(project, id);
  if (!content) return undefined;
  const parsed = parseEntry(content);
  if (parsed.mex.id !== id || parsed.mex.status !== "retired" || !isUnsupportedInference(parsed)) return undefined;
  const entry = gateStoredEntry(parsed, references(project.root));
  return { level: "team", label: entryLabel(entry, "team"), branch: "unknown", entry };
}
export interface RecallItem {
  id: string; level: KnowledgeLevel; label: string; kind: EntryKind; one_line: string;
  scope: string[]; source: Pick<KnowledgeEntry["mex"]["source"], "type" | "ref">;
  evidence: KnowledgeEntry["mex"]["evidence"]; created: string;
  branch?: TeamEntry["branch"];
  score?: number;
  why?: { matched: string[]; exact: boolean };
  /** "changed": the code it names changed since it was written; it's being checked. */
  verdict?: "changed";
}
export interface RecallResult {
  entries: RecallItem[]; truncated: boolean; withheld?: number;
  /** Entries left out because the code no longer matches them (their check fails). */
  stale?: number;
  /** Old automatic code-facts left out of recall; a person can still expand them. */
  unsupported?: number;
  hintsPartial?: boolean; ranking?: { engine: "native" | "legacy"; reason?: string };
}

/** Explicit reads by agents must use the same live evidence as a hook. */
export function agentEntryVerdict(item: StoredEntry, options: KnowledgeOptions,
  project = knowledgeProject(options), live = () => currentVerdicts(options, project)): Verdict | undefined {
  const { mex } = item.entry;
  if (isUnsupportedInference(item.entry)) return "broken";
  if (!mex.scope.every(scope => scopePathExists(project.root, scope))) return "broken";
  if (mex.checks.length) return live()?.get(`${item.level}/${mex.id}`) ?? "unknown";
  return undefined;
}

/** People can inspect old claims. Agent search only offers current text. */
export function gateRecall(items: RecallItem[], options: KnowledgeOptions, project: KnowledgeProject,
  learned: ReadonlySet<string> = new Set(), entries?: ReadonlyMap<string, StoredEntry>): { kept: RecallItem[]; stale: number; unsupported: number } {
  const verdicts = cachedVerdicts(options, project.projectId, project.root);
  const agent = options.consumerAgent || isAgentCaller(options.env);
  let live: ReturnType<typeof currentVerdicts> | null = null;
  const evaluate = () => live === null ? (live = currentVerdicts(options, project)) : live;
  let stale = 0, unsupported = 0;
  const kept: RecallItem[] = [];
  for (const item of items) {
    const entry = entries?.get(item.id);
    if (entry && isUnsupportedInference(entry.entry)) {
      unsupported++;
      continue;
    }
    const current = agent && entry ? agentEntryVerdict(entry, options, project, evaluate) : undefined;
    const verdict = current ?? verdicts?.get(item.id);
    if (verdict === "broken" || agent && !learned.has(item.id) && (verdict === "changed" || current === "unknown")) {
      stale++;
      continue;
    }
    if (learned.has(item.id) && verdict !== "held") {
      if (verdict === "changed") kept.push({ ...item, verdict, one_line: "MEX is re-checking this learned entry.",
        source: { type: item.source.type, ref: "" }, why: undefined });
      continue;
    }
    if (agent && entry && reviewGuidanceOnly(entry.entry)) {
      kept.push({ ...item, one_line: "Review guidance (behavior unverified): " + item.one_line });
      continue;
    }
    kept.push(verdict === "changed" ? { ...item, verdict: "changed" } : item);
  }
  return { kept, stale, unsupported };
}

/** The cached verdict of one entry in this checkout, if the evaluator has one. */
export function entryVerdict(id: string, options: KnowledgeOptions): string | undefined {
  const project = knowledgeProject(options);
  return cachedVerdicts(options, project.projectId, project.root)?.get(id);
}
export function recallItem(item: { level: KnowledgeLevel; label: string; entry: KnowledgeEntry; branch?: TeamEntry["branch"] }): RecallItem {
  const { id, kind, one_line, scope, source, evidence, created } = item.entry.mex;
  return { id, level: item.level, label: item.label, kind, one_line, scope, source: { type: source.type, ref: source.ref }, evidence, created, ...(item.branch ? { branch: item.branch } : {}) };
}
export function matchesQuery(entry: KnowledgeEntry, query: string): boolean {
  const searchable = new Set(recallWords([entry.text, entry.mex.one_line, entry.mex.kind, ...entry.mex.scope].join(" ")));
  return [...new Set(recallWords(query))].every(term => searchable.has(term));
}
export function recallPersonal(query: string, options: KnowledgeOptions, limit = 20, project = knowledgeProject(options), source?: References, collect?: (entry: KnowledgeEntry) => void): RecallResult {
  const check = personalReadGuard(join(project.location.home, "projects", project.projectId, "notes"));
  if (query.length > KNOWLEDGE_LIMITS.queryCharacters) throw new KnowledgeError("INVALID_QUERY", "Search text exceeds 256 characters.");
  const terms = [...new Set(recallWords(query))];
  if (!terms.length) throw new KnowledgeError("INVALID_QUERY", "Search requires at least one word.");
  if (!Number.isInteger(limit) || limit < 1 || limit > KNOWLEDGE_LIMITS.results) throw new KnowledgeError("INVALID_LIMIT", "Search limit must be between 1 and 100.");
  const directory = readDirectory(project);
  if (!directory) return { entries: [], truncated: false };
  const { retired } = project;
  const names: string[] = [];
  const handle = opendirSync(directory);
  try {
    let child, seen = 0;
    while ((child = handle.readSync())) {
      if (++seen > KNOWLEDGE_LIMITS.entries) throw new KnowledgeError("STORE_LIMIT", "Personal note directory exceeds the scan limit.");
      if (/^mx_[a-z0-9]{6,64}\.md$/u.test(child.name)) names.push(child.name.slice(0, -3));
    }
  } finally { handle.closeSync(); }
  names.sort();
  const matches: RecallItem[] = [];
  let totalBytes = 0, unsupported = 0;
  for (const id of names) {
    const content = readEntryFile(join(directory, `${id}.md`));
    if (content === undefined) continue;
    totalBytes += Buffer.byteLength(content, "utf8");
    if (totalBytes > KNOWLEDGE_LIMITS.scanBytes) throw new KnowledgeError("STORE_LIMIT", "Personal notes exceed the byte scan limit.");
    if (retired.has(id)) continue;
    let entry = parseEntry(content);
    if (entry.mex.id !== id) throw new KnowledgeError("INVALID_ENTRY", "Entry id does not match its filename.");
    if (entry.mex.status !== "active") continue;
    source ??= references(project.root);
    entry = gateStoredEntry(entry, source);
    collect?.(entry);
    const searchable = new Set(recallWords([entry.text, entry.mex.one_line, entry.mex.kind, ...entry.mex.scope].join(" ")));
    if (!terms.every(term => searchable.has(term))) continue;
    if (isUnsupportedInference(entry)) { unsupported++; continue; }
    const { kind, one_line, scope, source: entrySource, evidence, created } = entry.mex;
    matches.push({ id, level: "personal", label: display(entry).label, kind, one_line, scope, source: { type: entrySource.type, ref: entrySource.ref }, evidence, created });
  }
  matches.sort((a, b) => a.created !== b.created ? (a.created > b.created ? -1 : 1) : a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
  check();
  return { entries: matches.slice(0, limit), truncated: matches.length > limit, ...(unsupported ? { unsupported } : {}) };
}

/**
 * Recall's order when the native ranker finds nothing: your notes, then team
 * entries, then hints; newest first. The dashboard's search uses it too.
 */
export function compareRecallItems(a: Pick<RecallItem, "level" | "created" | "id">, b: Pick<RecallItem, "level" | "created" | "id">): number {
  return KNOWLEDGE_PRIORITY.indexOf(a.level) - KNOWLEDGE_PRIORITY.indexOf(b.level)
    || b.created.localeCompare(a.created) || a.id.localeCompare(b.id);
}

export function recall(query: string, options: KnowledgeOptions, limit = 20): RecallResult {
  const project = knowledgeProject(options);
  const personalEntries: PersonalEntry[] = [];
  const personal = recallPersonal(query, options, limit, project, undefined, entry => personalEntries.push(display(entry)));
  const team = teamEntries(options);
  const hints = readHints(options);
  const candidates = [...personalEntries, ...team.entries, ...hints.entries].filter(item => !project.retired.has(item.entry.mex.id));
  const byId = new Map<string, StoredEntry>();
  for (const item of candidates) if (!byId.has(item.entry.mex.id)) byId.set(item.entry.mex.id, item);
  const learned = new Set([...byId.values()].filter(item => isLearned(item.entry)).map(item => item.entry.mex.id));
  const reader = openRecordReadOnly(options);
  let setting: string | undefined;
  try { setting = reader?.setting("global", "delivery.aliases"); } finally { reader?.close(); }
  const matchedUnsupported = [...byId.values()].filter(item => isUnsupportedInference(item.entry) && matchesQuery(item.entry, query)).length;
  const ranked = rankNative(query, [...byId.values()].filter(item => !isUnsupportedInference(item.entry)).map(item => item.entry), aidsEnabled(options.env ?? process.env, setting));
  // The ranker leaves out words most entries share, so with a few notes a word
  // they all use ("staging") finds nothing; the literal match then answers.
  if (ranked.hits?.length) {
    const { kept: found, stale, unsupported } = gateRecall(ranked.hits.map(hit => ({ ...recallItem(byId.get(hit.id)!), score: hit.score, why: { matched: hit.matched, exact: hit.exact } })), options, project, learned, byId);
    const hidden = unsupported + matchedUnsupported;
    return { entries: found.slice(0, limit), truncated: found.length > limit, withheld: team.withheld + hints.withheld, ...(stale ? { stale } : {}), ...(hidden ? { unsupported: hidden } : {}), ...(hints.partial ? { hintsPartial: true } : {}), ranking: { engine: "native" } };
  }
  const items = [...personal.entries, ...[...team.entries, ...hints.entries].filter(item => !project.retired.has(item.entry.mex.id) && matchesQuery(item.entry, query)).map(recallItem)];
  const seen = new Set<string>();
  const unique = items.filter(item => !seen.has(item.id) && !!seen.add(item.id));
  unique.sort(compareRecallItems);
  const { kept: entries, stale, unsupported } = gateRecall(unique, options, project, learned, byId);
  const withheld = team.withheld + hints.withheld;
  const hidden = unsupported + (personal.unsupported ?? 0);
  return { entries: entries.slice(0, limit), truncated: personal.truncated || entries.length > limit, ...(withheld ? { withheld } : {}), ...(stale ? { stale } : {}), ...(hidden ? { unsupported: hidden } : {}), ...(hints.partial ? { hintsPartial: true } : {}), ranking: { engine: "legacy", reason: ranked.reason ?? "no-native-hits" } };
}
