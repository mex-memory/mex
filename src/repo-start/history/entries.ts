/**
 * Code facts as entries (producer `code-facts`). What the code-facts job mined,
 * plus exact readings of declared files (.gitattributes, CI, CODEOWNERS, env and
 * Docker files), proposed through the producer gate inside the same job run.
 *
 * Delivery acts on these entries at reads and edits, so a vague entry is worse
 * than none: every entry carries a complete check that passes today, each fact
 * type is capped, and statistical facts are skipped in small repositories.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { join, posix } from "node:path";
import { globToRegExp } from "../../file-index/glob.js";
import { parseJsonc } from "../../jsonc.js";
import { isTestDataPath } from "../../shared/code-corpus.js";
import type { RecordLocation } from "../../record/location.js";
import type { GateContext, GateResult, Proposal, ProposedCheck } from "../../knowledge/gate.js";
import { hasSecret } from "../../knowledge/gates.js";
import { repoFile } from "../../knowledge/references.js";
import { checkName, ciMatch, disabledIf, isGenerateLine, linePurpose, packageFor } from "../recipes/ci.js";
import { checkSpan, ciCheckCommand, ciCheckHit, ciKnownFrom, ciStepFolder, finishHit, inCiFolder, isNotFullCheck, resolveCiLine, type CheckSpan } from "./commands.js";
import { recipeChecks, type RecipesFile } from "../recipes/index.js";
import { scriptCommand, selectorTarget } from "../recipes/node.js";
import { pointer, record, RepoFiles, strings } from "../recipes/source.js";
import type { CodeFactsFile } from "./job.js";
import { answeredHandEdits } from "../questions/answers.js";
import { followUpProposals } from "./follow.js";
import { attributeGenerated, attributeMatcher, declaredGenerated, generatedMarker, generatorTool } from "./mine.js";
import { cachedGenerated, newerEntriesProducer } from "./freshness.js";
import { openRecordReadOnly } from "../../record/index.js";

export const FACT_LIMITS = Object.freeze({
  /** Below either, statistical facts (layer rules) are skipped. */
  commits: 50,
  sourceFiles: 30,
  /** Entries per fact type, after grouping. */
  generated: 50,
  layer: 30,
  ci: 30,
  env: 30,
});

export type FactType = "generated" | "layer" | "ci" | "env";
const FACT_TYPES: readonly FactType[] = ["generated", "layer", "ci", "env"];
/** Each fact type owns its entry kinds, so one type's sweep never touches another's entries. */
const TYPE_KINDS: Readonly<Record<FactType, readonly string[]>> = { generated: ["pitfall"], layer: ["rule"], ci: ["procedure"], env: ["recipe", "fact"] };
const TYPE_NAMES: Readonly<Record<FactType, string>> = { generated: "generated", layer: "layer", ci: "CI", env: "env/owners" };

const MAX_TRACKED = 50_000;
/** Test-only: a lower tracked-file cap, so a fixture can prove a partial listing. */
function maxTracked(): number {
  const value = Number(process.env.MEX_TEST_MAX_TRACKED);
  return process.env.MEX_TEST_MAX_TRACKED !== undefined && Number.isInteger(value) && value > 0 ? value : MAX_TRACKED;
}
const HEAD_BYTES = 1024;
const TEXT_BYTES = 256 << 10;
const SOURCE = /\.(?:[cm]?[jt]sx?|py|rs|cs|go|java|kts?|scala|rb|php|swift|c|cc|cpp|cxx|h|hh|hpp|m|mm|exs?|erl|hs|ml|fs|dart|lua|r|jl|clj|vue|svelte|zig|sol)$/iu;

export interface CodeFactEntriesInput {
  checkout: string;
  projectId: string;
  location: RecordLocation;
  facts: CodeFactsFile;
  /** The commits the job read, newest first. Kept for callers; generated files no longer use them. */
  commits?: ReadonlyArray<{ files: string[] }>;
}
export interface CodeFactEntriesOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  progress?: (text: string) => void;
  validate?: GateContext["validate"];
  /** Tests: stand-ins for the native evaluator. */
  observeChecks?: GateContext["observeChecks"];
  observeVerdicts?: GateContext["observeVerdicts"];
}
export interface CodeFactEntriesResult {
  /** One line for the job summary. */
  summary: string;
  /** Every fact type was read and proposed in full; false leaves the job to try again. */
  complete: boolean;
  results: Partial<Record<FactType, GateResult[]>>;
}

/** A proposal before the file index has counted its patterns. */
interface Draft {
  proposal: Proposal;
  /** Pattern checks by index: a marker must occur, a banned import must not. */
  counts?: Array<{ index: number; want: "some" | "one" | "none" }>;
}
interface TypeDrafts { drafts: Draft[]; skipped: Map<string, number>; capped: boolean; partial: boolean; }
const emptyType = (): TypeDrafts => ({ drafts: [], skipped: new Map(), capped: false, partial: false });
const skip = (type: TypeDrafts, reason: string) => type.skipped.set(reason, (type.skipped.get(reason) ?? 0) + 1);

const code = (text: string) => `\`${text}\``;
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folder = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
/** A display label of at most 80 characters, or the shorter fallback. */
function label(text: string, fallback: string): string { return text.length <= 80 ? text : fallback.slice(0, 80).trim(); }
function list(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
function pattern(scope: string, literal: string): ProposedCheck {
  return { kind: "pattern", role: "complete", target: { scope, pattern: literal } };
}
function proposal(fields: Omit<Proposal, "producer" | "model">): Proposal {
  return { producer: "code-facts", model: "none", ...fields };
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, "-c", "core.quotePath=off", ...args], {
    encoding: "utf8", timeout: 60_000, maxBuffer: 256 << 20, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
  });
}

/** A tracked file's text: never a link, never more than `limit` bytes. */
function readText(root: string, path: string, limit = TEXT_BYTES): string | undefined {
  const full = join(root, ...path.split("/"));
  let fd: number | undefined;
  try {
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) return undefined;
    fd = openSync(full, "r");
    const buffer = Buffer.alloc(stat.size);
    const read = readSync(fd, buffer, 0, stat.size, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}
function readHead(root: string, path: string): string | undefined {
  let fd: number | undefined;
  try {
    const full = join(root, ...path.split("/"));
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    fd = openSync(full, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    return buffer.subarray(0, readSync(fd, buffer, 0, HEAD_BYTES, 0)).toString("utf8");
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}
const lines = (text: string) => text.replace(/\r\n/gu, "\n").split("\n");

/** True when a newer entries producer already owns this project. */
function newerProducerOwns(location: RecordLocation, projectId: string): boolean {
  let reader: ReturnType<typeof openRecordReadOnly>;
  try { reader = openRecordReadOnly({ home: location.home }); }
  catch { return false; }
  if (!reader) return false;
  try { return newerEntriesProducer(reader, projectId); }
  finally { reader.close(); }
}

/** Turn the job's facts into proposals and save them through the gate, one fact type at a time. */
export async function proposeCodeFacts(input: CodeFactEntriesInput, options: CodeFactEntriesOptions = {}): Promise<CodeFactEntriesResult> {
  const { facts, checkout, projectId, location } = input;
  if (facts.skipped) return { summary: "", complete: true, results: {} };
  // A newer producer owns the project: do not propose or sweep its entries.
  if (newerProducerOwns(location, projectId)) return { summary: "entries: left for a newer version", complete: true, results: {} };
  const [{ nativeBinary, registerLiterals }, { propose, summarizeResults }, { readFactFile }] = await Promise.all([
    import("../../knowledge/check.js"), import("../../knowledge/gate.js"), import("../facts.js"),
  ]);
  if (!options.observeChecks && !nativeBinary(options.env)) {
    return { summary: "entries: none saved (no check evaluator)", complete: false, results: {} };
  }
  options.progress?.("turning code facts into entries");
  let tracked: string[];
  let trackedPartial = false;
  try {
    const listed = git(checkout, ["ls-files", "-z"]).split("\0").filter(path => path && !isTestDataPath(path));
    trackedPartial = listed.length > maxTracked();
    tracked = listed.slice(0, maxTracked());
  } catch { return { summary: "entries: none saved (git ls-files failed)", complete: false, results: {} }; }
  const generatedRows = cachedGenerated(facts);
  const generatedList = generatedRows ?? [];
  const generated = new Set(generatedList.filter(item => declaredGenerated(item.signal)).map(item => item.path));
  const sourceFiles = tracked.filter(path => SOURCE.test(path) && !generated.has(path)).length;
  const small = facts.commits_read < FACT_LIMITS.commits || sourceFiles < FACT_LIMITS.sourceFiles;
  const recipes = readFactFile<RecipesFile>(location, projectId, "recipes.json");
  const notes: string[] = [];
  if (small) notes.push(`small repo: ${plural(facts.commits_read, "commit")}, ${plural(sourceFiles, "source file")}; mined facts skipped`);

  // A prefix of the tracked list is not membership: two marked files can look like a
  // whole folder, and CODEOWNERS/env scopes read the same prefix. Skip those drafts.
  // The draft cap is different: the full list is in hand, so bounded proposals stay.
  const types: Record<FactType, TypeDrafts> = {
    generated: trackedPartial ? emptyType() : generatedDrafts(checkout, tracked, { ...facts, generated: generatedList as CodeFactsFile["generated"] }, answeredHandEdits(location, projectId)),
    layer: small ? emptyType() : layerDrafts(facts, recipes),
    ci: ciDrafts(checkout, recipes),
    env: trackedPartial ? emptyType() : envDrafts(checkout, tracked, recipes),
  };
  const complete: Record<FactType, boolean> = { generated: true, layer: true, ci: true, env: true };
  // A truncated tracked listing cannot prove an unseen file stopped matching, so nothing is swept.
  if (trackedPartial) {
    complete.generated = complete.layer = complete.ci = complete.env = false;
    notes.push("tracked file list incomplete");
  }
  // Layer rules need the file index's imports; without them there is nothing to judge a sweep by.
  if (!small && (facts.layers_skipped || !Array.isArray(facts.layer_rules))) complete.layer = false;
  // Package names and setup recipes come from recipes.json; until `mex` writes it, keep what exists.
  if (!recipes) {
    complete.layer = complete.ci = complete.env = false;
    notes.push("no recipes.json yet");
  } else if (recipes.partial) {
    complete.layer = complete.ci = complete.env = false;
    notes.push("recipes.json is partial");
  }
  // The generated list is capped in the facts file; a full list can't prove an entry's file stopped being generated.
  if (generatedList.length >= 5000) complete.generated = false;
  // A missing or malformed generated list is not a complete observation, so the sweep stays off.
  if (!generatedRows) complete.generated = false;
  // Old caches may still carry history-only generated hints; they are ignored, and the list is not a complete observation.
  if (generatedList.some(item => item.signal === "history")) complete.generated = false;
  // Unreadable headers or .gitattributes are not proof those generated files are gone.
  if (facts.generated_partial) {
    complete.generated = false;
    notes.push("generated sources incomplete");
  }

  // Pattern checks need the file index to count their literal, in this run: register the
  // literals, refresh the index (only the counts are redone when just the literals changed),
  // then read the counts the evaluator will see.
  const literals = new Set<string>();
  for (const type of FACT_TYPES) for (const draft of types[type].drafts) {
    for (const check of draft.proposal.checks ?? []) if (check.kind === "pattern") literals.add(check.target.pattern);
    for (const trigger of draft.proposal.anchors?.when ?? []) if (trigger.match === "literal" && trigger.type !== "file") literals.add(trigger.pattern);
  }
  if (literals.size) {
    const counted = await countedIndex(checkout, projectId, location, [...literals], registerLiterals);
    for (const type of FACT_TYPES) {
      const kept: Draft[] = [];
      for (const draft of types[type].drafts) {
        if (!draft.counts?.length) { kept.push(draft); continue; }
        if (!counted) { complete[type] = false; continue; }
        const reason = applyCounts(draft, counted);
        // A missing count, incomplete index coverage, or a zero that contradicts a
        // marker we just read is not proof the fact is gone: keep the sweep off.
        if (reason === "pattern not counted" || reason === "pattern reading incomplete") { complete[type] = false; continue; }
        if (reason) skip(types[type], reason);
        else kept.push(draft);
      }
      types[type].drafts = kept;
    }
    counted?.close();
    if (!counted) notes.push("no file index for pattern checks");
  }

  const results: Partial<Record<FactType, GateResult[]>> = {};
  const parts: string[] = [];
  for (const type of FACT_TYPES) {
    const { drafts, skipped, capped, partial } = types[type];
    if (capped || partial) complete[type] = false;
    if (partial && type === "generated" && !notes.includes("generated sources incomplete")) notes.push("generated sources incomplete");
    if (partial && type === "env" && !notes.includes("declared sources incomplete")) notes.push("declared sources incomplete");
    const sweep = complete[type] ? { producer: "code-facts" as const, includes: (entry: { mex: { kind: string } }) => TYPE_KINDS[type].includes(entry.mex.kind) } : undefined;
    if (drafts.length || sweep) {
      results[type] = await propose(drafts.map(draft => draft.proposal), {
        projectPath: checkout, home: location.home, env: options.env, now: options.now,
        validate: writer => {
          options.validate?.(writer);
          if (newerEntriesProducer(writer, projectId)) throw new Error("A newer entries version owns this project.");
        },
        observeChecks: options.observeChecks, observeVerdicts: options.observeVerdicts, sweep,
      });
    }
    const extra = [...skipped].map(([reason, n]) => `${n} skipped: ${reason}`);
    if (capped) extra.push(`capped at ${FACT_LIMITS[type]}`);
    parts.push(`${TYPE_NAMES[type]} ${summarizeResults(results[type] ?? [])}${extra.length ? ` (${extra.join("; ")})` : ""}`);
  }
  return {
    summary: `entries: ${parts.join("; ")}${notes.length ? `; ${notes.join("; ")}` : ""}`,
    complete: FACT_TYPES.every(type => complete[type]), results,
  };
}

interface Counter {
  counts(scope: string, literal: string): number | undefined;
  coverage(scope: string): { files: number; indexed: number };
  close(): void;
}
async function countedIndex(checkout: string, projectId: string, location: RecordLocation, literals: string[],
  registerLiterals: (directory: string, projectId: string, literals: readonly string[]) => boolean): Promise<Counter | undefined> {
  const [{ openIndex }, { buildIndex }, { patternId }] = await Promise.all([
    import("../../file-index/read.js"), import("../../file-index/build.js"), import("../../file-index/classify.js"),
  ]);
  const open = () => openIndex({ recordDirectory: location.directory, projectId, checkout });
  const before = open();
  if (!before) return undefined;
  before.close();
  try {
    registerLiterals(location.directory, projectId, literals);
    await buildIndex({ root: checkout, projectId, recordDirectory: location.directory });
  } catch { return undefined; }
  const index = open();
  if (!index) return undefined;
  return {
    counts: (scope, literal) => { const id = patternId(literal); return index.patternCounts(scope, [id])[id]; },
    coverage: scope => index.coverage(scope),
    close: () => index.close(),
  };
}

/** The index skipped some files in scope, so a count is not a complete observation. */
function coverageIncomplete(counter: Counter, scope: string): boolean {
  const coverage = counter.coverage(scope);
  return coverage.files === 0 || coverage.indexed < coverage.files;
}

/** Fill in each pattern check's count, or say why the draft can't be proposed. */
function applyCounts(draft: Draft, counter: Counter): string | undefined {
  const checks = draft.proposal.checks!;
  for (const { index, want } of draft.counts ?? []) {
    const check = checks[index]!;
    if (check.kind !== "pattern") continue;
    const count = counter.counts(check.target.scope, check.target.pattern);
    if (count === undefined) return "pattern not counted";
    // A found banned import is a real negative even if other files in scope were skipped.
    if (want === "none" && count > 0) return "import literal already in use";
    // patternCounts pre-fills 0 and skips unindexed files, so a parse failure or
    // a file over the 4 MiB index limit reads as absence. Check coverage, and
    // treat a zero that contradicts a marker we observed as incomplete.
    if (coverageIncomplete(counter, check.target.scope)) return "pattern reading incomplete";
    if ((want === "some" || want === "one") && count === 0) return "pattern reading incomplete";
    // A literal that also occurs inside another line can't say which line it holds.
    if (want === "one" && count !== 1) return "literal not unique";
    checks[index] = { ...check, saw: { count } };
  }
  return undefined;
}

// ── Generated files ──

/** A `.gitattributes` or CODEOWNERS pattern as a scope glob, or undefined when the dialects differ. */
export function ignoreStyleGlob(raw: string, directoryContents: boolean): string | undefined {
  const pattern = raw.trim();
  if (!pattern || /[[\]{}\\!\s]/u.test(pattern) || pattern.startsWith("#")) return undefined;
  const dir = pattern.endsWith("/");
  const body = pattern.replace(/^\//u, "").replace(/\/+$/u, "");
  if (!body) return undefined;
  const anchored = pattern.replace(/\/+$/u, "").includes("/");
  const segments = body.split("/");
  if (segments.some(part => part === "" || part === "." || part === ".." || (part.includes("**") && part !== "**"))) return undefined;
  let glob = anchored ? body : `**/${body}`;
  const last = segments.at(-1)!;
  if (dir || last === "**") glob = last === "**" ? glob : `${glob}/**`;
  else if (directoryContents && !/[*?]/u.test(last)) glob = `${glob}/**`;
  return glob;
}
const repoWide = (glob: string) => /^(?:\*\*\/)*(?:\*\*|\*|\*\*\/\*)$/u.test(glob);

function generatedDrafts(checkout: string, tracked: string[], facts: CodeFactsFile,
  handEditsAllowed: ReadonlySet<string> = new Set()): TypeDrafts {
  const out = emptyType();
  const covered = new Set<string>();
  const add = (draft: Draft) => { if (out.drafts.length < FACT_LIMITS.generated) out.drafts.push(draft); else out.capped = true; };

  // Declared in .gitattributes: one entry per line, scoped by the line's own pattern.
  // A tracked file we cannot read is unavailable, not absent.
  const attributes = tracked.includes(".gitattributes") ? readText(checkout, ".gitattributes") : undefined;
  if (tracked.includes(".gitattributes") && attributes === undefined) out.partial = true;
  if (attributes !== undefined) {
    const marked = new Set(attributeGenerated(attributes, tracked));
    for (const line of lines(attributes)) {
      const [raw, ...attrs] = line.trim().split(/\s+/u);
      if (!raw || raw.startsWith("#") || !attrs.some(a => a === "linguist-generated" || a === "linguist-generated=true")) continue;
      const glob = ignoreStyleGlob(raw, false);
      const matcher = attributeMatcher(raw);
      const matched = tracked.filter(matcher);
      if (!glob || repoWide(glob) || !matched.length || !matched.every(path => marked.has(path)) || !sameMatches(glob, tracked, matched)) {
        skip(out, "gitattributes pattern without an exact scope"); continue;
      }
      matched.forEach(path => covered.add(path));
      add({
        proposal: proposal({
          key: `generated\ngitattributes\n${raw}`, kind: "pitfall", anchors: { scope: [glob] },
          text: `Files matching ${code(glob)} are generated: \`.gitattributes\` marks them \`linguist-generated\`. Don't edit them by hand; change what generates them and regenerate.`,
          oneLine: `Files matching ${code(glob)} are generated; don't edit them by hand.`,
          label: label(`mined from code, ${matched.length} of ${matched.length} matching files marked generated`, "mined from code, marked generated in .gitattributes"),
          source: { type: "mined", ref: ".gitattributes" }, checks: [pattern(".gitattributes", line.trim())],
        }),
        counts: [{ index: 0, want: "some" }],
      });
    }
  }

  // Header markers: grouped by a folder or a file suffix that is all generated.
  const trackedSet = new Set(tracked);
  const markers = new Map<string, { literal: string; tool?: string }>();
  for (const item of facts.generated) {
    // A person said this file is edited by hand (setup questions): no pitfall says otherwise.
    if (item.signal !== "marker" || covered.has(item.path) || !trackedSet.has(item.path) || handEditsAllowed.has(item.path)) continue;
    const head = readHead(checkout, item.path);
    if (head === undefined) { out.partial = true; continue; }
    const literal = generatedMarker(head);
    if (literal) markers.set(item.path, { literal, tool: generatorTool(head) });
  }
  const groups = groupMarkers(tracked, markers);
  for (const group of groups) {
    const literals = new Map<string, number>();
    for (const path of group.paths) { const { literal } = markers.get(path)!; literals.set(literal, (literals.get(literal) ?? 0) + 1); }
    const literal = [...literals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    const tools = new Set(group.paths.map(path => markers.get(path)!.tool));
    const tool = tools.size === 1 ? [...tools][0] : undefined;
    const by = tool ? `, written by ${code(tool)}` : "";
    const n = group.paths.length;
    const what = group.kind === "file" ? code(group.scope) : group.kind === "folder" ? `Files under ${code(`${group.folder}/`)}` : `Files matching ${code(group.scope)}`;
    const verb = group.kind === "file" ? "is" : "are";
    const it = group.kind === "file" ? "it" : "them";
    add({
      proposal: proposal({
        key: `generated\nmarker\n${group.scope}`, kind: "pitfall", anchors: { scope: [group.scope] },
        // The marker in quotes, not a code span: the gate reads a span like `auto-generated by` as a command.
        text: `${what} ${verb} generated (${group.kind === "file" ? "it carries" : "each carries"} a "${literal}" header${by}). Don't edit ${it} by hand; change what generates ${it} and regenerate.`,
        oneLine: `${what} ${verb} generated; don't edit ${it} by hand.`,
        label: label(`mined from code, ${n} of ${n} ${n === 1 ? "file carries" : "files carry"} a generated header`, "mined from code, generated header"),
        source: { type: "mined", ref: group.scope }, checks: [pattern(group.scope, literal)],
      }),
      counts: [{ index: 0, want: "some" }],
    });
  }
  return out;
}

function sameMatches(glob: string, tracked: string[], matched: string[]): boolean {
  const regex = globToRegExp(glob);
  const byGlob = tracked.filter(path => regex.test(path));
  return byGlob.length === matched.length && byGlob.every((path, i) => path === matched[i]);
}

interface MarkerGroup { kind: "folder" | "suffix" | "file"; scope: string; folder?: string; paths: string[]; }
/**
 * The largest folders whose tracked files all carry a marker, then file suffixes
 * (`.pb.go`, `_string.go`) whose tracked files all do, then single files. One
 * entry for a 400-file proto folder, not 400.
 */
function groupMarkers(tracked: string[], markers: ReadonlyMap<string, unknown>): MarkerGroup[] {
  const total = new Map<string, number>(), marked = new Map<string, number>();
  for (const path of tracked) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      total.set(dir, (total.get(dir) ?? 0) + 1);
      if (markers.has(path)) marked.set(dir, (marked.get(dir) ?? 0) + 1);
    }
  }
  const folders = new Map<string, string[]>(), rest: string[] = [];
  for (const path of [...markers.keys()].sort()) {
    const parts = path.split("/");
    let group: string | undefined;
    for (let i = 1; i < parts.length && !group; i++) {
      const dir = parts.slice(0, i).join("/");
      if ((marked.get(dir) ?? 0) >= 2 && marked.get(dir) === total.get(dir)) group = dir;
    }
    if (group) folders.set(group, [...(folders.get(group) ?? []), path]);
    else rest.push(path);
  }
  const suffixOf = (path: string) => /^[^.]+(\.[^/]+\.[^./]+)$/u.exec(base(path))?.[1] ?? /[^/_]_([A-Za-z0-9]+\.[A-Za-z0-9]+)$/u.exec(base(path))?.[0].slice(1);
  const bySuffix = new Map<string, string[]>();
  for (const path of rest) { const suffix = suffixOf(path); if (suffix) bySuffix.set(suffix, [...(bySuffix.get(suffix) ?? []), path]); }
  const suffixes = new Map<string, string[]>();
  for (const [suffix, paths] of bySuffix) {
    if (paths.length < 3 || /[*?{}[\]]/u.test(suffix)) continue;
    const all = tracked.filter(path => base(path).endsWith(suffix) && base(path).length > suffix.length);
    if (all.length === paths.length) suffixes.set(suffix, paths);
  }
  const inSuffix = new Set([...suffixes.values()].flat());
  return [
    ...[...folders].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .map(([dir, paths]): MarkerGroup => ({ kind: "folder", scope: `${dir}/**`, folder: dir, paths })),
    ...[...suffixes].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .map(([suffix, paths]): MarkerGroup => ({ kind: "suffix", scope: `**/*${suffix}`, paths })),
    ...rest.filter(path => !inSuffix.has(path)).map((path): MarkerGroup => ({ kind: "file", scope: path, paths: [path] })),
  ];
}

// ── Layer rules ──

/** A package name precise enough to ban: scoped, or with a separator, so its quoted form never reads as a plain word. */
export const preciseName = (name: string) => /^@[a-z0-9][\w.-]*\/[\w.-]+$/iu.test(name) || /^[a-z0-9][\w-]*[-._][\w.-]+$/iu.test(name);

function layerDrafts(facts: CodeFactsFile, recipes: RecipesFile | undefined): TypeDrafts {
  const out = emptyType();
  const packages = recipes?.packages ?? [];
  for (const rule of Array.isArray(facts.layer_rules) ? facts.layer_rules : []) {
    const target = packages.find(pkg => pkg.path === rule.to && pkg.kind === "node" && pkg.name);
    if (!target || !preciseName(target.name)) {
      // A folder reached by relative paths has no literal that names only it, but the file
      // index resolves those imports to paths: a relation check counts them (0 today, which
      // the gate proves), and the speed bump stops an edit that adds one.
      if (out.drafts.length >= FACT_LIMITS.layer) { out.capped = true; break; }
      const scope = `${rule.from}/**`, from = base(rule.from), to = base(rule.to);
      out.drafts.push({
        proposal: proposal({
          key: `layer\n${rule.from}\n${rule.to}`, kind: "rule",
          anchors: { scope: [scope] },
          text: `${code(rule.from)} never imports ${code(rule.to)}: ${plural(rule.imports, "import")} go from ${code(rule.to)} into ${code(rule.from)} and none go back. Keep the dependency one-way.`,
          oneLine: `${code(rule.from)} never imports ${code(rule.to)}; keep the dependency one-way.`,
          label: label(`mined from code: ${rule.imports} imports go ${to}→${from}, none ${from}→${to}`, `mined from code: ${rule.imports} imports one way, none back`),
          source: { type: "mined", ref: scope },
          checks: [{ kind: "relation", role: "complete", target: { query: "imports", from: scope, to: `${rule.to}/**` }, saw: { count: 0 } }],
        }),
      });
      continue;
    }
    if (out.drafts.length >= FACT_LIMITS.layer) { out.capped = true; break; }
    const name = target.name, scope = `${rule.from}/**`;
    const literals = [`'${name}'`, `"${name}"`, `'${name}/`, `"${name}/`];
    const from = base(rule.from), to = base(rule.to);
    out.drafts.push({
      proposal: proposal({
        key: `layer\n${rule.from}\n${rule.to}`, kind: "rule",
        anchors: { scope: [scope], when: literals.map(literal => ({ type: "anti" as const, match: "literal" as const, pattern: literal })) },
        text: `${code(rule.from)} never imports ${code(name)} (${code(rule.to)}): ${plural(rule.imports, "import")} go from ${code(rule.to)} into ${code(rule.from)} and none go back. Keep the dependency one-way.`,
        oneLine: `${code(rule.from)} never imports ${code(name)}; keep the dependency one-way.`,
        label: label(`mined from code: ${rule.imports} imports go ${to}→${from}, none ${from}→${to}`, `mined from code: ${rule.imports} imports one way, none back`),
        source: { type: "mined", ref: scope }, checks: literals.map(literal => pattern(scope, literal)),
      }),
      counts: literals.map((_, index) => ({ index, want: "none" as const })),
    });
  }
  return out;
}

// ── CI path obligations ──

/** A GitHub Actions `paths` filter as a scope glob, or undefined when it can't be said exactly. */
export function actionsPathGlob(raw: string): string | undefined {
  const value = raw.trim();
  if (!value || value.startsWith("!") || value.startsWith("/") || /[?+[\]{}\\\s]/u.test(value)) return undefined;
  const segments: string[] = [];
  for (const part of value.replace(/\/+$/u, "/**").replace(/^\.\//u, "").split("/")) {
    if (part === "" || part === "." || part === "..") return undefined;
    if (part.includes("**") && part !== "**") {
      // `**.js`: any path ending in .js.
      if (!part.startsWith("**") || part.slice(2).includes("*")) return undefined;
      segments.push("**", `*${part.slice(2)}`);
    } else segments.push(part);
  }
  const glob = segments.join("/");
  return repoWide(glob) ? undefined : glob;
}

const OBLIGATIONS = new Set(["test", "build", "lint", "typecheck"]);

/** Root instruction files an agent reads before it edits. Bounded: these paths only. */
const FINISH_FILES = ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "GEMINI.md", ".cursorrules", ".github/copilot-instructions.md"];
const FINISH_CUE = /\b(?:before you finish|before finishing|before you commit|before committing|before you push|before pushing|before you open|when you(?:'re| are) done)\b/iu;
const FINISH_NEGATED = /\b(?:do not|don't|dont|never)\b/iu;
const GENERATED_BLOCK = /<!--\s*mex-agent:[\w-]+:start\s*-->[\s\S]*?<!--\s*mex-agent:[\w-]+:end\s*-->/gu;

interface WorkflowTrigger {
  kind: "scoped" | "wide";
  /** push / pull_request, in that order, for a repo-wide workflow. One event when a paths filter names the area. */
  events: string[];
  paths?: unknown[];
  filtered?: boolean;
  branch?: string;
  /** Code paths skipped on every recorded event. Docs-only skips are not listed: the check still covers the code. */
  skips: string[];
  /** JSON pointer of the trigger, or of the paths list when the workflow is scoped. */
  pointer: string;
}

/**
 * How this workflow fires on push or pull request. A `paths` filter keeps the
 * scoped fact. `paths-ignore` still runs for the rest of the repo, so it is
 * repo-wide. No filter means the same. A push that only lists tags is a
 * release, not the check. `on` may be a string, a list, or a map, and YAML
 * 1.1 may have stored the key as `true`.
 */
function workflowTrigger(workflow: Record<string, unknown>): WorkflowTrigger | undefined {
  const key = workflow.on !== undefined ? "on" : workflow.true !== undefined ? "true" : undefined;
  if (!key) return undefined;
  const raw = workflow[key];
  const at = (...parts: string[]) => pointer(key, ...parts);
  if (typeof raw === "string") return raw === "push" || raw === "pull_request" ? { kind: "wide", events: [raw], skips: [], pointer: at() } : undefined;
  if (Array.isArray(raw)) {
    const names = strings(raw);
    const events = ["push", "pull_request"].filter(name => names.includes(name));
    return events.length ? { kind: "wide", events, skips: [], pointer: at() } : undefined;
  }
  const on = record(raw);
  if (!on) return undefined;
  for (const event of ["pull_request", "push"] as const) {
    const body = record(on[event]);
    if (body && Array.isArray(body.paths)) return { kind: "scoped", events: [event], paths: body.paths, skips: [], pointer: at(event, "paths") };
  }
  const events = (["push", "pull_request"] as const).filter(event => Object.prototype.hasOwnProperty.call(on, event) && (event === "pull_request" || !tagOnly(record(on[event]))));
  if (!events.length) return undefined;
  // Only spell out a lone literal push branch. An abbreviated ignore list
  // or a mix of event-specific filters is never the whole trigger.
  const filtered = events.some(event => Object.keys(record(on[event]) ?? {}).length > 0);
  const push = events.length === 1 && events[0] === "push" ? record(on.push) : undefined;
  const branches = push && Object.keys(push).length === 1 ? push.branches : undefined;
  const branch = Array.isArray(branches) && branches.length === 1 && typeof branches[0] === "string"
    && /^[\w./-]{1,80}$/u.test(branches[0]) && !hasSecret(branches[0]) ? branches[0] : undefined;
  return { kind: "wide", events: [...events], filtered, branch, skips: codeSkips(on, events), pointer: events.length === 1 ? at(events[0]!) : at() };
}

function tagOnly(body: Record<string, unknown> | undefined): boolean {
  if (!body) return false;
  return body.tags !== undefined && body.branches === undefined && body.paths === undefined && body["paths-ignore"] === undefined;
}

function ignoreList(body: Record<string, unknown> | undefined): string[] {
  if (!body) return [];
  const raw = body["paths-ignore"];
  if (typeof raw === "string") return [raw];
  return strings(raw);
}

/** Paths ignored on every event. A docs-only skip still leaves the check covering the code, so it is not named. */
function codeSkips(on: Record<string, unknown>, events: string[]): string[] {
  let shared: Set<string> | undefined;
  for (const event of events) {
    const list = ignoreList(record(on[event]));
    if (!list.length) return [];
    const set = new Set(list);
    shared = shared ? new Set([...shared].filter(item => set.has(item))) : set;
  }
  return [...(shared ?? [])].filter(item => !docSkip(item)).slice(0, 3);
}

function docSkip(glob: string): boolean {
  const value = glob.trim().replace(/^\.\//u, "").replace(/\\/gu, "/");
  if (!value || value.includes("${{") || !/^[A-Za-z0-9_.*\/-]+$/u.test(value)) return true;
  if (/^(?:docs?|documentation|changelog|licenses?)(?:\/|$)/iu.test(value)) return true;
  if (/^(?:\*\*\/)?(?:docs?|documentation)\//iu.test(value)) return true;
  if (/^(?:\.vscode|\.idea)(?:\/|$)/iu.test(value)) return true;
  if (/^(?:README|CHANGELOG|CONTRIBUTING|LICENSE|LICENCE|COPYING)(?:\.[A-Za-z0-9]+)?$/iu.test(value)) return true;
  if (value === ".gitignore" || value === ".gitattributes") return true;
  if (/^(?:\*\*\/)?\*\.(?:md|rst|txt)$/iu.test(value)) return true;
  return false;
}

function docsWorkflow(file: string): boolean {
  const name = file.slice(file.lastIndexOf("/") + 1);
  return /(?:^|[^a-z])docs?(?:[^a-z]|$)/iu.test(name);
}

/** A job that runs only when a label is applied is not the check on an ordinary push or pull request. */
function labelGated(value: unknown): boolean {
  return typeof value === "string" && /\blabels\b/u.test(value);
}

function eventPhrase(events: string[], file = ""): string {
  const request = file.endsWith(".gitlab-ci.yml") ? "merge request" : "pull request";
  return list(events.map(event => event === "pull_request" ? request : event));
}

interface LocalCommand { command: string; check: ProposedCheck; selector?: ProposedCheck }
interface CiItem extends LocalCommand {
  /** Only the local command is a Stop obligation. Different package managers
   * can invoke the same script in separate jobs. */
  invoked?: string;
  invocation: ProposedCheck;
  directory?: ProposedCheck;
  span: CheckSpan;
  conditional?: boolean;
  filters?: ProposedCheck[];
}

function ciIdentity(item: CiItem): string {
  return JSON.stringify([item.command, item.invoked]);
}

/** Never present a resolved expression, abbreviated recipe, shell fragment
 * or arbitrary script arguments as a literal invocation. Keep the local
 * guidance and the hash of the entire step even when we cannot quote it. */
function ciInvocation(line: string, run: string, folder: string, local: string, match?: string): string | undefined {
  if (!lines(run).some(raw => raw.trim() === line)) return undefined;
  if (line === local) return inCiFolder(folder, line);
  const script = /^script:[^:]*:(.+)$/u.exec(match ?? "")?.[1];
  if (!script || hasSecret(line) || !/^[\w@.:/ -]+$/u.test(line)) return undefined;
  const args = line.split(/\s+/u).slice(1);
  if (args[0] === "run" || args[0] === "run-script") args.shift();
  if (args.length !== 1 || args[0] !== script) return undefined;
  return inCiFolder(folder, line);
}

/** Pin the parsed scalar, including all lines of a run block, without retaining the body. */
function scriptCheck(run: string, file: string, at: string, body: string, role: "complete" | "supporting"): ProposedCheck {
  return {
    kind: "command", role, target: { run, file, pointer: at, checkScript: true },
    saw: { exists: true, hash: `sha256:${createHash("sha256").update(body).digest("hex")}` },
  };
}

/** Record only simple, public filter values. Arbitrary expressions and
 * shell bodies may contain credentials. Unpinned conditions still require
 * review after workflow edits. Never evaluate the expression here. */
function ciFilters(workflow: Record<string, unknown>, file: string, name: string, job: Record<string, unknown>, step: Record<string, unknown>, index: number): ProposedCheck[] {
  const checks: ProposedCheck[] = [];
  function pin(at: string, value: string | string[]): void {
    checks.push({ kind: "key", role: "complete", target: { file, pointer: at }, saw: { value } });
  }
  const needs = Array.isArray(job.needs) ? job.needs : job.needs === undefined ? [] : [job.needs];
  if (needs.length > 16 || !needs.every(id => typeof id === "string" && /^[a-z_][\w-]{0,63}$/iu.test(id) && !hasSecret(id))) return [];
  if (needs.length) pin(pointer("jobs", name, "needs"), typeof job.needs === "string" ? job.needs : needs);
  function condition(value: unknown, at: string): void {
    if (typeof value !== "string" || value.length > 256 || hasSecret(value)) return;
    const expression = /^\$\{\{\s*(.*?)\s*\}\}$/u.exec(value)?.[1] ?? value;
    const output = /^needs\.([\w-]+)\.outputs\.([\w-]+)\s*==\s*'(?:true|false)'$/u.exec(expression);
    if (output && needs.includes(output[1])) {
      const dependency = record(record(workflow.jobs)?.[output[1]!]);
      const binding = record(dependency?.outputs)?.[output[2]!];
      if (typeof binding !== "string" || binding.length > 192 || hasSecret(binding)
        || !/^\$\{\{\s*steps\.[\w-]+\.outputs\.[\w-]+\s*\}\}$/u.test(binding)) return;
      pin(pointer("jobs", output[1]!, "outputs", output[2]!), binding);
    } else if (!/^github\.event_name\s*==\s*'(?:pull_request|push)'$/u.test(expression)) return;
    pin(at, value);
  }
  condition(job.if, pointer("jobs", name, "if"));
  condition(step.if, pointer("jobs", name, "steps", index, "if"));
  return checks;
}

/** The step and the definition it runs can change independently. Runner commands
 * are defined by the step itself. Keep both observations only for separate targets. */
function ciChecks(candidate: CiCandidate, shown: CiItem[]): ProposedCheck[] {
  const checks: ProposedCheck[] = [];
  if (candidate.file.startsWith(".github/workflows/")) {
    checks.push({ kind: "key", role: "complete", target: { file: candidate.file, pointer: candidate.pointer } });
  }
  for (const item of shown) {
    if (item.check.kind === "source" || (item.check.kind === "command" && item.check.target.file !== candidate.file)) checks.push(item.check);
    if (item.selector) checks.push(item.selector);
    if (item.directory) checks.push(item.directory);
    if (item.filters) checks.push(...item.filters);
  }
  // Share identical script evidence, but always pin each displayed step.
  const unique = new Map(checks.map(check => [JSON.stringify(check), check]));
  return [...unique.values(), ...shown.map(item => item.invocation)];
}

interface CiCandidate {
  file: string;
  kind: "wide" | "scoped";
  events: string[];
  filtered?: boolean;
  branch?: string;
  scopes: string[];
  skips: string[];
  pointer: string;
  items: CiItem[];
  steps: number;
}

// A step that runs a script file (`node tools/ci.ts`) names no tool MEX knows, so the file
// itself has to show that it is a check a person can run.

/** Names of the pipeline, not of a check: the body has to run one. `check.mjs` or `verify.sh` says it by name. */
const PIPELINE_NAMES = new Set(["ci", "all"]);
const SCRIPT_IMPORTS = 16;
const JS_FILE = /\.[cm]?[jt]sx?$/iu;
const QUOTE = "[\"'`]";
const LAUNCH = "(?:\\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|execa|execaSync|Popen|check_call|check_output|call|run|system)\\s*\\(|\\$(?=`))";
const RUN_PREFIX = "(?:(?:sudo|time|exec|npx|bunx|uvx|bundle exec|(?:uv|poetry|pipenv) run|(?:npm|pnpm|yarn) exec|python3? -m)\\s+)*";
const COMMAND_START = `(?:^|&&|\\|\\||;)\\s*${RUN_PREFIX}`;
const CHECKERS = "vitest|jest|mocha|pytest|tox|nox|phpunit|rspec|ctest|eslint|stylelint|tsc|mypy|pyright|ruff|flake8|golangci-lint|shellcheck";
const CHECK_COMMAND = `(?:(?:${CHECKERS})|(?:npm|pnpm|yarn|bun|cargo|go|deno|dotnet|make|just|turbo|nx|mvn|gradle|\\./gradlew|\\./mvnw)`
  + `["'\`\\s,[]+(?:run["'\`\\s,]+)?(?:test|tests|check|lint|typecheck|verify|clippy|vet))(?![\\w-])`;
const LAUNCHES_CHECK = new RegExp(`${LAUNCH}[^;]{0,200}?(?:${QUOTE}${RUN_PREFIX}(?:${CHECK_COMMAND})|["'\`\\s]--test(?![\\w-]))`, "u");
const SHELL_CHECK = new RegExp(`${COMMAND_START}(?:${CHECK_COMMAND})`, "mu");
/** The file is a test program itself, not something that arranges for work elsewhere. */
const TEST_PROGRAM = /^\s*(?:from|import)\s+(?:django\.test|unittest|pytest)\b|\bfrom\s*["'](?:node:test|vitest\/node)["']|\brequire\(\s*["']node:test["']\s*\)/mu;

/** Input only a CI provider supplies: the event, its tokens, an OIDC exchange. */
const RUNNER_INPUT = /\bGITHUB_(?:EVENT_(?:PATH|NAME)|TOKEN|HEAD_REF|BASE_REF)\b|\bACTIONS_(?:ID_TOKEN_REQUEST|RUNTIME)_(?:URL|TOKEN)\b|\bCI_(?:JOB_TOKEN|JOB_JWT\w*|MERGE_REQUEST_\w+|PIPELINE_SOURCE)\b|\bSYSTEM_ACCESSTOKEN\b|\bCIRCLE_(?:OIDC_TOKEN\w*|PULL_REQUEST)\b|\bgetIDToken\b|\bAssumeRoleWithWebIdentity\b|["']@actions\/github["']/u;
const CLOUD_SDK = /["'](?:@aws-sdk\/|aws-sdk["'/]|@google-cloud\/|google-auth-library["']|@azure\/(?:arm-|identity)|@pulumi\/)|^\s*(?:import|from)\s+(?:boto3|google\.cloud|azure\.(?:identity|mgmt))\b/mu;
const REMOTE_TOOL = "(?:ssh|scp|aws|gcloud|az|kubectl|helm|terraform|pulumi|flyctl|doctl)";
const LAUNCHES_REMOTE = new RegExp(`${LAUNCH}\\s*\\[?\\s*${QUOTE}${REMOTE_TOOL}(?=["'\`\\s])`, "u");
const SHELL_REMOTE = new RegExp(`${COMMAND_START}${REMOTE_TOOL}\\s+[\\w"'$@-]`, "mu");

const isShell = (file: string) => !JS_FILE.test(file) && !file.endsWith(".py");
/** Whole-line comments only: a `//` or `/*` inside a line can be a URL or a glob. */
function withoutComments(file: string, text: string): string {
  return JS_FILE.test(file) ? text.replace(/^\s*\/\*[\s\S]*?\*\//gmu, "").replace(/^\s*\/\/.*$/gmu, "") : text.replace(/^\s*#.*$/gmu, "");
}

/** The repository files a JavaScript or TypeScript script imports directly. */
function importedFiles(files: RepoFiles, file: string, text: string): string[] {
  if (!JS_FILE.test(file)) return [];
  const found = new Set<string>();
  let inspected = 0;
  for (const match of text.matchAll(/\b(?:from|import|require)\s*\(?\s*["'](\.{1,2}\/[^"'\n]+)["']/gu)) {
    if (++inspected > SCRIPT_IMPORTS) break;
    const path = posix.join(folder(file), match[1]!);
    if (path.startsWith("../") || path.length > 512 || /[\\:\x00-\x1f]/u.test(path)) continue;
    const bare = path.replace(/\.[cm]?jsx?$/u, "");
    const resolved = [path, ...[".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs"].map(ext => bare + ext), `${path}/index.ts`, `${path}/index.js`]
      .find(candidate => files.isFile(candidate));
    if (resolved) found.add(resolved);
  }
  return [...found];
}

/** True when `line` runs a script file that can't be shown to be a check a person can run locally. */
function withheldScript(files: RepoFiles, line: string, directory: string, privileged: boolean): boolean {
  const hit = ciCheckHit(files, line, directory);
  // Only a directly executed file is its own evidence at `/`. Known runners and targets are judged elsewhere.
  if (!hit?.file || hit.pointer !== "/") return false;
  const file = hit.file;
  try { if (!repoFile(files.root, file)) return true; } catch { return true; }
  const body = files.read(file);
  if (body === undefined) return true;
  const text = withoutComments(file, body);
  const remote = (path: string, source: string) => RUNNER_INPUT.test(source) || CLOUD_SDK.test(source) || LAUNCHES_REMOTE.test(source)
    || (isShell(path) && SHELL_REMOTE.test(source));
  if (remote(file, text)) return true;
  try {
    for (const path of importedFiles(files, file, text)) {
      if (!repoFile(files.root, path)) return true;
      const helper = files.read(path);
      if (helper === undefined || remote(path, withoutComments(path, helper))) return true;
    }
  } catch { return true; }
  if (TEST_PROGRAM.test(text)) return false;
  if (privileged) return true;
  if (!PIPELINE_NAMES.has(base(file).replace(/\.[^.]+$/u, "").toLowerCase())) return false;
  return !(isShell(file) ? SHELL_CHECK : LAUNCHES_CHECK).test(text);
}

const PRIVILEGED_GRANTS = new Set(["id-token", "contents", "packages", "deployments", "actions", "attestations"]);
const CREDENTIAL_ACTION = /^(?:aws-actions\/configure-aws-credentials|google-github-actions\/auth|azure\/login|docker\/login-action|hashicorp\/vault-action|actions\/create-github-app-token)@/iu;
const RUNNER_CONTEXT = /\$\{\{[^}]*\b(?:secrets\.|github\.(?:event|event_name|event_path|token|head_ref|base_ref)\b)/u;
/** An `if:` that names only events other than a push or a pull request. */
function otherEventOnly(value: unknown): boolean {
  return typeof value === "string" && /\bgithub\.event_name\s*==\s*["'](?!push["']|pull_request["'])/u.test(value) && !/["'](?:push|pull_request)["']/u.test(value);
}
/**
 * A step with more than a checkout: write or OIDC permissions, a deployment environment, cloud
 * credentials, or the event passed in. A known runner there (`npm test`) is still the test;
 * a script file there may exist for those privileges.
 */
function privilegedStep(workflow: Record<string, unknown>, job: Record<string, unknown>, step: Record<string, unknown>): boolean {
  // A job's permissions replace the workflow's.
  const granted = job.permissions ?? workflow.permissions;
  if (granted === "write-all" || Object.entries(record(granted) ?? {}).some(([name, level]) => level === "write" && PRIVILEGED_GRANTS.has(name))) return true;
  if (job.environment !== undefined || otherEventOnly(job.if) || otherEventOnly(step.if)) return true;
  if ((Array.isArray(job.steps) ? job.steps : []).some(item => { const uses = record(item)?.uses; return typeof uses === "string" && CREDENTIAL_ACTION.test(uses); })) return true;
  return RUNNER_CONTEXT.test(JSON.stringify([workflow.env ?? null, job.env ?? null, step.env ?? null, step.run ?? null]));
}

/** Local commands a workflow's steps run: purpose steps, generators, and the repo's full check. */
function collectCiCommands(workflow: Record<string, unknown>, file: string, files: RepoFiles, recipes: RecipesFile | undefined, out: TypeDrafts): { items: CiItem[]; steps: number } {
  const packages = recipes?.packages ?? [];
  const items: CiItem[] = [];
  let steps = 0;
  for (const [jobName, rawJob] of Object.entries(record(workflow.jobs) ?? {})) {
    const job = record(rawJob);
    if (!job || disabledIf(job.if) || labelGated(job.if)) continue;
    const directoryDefault = record(record(job.defaults)?.run)?.["working-directory"];
    (Array.isArray(job.steps) ? job.steps : []).forEach((rawStep, index) => {
      const step = record(rawStep);
      if (!step || typeof step.run !== "string" || disabledIf(step.if)) return;
      const rawDir = step["working-directory"] ?? directoryDefault;
      const workDir = typeof rawDir === "string" ? rawDir.trim().replace(/^\.(?:\/+|$)/u, "").replace(/\/+$/u, "") : "";
      const known = ciKnownFrom(workflow, job, step);
      const privileged = privilegedStep(workflow, job, step);
      let line: string | undefined, generate = false, withheld = false;
      for (const raw of lines(step.run)) {
        const text = resolveCiLine(raw.trim().replace(/\s+\\$/u, ""), known);
        // `mvn compile` and `./gradlew assemble` are not the repo's tests. A later line can be.
        // A `$VAR` that the job never sets is not a command a person can run.
        if (!text || isNotFullCheck(text)) continue;
        // A script file that only works on the CI runner is not a check either.
        if (!ciMatch(text, packages, workDir) && withheldScript(files, text, workDir, privileged)) { withheld = true; continue; }
        const purpose = linePurpose(text);
        if (purpose && OBLIGATIONS.has(purpose)) { line = text; break; }
        if (!purpose && isGenerateLine(text)) { line = text; generate = true; break; }
        // `npm run check` is not a purpose. It is still what CI runs.
        if (!purpose && checkName(text, packages, workDir)) { line = text; break; }
        // `./gradlew check`, `mvn verify`, `make richtest`: the command, not a package script.
        if (!purpose && ciCheckCommand(files, text, workDir)) { line = text; break; }
      }
      if (!line) { if (withheld) skip(out, "CI script is not a local check"); return; }
      const at = pointer("jobs", jobName, "steps", index, "run");
      // A setup recipe is the fallback when the line is a package script we could not name.
      const recipe = generate ? undefined : recipeCommand(recipes, file, at);
      const match = ciMatch(line, packages, workDir);
      // A package script in a folder that is not a package cannot be named. Other commands can.
      if (!recipe && workDir && match?.startsWith("script:") && packageFor(workDir, packages) !== workDir) { skip(out, "CI step in a folder that is not a package"); return; }
      // A step setup judged not to run on a laptop (secrets, services) is not an obligation.
      if (!recipe && !runsLocally(recipes, file, at, job, step)) { skip(out, "CI step needs secrets or services"); return; }
      steps++;
      // The line CI ran is the command. A setup recipe's shorter form (`pytest`, `cargo test`)
      // would hide a filter or a feature flag on that line. The recipe fills in only when the line itself cannot be named.
      const script = scriptCommandAt(files, recipes, line, workDir, match);
      const runner = script || generate ? undefined : workflowCommand(files, line, workDir, file, at);
      const local = script ?? runner ?? recipe;
      if (!local) return;
      // A runner line runs in the step's folder (`cargo test` in `native/engine`). The command
      // says so in the form a person types from the root, so Stop can scope it to that folder.
      // A package script and a recipe are already named from the root.
      const folder = ciStepFolder(job, step);
      if (folder === undefined) { skip(out, "CI step in a folder that can't be named"); return; }
      const command = inCiFolder(runner ? folder : "", local.command);
      const invoked = ciInvocation(line, step.run, folder, local.command, match);
      if (items.some(item => item.command === command && item.invoked === invoked)) return;
      // A job can switch packages while the step's run string stays identical.
      const directory: ProposedCheck | undefined = typeof rawDir === "string" ? {
        kind: "key", role: "complete", saw: { value: rawDir }, target: { file, pointer: step["working-directory"] != null
          ? pointer("jobs", jobName, "steps", index, "working-directory")
          : pointer("jobs", jobName, "defaults", "run", "working-directory") },
      } : undefined;
      items.push({ ...local, command, invoked, conditional: job.if !== undefined || step.if !== undefined,
        filters: ciFilters(workflow, file, jobName, job, step, index),
        invocation: scriptCheck(command, file, at, step.run, "complete"),
        ...(directory ? { directory } : {}), span: generate ? { kind: "side" } : checkSpan(local.command) });
    });
  }
  return { items, steps };
}

/** Commands a finish line tells the agent to run, from that line and the one after it. */
function finishCommands(text: string): Map<string, string> {
  const rows = lines(text.replace(GENERATED_BLOCK, ""));
  const out = new Map<string, string>();
  for (let i = 0; i < rows.length && out.size < 4; i++) {
    const line = rows[i]!.trim();
    if (!line || line.length > 500 || line.startsWith("#") || FINISH_NEGATED.test(line) || !FINISH_CUE.test(line)) continue;
    const next = rows[i + 1]?.trim() ?? "";
    // Keep only the instruction that names the command. A nearby sentence,
    // unrelated command or generated block must not stand in for that instruction.
    const continuation = !line.includes("`") && next.length <= 500 && /^(?:[-*+]\s+)?`/u.test(next);
    const exact = continuation ? `${line}\n${next}` : line;
    if (FINISH_NEGATED.test(exact) || hasSecret(exact) || /(?:token|password|secret|api[_-]?key)\s*[:=]/iu.test(exact)) continue;
    for (const match of exact.matchAll(/`([^`\n]{2,200})`/gu)) {
      const command = match[1]!.trim().replace(/^\$\s+/u, "");
      if (command && !out.has(command)) out.set(command, exact);
      if (out.size === 4) break;
    }
  }
  return out;
}

function ciDrafts(checkout: string, recipes: RecipesFile | undefined): TypeDrafts {
  const out = emptyType();
  const files = new RepoFiles(checkout);
  const candidates: CiCandidate[] = [];
  const directory = ".github/workflows";
  if (files.isDirectory(directory)) {
    for (const name of files.filesIn(directory).filter(file => /\.ya?ml$/u.test(file)).slice(0, 64)) {
      const file = `${directory}/${name}`;
      const workflow = record(files.yaml(file));
      if (!workflow) continue;
      const trigger = workflowTrigger(workflow);
      // A dispatch-only workflow is not an obligation. A tag push is a release.
      if (!trigger) continue;
      let scopes: string[];
      if (trigger.kind === "scoped") {
        const rawPaths = trigger.paths ?? [];
        const globs = strings(rawPaths).map(actionsPathGlob);
        if (!rawPaths.length || rawPaths.length > 32 || globs.length !== rawPaths.length || globs.some(glob => !glob)) { skip(out, "paths filter without an exact scope"); continue; }
        scopes = [...new Set(globs as string[])];
      } else scopes = ["**"];
      const { items, steps } = collectCiCommands(workflow, file, files, recipes, out);
      if (!items.length) { if (steps) skip(out, "no local command for its CI steps"); continue; }
      candidates.push({ file, kind: trigger.kind, events: trigger.events, filtered: trigger.filtered, branch: trigger.branch, scopes, skips: trigger.skips, pointer: trigger.pointer, items, steps });
    }
  }
  candidates.push(...otherCiCandidates(files, recipes, out));
  const repoHasFull = candidates.some(candidate => candidate.kind === "wide" && candidate.items.some(countsAsSuite));
  const repoHasRunner = candidates.some(candidate => candidate.kind === "wide" && candidate.items.some(item => item.span.kind === "full" && !item.span.script && countsAsSuite(item)));
  const seen = new Set<string>();
  const seenWide = new Set<string>();
  const ordered = [...candidates].sort((a, b) => workflowRank(a.file) - workflowRank(b.file) || b.events.length - a.events.length || a.file.localeCompare(b.file));
  for (const candidate of ordered) {
    if (out.drafts.length >= FACT_LIMITS.ci) { out.capped = true; break; }
    if (candidate.kind === "scoped") {
      // A docs workflow is the docs job, not the repo's check, once the full check is known.
      if (repoHasFull && docsWorkflow(candidate.file)) { skip(out, "docs workflow is not the repo check"); continue; }
      emitCi(out, candidate, candidate.items, [], false, seen);
      continue;
    }
    const selected = wideSelection(candidate.items, repoHasRunner);
    if (selected.partial && repoHasFull) { skip(out, "narrowed job is not the repo check"); continue; }
    if (!selected.main.length && !selected.extras.length) {
      if (repoHasFull || !selected.side.length) continue;
      selected.main = selected.side;
    }
    const key = [...selected.main, ...selected.extras].map(ciIdentity).join("\n") + (selected.partial ? "\npartial" : "");
    if (seenWide.has(key)) continue;
    seenWide.add(key);
    emitCi(out, candidate, selected.main, selected.extras, selected.partial, seen);
  }
  // A finish line names the same command agents are told to run. Skip it when CI already recorded that command.
  for (const file of FINISH_FILES) {
    if (out.drafts.length >= FACT_LIMITS.ci) { out.capped = true; break; }
    const body = files.read(file);
    if (body === undefined) continue;
    const commands: string[] = [], checks: ProposedCheck[] = [];
    const instructions = new Set<string>();
    for (const [command, exact] of finishCommands(body)) {
      const local = scriptCommandAt(files, recipes, command, "", ciMatch(command, recipes?.packages ?? [], ""), "instruction") ?? finishFrom(files, command);
      if (!local || seen.has(local.command) || commands.includes(local.command)) continue;
      seen.add(local.command);
      commands.push(local.command);
      checks.push(local.check);
      if (local.selector) checks.push(local.selector);
      instructions.add(exact);
      if (local.check.kind === "command" && local.check.target.pointer === "/"
        && /\.(?:[cm]?js|[cm]?ts|py|sh|ps1)$/iu.test(local.check.target.file)) {
        checks.push({ kind: "source", role: "supporting", target: { file: local.check.target.file } });
      }
    }
    const shown = commands.slice(0, 6);
    const pinned = checks.find(check => check.kind === "command");
    if (!commands.length || !pinned) continue;
    const text = `Before you finish, run ${list(shown.map(code))} (${code(file)}).`;
    out.drafts.push({
      proposal: proposal({
        key: `finish\n${file}`, kind: "procedure", anchors: { scope: ["**"] }, text, oneLine: text,
        label: label(`mined from code, a finish line in ${file}`, "mined from code, a finish line"),
        source: { type: "rule-file", ref: file },
        checks: [
          ...finishChecks(checks),
          ...[...instructions].map((exact): ProposedCheck => ({
            kind: "quote", role: "complete", target: { file, exact, prefix: "", suffix: "" },
          })),
        ],
      }),
    });
  }
  // Required files the repo already states. They share this sweep, so a removed
  // changeset config retires the entry on the next refresh. CI keeps the cap.
  for (const proposal of followUpProposals(checkout, recipes?.packages ?? [])) {
    if (out.drafts.length >= FACT_LIMITS.ci) { out.capped = true; break; }
    out.drafts.push({ proposal });
  }
  if (files.truncated) out.partial = true;
  return out;
}

interface WidePick { main: CiItem[]; extras: CiItem[]; side: CiItem[]; partial: boolean }

/** The repo-wide check: the whole suite, plus a feature run. A package script is dropped when a direct runner is already the suite. */
function wideSelection(items: CiItem[], repoHasRunner: boolean): WidePick {
  const full = items.filter(item => item.span.kind === "full" && !(repoHasRunner && item.span.script && !item.span.umbrella));
  const runners = full.some(item => !item.span.script);
  const main = full.filter(item => !item.span.script || !runners || item.span.umbrella);
  const extras = items.filter(item => item.span.kind === "extra");
  if (main.length || extras.length) return { main, extras, side: [], partial: false };
  const narrow = items.filter(item => item.span.kind === "narrow");
  if (narrow.length) return { main: narrow.slice(0, 2), extras: [], side: [], partial: true };
  return { main: [], extras: [], side: items.filter(item => item.span.kind === "side"), partial: false };
}

/** A test runner or an umbrella script is the suite. A `node …/ci.ts` tool is a command, not proof that every other workflow is a subset. */
function countsAsSuite(item: CiItem): boolean {
  if (item.span.kind !== "full" && item.span.kind !== "extra") return false;
  const words = item.command.trim().split(/\s+/u);
  const tool = words[0]?.slice(words[0].lastIndexOf("/") + 1) ?? "";
  if (tool !== "node" && tool !== "nodejs" && tool !== "bash" && tool !== "sh" && tool !== "pwsh") return true;
  const file = words.slice(1).find(word => !word.startsWith("-") && (word.includes("/") || word.startsWith(".")));
  return !file || file.endsWith("runtests.py") || file.endsWith("manage.py");
}

function workflowRank(file: string): number {
  const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
  return /^(?:ci|test|tests|build)\.ya?ml$/u.test(name) ? 0 : 1;
}

function emitCi(out: TypeDrafts, candidate: CiCandidate, main: CiItem[], extras: CiItem[], partial: boolean, seen: Set<string>): void {
  const head = (main.length ? main : extras).slice(0, 6);
  // Keep the evidence for a command together, including its conditions.
  while (head.length && ciChecks(candidate, head).length > 32) head.pop();
  if (!head.length) return;
  const extra = main.length ? extras.filter(item => item.span.note && !head.some(kept => ciIdentity(kept) === ciIdentity(item))).slice(0, 2) : [];
  // Reserve enough evidence for each displayed command, including optional feature runs.
  while (extra.length && ciChecks(candidate, [...head, ...extra]).length > 32) extra.pop();
  const local = [...new Set(head.map(item => item.command))];
  const invoked = [...new Set(head.flatMap(item => item.invoked ? [item.invoked] : []))];
  const distinct = head.some(item => item.invoked !== item.command);
  const conditional = head.some(item => item.conditional);
  const skipBit = candidate.skips.length ? `, with exclusions including ${list(candidate.skips.map(code))}` : "";
  const events = eventPhrase(candidate.events, candidate.file);
  const eventBit = candidate.branch ? ` on pushes to ${code(candidate.branch)}`
    : !events ? "" : candidate.filtered ? ` on matching ${events} events` : ` on ${events}`;
  const ci = conditional ? "CI can run" : "CI runs";
  const workflow = code(candidate.file);
  const commands = list(local.map(code));
  let text: string;
  if (candidate.kind === "scoped") {
    const after = `After changes in ${list(candidate.scopes.map(code))}, run ${commands}`;
    text = !distinct ? `${after} (${ci} ${local.length === 1 ? "it" : "them"} in ${workflow}).`
      : invoked.length ? `${after} locally. ${ci} ${list(invoked.map(code))} in ${workflow}.`
      : `${after} locally (based on ${workflow}).`;
  } else {
    const notes = !main.length ? [...new Set(head.map(item => item.span.note).filter((note): note is string => !!note))] : [];
    const suffix = partial ? head.some(item => item.check.kind === "command" && item.check.target.file.endsWith("package.json"))
      ? ". This check may cover only part of the suite" : ", which covers only part of the suite"
      : notes.length ? `, ${notes.join(", ")}` : "";
    const base = invoked.length ? `${ci} ${list(invoked.map(code))}${eventBit}${skipBit} (${workflow})${suffix}.`
      : `Local checks from ${workflow}${eventBit}${skipBit} include ${commands}${suffix}.`;
    const guidance = invoked.length && distinct ? ` Locally, run ${commands}.` : "";
    const tail = extra.map(item => item.invoked === item.command
      ? `${code(item.command)} also runs, ${item.span.note}.`
      : `Also run ${code(item.command)} locally, ${item.span.note}.`).join(" ");
    text = base + guidance + (tail ? ` ${tail}` : "");
  }
  for (const item of [...head, ...extra]) {
    seen.add(item.command);
    if (item.invoked) seen.add(item.invoked);
  }
  const name = candidate.file.slice(candidate.file.lastIndexOf("/") + 1);
  const shown = head.length + extra.length;
  out.drafts.push({
    proposal: proposal({
      key: `ci\n${candidate.file}`, kind: "procedure", anchors: { scope: candidate.scopes }, text, oneLine: text,
      label: label(`mined from code, ${shown} of ${candidate.steps} CI steps in ${name} run locally`, `mined from code, ${shown} of ${candidate.steps} CI steps run locally`),
      source: { type: "ci", ref: candidate.file },
      checks: ciChecks(candidate, [...head, ...extra]),
    }),
  });
}

function itemFromRun(files: RepoFiles, recipes: RecipesFile | undefined, run: string, file: string, at: string, privileged = false): CiItem | undefined {
  const packages = recipes?.packages ?? [];
  let line: string | undefined, generate = false;
  for (const raw of lines(run)) {
    const text = resolveCiLine(raw.trim().replace(/\s+\\$/u, ""));
    if (!text || isNotFullCheck(text)) continue;
    if (!ciMatch(text, packages, "") && withheldScript(files, text, "", privileged)) continue;
    const purpose = linePurpose(text);
    if (purpose && OBLIGATIONS.has(purpose)) { line = text; break; }
    if (!purpose && isGenerateLine(text)) { line = text; generate = true; break; }
    if (!purpose && checkName(text, packages, "")) { line = text; break; }
    if (!purpose && ciCheckCommand(files, text, "")) { line = text; break; }
  }
  if (!line) return undefined;
  const match = ciMatch(line, packages, "");
  const local = scriptCommandAt(files, recipes, line, "", match) ?? (generate ? undefined : workflowCommand(files, line, "", file, at));
  if (!local) return undefined;
  return { ...local, invoked: ciInvocation(line, run, "", local.command, match), invocation: scriptCheck(local.command, file, at, run, "complete"),
    span: generate ? { kind: "side" } : checkSpan(local.command) };
}

const GITLAB_RESERVED = new Set(["stages", "variables", "default", "include", "workflow", "image", "services", "before_script", "after_script", "cache", "pages"]);

function otherCiCandidates(files: RepoFiles, recipes: RecipesFile | undefined, out: TypeDrafts): CiCandidate[] {
  const found: CiCandidate[] = [];
  const azure = ["azure-pipelines.yml", "azure-pipelines.yaml"].find(name => files.isFile(name));
  if (azure) {
    const doc = record(files.yaml(azure));
    if (doc && !azureOff(doc)) {
      const taken = takeAzure(doc, files, recipes, azure);
      if (taken.items.length) found.push({ file: azure, kind: "wide", events: azureEvents(doc), scopes: ["**"], skips: [], pointer: taken.pointer, items: taken.items, steps: taken.items.length });
      else if (taken.saw) skip(out, "no local command for its CI steps");
    }
  }
  const gitlab = gitlabCandidate(files, recipes);
  if (gitlab) found.push(gitlab);
  const circle = circleCandidate(files, recipes);
  if (circle) found.push(circle);
  return found;
}

function azureOff(doc: Record<string, unknown>): boolean {
  return doc.trigger !== undefined && isNone(doc.trigger) && (doc.pr === undefined || isNone(doc.pr));
}
function isNone(value: unknown): boolean {
  if (value === "none" || value === false) return true;
  const body = record(value);
  return !!body && (body.none === true || body.enabled === false);
}
function azureEvents(doc: Record<string, unknown>): string[] {
  const events: string[] = [];
  if (doc.trigger === undefined || !isNone(doc.trigger)) events.push("push");
  if (doc.pr !== undefined && !isNone(doc.pr)) events.push("pull_request");
  return events;
}

function takeAzure(doc: Record<string, unknown>, files: RepoFiles, recipes: RecipesFile | undefined, file: string): { items: CiItem[]; pointer: string; saw: boolean } {
  const items: CiItem[] = [];
  let at = "";
  let saw = false;
  const take = (steps: unknown, prefix: Array<string | number>) => {
    if (!Array.isArray(steps)) return;
    steps.forEach((raw, index) => {
      const step = record(raw);
      if (!step) return;
      const key = (["script", "bash", "pwsh", "powershell"] as const).find(name => typeof step[name] === "string");
      const run = key ? step[key] : record(step.inputs)?.script;
      if (typeof run !== "string") return;
      saw = true;
      const pointerAt = key ? pointer(...prefix, index, key) : pointer(...prefix, index, "inputs", "script");
      const item = itemFromRun(files, recipes, run, file, pointerAt);
      if (!item || items.some(kept => ciIdentity(kept) === ciIdentity(item))) return;
      items.push(item);
      if (!at) at = pointerAt;
    });
  };
  take(doc.steps, ["steps"]);
  if (Array.isArray(doc.jobs)) doc.jobs.forEach((raw, index) => { const job = record(raw); if (job) take(job.steps, ["jobs", index, "steps"]); });
  else for (const [name, raw] of Object.entries(record(doc.jobs) ?? {})) { const job = record(raw); if (job) take(job.steps, ["jobs", name, "steps"]); }
  const stages = Array.isArray(doc.stages) ? doc.stages : [];
  stages.forEach((rawStage, stageIndex) => {
    const stage = record(rawStage);
    const jobs = stage?.jobs;
    if (Array.isArray(jobs)) jobs.forEach((raw, index) => { const job = record(raw); if (job) take(job.steps, ["stages", stageIndex, "jobs", index, "steps"]); });
  });
  return { items, pointer: at || "/steps", saw };
}

function gitlabCandidate(files: RepoFiles, recipes: RecipesFile | undefined): CiCandidate | undefined {
  const file = ".gitlab-ci.yml";
  const doc = files.isFile(file) ? record(files.yaml(file)) : undefined;
  if (!doc) return undefined;
  const inheritedServices = Array.isArray(doc.services) && doc.services.length > 0;
  const items: CiItem[] = [];
  let at = "";
  for (const [jobName, raw] of Object.entries(doc)) {
    if (jobName.startsWith(".") || GITLAB_RESERVED.has(jobName)) continue;
    const job = record(raw);
    if (!job) continue;
    if (inheritedServices || (Array.isArray(job.services) && job.services.length > 0)) continue;
    const only = strings(job.only);
    if (only.length && only.every(item => item === "tags")) continue;
    const scripts = typeof job.script === "string" ? [job.script] : strings(job.script);
    const privileged = [job.id_tokens, job.secrets, job.environment, record(doc.default)?.id_tokens].some(value => value !== undefined);
    scripts.forEach((script, index) => {
      const pointerAt = typeof job.script === "string" ? pointer(jobName, "script") : pointer(jobName, "script", index);
      const item = itemFromRun(files, recipes, script, file, pointerAt, privileged);
      if (!item || items.some(kept => ciIdentity(kept) === ciIdentity(item))) return;
      items.push(item);
      if (!at) at = pointerAt;
    });
  }
  if (!items.length) return undefined;
  return { file, kind: "wide", events: ["push", "pull_request"], scopes: ["**"], skips: [], pointer: at, items, steps: items.length };
}

function circleCandidate(files: RepoFiles, recipes: RecipesFile | undefined): CiCandidate | undefined {
  const file = ".circleci/config.yml";
  const jobs = record(record(files.isFile(file) ? files.yaml(file) : undefined)?.jobs);
  if (!jobs) return undefined;
  const items: CiItem[] = [];
  let at = "";
  for (const [jobName, raw] of Object.entries(jobs)) {
    const steps = Array.isArray(record(raw)?.steps) ? record(raw)!.steps as unknown[] : [];
    steps.forEach((rawStep, index) => {
      const step = record(rawStep);
      const run = typeof step?.run === "string" ? step.run : record(step?.run)?.command;
      if (typeof run !== "string") return;
      const pointerAt = typeof step?.run === "string" ? pointer("jobs", jobName, "steps", index, "run") : pointer("jobs", jobName, "steps", index, "run", "command");
      const item = itemFromRun(files, recipes, run, file, pointerAt);
      if (!item || items.some(kept => ciIdentity(kept) === ciIdentity(item))) return;
      items.push(item);
      if (!at) at = pointerAt;
    });
  }
  if (!items.length) return undefined;
  return { file, kind: "wide", events: [], scopes: ["**"], skips: [], pointer: at, items, steps: items.length };
}

/** The setup recipe a CI step runs: the command the person types, and its config check. */
function recipeCommand(recipes: RecipesFile | undefined, file: string, at: string): LocalCommand | undefined {
  const recipe = recipes?.recipes.find(item => item.local === "yes" && item.entry.mex.source.type === "config" && OBLIGATIONS.has(item.purpose)
    && item.origin.some(origin => origin.file === file && origin.pointer === at));
  const origin = recipe?.origin[0];
  if (!recipe || !origin) return undefined;
  const [check, selector] = recipeChecks(recipe);
  return { command: recipe.command, check: { ...check, role: "supporting" }, ...(selector ? { selector } : {}) };
}

const SECRET_REFERENCE = /\$\{\{\s*secrets\./u;
/** No recipe for this step says it can't run locally, and its job starts no services or reads no secrets. */
function runsLocally(recipes: RecipesFile | undefined, file: string, at: string, job: Record<string, unknown>, step: Record<string, unknown>): boolean {
  const judged = recipes?.recipes.find(item => item.origin.some(origin => origin.file === file && origin.pointer === at));
  if (judged && judged.local !== "yes") return false;
  const services = record(job.services);
  if ((services && Object.keys(services).length) || record(job.container)?.credentials !== undefined) return false;
  return !SECRET_REFERENCE.test(JSON.stringify([step.run, step.env ?? null, step.with ?? null, job.env ?? null]));
}

const KEY_FILE = /\.(?:json|jsonc|ya?ml|toml|ini|cfg|properties)$/iu;

/**
 * A package script digest is a complete check. A Makefile target and a script file are not keys
 * the config parser can read, so the command check is the complete one. A key on those files
 * would drop the entry.
 */
function finishChecks(checks: ProposedCheck[]): ProposedCheck[] {
  const pinned = checks.find(check => check.kind === "command");
  if (!pinned || pinned.kind !== "command") return checks.slice(0, 7);
  const { file, pointer: at } = pinned.target;
  if (!pinned.target.checkScript && KEY_FILE.test(file) && at !== "/" && at !== "") {
    const key: ProposedCheck = { kind: "key", role: "complete", target: { file, pointer: at } };
    return [key, ...checks];
  }
  const command: ProposedCheck = { ...pinned, role: "complete" };
  return [command, ...checks.filter(check => check !== pinned)];
}

/** A runner CI step, pointed at that step. The workflow file is already a check the evaluator can read. */
function workflowCommand(files: RepoFiles, line: string, directory: string, file: string, at: string): { command: string; check: ProposedCheck } | undefined {
  const hit = ciCheckHit(files, line, directory);
  if (!hit) return undefined;
  const { command } = hit;
  if (hit.file && hit.pointer === "/") return { command, check: { kind: "source", role: "supporting", target: { file: hit.file } } };
  return { command, check: { kind: "command", role: "supporting", target: { run: command, file, pointer: at } } };
}

/** A finish-line command that is not a package script or a Makefile target. */
function finishFrom(files: RepoFiles, command: string): LocalCommand | undefined {
  const hit = finishHit(files, command);
  if (!hit) return undefined;
  return { command: hit.command, check: { kind: "command", role: "supporting", target: { run: hit.command, file: hit.file, pointer: hit.pointer } } };
}

/**
 * A CI step that runs a package script or a Makefile target the checkout defines. A script is
 * named the way setup recipes name it, so it runs from the root (`npm run -w packages/api
 * generate`); a Makefile target only from a step that runs at the root.
 */
function scriptCommandAt(files: RepoFiles, recipes: RecipesFile | undefined, line: string, directory: string, match: string | undefined, origin: "ci" | "instruction" = "ci"): LocalCommand | undefined {
  if (!match) return undefined;
  const script = /^script:([^:]*):(.+)$/u.exec(match);
  if (script) {
    const manifest = script[1] ? `${script[1]}/package.json` : "package.json";
    const config = files.json(manifest);
    const scripts = record(config?.scripts);
    const body = scripts?.[script[2]!];
    const manager = recipes?.manager;
    if (typeof body !== "string" || !body.trim() || !manager) return undefined;
    const pkg = recipes.packages.find(item => item.kind === "node" && item.path === script[1]);
    // npm may name a package in CI even though the local instruction uses its folder.
    const selected = /(?:^|\s)(?:--workspace|-w|--filter|-F|workspace)[=\s]+(\S+)/u.exec(line)?.[1];
    const byName = !!pkg?.path && selected === pkg.name;
    const target = byName && config?.name === pkg.name ? { file: manifest, pointer: "/name" }
      : selectorTarget(manager, pkg, config?.name);
    if (pkg?.path && (manager !== "npm" || byName) && !target) return undefined;
    const local = pkg?.path && manager === "npm" ? `npm run -w ${pkg.path} ${script[2]!}` : scriptCommand(manager, script[2]!, pkg);
    // A finish instruction explicitly asks for the authored manager. Do
    // not rewrite it to the default manager inferred from the lockfile.
    const command = origin === "instruction" ? ciInvocation(line, line, "", local, match) : local;
    if (!command) return undefined;
    const check = scriptCheck(command, manifest, pointer("scripts", script[2]!), body, "supporting");
    if (!target || !pkg) return { command, check };
    return { command, check, selector: { kind: "key", role: "supporting", target, saw: { value: pkg.name } } };
  }
  const make = /^make::(.+)$/u.exec(match);
  if (directory) return undefined;
  const makefile = files.read("Makefile");
  if (make && makefile !== undefined && new RegExp(`^${make[1]!.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*:(?!=)`, "mu").test(makefile)) {
    return { command: line, check: { kind: "command", role: "supporting", target: { run: line, file: "Makefile", pointer: pointer(make[1]!) } } };
  }
  return undefined;
}

// ── Environment, Docker and owners ──

const RUNTIMES: Readonly<Record<string, string>> = {
  node: "Node.js", python: "Python", golang: "Go", ruby: "Ruby", rust: "Rust", php: "PHP", openjdk: "Java", "eclipse-temurin": "Java",
  amazoncorretto: "Java", gradle: "Gradle", maven: "Maven", elixir: "Elixir", deno: "Deno", bun: "Bun", sdk: ".NET SDK", aspnet: "ASP.NET", erlang: "Erlang", dart: "Dart", swift: "Swift",
};
const SERVICES = new Set(["postgres", "postgis", "mysql", "mariadb", "redis", "valkey", "mongo", "rabbitmq", "memcached", "elasticsearch", "opensearch",
  "minio", "localstack", "nats", "kafka", "cp-kafka", "zookeeper", "clickhouse-server", "cassandra", "mailhog", "mailpit", "dynamodb-local", "azurite", "keycloak"]);

/** `registry/org/name:tag` → name and tag; undefined for digests and variables. */
function image(text: string): { name: string; tag?: string } | undefined {
  if (!text || /[$@\s]/u.test(text)) return undefined;
  const colon = text.lastIndexOf(":");
  const tagged = colon > text.lastIndexOf("/");
  const path = tagged ? text.slice(0, colon) : text;
  return { name: path.slice(path.lastIndexOf("/") + 1).toLowerCase(), tag: tagged ? text.slice(colon + 1) : undefined };
}

function envDrafts(checkout: string, tracked: string[], recipes: RecipesFile | undefined): TypeDrafts {
  const out = emptyType();
  const add = (draft: Draft) => { if (out.drafts.length < FACT_LIMITS.env) out.drafts.push(draft); else out.capped = true; };
  const byDepth = (paths: string[]) => paths.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));

  // .env.example: the variable names, never their values. Its location does not prove
  // which env file is loaded, so the entry names no destination (see oldEnvTemplate).
  for (const file of byDepth(tracked.filter(path => /(?:^|\/)\.env\.(?:example|sample)$/u.test(path))).slice(0, 10)) {
    const text = readText(checkout, file);
    if (text === undefined) { out.partial = true; continue; }
    const names = [...new Set(lines(text).flatMap(line => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u.exec(line)?.[1] ?? []))];
    if (!names.length) { skip(out, "env file without variables"); continue; }
    const dir = folder(file);
    const named = (limit: number) => `${names.length > limit ? "including " : ""}${names.slice(0, limit).join(", ")}`;
    add({
      proposal: proposal({
        key: `env\n${file}`, kind: "fact", anchors: { scope: dir ? [`${dir}/**`] : [file, ".env"] },
        text: `${code(file)} is a template for environment variables ${named(30)}. Its location does not show which env file is loaded: check the code or config that loads it before filling in values.`,
        oneLine: `${code(file)} is a template for environment variables ${named(5)}; check which env file is loaded before filling in values.`,
        label: "mined from code, variables in an env example",
        source: { type: "mined", ref: file }, checks: [{ kind: "source", role: "complete", target: { file } }],
      }),
    });
  }

  // Dockerfiles: the runtime images they build on, with their versions.
  for (const file of byDepth(tracked.filter(path => /(?:^|\/)(?:Dockerfile(?:\.[\w.-]+)?|[\w.-]+\.Dockerfile)$/u.test(path))).slice(0, 10)) {
    const text = readText(checkout, file);
    if (text === undefined) { out.partial = true; continue; }
    const stages = new Set<string>();
    const found: Array<{ line: string; runtime: string; version: string; image: string }> = [];
    let total = 0;
    for (const line of lines(text)) {
      const from = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/iu.exec(line);
      if (!from) continue;
      const ref = from[1]!;
      // `FROM build` names an earlier stage, not an image.
      const stage = stages.has(ref.toLowerCase());
      if (from[2]) stages.add(from[2].toLowerCase());
      if (stage || ref.toLowerCase() === "scratch") continue;
      total++;
      const parsed = image(ref);
      const runtime = parsed && RUNTIMES[parsed.name];
      const version = parsed?.tag ? /^v?(\d+(?:\.\d+){0,2})(?:$|-)/u.exec(parsed.tag)?.[1] : undefined;
      if (!runtime || !version) continue;
      if (!found.some(item => item.image === ref)) found.push({ line: line.trim(), runtime, version, image: ref });
    }
    if (!found.length) { if (total) skip(out, "Dockerfile without a versioned runtime image"); continue; }
    const shown = found.slice(0, 4);
    add({
      proposal: proposal({
        key: `docker\n${file}`, kind: "fact", anchors: { scope: [file] },
        text: `${code(file)} builds on ${list(shown.map(item => `${item.runtime} ${item.version} (image ${code(item.image)})`))}. Use the same ${shown.length === 1 ? "version" : "versions"} locally.`,
        oneLine: `${code(file)} builds on ${list(shown.map(item => `${item.runtime} ${item.version}`))}.`,
        label: label(`mined from code, ${shown.length} of ${total} base images in ${base(file)}`, "mined from code, base images in a Dockerfile"),
        source: { type: "mined", ref: file }, checks: shown.map(item => pattern(file, item.line)),
      }),
      counts: shown.map((_, index) => ({ index, want: "some" as const })),
    });
  }

  // Compose files: the backing services they start.
  const files = new RepoFiles(checkout);
  for (const file of byDepth(tracked.filter(path => /(?:^|\/)(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/u.test(path))).slice(0, 10)) {
    const services = record(record(files.yaml(file))?.services);
    if (!services) continue;
    const found: Array<{ service: string; name: string; image: string }> = [];
    for (const [service, raw] of Object.entries(services)) {
      const value = record(raw)?.image;
      const parsed = typeof value === "string" ? image(value) : undefined;
      if (parsed && SERVICES.has(parsed.name)) found.push({ service, name: parsed.name, image: value as string });
    }
    if (!found.length) continue;
    const shown = found.slice(0, 8);
    add({
      proposal: proposal({
        key: `compose\n${file}`, kind: "fact", anchors: { scope: [file] },
        text: `${code(file)} starts ${list(shown.map(item => `${item.name} (image ${code(item.image)})`))} for local runs.`,
        oneLine: `${code(file)} starts ${list(shown.map(item => item.name))} for local runs.`,
        label: label(`mined from code, ${shown.length} of ${Object.keys(services).length} services in ${base(file)}`, "mined from code, services in a compose file"),
        source: { type: "mined", ref: file },
        checks: shown.map(item => ({ kind: "key", role: "complete", target: { file, pointer: pointer("services", item.service, "image") } })),
      }),
    });
  }

  // A dev container that runs a setup recipe after it is created.
  for (const file of [".devcontainer/devcontainer.json", ".devcontainer.json"].filter(path => tracked.includes(path))) {
    const text = readText(checkout, file);
    if (text === undefined) { out.partial = true; continue; }
    let command: unknown;
    try { command = record(parseJsonc(text))?.postCreateCommand; } catch { command = undefined; }
    if (typeof command !== "string") continue;
    const recipe = recipes?.recipes.find(item => item.local === "yes" && item.entry.mex.source.type === "config" && item.command === command.trim());
    const origin = recipe?.origin[0];
    if (!recipe || !origin) { skip(out, "dev container command without a setup recipe"); continue; }
    add({
      proposal: proposal({
        key: `devcontainer\n${file}`, kind: "recipe", anchors: { scope: ["**"] },
        text: `On a fresh checkout, run ${code(recipe.command)}: the dev container runs it after it is created (${code(file)}).`,
        oneLine: `On a fresh checkout, run ${code(recipe.command)}.`,
        label: label(`mined from code, 1 of 1 setup commands in ${base(file)}`, "mined from code, dev container setup"),
        source: { type: "mined", ref: file },
        checks: [
          { kind: "key", role: "complete", target: { file, pointer: "/postCreateCommand" } },
          ...recipeChecks(recipe).map(check => ({ ...check, role: "supporting" as const })),
        ],
      }),
    });
  }

  // CODEOWNERS: one fact per owned area. Personal handles never reach the text.
  const owners = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].find(path => tracked.includes(path));
  const ownersText = owners ? readText(checkout, owners) : undefined;
  if (owners && ownersText === undefined) out.partial = true;
  if (owners && ownersText !== undefined) {
    const { rules, total } = ownerRules(ownersText);
    const kept: Array<OwnerRule & { glob: string }> = [];
    rules.forEach((rule, i) => {
      if (!rule.handles) return;
      if (!rule.pattern) { skip(out, "CODEOWNERS pattern without an exact scope"); return; }
      if (repoWide(rule.pattern.area)) { skip(out, "CODEOWNERS catch-all"); return; }
      const { matched, glob } = ownerScope(rule.pattern, tracked);
      if (!matched.length) { skip(out, "CODEOWNERS pattern matches no tracked file"); return; }
      // The last matching line wins in CODEOWNERS, owners or none: a later line that matches any
      // of these files takes them over, so this line no longer says who reviews its whole area.
      const later = rules.slice(i + 1);
      if (later.some(next => !next.pattern || matched.some(next.pattern.covers))) { skip(out, "CODEOWNERS rule overridden by a later line"); return; }
      if (!glob) { skip(out, "CODEOWNERS pattern without an exact scope"); return; }
      kept.push({ ...rule, glob });
    });
    kept.sort((a, b) => a.glob.split("/").length - b.glob.split("/").length);
    for (const rule of kept) {
      const who = !rule.leadingTeams.length ? "its listed owners" : rule.leadingTeams.length === rule.handles ? list(rule.leadingTeams) : `${list(rule.leadingTeams)} and other listed owners`;
      const text = `Changes ${/[*?]/u.test(base(rule.glob)) ? "under" : "to"} ${code(rule.glob)} are reviewed by ${who} in ${code(owners)}.`;
      add({
        proposal: proposal({
          key: `owners\n${owners}\n${rule.raw}`, kind: "fact", anchors: { scope: [rule.glob] },
          text, oneLine: text,
          label: label(`mined from code, 1 of ${total} rules in ${base(owners)}`, "mined from code, CODEOWNERS"),
          source: { type: "mined", ref: owners }, checks: [pattern(owners, rule.literal)],
        }),
        counts: [{ index: 0, want: "one" }],
      });
    }
  }
  if (files.truncated) out.partial = true;
  return out;
}

interface OwnerPattern {
  /** The scope when the pattern names folders (or a wildcard, where it is the pattern itself). */
  area: string;
  /** The scope when the pattern names files; absent for a pattern that can only be a folder. */
  file?: string;
  isFile(path: string): boolean;
  covers(path: string): boolean;
}
/**
 * `Dockerfile` without a trailing slash is a file, a folder, or both: only the tracked files
 * say which. CODEOWNERS compares case on every system, while scope globs ignore it on Windows.
 */
function ownerPattern(raw: string): OwnerPattern | undefined {
  const area = ignoreStyleGlob(raw, true), plain = ignoreStyleGlob(raw, false);
  if (!area || !plain) return undefined;
  const exact = (glob: string) => new RegExp(globToRegExp(glob).source, "u");
  // A scope's trailing `**` also matches the path before it; `**/*` is strictly below.
  const below = area.endsWith("/**") ? exact(`${area}/*`) : undefined;
  const file = plain.endsWith("/**") ? undefined : plain;
  const itself = file ? exact(file) : undefined;
  const isFile = (path: string) => itself?.test(path) === true;
  return { area, file, isFile, covers: path => isFile(path) || below?.test(path) === true };
}

/** The tracked files a pattern owns, and the scope glob that matches those files and no others. */
function ownerScope(pattern: OwnerPattern, tracked: string[]): { matched: string[]; glob?: string } {
  const area = globToRegExp(pattern.area);
  const near = tracked.filter(path => area.test(path));
  const matched = near.filter(pattern.covers);
  const files = matched.filter(pattern.isFile).length;
  // Files in one place and folders in another share no single wording: say nothing.
  const glob = !files ? pattern.area : files === matched.length ? pattern.file : undefined;
  if (!glob) return { matched };
  const scope = globToRegExp(glob);
  return near.filter(path => scope.test(path)).length === matched.length ? { matched, glob } : { matched };
}

interface OwnerRule {
  raw: string;
  /** Undefined when the pattern can't be said exactly. */
  pattern?: OwnerPattern;
  /** Owners listed on the line; 0 un-assigns the pattern. */
  handles: number;
  /** The teams (`@org/team`) the line lists before any personal handle or email. */
  leadingTeams: string[];
  /**
   * What the check counts: the line as written through its last leading team, so a change of
   * pattern or of a named team breaks it. A line that starts with a personal handle stores only
   * its pattern, so no handle is kept.
   */
  literal: string;
}
/** CODEOWNERS lines in file order, each with the files it can match. */
export function ownerRules(text: string): { rules: OwnerRule[]; total: number } {
  const rules: OwnerRule[] = [];
  let total = 0;
  for (const line of lines(text)) {
    const trimmed = line.trim();
    const words = [...trimmed.matchAll(/\S+/gu)];
    const raw = words[0]?.[0];
    if (!raw || raw.startsWith("#")) continue;
    const rest = words.slice(1);
    const comment = rest.findIndex(word => word[0].startsWith("#"));
    const handles = (comment < 0 ? rest : rest.slice(0, comment)).filter(word => word[0].includes("@"));
    if (handles.length) total++;
    const leading: RegExpExecArray[] = [];
    for (const handle of handles) { if (/^@[\w.-]+\/[\w.-]+$/u.test(handle[0])) leading.push(handle as RegExpExecArray); else break; }
    const last = leading.at(-1);
    rules.push({
      raw, pattern: ownerPattern(raw), handles: handles.length,
      leadingTeams: leading.map(word => word[0]),
      literal: last ? trimmed.slice(0, last.index! + last[0].length) : raw,
    });
  }
  return { rules, total };
}
