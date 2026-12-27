/**
 * Whether the team's newest merged pull requests still follow a learned process rule.
 * Scoring is a comparison against those pull requests. It never calls a model.
 *
 * A rule is followed only when at least five of the newest 100 merges apply, and
 * at least 70% of the newest 10 applicable ones follow it (every applicable one,
 * when there are fewer than 10). The integer test is follows*10 >= newest*7, so
 * 7 of 10 passes and 6 of 10 does not. A pull request that cannot be judged is
 * left out of that count. It is never treated as a pass.
 */
import { z } from "zod";
import { globToRegExp } from "../file-index/glob.js";
import { isProductionPath } from "./production-path.js";

export const PRACTICE_SAMPLE = 100;
export const PRACTICE_NEWEST = 10;
export const PRACTICE_MIN = 5;
export const PRACTICE_FORMS = ["base-branch", "head-branch", "pr-title", "pr-body-section", "commit-message", "co-change"] as const;
export const PRACTICE_VERDICTS = ["followed", "not-followed", "too-few", "unchecked"] as const;

const PATTERN_MAX = 200;
/** The clock on a practice record and on a learn job's stored window. */
export const PRACTICE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const isoTime = PRACTICE_TIME;

/** A pattern is refused when it cannot be compiled or nests unbounded repetition. */
export function safePattern(pattern: string): RegExp | undefined {
  if (pattern.length < 1 || pattern.length > PATTERN_MAX || pattern.includes("\0")) return undefined;
  if (/\((?:[^)]*[+*{][^)]*)\)(?:[+*]|\{\d*,?\d*\})/u.test(pattern)) return undefined;
  try { return new RegExp(pattern, "u"); }
  catch { return undefined; }
}

const pattern = z.string().refine((value): value is string => safePattern(value) !== undefined, "unsafe pattern");
const branchName = z.string().min(1).max(200).regex(/^[A-Za-z0-9._/-]+$/u);
const branchSpec = z.object({
  anyOf: z.array(branchName).min(1).max(8).optional(),
  noneOf: z.array(branchName).min(1).max(8).optional(),
  pattern: pattern.optional(),
}).strict().refine(spec => spec.anyOf !== undefined || spec.noneOf !== undefined || spec.pattern !== undefined);
const glob = z.string().min(1).max(200).refine(value => {
  if (value.includes("\\") || value.includes("\0") || value.startsWith("/") || /^[A-Za-z]:/u.test(value)) return false;
  if (value.split("/").includes("..") || value.split("/").includes(".")) return false;
  try { globToRegExp(value); return true; }
  catch { return false; }
});
const appliesWhen = z.object({
  paths: z.array(glob).min(1).max(8).optional(),
  title: pattern.optional(),
  base: branchSpec.optional(),
}).strict().refine(when => when.paths !== undefined || when.title !== undefined || when.base !== undefined);

export const PracticeCheckSchema = z.union([
  z.object({ form: z.literal("base-branch"), base: branchSpec, appliesWhen: appliesWhen.optional() }).strict(),
  z.object({
    form: z.literal("head-branch"), prefixes: z.array(branchName).min(1).max(8).optional(),
    pattern: pattern.optional(), appliesWhen: appliesWhen.optional(),
  }).strict(),
  z.object({ form: z.literal("pr-title"), pattern, appliesWhen: appliesWhen.optional() }).strict(),
  z.object({
    form: z.literal("pr-body-section"), heading: z.string().trim().min(1).max(120).regex(/^[^\n\r#]+$/u),
    filled: z.boolean().optional(), appliesWhen: appliesWhen.optional(),
  }).strict(),
  z.object({
    form: z.literal("commit-message"), pattern: pattern.optional(),
    types: z.array(z.string().regex(/^[a-z][a-z0-9]{0,19}$/u)).min(1).max(16).optional(),
    appliesWhen: appliesWhen.optional(),
  }).strict(),
  z.object({
    form: z.literal("co-change"), when: glob, also: z.array(glob).min(1).max(4), appliesWhen: appliesWhen.optional(),
    productionOnly: z.literal(true).optional(), addedOnly: z.literal(true).optional(), without: glob.optional(),
  }).strict(),
]).superRefine((check, ctx) => {
  if (check.form === "head-branch" && check.prefixes === undefined && check.pattern === undefined) {
    ctx.addIssue({ code: "custom", message: "A head branch check needs a prefix or a pattern." });
  }
  if (check.form === "commit-message" && check.pattern === undefined && check.types === undefined) {
    ctx.addIssue({ code: "custom", message: "A commit message check needs a pattern or a type list." });
  }
});
export type PracticeCheck = z.infer<typeof PracticeCheckSchema>;
export type PracticeVerdict = typeof PRACTICE_VERDICTS[number];

const flip = z.object({
  from: z.enum(PRACTICE_VERDICTS), to: z.enum(PRACTICE_VERDICTS), at: z.string().regex(isoTime),
}).strict();
const pullNumbers = z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).max(PRACTICE_SAMPLE);

export const PracticeRecordSchema = z.object({
  verdict: z.enum(PRACTICE_VERDICTS),
  form: z.enum(PRACTICE_FORMS).optional(),
  check: PracticeCheckSchema.optional(),
  n: z.number().int().min(0).max(PRACTICE_SAMPLE).optional(),
  follows: z.number().int().min(0).max(PRACTICE_NEWEST).optional(),
  newest: z.number().int().min(0).max(PRACTICE_NEWEST).optional(),
  prs: pullNumbers.optional(),
  until: z.string().regex(isoTime).optional(),
  changed: flip.optional(),
}).strict().superRefine((record, ctx) => {
  if (record.verdict === "unchecked") {
    if (record.n !== undefined || record.follows !== undefined || record.newest !== undefined || record.prs || record.until) {
      ctx.addIssue({ code: "custom", message: "An unchecked rule has no merge count." });
    }
    return;
  }
  if (!record.form || !record.check || record.n === undefined || record.follows === undefined || record.newest === undefined || !record.prs || !record.until) {
    ctx.addIssue({ code: "custom", message: "A scored rule keeps the check, the counts, and the pull requests." });
    return;
  }
  if (record.form !== record.check.form) ctx.addIssue({ code: "custom", message: "The stored check does not match its form." });
  if (record.follows > record.newest) ctx.addIssue({ code: "custom", message: "More passes than pull requests in the newest slice." });
  if (record.prs.length !== record.newest) ctx.addIssue({ code: "custom", message: "The sampled pull requests must be the newest slice." });
  if (record.verdict === "too-few") {
    if (record.n >= PRACTICE_MIN || record.newest !== record.n) ctx.addIssue({ code: "custom", message: "Too few only when fewer than 5 pull requests apply." });
    return;
  }
  if (record.n < PRACTICE_MIN || record.newest !== Math.min(PRACTICE_NEWEST, record.n) || record.newest < PRACTICE_MIN) {
    ctx.addIssue({ code: "custom", message: "A followed share needs at least 5 applicable pull requests." });
  }
  const passed = record.follows * 10 >= record.newest * 7;
  if (record.verdict === "followed" && !passed) ctx.addIssue({ code: "custom", message: "Followed requires 70% of the newest slice." });
  if (record.verdict === "not-followed" && passed) ctx.addIssue({ code: "custom", message: "Not-followed requires less than 70% of the newest slice." });
});
export type PracticeRecord = z.infer<typeof PracticeRecordSchema>;

/** An invalid check is dropped. The rule stays, without a guessed form. */
export function parsePracticeCheck(value: unknown): PracticeCheck | undefined {
  const parsed = PracticeCheckSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** A process rule waiting for a sample. No check means the pull request cannot show the rule. */
export function uncheckedPractice(check?: PracticeCheck): PracticeRecord {
  return check ? { verdict: "unchecked", form: check.form, check } : { verdict: "unchecked" };
}

/**
 * The same decision as hand-in (`processRule` in native/delivery/handin.go).
 * A learned rule, decision, or procedure is shown there when its line names a
 * contribution step, unless a code pattern already delivers it at the edit.
 * A hand-in marker wins over that pattern, as it does in Go. The fallback
 * must match the hook, or a rule shown at hand-in could be saved with no
 * practice field and never scored.
 */
const HAND_IN_ARTIFACT = /\b(?:changelogs?|towncrier|news (?:entry|fragment)s?|release[- ]notes|commit[- ]messages?|conventional commits?|semantic versioning|(?:version|release) bumps?|bump (?:the )?version|(?:CI|status) checks?|contributor licen[cs]e agreement|DCO|sign[- ]off)\b/iu;
const HAND_IN_SUBMISSION = /\b(?:pull[- ]requests?|pull_request_template|PR[- ](?:titles?|descriptions?|text|bod(?:y|ies)|templates?)|(?:open|submit|target|send|file|merge|for|in|on|of|with|against|the|your|each|every) (?:[\w-]+ ){0,2}PRs?|PRs? (?:to|from|against|in|must|should))\b/iu;
const HAND_IN_BRANCH = /\b(?:target|base|head|release|default|stable|main|master|next|develop|trunk|contribution|feature|work|maintenance|maintained|upstream|[\w-]+\/[\w.-]*|v\d[\w.-]*)\x60? branch(?:es)?\b|\bbranch (?:names?|naming|from)\b/iu;
const HAND_IN_STEP = /\b(?:(?:cut(?:ting)?|tag(?:ging)?|publish(?:ing)?|prepar(?:e|ing)) (?:an? |the |each |every )?release|git (?:commit|push|tag|rebase|merge)|(?:squash|rebase|sign) (?:your |the |all )?commits?|before (?:committing|pushing|merging|(?:you )?(?:commit|push|merge))|(?:never|do not|don't) commit (?:the |any )?(?:generated|built|local|temporary|lockfiles?|\.env|secrets?|credentials?))\b/iu;
const HAND_IN_CODE_ACTION = /^(?:(?:never|always|only|do not|don't) )?(?:parse|serialize|deserialize|encode|decode|render|cache|store|search|query|list|look up|before (?:coding|contributing|implementing|starting))\b/iu;
const HAND_IN_CODE_PATTERN = new Set(["anti", "required", "rejected", "creates"]);

export function handInProcessRule(entry: {
  learned: boolean;
  kind: string;
  oneLine: string;
  when?: ReadonlyArray<{ type: string }> | undefined;
}): boolean {
  if (!entry.learned) return false;
  const when = entry.when ?? [];
  if (when.some(trigger => trigger.type === "hand-in")) return true;
  if (entry.kind !== "rule" && entry.kind !== "decision" && entry.kind !== "procedure") return false;
  if (when.some(trigger => HAND_IN_CODE_PATTERN.has(trigger.type))) return false;
  const line = entry.oneLine;
  return !HAND_IN_CODE_ACTION.test(line) && (HAND_IN_ARTIFACT.test(line) || HAND_IN_SUBMISSION.test(line)
    || HAND_IN_BRANCH.test(line) || HAND_IN_STEP.test(line));
}

export interface MergedPull {
  number: number;
  mergedAt: string;
  title: string;
  body: string;
  base: string;
  head: string;
  files: string[];
  filesTruncated: boolean;
  /** Omitted when the forge did not identify which paths were added. */
  addedFiles?: string[];
  commits: string[];
  commitsTruncated: boolean;
  /** Kept in the sample. Scoring does not drop a bot. */
  bot: boolean;
  /** The body was cut before we could see a heading that might sit later. */
  bodyTruncated?: boolean;
}

export type PracticeFlag = true | false | "unknown" | null;

const compiled = new WeakMap<PracticeCheck, Map<string, RegExp>>();
function regex(check: PracticeCheck, pattern: string): RegExp | undefined {
  let cache = compiled.get(check);
  if (!cache) { cache = new Map(); compiled.set(check, cache); }
  const known = cache.get(pattern);
  if (known) return known;
  const value = safePattern(pattern);
  if (value) cache.set(pattern, value);
  return value;
}

function matchesGlob(glob: string, path: string): boolean {
  return globToRegExp(glob).test(path);
}

function branchMatches(name: string, spec: z.infer<typeof branchSpec>, check: PracticeCheck): boolean | "unknown" {
  if (!name) return "unknown";
  if (spec.anyOf && !spec.anyOf.includes(name)) return false;
  if (spec.noneOf && spec.noneOf.includes(name)) return false;
  if (spec.pattern) {
    const compiled = regex(check, spec.pattern);
    if (!compiled) return "unknown";
    if (!compiled.test(name.slice(0, 300))) return false;
  }
  return true;
}

function pathsMatch(globs: readonly string[], pull: MergedPull): boolean | "unknown" {
  if (globs.some(glob => pull.files.some(file => matchesGlob(glob, file)))) return true;
  return pull.filesTruncated ? "unknown" : false;
}

function changesProductionCode(path: string, title: string): boolean {
  if (!isProductionPath(path)) return false;
  // Release preparation often rewrites version constants across packages.
  // Other source files in the same pull request still count.
  return !(/(?:^|\/)(?:__)?version(?:__)?\.[^/]+$/iu.test(path)
    && /^(?:\[[^\]\n]+\]\s*)?(?:prepare (?:a )?(?:patch )?release\b|(?:update|bump) (?:the )?version\b)/iu.test(title));
}

/** null: this pull request is not a case of the rule. unknown: the fields we needed were cut off. */
export function practiceApplies(check: PracticeCheck, pull: MergedPull): PracticeFlag {
  const when = check.appliesWhen;
  if (when?.title) {
    const compiled = regex(check, when.title);
    if (!compiled) return "unknown";
    if (!compiled.test(pull.title.slice(0, 512))) return null;
  }
  if (when?.base) {
    const base = branchMatches(pull.base, when.base, check);
    if (base === false) return null;
    if (base === "unknown") return "unknown";
  }
  if (when?.paths) {
    const paths = pathsMatch(when.paths, pull);
    if (paths === false) return null;
    if (paths === "unknown") return "unknown";
  }
  if (check.form === "co-change") {
    const whenPath = globToRegExp(check.when);
    const triggered = pull.files.some(path => whenPath.test(path) && (!check.productionOnly || changesProductionCode(path, pull.title)));
    if (!triggered) return pull.filesTruncated ? "unknown" : null;
  }
  return true;
}

function headingLine(line: string): { level: number; title: string } | undefined {
  const trimmed = line.trim();
  const marks = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(trimmed);
  if (marks) return { level: marks[1]!.length, title: marks[2]!.trim() };
  const bold = /^\*\*(.+?)\*\*\s*$/u.exec(trimmed);
  if (bold) return { level: 2, title: bold[1]!.trim() };
  return undefined;
}

function sectionFollows(body: string, heading: string, filled: boolean, truncated: boolean): boolean | "unknown" {
  const want = heading.trim().toLowerCase();
  const lines = body.split(/\r?\n/u);
  const at = lines.findIndex(line => headingLine(line)?.title.toLowerCase() === want);
  if (at < 0) return truncated ? "unknown" : false;
  if (!filled) return true;
  const level = headingLine(lines[at]!)!.level;
  const rest = lines.slice(at + 1);
  const next = rest.findIndex(line => {
    const found = headingLine(line);
    return found !== undefined && found.level <= level;
  });
  const section = (next < 0 ? rest : rest.slice(0, next)).join("\n").replace(/<!--[\s\S]*?-->/gu, "").trim();
  if (section) return true;
  return truncated && next < 0 ? "unknown" : false;
}

function mergeSubject(subject: string): boolean {
  return /^Merge(?:\s|$)/u.test(subject) || /^Merged\s/u.test(subject);
}

function subjectFollows(subject: string, check: Extract<PracticeCheck, { form: "commit-message" }>): boolean | "unknown" {
  if (check.pattern) {
    const compiled = regex(check, check.pattern);
    if (!compiled) return "unknown";
    if (!compiled.test(subject.slice(0, 512))) return false;
  }
  if (check.types) {
    const type = /^([a-z][a-z0-9]*)(?:\([^)\n]+\))?!?:\s+\S/u.exec(subject)?.[1];
    if (!type || !check.types.includes(type)) return false;
  }
  return true;
}

/** true follows, false does not, unknown was cut off, null is a pull request the rule does not cover. */
export function practiceFollows(check: PracticeCheck, pull: MergedPull): PracticeFlag {
  const applies = practiceApplies(check, pull);
  if (applies !== true) return applies;
  switch (check.form) {
    case "base-branch":
      return branchMatches(pull.base, check.base, check);
    case "head-branch": {
      const byPrefix = check.prefixes?.some(prefix => pull.head.startsWith(prefix)) ?? false;
      const compiled = check.pattern ? regex(check, check.pattern) : undefined;
      if (check.pattern && !compiled) return "unknown";
      const byPattern = compiled ? compiled.test(pull.head.slice(0, 300)) : false;
      if (!pull.head) return "unknown";
      return byPrefix || byPattern;
    }
    case "pr-title": {
      const compiled = regex(check, check.pattern);
      return compiled ? compiled.test(pull.title.slice(0, 512)) : "unknown";
    }
    case "pr-body-section":
      return sectionFollows(pull.body, check.heading, check.filled === true, pull.bodyTruncated === true);
    case "commit-message": {
      const subjects = pull.commits.filter(subject => !mergeSubject(subject));
      if (!subjects.length) return pull.commitsTruncated ? "unknown" : false;
      let saw = false;
      for (const subject of subjects) {
        const followed = subjectFollows(subject, check);
        if (followed === "unknown") return "unknown";
        if (!followed) return false;
        saw = true;
      }
      // A matching page is not a pass when a later commit was not fetched.
      return saw && pull.commitsTruncated ? "unknown" : saw;
    }
    case "co-change": {
      const without = check.without;
      if (without && pull.files.some(file => matchesGlob(without, file))) return false;
      const files = check.addedOnly ? pull.addedFiles : pull.files;
      if (!files) return "unknown";
      const present = check.also.every(glob => files.some(file => matchesGlob(glob, file)));
      if (!present) return pull.filesTruncated ? "unknown" : false;
      return without && pull.filesTruncated ? "unknown" : true;
    }
    default:
      return "unknown";
  }
}

/** Newest merges strictly before `until`, at most 100. Bots are kept. */
export function practiceWindow(pulls: readonly MergedPull[], until: string): MergedPull[] {
  const end = Date.parse(until);
  if (!Number.isFinite(end)) return [];
  const byNumber = new Map<number, MergedPull>();
  for (const pull of pulls) {
    const at = Date.parse(pull.mergedAt);
    if (!Number.isFinite(at) || at >= end || !Number.isInteger(pull.number) || pull.number < 1) continue;
    const known = byNumber.get(pull.number);
    if (!known || Date.parse(known.mergedAt) < at) byNumber.set(pull.number, pull);
  }
  return [...byNumber.values()].sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt) || b.number - a.number)
    .slice(0, PRACTICE_SAMPLE);
}

export function shareFollows(follows: number, newest: number): boolean {
  return follows * 10 >= newest * 7;
}

export function scorePractice(check: PracticeCheck, pulls: readonly MergedPull[], until: string): PracticeRecord {
  const parsed = PracticeCheckSchema.safeParse(check);
  if (!parsed.success || !isoTime.test(until)) return { verdict: "unchecked" };
  const window = practiceWindow(pulls, until);
  const applicable: Array<{ number: number; follows: boolean }> = [];
  for (const pull of window) {
    const flag = practiceFollows(parsed.data, pull);
    if (flag === null || flag === "unknown") continue;
    applicable.push({ number: pull.number, follows: flag });
  }
  const n = applicable.length;
  const slice = applicable.slice(0, n < PRACTICE_MIN ? n : Math.min(PRACTICE_NEWEST, n));
  const follows = slice.filter(item => item.follows).length;
  const record = {
    verdict: n < PRACTICE_MIN ? "too-few" as const : shareFollows(follows, slice.length) ? "followed" as const : "not-followed" as const,
    form: parsed.data.form, check: parsed.data, n, follows, newest: slice.length,
    prs: slice.map(item => item.number), until,
  };
  const scored = PracticeRecordSchema.safeParse(record);
  return scored.success ? scored.data : { verdict: "unchecked" };
}

/**
 * Recompute a stored rule. No sample, or no stored check, leaves the verdict
 * alone: a failed read is not evidence that the team stopped.
 */
export function practiceAfterSample(previous: PracticeRecord, pulls: readonly MergedPull[] | undefined, until: string, at: string): PracticeRecord {
  if (!pulls || !previous.check) return previous;
  return nextPractice(previous, scorePractice(previous.check, pulls, until), at);
}

/** The first score is not a flip. A later change of verdict is kept on the entry. A missing sample does not score. */
export function nextPractice(previous: PracticeRecord, scored: PracticeRecord, at: string): PracticeRecord {
  if (scored.verdict === "unchecked") return previous;
  if (previous.verdict === scored.verdict) return previous.changed ? { ...scored, changed: previous.changed } : scored;
  const hadScore = previous.verdict !== "unchecked" && previous.until !== undefined;
  if (!hadScore || !isoTime.test(at)) return scored;
  return { ...scored, changed: { from: previous.verdict, to: scored.verdict, at } };
}

// Keep the version syntax in step with VersionPinned in the hook.
const pinnedRelease = /\b(?:v\d+|\d+\.(?:\d+|x)|(?:release|releases|maintenance|stable)[/_-]v?\d+|(?:version|release|branch)\s+[<=>~^]*v?\d+)\b|\b\d+\.\*|\b\d+\s+(?:branch|release|version)\b/iu;

const releasePin = (line: string): boolean => pinnedRelease.test(line.replaceAll("`", ""));

// These patterns also have counterparts in native/delivery/entries/practice.go.
const namedFile = /^[^\s*?{}[\]\\]+\/[^\s*?{}[\]\\/]*\.[A-Za-z][A-Za-z0-9]*$/u;
const releasePath = /^(?:releases?|maintenance|stable|hotfix|support|branch(?:es)?)[/_-]v?\d/iu;
const releaseAdvice = /\b(?:until|expires?|temporar(?:y|ily)|backport(?:s|ed|ing)?|branch(?:es)?|releas(?:e|es|ed|ing)|maintenance|pull[- ]requests?|PRs?|revert(?:s|ed|ing)?|supersed(?:e|es|ed|ing))\b/iu;
const versionOrder = /\b(?:in|for|on|since|before|after|from|to|through|by|target|targeting)\s+`?v\d/iu;

/**
 * Every version in the line belongs to a file the entry is scoped to by its
 * exact path. A path outside the scope is not an address for this rule, and
 * release or branch advice keeps its pin.
 */
function versionedAddress(line: string, scope: readonly string[]): boolean {
  const segments = new Set<string>();
  const rest = line.replace(/`([^`\n]+)`/gu, (quoted, file: string) => {
    if (!scope.includes(file) || !namedFile.test(file) || releasePath.test(file)) return quoted;
    for (const part of file.split("/")) segments.add(part.toLowerCase());
    return "file";
  });
  if (!segments.size || releaseAdvice.test(rest) || versionOrder.test(rest)) return false;
  return !releasePin(rest.replace(/\bv\d+(?:[.+-][a-z0-9]+)*\b/giu,
    version => segments.has(version.toLowerCase()) ? "file" : version));
}

export function versionPinned(line: string, scope: readonly string[] = []): boolean {
  return releasePin(line) && !versionedAddress(line, scope);
}

/** Only a followed rule is eligible to stop hand-in. */
export function practiceDelivery(record: PracticeRecord | undefined, line = "", scope: readonly string[] = []): "hand-in" | "hand-in-context" | "other" | "nowhere" {
  if (record?.verdict === "not-followed") return "nowhere";
  if (record?.verdict === "followed") return "hand-in";
  if (versionPinned(line, scope)) return "nowhere";
  return record?.verdict === "too-few" ? "other" : "hand-in-context";
}

const previousLine: Record<PracticeVerdict, string> = {
  followed: "It was followed on the previous check.",
  "not-followed": "It was not followed on the previous check.",
  "too-few": "There were not enough matching pull requests on the previous check.",
  unchecked: "It could not be checked on the previous check.",
};

/** Plain evidence for a person or an agent. Empty when there is nothing to say. */
export function practiceLine(record: PracticeRecord | undefined): string {
  if (!record) return "";
  if ((record.verdict === "followed" || record.verdict === "not-followed") && "follows" in record && "newest" in record) {
    const line = `Followed in ${record.follows} of the team's last ${record.newest} matching pull requests.`;
    return record.changed?.to === record.verdict ? `${line} ${previousLine[record.changed.from]}` : line;
  }
  if (record.verdict === "too-few" && "n" in record) return `Only ${record.n} recent matching pull requests, so this is not checked yet.`;
  if (record.verdict === "unchecked") return "Merged pull requests cannot show whether the team follows this.";
  return "";
}
