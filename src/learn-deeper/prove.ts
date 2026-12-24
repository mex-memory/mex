/**
 * Prove: nothing a writer says is kept on its word.
 *
 * - Every clause must quote its evidence verbatim; a clause that doesn't is removed, and an entry whose
 *   claim isn't supported is dropped.
 * - A `when:` pattern is kept only if the native matcher (the one delivery uses) finds it in the code a
 *   reviewer objected to in at least one before/after pair, in no fixed code at all, not in the writer's
 *   own "ok" example, and not already common in its area at HEAD. One counter-example is enough to reject.
 *   A rare pattern with existing uses is kept for new uses only, even for a one-PR lesson.
 *   A pattern that is one plain word is not evidence unless that word names a symbol declared in the reviewed code.
 * - History replay, at $0: later commits on the default branch that added the anti-pattern anyway are
 *   counted. For a pattern absent at HEAD, repeated additions still count against the lesson.
 * - Scopes, symbols and the fix range are checked against today's tree and the evidence.
 * A pattern that fails stays out: the entry is still useful as prose, and a weak pattern is never shipped.
 */
import { globToRegExp, normalizeGlob } from "../file-index/glob.js";
import { KNOWLEDGE_LIMITS, sourceQuoteWordCount } from "../knowledge/entry.js";
import { checkDirectiveHistory, checkPatterns, checkPinnedPatterns, type PatternCandidate } from "../knowledge/pattern-check.js";
import type { GateContext } from "../knowledge/gate.js";
import { sanitizeText } from "../knowledge/gates.js";
import { references, type References } from "../knowledge/references.js";
import { linterRule, type DisabledRule } from "./linter-config.js";
import { draftSupport, localFix, type DraftSupport } from "./draft-evidence.js";
import { command, type PinnedTree } from "./git.js";
import { safePath, safeRaw } from "./harvest/evidence.js";
import type { Candidate } from "./harvest/types.js";
import { keepsRestrictions, polarityMismatch, quoteExpansions, readsAsComment, squash, statesAction, unclippedQuote } from "./lesson-text.js";
import { pinnedScope } from "./scope.js";
import { evidencePairs, type EvidencePair, type WriterEntry } from "./write.js";

export const PROOF_LIMITS = {
  /** Later commits that added an anti-pattern before a lesson counts as not followed. */
  historyAdds: 2,
  historyCommits: 300,
  historyBytes: 4 << 20,
  /** Lines of a fix snippet. */
  fixLines: 10,
} as const;

export type ProvenPattern = NonNullable<WriterEntry["when"]>[number] & {
  /** Indices into the cluster's evidence pairs the pattern was proven on. */
  pairs: number[];
  newUsesOnly: boolean;
  /** Raw literal baselines, in scope order, for checks that use the file index. */
  indexCounts?: number[];
};
export interface ProvenFix { snippet: string; path: string; commit: string; lines: string }
export interface ProofResult {
  /** Only the members whose quotes back the claim: the rule's support, label and sources come from these. */
  cluster: DraftSupport;
  draft: WriterEntry;
  pairs: EvidencePair[];
  /** The claim, and the clauses of the reason the evidence supports. */
  claim: string;
  reasons: string[];
  /** Quotes that survived, by clause, for the kept quote and the review list. */
  quotes: Array<{ id: string; quote: string }>;
  scope: string[];
  when: ProvenPattern[];
  symbol?: { file: string; name: string };
  fix?: ProvenFix;
  /** The literal the fix introduced, present in scope today: the fix target (R3). */
  fixLiteral?: string;
  /** Later commits adding an anti-pattern (R18), when replay could be read. */
  historyAdds?: number;
  notAlwaysFollowed: boolean;
  /** Trial: a lesson an existing linter rule enforces, proposed as "enable rule X". */
  lint?: { config: string; rule: string; disabled?: DisabledRule };
  /** The options a decision beat, each with why it lost (trial: decision alternatives). */
  alternatives: Array<{ option: string; reason: string }>;
  /** Why parts were removed; sent back in the one repair turn. */
  failures: string[];
  dropped?: string;
}

interface PatternStage {
  readable: ReadonlySet<string>;
  binary: ReadonlySet<string>;
}

export interface ProofContext {
  /** Reproduce the exact repair input of a job started before fixed-scope feedback. */
  legacyRepair?: boolean;
  tree: PinnedTree;
  /** A staged copy of the pinned tree with a file index, for the native matcher's area check. */
  check: Pick<GateContext, "checkTree" | "checkIndex"> & { projectPath: string };
  patternStage?: PatternStage;
  /** Production proof reads Git directly. Exact structural scopes keep a per-entry work limit. */
  pinnedPatterns?: { structuralFiles: number };
  /** Run the native matcher; tests pass a fake. */
  patterns?: typeof checkPatterns;
  /** Read the default branch's later history; tests pass a fake. */
  history?: (paths: readonly string[], since: string) => Promise<string | undefined>;
  /** Unreadable repo files found while collecting commands and links. */
  gaps?: Set<string>;
}

/** Every text a member's quotes may come from: its prose, PR text and the code regions it carries. */
function sources(candidate: Candidate): string[] {
  const code = candidate.code;
  const reland = candidate.related?.reland;
  return [candidate.text, candidate.prText, code?.before?.text, code?.after?.text, code?.head?.text, reland?.before.text, reland?.after.text]
    .filter((text): text is string => !!text);
}

/** Only a verbatim, complete quote with compatible explicit polarity can be judged. */
export function quoteChecks(draft: WriterEntry, cluster: DraftSupport) {
  const byId = new Map(cluster.members.map(({ candidate }) =>
    [candidate.id, sources(candidate).map(raw => ({ raw, text: squash(raw) }))]));
  return draft.clauses.map(clause => ({
    clause,
    citations: clause.quotes.map(citation => {
      const rawQuote = citation.quote.trim();
      const quote = squash(rawQuote);
      const cited = quote.length >= 4 ? (byId.get(citation.id) ?? []).filter(({ text }) => text.includes(quote)) : [];
      const eligible = !polarityMismatch(clause.text, quote) && cited.some(({ raw }) => unclippedQuote(rawQuote, raw));
      // Store the checked excerpt whole so the saved quote and the document check keep its restrictions.
      const expanded = !eligible && cluster.source === "docs" ? cited.map(({ raw }) =>
        quoteExpansions(rawQuote, raw).find(excerpt => {
          const normalized = squash(excerpt);
          return normalized.length <= KNOWLEDGE_LIMITS.textCharacters && sourceQuoteWordCount(normalized) <= KNOWLEDGE_LIMITS.sourceQuoteWords
            && safeRaw(excerpt) === excerpt && unclippedQuote(excerpt, raw, true)
            && !polarityMismatch(clause.text, normalized) && keepsRestrictions(draft.claim, excerpt);
        }))
        .find(excerpt => excerpt !== undefined) : undefined;
      const checked = eligible ? rawQuote : expanded;
      // Exact proof uses the original text so whitespace inside a code operand cannot change meaning.
      const exact = checked === clause.text.trim() && (expanded !== undefined || cited.some(({ raw }) => unclippedQuote(rawQuote, raw, true)));
      return { citation: expanded === undefined ? citation : { ...citation, quote: expanded }, found: cited.length > 0, exact,
        question: checked === undefined ? undefined : { clause: clause.text, quote: checked } };
    }),
  }));
}

/** The leading clauses must account for the whole claim, in order. The rest are optional reasons. */
export function claimClauseCount(draft: Pick<WriterEntry, "claim" | "clauses">): number {
  let remaining = draft.claim.trim();
  for (const [index, clause] of draft.clauses.entries()) {
    const text = clause.text.trim().replace(/[.!?,;:]$/u, "");
    if (!text || !remaining.startsWith(text) || !/^[\s.!?,;:]?$/u.test(remaining[text.length] ?? "")) return 0;
    remaining = remaining.slice(text.length).replace(/^[\s.!?,;:]+/u, "");
    if (!remaining) return index + 1;
  }
  return 0;
}

const words = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9]+/u).filter(word => word.length > 2));
function overlap(a: string, b: string): number {
  const x = words(a), y = words(b);
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  return x.size && y.size ? shared / Math.min(x.size, y.size) : 0;
}

export function patternScopeCoverage(tree: Pick<PinnedTree, "paths">, scope: readonly string[], stage?: PatternStage) {
  const globs = scope.map(globToRegExp);
  let files = 0;
  const unread: string[] = [];
  for (const path of tree.paths()) {
    if (!globs.some(glob => glob.test(path)) || stage?.binary.has(path)) continue;
    files++;
    if (stage && !stage.readable.has(path)) unread.push(path);
  }
  return { files, unread };
}

function unreadScopeFailure(unread: readonly string[], legacyRepair = false): string {
  // Keep the repair input bounded and never copy a withheld path into it.
  const examples = unread.filter(safePath).slice(0, 8);
  const remaining = unread.length - examples.length;
  const list = [...examples.map(path => JSON.stringify(path)), ...(remaining ? [`${remaining} other`] : [])];
  const instruction = legacyRepair ? "Narrow the scope around unread files or remove the pattern." : "Return when: [] for this rule.";
  return `HEAD scope is unknown. Could not read ${unread.length} scoped ${unread.length === 1 ? "file" : "files"} (${list.join(", ")}). ${instruction}`;
}

/** The common folder of some paths, as a glob ("packages/api/**"), or undefined at the root. */
export function commonFolder(paths: readonly string[]): string | undefined {
  const folders = paths.map(path => path.split("/").slice(0, -1));
  if (!folders.length || folders.some(parts => !parts.length)) return undefined;
  const common: string[] = [];
  for (let i = 0; folders.every(parts => parts[i] !== undefined && parts[i] === folders[0]![i]); i++) common.push(folders[0]![i]!);
  return common.length ? `${common.join("/")}/**` : undefined;
}

const PROCESS_ARTIFACT = /\b(?:changelogs?|news (?:entry|fragment)s?|release[- ]notes|commit[- ]messages?|(?:pull[- ]requests?|PR)[- ](?:titles?|descriptions?|text|bod(?:y|ies)|templates?)|(?:target|release|default|stable|main|master|next|develop|trunk) branch(?:es)?|(?:version|release) bumps?|(?:CI|status) checks?|contributor licen[cs]e agreement|DCO sign[- ]off)\b/iu;
const PROCESS_STEP = /\b(?:(?:on|for) (?:an? |the |each |every )?(?:pull[- ]requests?|PRs?)|(?:open(?:ing)?|submit(?:ting)?|fil(?:e|ing)|merg(?:e|ing)|review(?:ing)?) (?:an? |the |each |every )?(?:pull[- ]requests?|PRs?)|(?:cut(?:ting)?|tag(?:ging)?|publish(?:ing)?|prepar(?:e|ing)) (?:an? |the |each |every )?release|(?:git (?:commit|push|tag|rebase|merge)|(?:squash|rebase|sign) (?:your |the |all )?commits)|before (?:committing|pushing))\b/iu;
const BRANCH_TARGET = /\b(?:target|land|send|merge|backport|submit|open)\b[^.!?]*?\b(?:[\w-]+\/[\w.-]+|v\d[\w.-]*)`? branch\b/iu;
const CODE_ACTION = /^(?:(?:never|always|only|do not|don't) )?(?:parse|serialize|deserialize|encode|decode|render|cache|store)\b/iu;

/** Check the action itself for a contribution artifact or a recognizable workflow step. */
export function processConfirmed({ claim }: Pick<WriterEntry, "claim" | "why">): boolean {
  return statesAction(claim, "rule") && !CODE_ACTION.test(claim)
    && (PROCESS_ARTIFACT.test(claim) || PROCESS_STEP.test(claim) || BRANCH_TARGET.test(claim));
}

function fixMarkers(snippet: string, before: string): string[] {
  const lines = [...new Set(snippet.split("\n").map(line => line.trim()))]
    .filter(line => line.length >= 4 && line.length <= 512 && /[A-Za-z_$][\w$]{2}/u.test(line));
  // Keep enough of the fixed line to identify it even when another caller
  // of the same API remains. A deletion can use its surviving context.
  // A line counts as the fix's own only when its code was nowhere in the
  // reviewed code: a rewrapped expression survives a revert of the fix.
  const added = lines.filter(line => {
    const code = line.replace(/^[?:]\s*/u, "").replace(/[\s,;{([]+$/u, "");
    return code.length >= 4 && !before.includes(code);
  });
  return added.length ? added : lines;
}

/** Pitfalls use the rule's anti-pattern proof before they can be saved as rules. */
export function stoppingType(draft: Pick<WriterEntry, "kind" | "route">): "anti" | "rejected" | undefined {
  if ((draft.route === "code-rule" && draft.kind === "rule") || (draft.route === "pitfall" && draft.kind === "pitfall")) return "anti";
  if ((draft.route === "ruled-out" || draft.route === "decision") && draft.kind === "decision") return "rejected";
  return undefined;
}

function fixFrom(draft: WriterEntry, pairs: readonly EvidencePair[]): ProvenFix | string {
  if (!draft.fix) return "no fix range given";
  const pair = pairs[draft.fix.pair];
  if (!pair) return `fix pair ${draft.fix.pair} doesn't exist`;
  const { start, end } = draft.fix;
  const region = pair.after;
  if (start < region.start || end > region.end || end < start || end - start >= PROOF_LIMITS.fixLines) {
    return `fix lines ${start}-${end} are outside the after code (${region.start}-${region.end}) or longer than ${PROOF_LIMITS.fixLines} lines`;
  }
  const lines = region.text.split("\n").slice(start - region.start, end - region.start + 1);
  const snippet = lines.join("\n");
  if (!snippet.trim()) return "the fix range is blank";
  if (snippet.length > 800) return "the fix range is longer than 800 characters";
  return { snippet, path: region.path, commit: region.commit, lines: `${start}-${end}` };
}

/** `{a,b}` alternatives as separate globs. MEX globs allow one level, inside one segment. */
function expandBraces(glob: string): string[] {
  const match = /\{([^{}]*)\}/u.exec(glob);
  if (!match) return [glob];
  return match[1]!.split(",").flatMap(option => expandBraces(glob.slice(0, match.index) + option + glob.slice(match.index + match[0].length)));
}

/**
 * Pathspecs for the history replay. Git matches the scope's globs itself, so a wide scope stays a few arguments:
 * listing every file (about 2,000 for one app folder on a large repo) passes the command-line limit on Windows, and
 * the replay would be skipped. A glob with brackets, which MEX reads literally and Git as a class, lists files instead.
 */
export function historyPathspecs(scope: readonly string[], paths: () => Iterable<string>, platform = process.platform): string[] {
  if (scope.some(glob => normalizeGlob(glob) === "**")) return ["."];
  const globs = scope.flatMap(glob => expandBraces(normalizeGlob(glob)));
  // Windows checkouts compare paths without case, as the scope's own matcher does there.
  if (globs.every(glob => !/[[\]\\]/u.test(glob))) return globs.map(glob => (platform === "win32" ? ":(glob,icase)" : ":(glob)") + glob);
  const patterns = scope.map(globToRegExp);
  const out: string[] = [];
  for (const path of paths()) {
    if (patterns.some(pattern => pattern.test(path)) && safePath(path)) out.push(`:(literal)${path}`);
  }
  return out;
}

/** Replay the files the scope covers at the pin. */
function pathspecs(tree: PinnedTree, scope: readonly string[]): string[] {
  return historyPathspecs(scope, () => tree.paths());
}

/** Count later commits whose added lines contain a literal, from `git log -p -U0` output. */
export function addedOccurrences(log: string, literal: string): number {
  let count = 0, inCommit = false, found = false;
  for (const line of log.split("\n")) {
    if (line.startsWith("\u0000commit ")) {
      if (found) count++;
      inCommit = true; found = false;
      continue;
    }
    if (inCommit && !found && line.startsWith("+") && !line.startsWith("+++") && line.includes(literal)) found = true;
  }
  return count + (found ? 1 : 0);
}

export function gitHistory(tree: PinnedTree) {
  return (paths: readonly string[], since: string) => command(tree.root, "git", ["log", "--no-color", "--no-ext-diff", "--no-textconv",
    `--max-count=${PROOF_LIMITS.historyCommits}`, `--since=${since}`, "--format=%x00commit %H", "-p", "-U0", tree.head, "--", ...paths],
  undefined, PROOF_LIMITS.historyBytes, 20_000, true).catch(() => undefined);
}

export function citesRejection(source: string, option: string, reason: string): boolean {
  const name = squash(option).toLowerCase();
  const why = squash(reason).toLowerCase();
  if (!name || !why) return false;
  // The option must be the object of the decision. "We never rejected X"
  // and "we rejected Y because X..." cannot support a restriction on X.
  return squash(source).toLowerCase().split(/[.!?;](?=\s|$)/u).some(statement => {
    const match = /^(?:(?:we|the team|the maintainers) (?:have |has )?)?(?:ruled out|decided against|rejected) (?:using )?(?:(?:an?|the) )?(.+)$/u.exec(statement.trim());
    const rest = match?.[1]?.replace(/[\x60"']/gu, "");
    if (!rest?.startsWith(name)) return false;
    const causal = /^ (?:because|since) (.+)$/u.exec(rest.slice(name.length))?.[1];
    if (!causal) return false;
    return causal === why || causal.replace(/^(?:it|they|this) (?:(?:is|was|were|are) )?/u, "") === why;
  });
}

/** Prove one writer entry against its cluster's evidence and today's tree. */
export async function proveEntry(draft: WriterEntry, cluster: DraftSupport, context: ProofContext): Promise<ProofResult> {
  const failures: string[] = [];
  const members = new Map(cluster.members.map(({ candidate }) => [candidate.id, candidate]));
  const pairs = evidencePairs(cluster.members, draft.scope);
  const result: ProofResult = { cluster, draft, pairs, claim: draft.claim, reasons: [], quotes: [], scope: [], when: [],
    notAlwaysFollowed: false, alternatives: [], failures };
  const drop = (why: string) => ({ ...result, dropped: why });
  if (!statesAction(draft.claim, draft.kind, true)) {
    failures.push("the claim states no action: say what an agent should do or avoid, in your own words");
    return drop("the claim states no action");
  }
  if (readsAsComment(draft.claim)) {
    failures.push("the claim is a pasted review comment: state the rule as an instruction and keep the comment as its quote");
    return drop("the claim is a pasted review comment");
  }
  const supported = quoteChecks(draft, cluster).map(({ clause, citations }) => ({
    clause, quotes: citations.filter(item => item.question).map(item => item.citation),
  }));
  const claimCount = claimClauseCount(draft);
  const claimClauses = supported.slice(0, claimCount);
  const backing = new Set([...members.keys()].filter(id => claimClauses.every(item => item.quotes.some(quote => quote.id === id))));
  if (!claimCount || !backing.size) return drop("the claim isn't supported by a verbatim quote");
  const backed = cluster.members.filter(member => backing.has(member.candidate.id));
  if (backed.length < cluster.members.length) {
    const checked = draftSupport(backed.map(member => member.candidate), cluster.observations.filter(item => backing.has(item.id)), cluster.source, cluster.key);
    if (cluster.observations.length && !cluster.earlier && checked.pulls.length < 2
      && !checked.observations.some(item => item.pull !== undefined && item.stated_as_rule && item.response !== "disputed")
      && !(draft.route === "pitfall" && !checked.pulls.length && backed.some(({ candidate }) => localFix(candidate)))) {
      return drop("the checked quotes no longer supply enough support");
    }
    result.cluster = { ...cluster, ...checked };
  }
  result.quotes = claimClauses.flatMap(item => item.quotes.filter(quote => backing.has(quote.id)));
  for (const { clause, quotes } of supported.slice(claimCount)) {
    const eligible = quotes.filter(quote => backing.has(quote.id));
    if (!eligible.length) continue;
    const evidence = [...eligible.map(item => item.quote), ...result.cluster.observations.map(item => item.why)];
    // A quote that supports the instruction can also carry its reason. Every sentence of
    // the reason still needs evidence, so an extra invented sentence is left out.
    const sentences = clause.text.split(/(?<=[.!?])\s+/u);
    if (!sentences.every(sentence => evidence.some(item => overlap(sentence, item) >= 0.7
      && words(sentence).size <= words(item).size + 2))) continue;
    result.reasons.push(clause.text);
    result.quotes.push(...quotes.filter(quote => backing.has(quote.id)));
  }
  const scopes = [...new Set(draft.scope)];
  if (!scopes.length || scopes.length !== draft.scope.length || (scopes.length > 1 && scopes.includes("**"))
    || scopes.some(glob => pinnedScope(glob, context.tree.paths()) !== glob)) return drop("some scope globs match no file today");
  result.scope = scopes;

  if (draft.symbol) {
    const text = await context.tree.read(draft.symbol.file);
    const name = draft.symbol.name.split(".").at(-1)!;
    if (text && new RegExp(`\\b${name.replace(/[$]/gu, "\\$")}\\b`, "u").test(text)) result.symbol = draft.symbol;
    else failures.push(`symbol ${draft.symbol.name} isn't in ${draft.symbol.file} today`);
  }

  // Patterns: the contrast test on every pair, the writer's own examples, and the area at HEAD.
  const stop = stoppingType(draft);
  const wanted = draft.when.filter(item => item.type === stop || stop && item.type === "required");
  if (wanted.length !== draft.when.length) failures.push("some patterns cannot stop edits for this entry kind");
  const proofPairs = pairs.map((pair, at) => ({ pair, at })).filter(({ pair }) => backing.has(pair.member));
  const coverage = wanted.some(item => item.type === stop) && context.check.checkTree && context.check.checkIndex
    ? patternScopeCoverage(context.tree, result.scope, context.patternStage) : undefined;
  if (coverage?.unread.length) failures.push(unreadScopeFailure(coverage.unread, context.legacyRepair));
  const run = context.patterns ?? checkPatterns;
  const pinned = context.pinnedPatterns;
  const directives = new Set<string>();
  if (wanted.some(item => item.type === stop) && !coverage?.unread.length) {
    const example = draft.examples;
    const exactScope = result.scope.every(glob => !/[*?\[\]{}]/u.test(glob));
    const area = pinned ? context.tree.patternArea(result.scope) : undefined;
    const tested = wanted.flatMap(item => {
      const label = item.type + " " + JSON.stringify(item.pattern);
      if (!proofPairs.length) {
        failures.push(label + " needs reviewed code inside its edit scope");
        return [];
      }
      if (item.type === stop && item.match === "structural" && !exactScope) {
        failures.push(label + (context.legacyRepair ? " needs exact files so its count can be checked again"
          : " needs exact files for a structural check. Use a literal within the fixed scope or return when: []."));
        return [];
      }
      if (item.type === stop && item.match === "structural" && pinned && area && area.blobs.length > pinned.structuralFiles) {
        failures.push(label + (context.legacyRepair ? " needs fewer exact files so its count can be checked again"
          : " exceeds the structural check limit. Use a literal within the fixed scope or return when: []."));
        return [];
      }
      if (!example?.flag || !example.ok) {
        failures.push(label + " needs a flag and an ok example");
        return [];
      }
      const candidates: PatternCandidate[] = proofPairs.map(({ pair }) => ({
        ...item, objected: pair.before.text, fixed: pair.after.text, ...(pair.anchor ? { anchor: pair.anchor } : {}),
      }));
      candidates.push({ ...item, objected: example.flag, fixed: example.ok });
      return [{ item, label, candidates }];
    });
    const candidates = tested.flatMap(test => test.candidates);
    const outcomes = !candidates.length ? undefined
      : area ? await checkPinnedPatterns(candidates, context.tree.root, area) : run(candidates, result.scope, context.check);
    const stride = proofPairs.length + 1;
    for (const [i, { item, label }] of tested.entries()) {
      const contrast = outcomes?.slice(i * stride, i * stride + stride - 1);
      const sample = outcomes?.[i * stride + stride - 1];
      if (!sample || !contrast || contrast.length !== proofPairs.length) {
        failures.push("the pattern check couldn't run");
        continue;
      }
      if (!(sample.keep || sample.common)) {
        const reason = sample.reason.includes("frequency is unknown") ? ". " + sample.reason
          : sample.reason.includes("still matches") ? ' matches its own "ok" example' : " does not separate its flag and ok examples";
        failures.push(label + reason);
        continue;
      }
      const miss = contrast.findIndex(verdict => !verdict.keep && !verdict.common);
      if (miss >= 0) {
        const reason = contrast[miss]!.reason;
        failures.push(label + (reason.includes("still matches") ? " matches the fixed code of pair " : " failed contrast on pair ") + proofPairs[miss]!.at + ". " + reason);
        continue;
      }
      if (item.type !== "required" && coverage && contrast.some(verdict => verdict.files !== coverage.files)) {
        failures.push(label + " could not be checked in all " + coverage.files + " scoped files at HEAD. "
          + (context.legacyRepair ? "Narrow the scope." : "Return when: [] for this rule."));
        continue;
      }
      const common = contrast.find(verdict => verdict.common);
      if (common) {
        failures.push(label + " is " + common.reason + ". " + (context.legacyRepair ? "Narrow the scope or remove this pattern."
          : "Use a more specific pattern within the fixed scope or return when: []."));
        continue;
      }
      const fixPair = draft.fix?.pair;
      const ordered = proofPairs.map(({ at }) => at);
      if (fixPair !== undefined && ordered.includes(fixPair)) {
        ordered.splice(ordered.indexOf(fixPair), 1);
        ordered.unshift(fixPair);
      }
      result.when.push({ ...item, pairs: ordered.slice(0, 3), newUsesOnly: item.type === stop && sample.occurrences > 0,
        ...(sample.index_counts ? { indexCounts: sample.index_counts } : {}) });
      if (sample.directive && item.type === stop) directives.add(item.pattern);
    }
  }

  // History replay: did later commits add the anti-pattern anyway?
  const replayed = result.when.filter(item => item.type !== "required" && item.match === "literal");
  if (replayed.length) {
    const since = cluster.members.map(member => member.candidate.at).sort().at(-1)!;
    const log = await (context.history ?? gitHistory(context.tree))(pathspecs(context.tree, result.scope), since);
    const directiveNames = [...directives];
    const counts = log === undefined ? null : await checkDirectiveHistory(log, directiveNames, context.tree.root);
    if (log !== undefined && counts !== null) {
      const directiveAdds = new Map(directiveNames.map((name, i) => [name, counts[i]!]));
      const replay = replayed.map(item => ({ item, adds: directiveAdds.get(item.pattern) ?? addedOccurrences(log, item.pattern) }));
      result.historyAdds = Math.max(...replay.map(({ adds }) => adds));
      // Existing uses are already measured against the whole area at HEAD. A few
      // commits that left those same rare uses in place do not establish a norm.
      const contradicted = replay.filter(({ item, adds }) => !item.newUsesOnly && adds > PROOF_LIMITS.historyAdds);
      if (contradicted.length) {
        if (result.cluster.support < 2) {
          for (const { item, adds } of contradicted) failures.push(`later commits added ${JSON.stringify(item.pattern)} ${adds} times: the team doesn't hold to it`);
          const rejected = new Set(contradicted.map(({ item }) => item));
          result.when = result.when.filter(item => !rejected.has(item));
        } else result.notAlwaysFollowed = true;
      }
    } else context.gaps?.add("Some later code changes could not be checked.");
  }
  if (!result.when.some(item => item.type === stop)) result.when = [];

  // A stop needs a fix the next edit can still use. Pin its own file,
  // rather than searching a package for another use of the same API.
  if (result.when.length) {
    const pair = draft.fix && pairs[draft.fix.pair];
    const fix = pair && !backing.has(pair.member)
      ? "the fix comes from evidence that doesn't back the claim" : fixFrom(draft, pairs);
    if (typeof fix === "string") failures.push(fix);
    else if (pair) {
      const head = await context.tree.read(fix.path);
      if (head !== undefined) {
        for (const pattern of fixMarkers(fix.snippet, pair.before.text)) {
          if (!head.includes(pattern)) continue;
          const target = { type: "required", match: "literal", pattern, objected: "", fixed: head } as const;
          const checked = pinned ? await checkPinnedPatterns([target], context.tree.root) : run([target], [], context.check);
          if (checked?.[0]?.keep) {
            result.fix = fix;
            result.fixLiteral = pattern;
            break;
          }
        }
      }
    }
    if (result.when.length && (!result.fixLiteral || !result.when.some(item => item.type === stop && item.pairs.includes(draft.fix?.pair ?? -1)))) {
      failures.push("the fix needs a target in its reviewed file today and a pair that proves the stop");
      result.when = [];
    }
  }
  // Trial: suggest enabling a rule only when a parsed config shows it is not enforced.
  // A name in a comment, or the absence of any rules table, is not evidence the rule exists or is on.
  if (draft.lint) {
    const config = await context.tree.read(draft.lint.config);
    if (config === undefined) failures.push(`the linter config ${draft.lint.config} isn't in the repo`);
    else {
      const setting = linterRule(config, draft.lint.rule);
      if (setting?.enabled) return drop(`the linter config already names ${draft.lint.rule}`);
      if (setting && (!setting.disabled || /\.jsonc?$/iu.test(draft.lint.config))) {
        result.lint = setting.disabled ? { ...draft.lint, disabled: setting.disabled } : draft.lint;
      }
    }
  }
  // An untested alternative may explain a decision. Only an ordinary
  // rejected pattern with a contrasting code pair can stop edits.
  for (const alternative of draft.alternatives ?? []) {
    if ((draft.route === "decision" || draft.route === "ruled-out") &&
        [...members.values()].some(candidate => [candidate.text, candidate.prText ?? ""].some(source =>
          citesRejection(source, alternative.option, alternative.reason)))) {
      result.alternatives.push({ option: alternative.option, reason: alternative.reason });
    }
  }
  // The gate saves no learned text it would have to change. Found here, the repair turn can still say it plainly.
  const refs = referencesOf(context);
  const links = new Set([...refs.links, ...[...members.values()].map(candidate => candidate.link)]);
  const said = [result.claim, ...result.reasons, ...result.alternatives.flatMap(item => [item.option, item.reason])];
  if (said.some(text => sanitizeText(text, { ...refs, links }) !== text)) {
    failures.push("the text has a link, or a command this repository doesn't have; say it in plain words");
  }
  return result;
}

const referenceCache = new WeakMap<ProofContext, References>();
function referencesOf(context: ProofContext): References {
  let refs = referenceCache.get(context);
  // The repository the gate will read. The staged copy is a partial tree the
  // pattern check deletes as soon as the proof returns, so it is the wrong place
  // to look up this repo's scripts and links.
  if (!refs) {
    referenceCache.set(context, refs = references(context.tree.root));
    for (const gap of refs.gaps) context.gaps?.add(gap);
  }
  return refs;
}
