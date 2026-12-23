/**
 * Supporting symbol watches taken from the code a review changed.
 *
 * A learned rule can be specific to one function without naming it. The
 * reviewed before/after regions already say which lines changed, so no model
 * is asked and nothing new is stored with the job. A declaration is watched only if:
 *
 * - the review was acted on, in a file the rule names exactly. In a folder-wide
 *   rule the reviewed function is only an example, and watching it would
 *   withhold the rule after unrelated edits;
 * - the changed lines and their neighbours occur once in the pinned file;
 * - putting the reviewed lines back changes the code of that one declaration,
 *   comments and layout aside;
 * - the native evaluator records it on the pinned tree.
 *
 * Anything else adds no watch. The proposal is never dropped or changed otherwise.
 */
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { langOf, lineAt, lineStarts } from "../file-index/classify.js";
import { normalizeGlob } from "../file-index/glob.js";
import { loadOxc, parseJs } from "../file-index/parse-js.js";
import { parseTreeSitter, prepareTreeSitter } from "../file-index/parse-tree-sitter.js";
import type { OpenOptions } from "../file-index/read.js";
import type { Lang, OutlineItem } from "../file-index/types.js";
import { disposeTree, parse } from "../graph/extraction/grammars.js";
import { supportingLiteral, type EntryCheck } from "../knowledge/entry.js";
import { readBoundedTextFile } from "../knowledge/files.js";
import { observeProposalChecks, toProposedCheck, type Proposal, type ProposedCheck } from "../knowledge/gate.js";
import { safePath, safeRaw } from "./harvest/evidence.js";
import type { Candidate } from "./harvest/types.js";
import { isProductionPath } from "./production-path.js";
import { evidencePairs, type EvidencePair } from "./write.js";

type SymbolRequest = Extract<ProposedCheck, { kind: "symbol" }>;
type SymbolCheck = Extract<EntryCheck, { kind: "symbol" }>;

/** One reviewed change. The neighbours are unchanged lines on either side of it. */
export interface ReviewedSite { file: string; removed: string[]; added: string[]; above: string[]; below: string[] }

const MAX_TARGETS = 3;
const MAX_SITES = 8;
const MAX_FILES = 32;
const MAX_CHECKS = 32;
const MAX_FILE_BYTES = 512 << 10;
const MAX_DIFF_CELLS = 250_000;
const NEIGHBOURS = 3;
const wordy = /[\p{L}\p{N}_]/u;
// A class, module or impl is too wide: most of its changes would be unrelated.
const DECLARATIONS = new Set(["function", "method", "property", "const", "variable", "type", "interface", "enum", "struct"]);
const GRAMMARS = { py: "python", rs: "rust", cs: "csharp" } as const;

const splitLines = (text: string) => text.replace(/\r\n/gu, "\n").split("\n").map(line => line.trimEnd());

function positions(lines: readonly string[], block: readonly string[]): number[] {
  const found: number[] = [];
  if (!block.length) return found;
  for (let i = 0; i <= lines.length - block.length && found.length < 2; i++) {
    if (block.every((line, offset) => line === lines[i + offset])) found.push(i);
  }
  return found;
}

/** Matched line pairs in order, preferring the earliest match when several are equally long. */
function matches(before: readonly string[], after: readonly string[]): Array<[number, number]> | undefined {
  const width = after.length + 1;
  if ((before.length + 1) * width > MAX_DIFF_CELLS) return undefined;
  const longest = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) for (let j = after.length - 1; j >= 0; j--) {
    longest[i * width + j] = before[i] === after[j] ? longest[(i + 1) * width + j + 1]! + 1
      : Math.max(longest[(i + 1) * width + j]!, longest[i * width + j + 1]!);
  }
  const pairs: Array<[number, number]> = [];
  for (let i = 0, j = 0; i < before.length && j < after.length;) {
    if (before[i] === after[j]) pairs.push([i++, j++]);
    else if (longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!) i++;
    else j++;
  }
  return pairs;
}

/**
 * The changes inside one before/after pair. The two regions can show different
 * amounts of context, so lines past the first or last match are not a change.
 * With a review anchor, only changes to the commented lines count.
 */
export function reviewedSites(pair: Pick<EvidencePair, "before" | "after" | "anchor">): ReviewedSite[] {
  const before = splitLines(pair.before.text), after = splitLines(pair.after.text);
  const pairs = matches(before, after);
  if (!pairs) return [];
  const changes: Array<{ from: number; to: number; site: ReviewedSite }> = [];
  for (let k = 0; k + 1 < pairs.length; k++) {
    const [i, j] = pairs[k]!, [nextI, nextJ] = pairs[k + 1]!;
    if (nextI === i + 1 && nextJ === j + 1) continue;
    let up = 1, down = 1;
    while (up < NEIGHBOURS && pairs[k - up]?.[0] === i - up && pairs[k - up]?.[1] === j - up) up++;
    while (down < NEIGHBOURS && pairs[k + 1 + down]?.[0] === nextI + down && pairs[k + 1 + down]?.[1] === nextJ + down) down++;
    changes.push({ from: i + 1, to: nextI, site: { file: pair.after.path, removed: before.slice(i + 1, nextI),
      added: after.slice(j + 1, nextJ), above: after.slice(j + 1 - up, j + 1), below: after.slice(nextJ, nextJ + down) } });
  }
  const anchor = pair.anchor === undefined ? [] : splitLines(pair.anchor);
  const at = anchor.some(line => wordy.test(line)) ? positions(before, anchor) : [];
  if (at.length !== 1) return changes.length === 1 ? [changes[0]!.site] : [];
  const start = at[0]!, end = start + anchor.length;
  return changes.filter(({ from, to }) => from < to ? from < end && to > start : start < from && from < end).map(item => item.site);
}

/** Where the reviewed change is in today's file. Never choose between two places. */
function locate(lines: readonly string[], { above, added, below }: ReviewedSite): number | undefined {
  for (let width = NEIGHBOURS; width > 0; width--) {
    if (width < NEIGHBOURS && above.length <= width && below.length <= width) continue;
    const top = above.slice(-width);
    const block = [...top, ...added, ...below.slice(0, width)];
    // One ordinary line between braces is not enough to recognise a place.
    if (block.filter(line => wordy.test(line)).length < 2) return undefined;
    const found = positions(lines, block);
    if (found.length > 1) return undefined;
    if (found.length) return found[0]! + top.length;
  }
  return undefined;
}

interface ParsedCode { outline: OutlineItem[]; /** Each line without comments or whitespace. */ code: string[] }

function comments(file: string, source: string, lang: Lang): Array<{ start: number; end: number }> | undefined {
  if (lang === "ts" || lang === "tsx" || lang === "js") {
    const result = loadOxc()?.parseSync(file, source, { preserveParens: false, lang: lang === "js" ? "jsx" : lang });
    if (!result || result.errors.length) return undefined;
    const found = (result as unknown as { comments?: Array<{ start: number; end: number }> }).comments;
    return Array.isArray(found) ? found : undefined;
  }
  if (lang === "other") return undefined;
  const tree = parse(source, GRAMMARS[lang]);
  if (!tree) return undefined;
  try {
    if (tree.rootNode.hasError) return undefined;
    const types = lang === "py" ? ["comment", "expression_statement"] : lang === "rs" ? ["line_comment", "block_comment"] : ["comment"];
    // A bare string statement in Python is a docstring, which runs nothing.
    return tree.rootNode.descendantsOfType(types).filter(node => node.type !== "expression_statement"
      || node.namedChildCount === 1 && node.namedChild(0)?.type === "string")
      .map(node => ({ start: node.startIndex, end: node.endIndex }));
  } finally { disposeTree(tree); }
}

function parseCode(file: string, lines: readonly string[], lang: Lang): ParsedCode | undefined {
  const source = lines.join("\n");
  const ignored = comments(file, source, lang);
  if (!ignored || lang === "other") return undefined;
  const parsed = lang === "py" || lang === "rs" || lang === "cs" ? parseTreeSitter(source, lang) : parseJs(file, source, lang);
  if (!parsed || parsed.error) return undefined;
  const starts = lineStarts(source), code = [...lines];
  for (const { start, end } of ignored) {
    const last = lineAt(starts, Math.max(start, end - 1));
    for (let line = lineAt(starts, start); line <= last; line++) {
      const base = starts[line - 1]!, text = code[line - 1]!;
      const from = Math.max(0, start - base), to = Math.min(text.length, end - base);
      // Blank in place: later offsets on the same line must not move.
      if (to > from) code[line - 1] = text.slice(0, from) + " ".repeat(to - from) + text.slice(to);
    }
  }
  return { outline: parsed.outline, code: code.map(line => line.replace(/\s+/gu, "")) };
}

function qualified(outline: readonly OutlineItem[], at: number): string | undefined {
  const parts: string[] = [];
  for (let i: number | undefined = at; i !== undefined; i = outline[i]?.parent) {
    const item: OutlineItem | undefined = outline[i];
    if (!item || item.kind === "test" || item.kind === "module" && /^tests?$/iu.test(item.name)
      || !/^#?[a-zA-Z_$][\w$]*$/u.test(item.name) || parts.length >= 16) return undefined;
    parts.unshift(item.name);
  }
  return parts.join(".");
}

/** The code in a range of lines (0-based, end exclusive), and the one declaration that holds all of it. */
function holder({ outline, code }: ParsedCode, from: number, to: number): { code: string; symbol?: string } {
  const used: number[] = [];
  for (let i = from; i < to; i++) if (code[i]) used.push(i + 1);
  const text = used.map(line => code[line - 1]).join("");
  if (!used.length) return { code: text };
  const first = used[0]!, last = used.at(-1)!;
  const around = outline.flatMap((item, i) => item.start <= first && item.end >= last ? [i] : []);
  const parents = new Set(around.map(i => outline[i]!.parent));
  const inner = around.filter(i => !parents.has(i));
  const only = inner.length === 1 ? inner[0]! : undefined;
  return { code: text, symbol: only !== undefined && DECLARATIONS.has(outline[only]!.kind) ? qualified(outline, only) : undefined };
}

/** The native reader accepts the end of a qualified name, so count every declaration it could mean. */
function unique(outline: readonly OutlineItem[], symbol: string): boolean {
  const last = symbol.split(".").at(-1);
  const names = outline.flatMap((item, i) => item.name === last ? [qualified(outline, i)] : []);
  return names.length > 0 && names.every(name => name !== undefined)
    && names.filter(name => name === symbol || name!.endsWith("." + symbol)).length === 1;
}

function changedSymbol(file: string, lang: Lang, lines: readonly string[], now: ParsedCode, site: ReviewedSite): string | undefined {
  const at = locate(lines, site);
  if (at === undefined) return undefined;
  // Put the reviewed lines back. If that does not parse, this excerpt is not the whole change.
  const earlier = [...lines.slice(0, at), ...site.removed, ...lines.slice(at + site.added.length)];
  const then = parseCode(file, earlier, lang);
  if (!then) return undefined;
  const added = holder(now, at, at + site.added.length), removed = holder(then, at, at + site.removed.length);
  if (added.code === removed.code || !wordy.test(added.code + removed.code)) return undefined;
  if (added.code && removed.code && added.symbol !== removed.symbol) return undefined;
  const symbol = added.code ? added.symbol : removed.symbol;
  return symbol && safeRaw(symbol) === symbol && unique(now.outline, symbol) ? symbol : undefined;
}

/** The same limits as the text-based planner: prose rules that hold no stronger code proof. */
function eligible(proposal: Proposal): boolean {
  const checks = proposal.checks ?? [];
  return proposal.producer === "learn-deeper" && proposal.source.type === "review" && !proposal.practice
    && !proposal.anchors?.symbols?.length && !proposal.anchors?.when?.some(trigger => trigger.type === "hand-in")
    && checks.length < MAX_CHECKS && checks.every(check => ["scope", "quote", "source"].includes(check.kind)
      || (check.kind === "pattern" && supportingLiteral(check)));
}

function sitesFor(proposal: Proposal, sources: readonly Candidate[]): ReviewedSite[] {
  const scope = proposal.anchors?.scope ?? [], exact = new Set(scope.map(normalizeGlob));
  const sites = new Map<string, ReviewedSite>();
  for (const candidate of sources) {
    // The code of a closed pull request never landed.
    if (candidate.prState === "closed") continue;
    for (const pair of evidencePairs([{ candidate }], scope)) {
      const file = pair.after.path;
      if (!exact.has(file) || !safePath(file) || langOf(file) === "other" || !isProductionPath(file)) continue;
      for (const site of reviewedSites(pair)) sites.set(JSON.stringify(site), site);
    }
  }
  // A rule this spread out is about the file, not a few of its functions.
  return sites.size <= MAX_SITES ? [...sites.values()] : [];
}

/** The checks of other entries that the proposal at `index` must agree with to be saved with `added`. */
export type RecordedChecks = (index: number, added: readonly ProposedCheck[]) => Iterable<EntryCheck>;

/** The gate reads a different observation of the same target as a conflict. */
export function contradicts(check: ProposedCheck, other: EntryCheck): boolean {
  if (check.kind === "pattern" && other.kind === "pattern") {
    return isDeepStrictEqual(check.target, { ...other.target, match: other.target.match ?? "literal", expect: other.target.expect ?? "exact" })
      && !isDeepStrictEqual(check.saw, other.saw);
  }
  return (check.kind === "symbol" || check.kind === "key") && other.kind === check.kind && isDeepStrictEqual(check.target, other.target)
    && !isDeepStrictEqual(check.saw, other.saw);
}

/**
 * Run a step that only appends watches, then take back each one that would send
 * its rule to review. If the step or the comparison fails, every proposal stays
 * as it was. Nothing is compared when the step added nothing.
 */
export function withOptionalWatches(proposals: Proposal[], add: () => Proposal[], recorded: RecordedChecks): Proposal[] {
  try {
    return add().map((proposal, i) => {
      const original = proposals[i]!;
      if (proposal === original) return original;
      const held = new Set(original.checks ?? []);
      const added = (proposal.checks ?? []).filter(check => !held.has(check));
      const others = [...recorded(i, added)];
      const rejected = new Set(added.filter(check => others.some(other => contradicts(check, other))));
      if (!rejected.size) return proposal;
      return rejected.size === added.length ? original
        : { ...proposal, checks: proposal.checks!.filter(check => !rejected.has(check)) };
    });
  } catch { return proposals; }
}

/**
 * Add watches to proposals that ended up with no symbol check. `options` is the
 * staged pinned tree and its index.
 */
export async function withReviewedTargets(proposals: Proposal[], sources: (index: number) => readonly Candidate[] | undefined,
  staged: ReadonlySet<string>, options: OpenOptions, recorded: RecordedChecks = () => [],
  env?: NodeJS.ProcessEnv): Promise<Proposal[]> {
  try {
    const wanted = new Map<number, ReviewedSite[]>(), files = new Set<string>();
    for (const [i, proposal] of proposals.entries()) {
      const evidence = eligible(proposal) ? sources(i) : undefined;
      const sites = evidence ? sitesFor(proposal, evidence).filter(({ file }) => staged.has(file)) : [];
      if (!sites.length || new Set([...files, ...sites.map(site => site.file)]).size > MAX_FILES) continue;
      for (const { file } of sites) files.add(file);
      wanted.set(i, sites);
    }
    if (!wanted.size) return proposals;
    await prepareTreeSitter([...files].map(langOf).filter(lang => lang in GRAMMARS));

    const current = new Map<string, { lines: string[]; code: ParsedCode } | undefined>();
    const read = (file: string) => {
      if (!current.has(file)) {
        current.set(file, undefined);
        try {
          const text = readBoundedTextFile(join(options.checkout, file), MAX_FILE_BYTES);
          const lines = text === undefined ? undefined : splitLines(text);
          const code = lines && parseCode(file, lines, langOf(file));
          if (lines && code) current.set(file, { lines, code });
        } catch { /* This file cannot support a watch. */ }
      }
      return current.get(file);
    };
    const requests = new Map<string, SymbolRequest>(), targets = new Map<number, string[]>();
    for (const [i, sites] of wanted) {
      const found = new Map<string, SymbolRequest>();
      for (const site of sites) {
        const { file } = site, source = read(file);
        if (!source) continue;
        try {
          const symbol = changedSymbol(file, langOf(file), source.lines, source.code, site);
          if (symbol) found.set(JSON.stringify([file, symbol]), { kind: "symbol", role: "supporting", target: { file, symbol } });
        } catch { /* One unreadable change says nothing about the others. */ }
      }
      if (!found.size || found.size > MAX_TARGETS) continue;
      for (const [key, request] of found) requests.set(key, request);
      targets.set(i, [...found.keys()]);
    }
    if (!requests.size) return proposals;

    const keys = [...requests.keys()];
    const observed = observeProposalChecks([...requests.values()], { checkout: options.checkout, project_id: options.projectId,
      record_directory: options.recordDirectory, mex_home: options.recordDirectory }, env);
    if (observed?.length !== keys.length) return proposals;
    const checks = new Map<string, SymbolCheck>();
    for (const [i, key] of keys.entries()) {
      const result = observed[i]!, { file, symbol } = requests.get(key)!.target;
      if (!("check" in result)) continue;
      const { check } = result;
      if (check.kind === "symbol" && check.role === "supporting" && check.target.file === file
        && check.target.symbol === symbol && check.files[file]) checks.set(key, check);
    }
    return withOptionalWatches(proposals, () => proposals.map((proposal, i) => {
      const extra = (targets.get(i) ?? []).flatMap(key => checks.get(key) ?? []);
      const held = proposal.checks ?? [];
      return extra.length && held.length + extra.length <= MAX_CHECKS
        ? { ...proposal, checks: [...held, ...extra.map(check => toProposedCheck(check))] } : proposal;
    }), recorded);
  } catch { return proposals; }
}
