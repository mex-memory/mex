import type { Statement } from "oxc-parser";
import { z } from "zod";
import { loadOxc } from "../file-index/parse-js.js";
import { parseMarkdown } from "../markdown.js";
import { KNOWLEDGE_LIMITS } from "../knowledge/contract.js";
import { hasSecret, stripHidden } from "../knowledge/gates.js";
import { claimHash } from "../knowledge/state.js";
import { draftSupport, localFix, type DraftSupport } from "./draft-evidence.js";
import { localCitation, type LocalChoices } from "./local-choice.js";
import type { PinnedTree } from "./git.js";
import { isProductionPath } from "./production-path.js";
import type { Candidate, DiscussionLine } from "./harvest/types.js";
import { WRITER_CHAR_LIMIT } from "./harvest/estimate.js";
import { contrastive, newCandidate, safePath, safeRaw } from "./harvest/evidence.js";
import { distinctReason, readsAsComment, repeatsSubject, statesAction, squash, polarityMismatch, unclippedQuote } from "./lesson-text.js";
import { maintainerLine, withoutCode } from "./pr-units.js";
import { processConfirmed } from "./prove.js";
import { replyJson } from "./reply.js";
import { narrowsRepo, pinnedScope } from "./scope.js";
import { submissionPolicyReferences } from "./submission-policy.js";
import { followPaths, learnedFollowUpsEnabled } from "./follow.js";
import { promptText, type PromptParts } from "./prompt-parts.js";
import { findQuote, NormKind, NormScope, type Observation } from "./triage.js";
import { derivePracticeCheck } from "./practice-derive.js";
import { handInProcessRule, parsePracticeCheck } from "./practice.js";
import { evidencePairs, WriterEntry } from "./write.js";
import { docWriter, localChoiceAsk, normWriter } from "./writer-prompts.js";

const writerFields = { text: z.string().trim().min(1).max(950), kind: NormKind, scope: NormScope };
const norm = z.object({ ...writerFields, support: z.array(z.string()).min(1).max(256), patternable: z.boolean(),
  extends: z.string().optional(), refusal: z.string().optional(), lint: WriterEntry.shape.lint, alternatives: WriterEntry.shape.alternatives,
  follow: z.array(z.string().max(300)).max(4).optional(), check: z.unknown().optional() }).strict();
const choiceNorm = norm.extend({ localQuote: z.string().trim().min(1).max(1800).optional() });
// After preprocess, scope is already "repo" or a path list. Revalidate that shape
// so the joined fidelity text still meets the writer limits.
const parsedChoiceNorm = choiceNorm.extend({
  scope: z.union([z.literal("repo"), z.array(z.string().trim().min(1).max(300)).min(1).max(12)]),
});
// In a new job the complete action must fit the agent's one-line instruction.
// A second action or restriction must never be demoted to a removable reason.
const fidelityNorm = choiceNorm.extend({ reason: z.string().trim().min(1).max(400).optional() })
  .refine(({ text, reason }) => !claimAndWhy(text).why && (!reason || !claimAndWhy(reason).why
    && /^This\b/u.test(reason)
    && !/^This\s+(?:only|must|should|requires?|applies?|is (?:only|required)|does not apply|has to)\b/iu.test(reason)))
  .transform(({ reason, ...row }) => {
    if (!reason) return row;
    const text = /[.!?]$/u.test(row.text) ? row.text : row.text + ".";
    const joined = text + " " + reason;
    return { ...row, text: joined };
  }).pipe(parsedChoiceNorm);
const doc = z.object({ ...writerFields, source: z.string().max(512), quote: z.string().trim().min(1).max(1800)
  .refine(text => text.split(/\s+/u).length <= 30), check: z.unknown().optional() }).strict();
const citedDoc = doc.extend({ also: z.array(doc.pick({ source: true, quote: true })).max(3).optional() });
const policy = z.object({ policy: z.string().min(1).max(950), support: z.array(z.string()).min(1).max(256), prs: z.number().int().nonnegative() }).strict();
const MAX_NORMS = 256;
const normReply = z.object({ policies: z.array(policy).max(256).optional(), norms: z.array(z.unknown()).max(MAX_NORMS) }).strict();
const docReply = z.object({ rules: z.array(z.unknown()).max(256) }).strict();

const families: string[][] = [
  ["placement", "api-design", "compatibility"], ["tests", "docs-comments", "process"],
  ["conventions", "scope", "size-performance", "dependencies", "pitfall", "security"],
];

export interface EarlierNorm { id: string; claim: string; refused?: boolean }
export interface Draft {
  entry: WriterEntry; support: DraftSupport; patternable: boolean; requiresPattern?: boolean; localContext?: string;
  conditionalChecklist?: boolean;
}

export interface WriterSource { context?: string; contextOnly?: true; file?: string; needsReview?: true }

// The excerpt may predate a correction. A later qualification is a reason
// to ask for review, never evidence for a new or opposite instruction.
function qualifiedLater(thread: Candidate, original: DiscussionLine, decision?: string): boolean {
  if (!original.reviewer) return false;
  return thread.lines?.some(line => {
    if (line.id === original.id || line.reviewer !== original.reviewer || line.at <= original.at
      || !thread.nodeIds.includes(line.id) || line.role !== "maintainer") return false;
    const reply = withoutCode(line.text).replace(/^\s*>.*$/gmu, "").replace(/`[^`]*`/gu, " ");
    if (decision && (/\b(?:changed (?:my|our) minds?|after all)\b/iu.test(reply)
      || reply.split(/(?<=[.!?])\s+/u).some(sentence => polarityMismatch(decision, sentence)))) return true;
    return /\b(?:only (?:for|when|if|in)|except (?:for|when|if|in)|unless|(?:ok(?:ay)?|fine|acceptable) (?:for|if|when|to)|no need to|withdraw|retract|disregard)\b/iu.test(reply);
  }) ?? false;
}

export interface WriterOptions {
  decisions?: boolean; choices?: LocalChoices; sources?: ReadonlyMap<string, WriterSource>;
  proposalFiles?: ReadonlyMap<string, string>;
}

// Follow a citation back to the exact speaker and revision. The passage helps
// distinguish a request from an example and is never counted as a second vote.
export function writerSources(items: readonly Observation[], candidates: ReadonlyMap<string, Candidate>,
  paths: readonly string[]): Map<string, WriterSource> {
  const known = new Set(paths), sources = new Map<string, WriterSource>();
  for (const item of items) {
    const current = candidates.get(item.source.id);
    const details: WriterSource = {};
    if ((item.sourceKind === "closed-pr" || item.sourceKind === "issue")
      && (!verifiedAuthor(item, current) || (item.sourceKind === "issue" || item.form === "decision")
        && !contrastive(item.quote))) details.contextOnly = true;
    if (item.pull && current?.kind === item.sourceKind && current.pull === item.pull && item.source.node
      && current.nodeIds.includes(item.source.node)) {
      const line = current.lines?.find(line => line.id === item.source.node && maintainerLine(line)
        && (line.hash ?? current.hash) === item.source.hash);
      if (line && safeRaw(line.text) === line.text && line.text.includes(item.quote)) {
        // A proposed task in a merged discussion is still a proposal.
        if (current.kind === "review-thread" && qualifiedLater(current, line)
          || /^\s*(?:#{1,6}\s*)?(?:(?:follow[- ]?up )?(?:ticket|issue|proposal) draft|draft (?:ticket|issue|proposal))\b/iu.test(line.text))
          details.needsReview = true;
        const file = line.path ?? current.path;
        if (file && known.has(file) && safePath(file)) details.file = file;
        const passage = withoutCode(line.text).trim();
        // Never splice or abbreviate a quote. Fall back to the recorded
        // excerpt if the source already says exactly that or is too long.
        if (passage.includes(item.quote) && squash(passage) !== squash(item.quote)
          && Buffer.byteLength(passage) <= 560 && safeRaw(passage) === passage) details.context = passage;
      }
    }
    if (Object.keys(details).length) sources.set(item.id, details);
  }
  return sources;
}

function wordPairs(text: string): Set<string> {
  const words = text.replace(/(?<=[a-z\d])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/gu, " ")
    .toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  const pairs = new Set<string>();
  for (let i = 1; i < words.length; i++) {
    if (words[i - 1]!.length >= 3 && words[i]!.length >= 3) pairs.add(words[i - 1] + " " + words[i]);
  }
  return pairs;
}

// The proposed files of a declined change can be missing from the pinned
// tree. A surviving operation can locate the discussion, never prove it.
function proposedChange(item: Observation, current: Candidate, tree: Pick<PinnedTree, "has">) {
  const { source, scope } = item;
  if (item.sourceKind !== "closed-pr" || !item.pull || item.kind === "process" || item.form !== "decision"
    || !item.stated_as_rule || item.response === "disputed" || !item.writeVerified || !contrastive(item.quote)
    || scope === "repo" || scope.length !== 1 || !source.node || current.kind !== "closed-pr" || current.prState !== "closed"
    || current.pull !== item.pull || current.id !== source.id || current.path || !current.title || !current.nodeIds.includes(source.node)
    || current.commentHashes?.[source.node] !== source.hash) return;
  const lines = current.lines?.filter(line => line.id === source.node) ?? [];
  const [line] = lines;
  if (!line || lines.length !== 1 || line.role !== "maintainer" || !line.writeVerified || !line.reviewer || line.path
    || line.hash !== source.hash || line.at !== item.at || (line.link ?? current.link) !== source.link
    || source.reviewers?.length !== 1 || source.reviewers[0] !== line.reviewer
    || current.reviewers.length !== 1 || current.reviewers[0] !== line.reviewer
    || current.lines?.some(other => other.reviewer !== line.reviewer)
    || !line.text.includes(item.quote) || safeRaw(line.text) !== line.text || qualifiedLater(current, line, item.quote)) return;
  // Only plain text in the reviewer's own paragraph can locate a proposal.
  if (!parseMarkdown(line.text).children.some(block => block.type === "paragraph" && block.children.some(node =>
    node.type === "text" && !/["“”]|(?:^|\s)['‘]|['’](?=\s|$)/u.test(node.value) && node.value.includes(item.quote)))) return;
  const area = scope[0]!.replace(/\/$/u, ""), paths = current.changedPaths;
  if (!safePath(area) || tree.has(area) || !paths?.length || paths.length > 24 || current.changedFileCount !== paths.length
    || new Set(paths).size !== paths.length
    || paths.some(path => !safePath(path) || !/^[\w@./+-]+$/u.test(path) || !path.startsWith(area + "/"))) return;
  const files = paths.filter(path => tree.has(path) && isProductionPath(path));
  const direct = files.filter(path => !path.slice(area.length + 1).includes("/"));
  if (direct.length !== 1 || files.some(path => !/\.(?:[cm]?[jt]s|[jt]sx)$/u.test(path) || /\.d\.[cm]?ts$/u.test(path))) return;
  const title = wordPairs(current.title);
  const subjects = [...wordPairs(item.quote)].filter(pair => title.has(pair)
    && paths.some(path => wordPairs(path.split("/").at(-1)!).has(pair)));
  if (subjects.length) return { files, file: direct[0]!, subjects };
}

// An outline can include declarations without bodies and recovered syntax.
// Absence is meaningful only if the entire file parsed cleanly.
function implementsSubject(path: string, code: string, subjects: string[]): boolean | undefined {
  const parser = loadOxc();
  if (!parser) return;
  const matches = (name: string) => {
    const pairs = wordPairs(name);
    return subjects.some(subject => pairs.has(subject));
  };
  try {
    const parsed = parser.parseSync(path, code, { lang: path.endsWith("tsx") ? "tsx" : path.endsWith("ts") ? "ts" : "jsx" });
    if (parsed.errors.length) return;
    return (parsed.program.body as unknown as Statement[]).some(statement => {
      const node = statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration : statement;
      if (node?.type === "FunctionDeclaration") return !!node.body && !!node.id && matches(node.id.name);
      if (node?.type === "VariableDeclaration") return node.declarations.some(({ id, init }) => id.type === "Identifier"
        && (init?.type === "FunctionExpression" || init?.type === "ArrowFunctionExpression") && !!init.body && matches(id.name));
      return node?.type === "ClassDeclaration" && !node.declare && node.body.body.some(member => member.type === "MethodDefinition"
        && !member.computed && !!member.value.body && member.key.type === "Identifier" && matches(member.key.name));
    });
  } catch { return; }
}

export async function proposalFiles(items: readonly Observation[], candidates: ReadonlyMap<string, Candidate>,
  sources: ReadonlyMap<string, WriterSource>, tree: Pick<PinnedTree, "has" | "readMany">): Promise<Map<string, string>> {
  const hints = new Map<string, string>();
  const disputed = new Set(items.filter(item => item.response === "disputed").map(item => item.source.id));
  const requests = [];
  const paths: string[] = [];
  for (const item of items) {
    const source = sources.get(item.id), current = candidates.get(item.source.id);
    if (!current || disputed.has(current.id) || source?.file || source?.contextOnly || source?.needsReview) continue;
    const proposed = proposedChange(item, current, tree);
    if (!proposed || proposed.files.length + paths.length > 24) continue;
    requests.push({ id: item.id, start: paths.length, ...proposed });
    paths.push(...proposed.files);
    if (paths.length === 24) break;
  }
  if (!paths.length) return hints;
  const blobs = await tree.readMany(paths);
  for (const { id, start, files, file, subjects } of requests) {
    // Check every surviving implementation, including nested files. An
    // import, a test, or a mention in a comment cannot select the location.
    const complete = files.every((path, i) => {
      const code = blobs[start + i];
      if (!code || safeRaw(code) !== code) return false;
      return implementsSubject(path, code, subjects) === (path === file);
    });
    if (complete) hints.set(id, file);
  }
  return hints;
}

function observationInput(item: Observation, index: number, legacy: boolean, { choices, sources }: WriterOptions) {
  const { id, at, sourceKind: source, pull: pr, quote, norm, why, kind, scope, form, stated_as_rule, response } = item;
  const date = at.slice(0, 10);
  // Keep the publication check and any later replies out of model input.
  const { needsReview: _, ...shown } = sources?.get(id) ?? {};
  return legacy ? { id, date, source, pr, quote, norm, why, kind, scope, form, stated_as_rule, response }
    : { id: "o" + (index + 1), obs: [pr ?? null, date, source, quote, norm, kind, scope, form, stated_as_rule, response, ...(why ? [why] : [])],
      local: choices?.get(id), ...shown };
}

const oldest = (a: Observation, b: Observation) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);
export function normParts(items: readonly Observation[], earlier: readonly EarlierNorm[], legacy = false, checkSources = false,
  options: WriterOptions = {}): PromptParts {
  const { decisions, choices, sources, proposalFiles } = options;
  const local = !legacy && items.some(item => choices?.has(item.id));
  const ordered = [...items].sort(oldest);
  const parts = {
    fixed: normWriter(legacy, learnedFollowUpsEnabled(), checkSources, decisions, !!sources) + "\nOptional lint is {config,rule} only for a known rule that would enforce the observation. For a decision with an option explicitly ruled out and its reason, optional alternatives is [{option,reason}].\nExisting rules and refusals:\n" + JSON.stringify(earlier) + "\n"
      + (local ? localChoiceAsk + "\n" : ""),
    evidence: ordered.map((item, index) => JSON.stringify(observationInput(item, index, legacy, options))).join("\n"),
  };
  // Optional locations use only spare room after packing. They cannot
  // displace an observation or force a paid call into another batch.
  if (!legacy && decisions && sources && proposalFiles?.size) {
    const locations = ordered.flatMap(({ id }, i) => proposalFiles.has(id) ? [["o" + (i + 1), proposalFiles.get(id)]] : []);
    const extra = "\nCandidate locations from declined proposals. Use a file only if the quoted decision applies there. "
      + "Cite only the words of the speaker. " + JSON.stringify(Object.fromEntries(locations));
    // The coordinator may append its single-fix instruction to batches
    // containing an unnumbered commit.
    const reserve = items.some(item => item.pull === undefined) ? 256 : 0;
    if (locations.length && promptText(parts).length + extra.length + reserve <= WRITER_CHAR_LIMIT) parts.evidence += extra;
  }
  return parts;
}

export function normPrompt(items: readonly Observation[], earlier: readonly EarlierNorm[], legacy = false, checkSources = false, options?: WriterOptions): string {
  return promptText(normParts(items, earlier, legacy, checkSources, options));
}

export function packObservations(items: readonly Observation[], earlier: readonly EarlierNorm[], legacy = false, checkSources = false,
  options: WriterOptions = {}): Observation[][] {
  if (!items.length) return [];
  const ordered = [...items].sort(oldest);
  const overhead = !legacy && options.choices?.size ? localChoiceAsk.length + 1 : 0;
  const limit = Math.max(30_000, WRITER_CHAR_LIMIT - normPrompt([], earlier, legacy, checkSources, options).length - overhead);
  // A batch can produce one norm per observation without overflowing the reply envelope.
  const rowLimit = legacy ? Infinity : MAX_NORMS;
  const size = (item: Observation, index: number) => JSON.stringify(observationInput(item, index, legacy, options)).length + 1;
  if (ordered.length <= rowLimit && ordered.reduce((sum, item, index) => sum + size(item, index), 0) <= limit) return [[...items]];
  const batches: Observation[][] = [];
  for (const family of families) {
    let batch: Observation[] = [], total = 0;
    for (const item of ordered.filter(item => family.includes(item.kind))) {
      if (batch.length && (batch.length >= rowLimit || total + size(item, batch.length) > limit)) {
        batches.push(batch); batch = []; total = 0;
      }
      total += size(item, batch.length);
      batch.push(item);
    }
    if (batch.length) batches.push(batch);
  }
  return batches;
}

export function docsParts(items: readonly Candidate[], completeQuotes = true, citeAll = false): PromptParts {
  const files = new Map<string, string[]>();
  for (const item of items) if (item.path) {
    const passages = files.get(item.path) ?? [];
    passages.push([...(item.document?.headings ?? []), item.text].join("\n"));
    files.set(item.path, passages);
  }
  return { fixed: docWriter(completeQuotes ? KNOWLEDGE_LIMITS.sourceQuoteWords : undefined)
    + (citeAll ? "\n\nPut the entire action, its trigger and any exception in the first sentence (at most "
      + KNOWLEDGE_LIMITS.oneLineCharacters + " characters). Separate different actions. Preserve suggestions as suggestions."
      + "\nIf the action needs another passage, include also: [{\"source\":\"file path\",\"quote\":\"exact excerpt\"}]"
      + " with up to three more excerpts, each subject to the same word limit. Cite every named command, template,"
      + " exception and reason, even in the same file. A link, a heading or an example alone cannot impose a requirement."
      + " Do not infer a prohibition from an automated workflow. Narrow or omit anything you cannot cite." : "")
    + "\n\n", evidence: [...files].map(([path, passages]) =>
    "=== FILE " + path + "\n" + passages.join("\n\n")).join("\n\n") };
}

export function docsPrompt(items: readonly Candidate[]): string {
  return promptText(docsParts(items));
}

function unique<T>(items: readonly T[]): T[] { return [...new Set(items)]; }

const reviewKinds = new Set(["review-thread", "conversation", "review-summary"]);

/**
 * A norm from one review can be kept only as a file-scoped trial: it names a
 * specific literal, symbol, or path, a maintainer wrote it, and a pinned file
 * carries it. Vague wording, an issue, or no concrete file still drops.
 * Two or more pull requests never come through here.
 */
function singlePrTrial(text: string, observations: Observation[], paths: readonly string[], scope?: Observation["scope"]): string[] | undefined {
  const pulls = unique(observations.flatMap(item => item.pull === undefined ? [] : [item.pull]));
  const newest = observations.at(-1);
  if (!newest || newest.response === "disputed" || pulls.length !== 1) return;
  if (!observations.some(item => item.pull !== undefined && reviewKinds.has(item.sourceKind))) return;
  if (!namedInRepo(text, observations.flatMap(item => [item.quote, item.norm]), paths)) return;
  const files = trialFiles(text, observations, paths);
  // A bare filename can match a root file even though the review was about
  // a package. Resolve the reference inside that package or decline the trial.
  if (scope && observations.length === 1 && newest.sourceKind === "review-thread"
    && newest.scope !== "repo" && newest.scope.length === 1 && !files.some(file => file.includes("/"))) {
    const directory = newest.scope[0]!.replace(/\/$/u, "");
    if (directory && directory !== "repo" && !/[*?{}]/u.test(directory) && !paths.includes(directory)) {
      return quotedTrialFile(text, newest, directory, paths, scope);
    }
  }
  return files.length ? files : undefined;
}

// Count complete path tokens before accepting one bare filename. A suffix of
// a different path and a choice between two files are both ambiguous.
function soleFilename(value: string): string | undefined {
  const token = /(?:^|[\s("'\x60\[])([\w@./-]+\.[a-z][\w-]*)(?=[\s)"'\x60\],;:!?]|\.(?:\s|$)|$)/giu;
  const names = unique([...value.matchAll(token)].map(match => match[1]!));
  if (names.length === 1 && !names[0]!.includes("/")) return names[0];
}

// The location of a comment need not be the requested target, e.g. a test
// requested during a code review. Use the reviewer's own words instead.
function quotedTrialFile(text: string, item: Observation, directory: string, paths: readonly string[],
  scope: Observation["scope"]): string[] | undefined {
  if (!item.source.node || !item.source.reviewers?.length) return;
  const name = soleFilename(item.quote);
  if (!name || soleFilename(claimAndWhy(text).claim) !== name) return;
  const matches = paths.filter(path => path.startsWith(directory + "/") && path.endsWith("/" + name));
  const file = matches[0];
  if (matches.length !== 1 || !file || /[*?{}]/u.test(file) || pinnedScope(file, matches) !== file
    || !scopeFor(scope, matches).length) return;
  return matches;
}

function trialFiles(text: string, observations: Observation[], paths: readonly string[]): string[] {
  const pinned = new Set(paths);
  const add = (value: string, into: Set<string>) => {
    const path = value.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
    if (!path || path.includes("*") || path.includes("..") || path === "**" || !pinned.has(path)) return;
    into.add(path);
  };
  const fromText = new Set<string>();
  for (const match of text.matchAll(/`([^`\r\n]+)`/gu)) add(match[1]!, fromText);
  for (const match of text.matchAll(/(?:^|[\s("'`])((?:[\w.@-]+\/)+[\w.@*-]+)(?=[\s)"'`,.;:]|$)/gu)) add(match[1]!, fromText);
  if (fromText.size) return [...fromText].slice(0, 8);
  const fromScope = new Set<string>();
  for (const item of observations) {
    if (!Array.isArray(item.scope)) continue;
    for (const entry of item.scope) add(entry, fromScope);
  }
  return [...fromScope].slice(0, 8);
}

function scopeFor(scope: z.infer<typeof NormScope>, paths: readonly string[]): string[] {
  const entries = scope === "repo" || scope.length === 1 && scope[0] === "repo" ? ["**"] : scope;
  return unique(unique(entries).flatMap(input => {
    const glob = pinnedScope(input, paths);
    return glob && (glob !== "**" || entries.length === 1) ? [glob] : [];
  }));
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
function claimAndWhy(text: string) {
  const original = squash(text);
  // A macro such as `anyhow!(...)` can split the claim at "!". Keep UTF-16 offsets for the original text.
  const masked = original.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/gu,
    code => code.replace(/\p{Sentence_Terminal}/gu, mark => "x".repeat(mark.length)));
  const [claim = "", ...reasons] = [...sentences.segment(masked)]
    .map(({ index, segment }) => original.slice(index, index + segment.length).trim());
  return { claim, why: reasons.join(" ") };
}

function namedInRepo(text: string, sources: readonly string[], paths: readonly string[]): boolean {
  const source = sources.join("\n").toLowerCase();
  const names = [
    ...[...text.matchAll(/\x60([^\x60\r\n]+)\x60/gu)].map(match => match[1]!),
    ...[...text.matchAll(/(?:^|[\s(])((?:[\w.-]+\/)+[\w.*-]+|[\w-]+\.[a-z\d]{1,8})(?=[\s),.;:]|$)/giu)].map(match => match[1]!),
    ...[...text.matchAll(/\b(?:[a-z]+[A-Z][\w]*|[A-Z]{2,}[\w]*|[A-Za-z][\w]*[-_][\w-]+|\d+\.\d+(?:\.\d+)?|(?:main|master|next|stable|develop|trunk)\s+branch)\b/gu)].map(match => match[0]),
  ];
  return names.some(name => {
    const value = name.trim().toLowerCase();
    if (value.length < 2 || /^(?:pr|ci|api|cli|http|https|url|json|readme|tests?|docs?|branch|code|repo|test command)$/iu.test(value)) return false;
    return source.includes(value) || paths.some(path => path === name || path.startsWith(name.replace(/\/$/u, "") + "/"));
  });
}

// An identifier can lose its Markdown delimiters during synthesis. Require a
// complete, case-sensitive code name in the instruction and the original quote.
// Neither a generated paraphrase nor an example in the rationale is evidence.
function citesCodeName(text: string, observations: readonly Observation[]): boolean {
  const { claim } = claimAndWhy(text);
  const words = new Set(claim.match(/@?[\p{L}\p{N}_$]+/gu));
  return observations.some(item => {
    for (const match of item.quote.matchAll(/\x60(@?[A-Z][a-z]\w*)(?:\(\))?\x60/gu)) {
      const name = match[1]!;
      if ((name.startsWith("@") || /[a-z][A-Z]/u.test(name)) && words.has(name)) return true;
    }
    return false;
  });
}

function quotesRecentPolicy(item: Observation, claim: string): boolean {
  return item.kind === "process" && item.source.id.startsWith("recent:")
    && item.pull !== undefined && squash(item.quote) === claim;
}

function corroboratedRecentProcess(text: string, observations: readonly Observation[]): boolean {
  const { claim, why } = claimAndWhy(text);
  if (!processConfirmed({ claim, why })) return false;
  // A process can be specific to this team without naming a file or tool.
  // Two independent verbatim statements anchor it to this repo.
  return new Set(observations.filter(item => quotesRecentPolicy(item, claim)).map(item => item.pull)).size >= 2;
}

/** A valid writer check wins. An invalid one is dropped. A missing one is read from the text. */
function assignPracticeCheck(draft: Draft, rawCheck: unknown): void {
  const entry = draft.entry;
  // The process route gains its hand-in marker later. Other routes are scored when hand-in would show them anyway.
  const scored = entry.route === "process-rule" || handInProcessRule({
    learned: true, kind: entry.kind, oneLine: entry.claim, when: entry.when,
  });
  if (!scored) return;
  if (rawCheck !== undefined) {
    const emitted = parsePracticeCheck(rawCheck);
    if (emitted) draft.entry.check = emitted;
    return;
  }
  const derived = derivePracticeCheck(entry.claim);
  if (derived) draft.entry.check = derived;
}

function observedCandidate(observation: Observation, candidates: ReadonlyMap<string, Candidate>): Candidate {
  const { source, sourceKind, at, pull, quote } = observation;
  const current = candidates.get(source.id);
  const nodeIds = source.node ? [source.node] : current?.nodeIds ?? [];
  const hash = source.node ? source.hash : current?.hash ?? source.hash;
  const documentPath = sourceKind === "adr" ? source.link.split("#", 1)[0] : undefined;
  const gets = newCandidate({
    ...current, path: current?.path ?? documentPath, id: observation.id, kind: sourceKind, text: quote, at, pull, hash, link: source.link,
    nodeIds, commentHashes: source.node ? { [source.node]: source.hash } : current?.commentHashes,
    reviewers: source.reviewers ?? current?.reviewers ?? [],
  }, { actedOn: current?.weights.actedOn ?? false });
  return { ...gets, document: current?.document, lines: undefined, context: undefined };
}

function subject(candidate: Candidate | undefined): string | undefined {
  if (!candidate) return;
  if (candidate.kind === "cause-commit") return candidate.text.split("\n", 1)[0];
  if (candidate.kind === "revert") return candidate.commitSubject ?? candidate.recentMessage?.split("\n", 1)[0];
  if (candidate.pull !== undefined && candidate.kind !== "issue" && candidate.kind !== "doc" && candidate.kind !== "adr") return candidate.title;
}

function toDraft(text: string, kind: z.infer<typeof NormKind>, scope: string[], members: Candidate[],
  quotes: Array<{ id: string; quote: string }>, observations: Observation[], source: DraftSupport["source"],
  patternable: boolean, guardEchoes: boolean, earlier?: string, refused = false, concreteActions = false): Draft | undefined {
  const { claim, why: original } = claimAndWhy(text);
  const why = guardEchoes ? distinctReason(claim, original) : original;
  const decision = observations.length && observations.every(item => item.form === "decision");
  const ruledOut = observations.some(item => item.sourceKind === "closed-pr" || item.sourceKind === "issue")
    && decision && /\b(?:avoid|do not|don't|never|rather than|instead of)\b/iu.test(claim);
  const process = processConfirmed({ claim, why });
  const route = process ? "process-rule" : ruledOut ? "ruled-out" : kind === "pitfall" ? "pitfall" : decision ? "decision" : "code-rule";
  const entryKind = route === "pitfall" ? "pitfall" : route === "decision" || route === "ruled-out" ? "decision" : "rule";
  if (!scope.length || !statesAction(claim, entryKind, concreteActions) || readsAsComment(claim) || stripHidden(text) !== text || hasSecret(text)) return;
  if (quotes.every(item => polarityMismatch(claim, item.quote))) return;
  const key = claimHash(claim).slice(7);
  const entry: WriterEntry = { cluster: key, route, kind: entryKind, claim, why,
    clauses: [{ text: claim, quotes }, ...(why ? [{ text: why, quotes }] : [])], scope, when: [], aliases: [] };
  const support = { ...draftSupport(members, observations, source, key), earlier, refused };
  return { entry, support, patternable };
}

// Observations are insert-only so a second harvest cannot restore a forgotten
// lesson. Refresh only the grant, and only for the same reviewed comment.
function verifiedAuthor(item: Observation, current?: Candidate): boolean {
  if (!current) return item.writeVerified === true;
  const node = item.source.node;
  return !!node && current.kind === item.sourceKind && current.nodeIds.includes(node)
    && !!current.lines?.some(line => line.id === node && line.hash === item.source.hash
      && line.writeVerified && findQuote(line.text, item.quote, true));
}

function changedReview(item: Observation, candidate: Candidate | undefined, scopes: readonly string[]): boolean {
  if (!candidate || candidate.kind !== "review-thread" || candidate.prState !== "merged" || candidate.pull !== item.pull
    || !item.source.node || !candidate.nodeIds.includes(item.source.node) || !candidate.code?.anchor
    || !candidate.path || candidate.code.before?.path !== candidate.path || candidate.code.after?.path !== candidate.path) return false;
  const line = candidate.lines?.find(line => line.id === item.source.node);
  return line?.role === "maintainer" && !!line.reviewer && !!item.source.reviewers?.includes(line.reviewer)
    && line.hash === item.source.hash && unclippedQuote(item.quote, line.text)
    && evidencePairs([{ candidate }], scopes).length === 1;
}

// A closed proposal may duplicate a review instruction. Only an exact, independently
// scoped quote is removable here. A different statement might qualify or contradict it.
// Reparse from the retained reviews so PR counts, citations, and the single-PR checks
// never inherit anything from the closed proposal.
function independentReviewDraft(row: z.infer<typeof choiceNorm>, observations: Observation[], scopes: string[],
  candidates: ReadonlyMap<string, Candidate>, paths: readonly string[], resolveQuotedFiles: boolean, concreteActions: boolean): Draft | undefined {
  if (row.kind === "process" || row.patternable || row.extends !== undefined || row.refusal !== undefined || row.localQuote
    || row.follow || row.alternatives || row.lint || row.check !== undefined || claimAndWhy(row.text).why || scopes.includes("**")) return;
  const reviews: Observation[] = [];
  const anchored = new Set<string>();
  for (const item of observations) {
    const closed = item.sourceKind === "closed-pr";
    if ((!closed && !reviewKinds.has(item.sourceKind)) || item.response === "disputed"
      || item.quote !== row.text || polarityMismatch(row.text, item.norm)) return;
    const current = candidates.get(item.source.id);
    if (!item.pull || current?.kind !== item.sourceKind || current.pull !== item.pull
      || current.prState !== (closed ? "closed" : "merged")) return;
    const line = current.lines?.find(line => line.id === item.source.node && line.hash === item.source.hash);
    if (current.lines ? !line || !unclippedQuote(item.quote, line.text)
      : current.hash !== item.source.hash || current.text !== item.quote) return;
    if (closed) continue;
    reviews.push(item);
    for (const scope of scopeFor(item.scope, paths)) anchored.add(scope);
  }
  if (!reviews.length || scopes.some(scope => !anchored.has(scope))) return;
  const norm = { text: row.text, kind: row.kind, patternable: false, scope: row.scope, support: reviews.map(item => item.id) };
  const { drafts } = parseNorms(JSON.stringify({ norms: [norm] }), reviews, [], candidates, paths, false, true, resolveQuotedFiles, concreteActions);
  const draft = drafts[0];
  if (draft && draft.entry.scope.every(scope => anchored.has(scope))) return draft;
}

export function parseNorms(text: string, items: readonly Observation[], earlier: readonly EarlierNorm[],
  candidates: ReadonlyMap<string, Candidate>, paths: readonly string[], legacy = false, guardEchoes = !legacy,
  resolveQuotedFiles = guardEchoes, concreteActions = false, choices?: LocalChoices, independentSupport = false) {
  const parsed = normReply.safeParse(replyJson(text));
  const drafts: Draft[] = [], drops: Record<string, number> = {};
  const drop = (reason: string) => { drops[reason] = (drops[reason] ?? 0) + 1; };
  if (!parsed.success || legacy && !parsed.data.policies) { drop("envelope"); return { drafts, drops }; }
  const known = new Map(items.map(item => [item.id, item])), prior = new Map(earlier.map(item => [item.id, item]));
  if (!legacy) [...items].sort(oldest).forEach((item, index) => known.set("o" + (index + 1), item));
  for (const item of parsed.data.policies ?? []) if (item.support.some(id => !known.has(id))
    || new Set(item.support.map(id => known.get(id)?.pull).filter(Boolean)).size !== item.prs) drop("policy-support");
  for (const value of parsed.data.norms) {
    const data = (independentSupport ? fidelityNorm : choiceNorm).safeParse(value);
    if (!data.success) { drop("format"); continue; }
    const { support, kind, scope, text, patternable, extends: extend, refusal, localQuote } = data.data;
    if (localQuote && !choices) { drop("format"); continue; }
    const evidence = unique(support.map(id => known.get(id)));
    if (evidence.some(item => !item) || extend && (!prior.has(extend) || prior.get(extend)?.refused)
      || refusal && !prior.get(refusal)?.refused) { drop("unknown-support"); continue; }
    const observations = (evidence as Observation[]).sort(oldest);
    const pulls = unique(observations.flatMap(item => item.pull === undefined ? [] : [item.pull]));
    const newest = observations.at(-1)!;
    const solo = newest.stated_as_rule && newest.response !== "disputed" && newest.pull !== undefined;
    const local = !extend && !pulls.length && kind === "pitfall" && patternable
      && observations.some(item => localFix(candidates.get(item.source.id)));
    const thin = (!extend && pulls.length < 2 && !solo && !local) || newest.response === "disputed";
    let scopes: string[];
    let citation: string | undefined;
    const choice = localQuote && choices?.get(newest.id);
    if (localQuote) {
      // A merged implementation choice is personal, advisory and confined to
      // the current files. It cannot extend or revive an earlier decision.
      if (!choice || !thin || support.length !== 1 || scope === "repo" || patternable || extend || refusal
        || kind === "process" || data.data.follow || data.data.alternatives || data.data.check !== undefined || data.data.lint) {
        drop("local-choice"); continue;
      }
      citation = localCitation(choice, claimAndWhy(text).claim, localQuote, scope);
      if (!citation) { drop("local-citation"); continue; }
      scopes = scope;
    } else if (thin) {
      // One specific review becomes a file-scoped trial. Anything thinner is still dropped.
      const files = singlePrTrial(text, observations, paths, resolveQuotedFiles ? scope : undefined);
      if (!files) { drop("support"); continue; }
      scopes = files;
    } else scopes = scopeFor(scope, paths);
    const unnamed = !namedInRepo(text, observations.flatMap(item => [item.quote, item.norm]), paths) && !narrowsRepo(scopes, paths)
      && !corroboratedRecentProcess(text, observations)
      && !(concreteActions && citesCodeName(text, observations));
    // A reviewer may state a convention in plain language. Only a changed,
    // attributable review with both code regions can attempt to prove it.
    // A failed pattern cannot fall back to prose or a bundled repair.
    if (unnamed && !(independentSupport && solo && patternable && observations.length === 1 && newest.form === "stated"
      && newest.sourceKind === "review-thread" && newest.response === "changed" && newest.source.reviewers?.length
      && !extend && !refusal && !data.data.lint && !data.data.alternatives && !data.data.follow && data.data.check === undefined
      && kind !== "process" && changedReview(newest, candidates.get(newest.source.id), scopes))) { drop("unnamed"); continue; }
    const supporting = local ? observations.filter(item => localFix(candidates.get(item.source.id))) : observations;
    const members = supporting.map(item => observedCandidate(item, candidates));
    const source = observations.some(item => item.pull !== undefined) ? "review" : "history";
    const draft = toDraft(text, kind, scopes, members,
      supporting.map(item => ({ id: item.id, quote: citation ?? item.quote })), supporting, source, patternable, guardEchoes, extend, !!refusal, concreteActions);
    if (draft) {
      if (choice) {
        if (draft.entry.route === "process-rule" || handInProcessRule({ learned: true, kind: draft.entry.kind,
          oneLine: draft.entry.claim, when: draft.entry.when })) { drop("local-choice"); continue; }
        draft.localContext = choice.text;
      }
      // Closure status and the writer's paraphrase cannot establish a rejection.
      // Require the cited author's contrast and a file in the pinned checkout.
      if (guardEchoes) {
        const closed = supporting.filter(item => item.sourceKind === "issue" || item.sourceKind === "closed-pr");
        // Recent submission policies use the decision form too. They need the
        // exact policy on two PRs, not a rejected option and a code file.
        const policy = draft.entry.route === "process-rule" && corroboratedRecentProcess(text, supporting);
        const decisions = closed.filter(item => item.sourceKind === "issue" || item.form === "decision"
          && !(policy && quotesRecentPolicy(item, draft.entry.claim)));
        if (closed.some(item => !verifiedAuthor(item, candidates.get(item.source.id))) || decisions.length && (!scopes.every(scope => paths.includes(scope))
          || decisions.some(item => !contrastive(item.quote)))) {
          const retry = independentSupport && !legacy && closed.length === 1 && draft.entry.route !== "ruled-out"
            && draft.entry.route !== "process-rule"
            ? independentReviewDraft(data.data, supporting, scopes, candidates, paths, resolveQuotedFiles, concreteActions) : undefined;
          if (retry) drafts.push(retry);
          else drop("decision-evidence");
          continue;
        }
      }
      if (guardEchoes && !extend && repeatsSubject(draft.entry.claim, supporting.map(item => subject(candidates.get(item.source.id))))) {
        drop("subject-echo");
        continue;
      }
      if (local || unnamed) draft.requiresPattern = true;
      draft.entry.lint = data.data.lint;
      draft.entry.alternatives = data.data.alternatives;
      const follow = followPaths(data.data.follow);
      if (follow.length) draft.entry.follow = follow;
      // An invalid check is dropped. The rule is kept. A missing check is read from the text, not guessed past it.
      assignPracticeCheck(draft, data.data.check);
      drafts.push(draft);
    } else drop("invalid-claim-or-scope");
  }
  return { drafts, drops };
}

// A checklist's parent heading qualifies its bullets even when the extracted
// quote is just one line. Keep the quote verbatim and qualify the instruction
// before computing its identity, proof and gate request.
function conditionalChecklist(candidate: Candidate, quote: string): boolean {
  return !!candidate.document?.headings.some(heading => /\bif applicable[.:)]*$/iu.test(heading.trim()))
    && candidate.text.split(/\r?\n/u).some(line => /^\s*[-*+]\s+\[ \]\s/u.test(line) && squash(line).includes(squash(quote)));
}

export function parseDocs(text: string, candidates: readonly Candidate[], paths: readonly string[], guardEchoes = true, checkHeadings = true, citeAll = false) {
  const parsed = docReply.safeParse(replyJson(text));
  const drafts: Draft[] = [], drops: Record<string, number> = {};
  const drop = (reason: string) => { drops[reason] = (drops[reason] ?? 0) + 1; };
  if (!parsed.success) drop("envelope");
  for (const value of parsed.data?.rules ?? []) {
    const data = (citeAll ? citedDoc : doc).safeParse(value);
    if (!data.success) { drop("format"); continue; }
    const { text, kind, scope, also = [] } = data.data as z.infer<typeof citedDoc>;
    const members = new Map<string, Candidate>(), quotes: { id: string; quote: string }[] = [];
    let conditional = false, invalid = "";
    for (const passage of [data.data, ...also]) {
      const candidate = candidates.find(item => item.path === passage.source && findQuote(item.text, passage.quote, false));
      if (!candidate) { invalid = "quote-not-found"; break; }
      const quote = findQuote(candidate.text, passage.quote, false)!;
      if (hasSecret(quote)) { invalid = "secret"; break; }
      if (citeAll && (candidate.kind !== "doc" || candidate.document?.consumerUsage || !safePath(candidate.path)
        || safeRaw(quote) !== quote || squash(quote).split(" ").length > KNOWLEDGE_LIMITS.sourceQuoteWords)) {
        invalid = "invalid-passage"; break;
      }
      if (quotes.some(q => q.id === candidate.id && squash(q.quote) === squash(quote))) continue;
      conditional ||= checkHeadings && conditionalChecklist(candidate, quote);
      quotes.push({ id: candidate.id, quote });
      members.set(candidate.id, candidate);
    }
    if (invalid) { drop(invalid); continue; }
    if (citeAll && claimAndWhy(text).claim.length > KNOWLEDGE_LIMITS.oneLineCharacters) {
      drop("claim-too-long"); continue;
    }
    const make = (instruction: string) => toDraft(instruction, kind, scopeFor(scope, paths), [...members.values()],
      quotes, [], "docs", false, guardEchoes);
    let draft = make(text);
    if (draft && conditional && !/\b(?:if|when|where|as) applicable\b/iu.test(draft.entry.claim)) {
      const qualified = "If applicable, " + text.replace(/^[A-Z](?=[a-z])/u, first => first.toLowerCase());
      if (claimAndWhy(qualified).claim.length > KNOWLEDGE_LIMITS.oneLineCharacters) {
        drop("qualified-claim-too-long");
        continue;
      }
      draft = make(qualified);
    }
    if (draft) {
      if (conditional) draft.conditionalChecklist = true;
      else assignPracticeCheck(draft, data.data.check);
      drafts.push(draft);
    } else drop("invalid-claim-or-scope");
  }
  for (const { candidate, path, text, quote } of submissionPolicyReferences(candidates, new Set(paths))) {
    if (drafts.some(({ entry }) => entry.route === "process-rule" && entry.scope[0] === "**"
      && entry.claim.includes("`" + path + "`") && /\b(?:read|follow)\b/iu.test(entry.claim)
      && entry.clauses[0]?.quotes.some(citation => citation.id === candidate.id && citation.quote === quote))) continue;
    if (hasSecret(quote) || !doc.safeParse({ source: candidate.path, text, quote, kind: "process", scope: "repo" }).success) continue;
    const draft = toDraft(text, "process", ["**"], [candidate], [{ id: candidate.id, quote }], [], "docs", false, guardEchoes);
    if (draft) { assignPracticeCheck(draft, undefined); drafts.push(draft); }
  }
  return { drafts, drops };
}
