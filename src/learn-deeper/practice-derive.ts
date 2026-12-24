/**
 * A merge check read off the rule text, when the writer did not give one.
 * Scoring still does not call a model. A sentence that names two forms, or
 * that only hints at a form, stays unchecked: one check would score half the rule.
 */
import { parse } from "smol-toml";
import { parsePracticeCheck, type PracticeCheck } from "./practice.js";

const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/u;
const FILE_EXT = /\.(?:md|mdx|txt|json|ya?ml|toml|tsx?|jsx?|py|go|rs|rb|php|css|scss|html|svg|png|lock)$/iu;
const KNOWN_BASE = "development|develop|main|master|trunk|next|stable";
const CONVENTIONAL_TYPES = ["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"];

interface Tick { name: string; before: string; gap: string }

function sentencesOf(text: string): string[] {
  return text.replace(/\s+/gu, " ").trim().split(/(?<=[.!?])\s+/u).map(part => part.trim()).filter(Boolean);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function ticks(sentence: string): Tick[] {
  const matches = [...sentence.matchAll(/`([^`\n]+)`/gu)];
  return matches.map((match, index) => {
    const at = match.index ?? 0;
    const previous = matches[index - 1];
    const prevEnd = previous ? (previous.index ?? 0) + previous[0].length : at;
    return { name: match[1]!.trim(), before: sentence.slice(Math.max(0, at - 90), at), gap: sentence.slice(prevEnd, at) };
  });
}

function validBranch(name: string): boolean {
  return BRANCH.test(name);
}

function looksLikeFile(name: string): boolean {
  return FILE_EXT.test(name) || /^(?:src|test|tests|docs|packages|app)\//iu.test(name);
}

function prohibited(before: string): boolean {
  return /\b(?:do not|don't|never|must not|avoid)\b/iu.test(before);
}

function sentenceProhibits(sentence: string): boolean {
  return prohibited(sentence);
}

/** Against, into, target, or "open pull requests to", with an optional "upstream". */
function positiveCue(before: string): boolean {
  return /(?:\b(?:target(?:s|ing|ed)?|against|into)|(?:\b(?:open(?:ing)?|submit(?:ting)?)\s+(?:a\s+|the\s+|your\s+)?(?:pull requests?|PRs?)\s+(?:against|to|into)))\s+(?:the\s+)?(?:upstream\s+|origin\s+|main\s+)?$/iu.test(before);
}

function continuation(gap: string): boolean {
  return /^(?:\s*(?:,|or|and)\s*(?:the\s+)?(?:branch(?:es)?\s+)?)+$/iu.test(gap);
}

function collect(sentence: string, take: (tick: Tick) => boolean): string[] | undefined {
  const names: string[] = [];
  let open = false;
  for (const tick of ticks(sentence)) {
    if (!validBranch(tick.name) || looksLikeFile(tick.name)) { open = false; continue; }
    if (take(tick)) { names.push(tick.name); open = true; continue; }
    if (open && continuation(tick.gap)) { names.push(tick.name); continue; }
    open = false;
  }
  const found = unique(names);
  return found.length > 8 ? undefined : found;
}

function bareBases(sentence: string, negated: boolean): string[] {
  const names: string[] = [];
  const pattern = new RegExp(`\\b(?:target(?:s|ing|ed)?|against|into)\\s+(?:the\\s+)?(?:upstream\\s+|origin\\s+)?(${KNOWN_BASE})\\s+branch\\b`, "giu");
  for (const match of sentence.matchAll(pattern)) {
    const at = match.index ?? 0;
    const before = sentence.slice(Math.max(0, at - 40), at);
    if (prohibited(before) === negated) names.push(match[1]!);
  }
  return names;
}

function positiveBases(sentence: string): string[] | undefined {
  const ticked = collect(sentence, tick => positiveCue(tick.before) && !prohibited(tick.before));
  if (ticked === undefined) return undefined;
  const found = unique([...bareBases(sentence, false), ...ticked]);
  return found.length > 8 ? undefined : found;
}

function negativeBases(sentence: string): string[] | undefined {
  const ticked = collect(sentence, tick => {
    const banned = prohibited(tick.before) && positiveCue(tick.before);
    const contrast = /\b(?:rather than|instead of|not)\s+(?:the\s+)?$/iu.test(tick.before);
    return banned || contrast;
  });
  if (ticked === undefined) return undefined;
  const found = unique([...bareBases(sentence, true), ...ticked]);
  return found.length > 8 ? undefined : found;
}

function limitsWhen(sentence: string): boolean {
  return /\b(?:when|if|unless|only\s+(?:for|when|if|on)|bug(?:\s+fix(?:es)?)?|features?|security|deprecat)/iu.test(sentence);
}

function deriveBase(sentence: string): PracticeCheck | undefined {
  if (/\bonly\s+(?:for|when|if|on)\b/iu.test(sentence)) return undefined;
  const positive = positiveBases(sentence);
  if (positive === undefined) return undefined;
  if (positive.length) return { form: "base-branch", base: { anyOf: positive } };
  if (limitsWhen(sentence)) return undefined;
  const negative = negativeBases(sentence);
  if (!negative?.length) return undefined;
  return { form: "base-branch", base: { noneOf: negative } };
}

function aboutHead(sentence: string): boolean {
  return /\b(?:branch(?:es)?|prefix(?:es)?|checkout\s+-b)\b/iu.test(sentence);
}

function branchTemplate(raw: string): string | undefined {
  if (FILE_EXT.test(raw)) return undefined;
  const parts = raw.split("/");
  if (parts.length < 2 || parts.some(part => part.length === 0)) return undefined;
  const converted = parts.map(part => {
    const placeholder = /^<([^<>]+)>$/u.exec(part);
    if (!placeholder) return /^[A-Za-z0-9._-]+$/u.test(part) ? escapeRegex(part) : undefined;
    const inner = placeholder[1]!.trim();
    const alts = inner.split(/\s*\|\s*|\s+or\s+/iu).map(item => item.trim()).filter(Boolean);
    if (alts.length > 1) return alts.every(item => /^[A-Za-z0-9._-]+$/u.test(item)) ? `(?:${alts.map(escapeRegex).join("|")})` : undefined;
    if (/[\\^$*+?()[\]{}|]/u.test(inner)) return undefined;
    return "[^/]+";
  });
  if (converted.some(part => part === undefined)) return undefined;
  return `^${converted.join("/")}$`;
}

function deriveHead(sentence: string): PracticeCheck | undefined {
  if (!aboutHead(sentence) || sentenceProhibits(sentence)) return undefined;
  const templates = [...sentence.matchAll(/`([^`\n]+)`/gu)].map(match => match[1]!.trim())
    .filter(raw => raw.includes("/") && raw.includes("<"));
  const prefixes = unique([...sentence.matchAll(/`([A-Za-z0-9._-]+\/)`/gu)].map(match => match[1]!));
  if (templates.length > 1 || (templates.length === 1 && prefixes.length > 0)) return undefined;
  if (templates.length === 1) {
    const pattern = branchTemplate(templates[0]!);
    return pattern ? { form: "head-branch", pattern } : undefined;
  }
  if (!prefixes.length || prefixes.length > 8) return undefined;
  // One prefix is a branch name only when the sentence is about naming the branch.
  // A single directory like `src/` next to the word "branch" is not.
  if (prefixes.length === 1 && !/\b(?:prefix(?:es)?|branch names?|name (?:the |your |a |an )?(?:contribution |head )?branch|checkout\s+-b)\b/iu.test(sentence)) return undefined;
  return { form: "head-branch", prefixes };
}

function deriveCommit(sentence: string): PracticeCheck | undefined {
  if (sentenceProhibits(sentence)) return undefined;
  const conventional = /\bconventional commits?\b/iu.test(sentence)
    || /\bcommit messages?\b[^.\n]{0,80}\bconventional\b/iu.test(sentence)
    || /\bconventional\b[^.\n]{0,40}\b(?:commit|prefix)\b/iu.test(sentence);
  if (!conventional) return undefined;
  const listed = unique([...sentence.matchAll(/`([a-z][a-z0-9]{0,19})`/gu)].map(match => match[1]!)
    .filter(type => CONVENTIONAL_TYPES.includes(type)));
  return { form: "commit-message", types: listed.length >= 2 ? listed : [...CONVENTIONAL_TYPES] };
}

function titlePattern(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 160) return undefined;
  if (/^[A-Za-z0-9._-]+\/$/u.test(trimmed)) return undefined;
  if (/^(?:[\w.-]+\/)+[\w.-]+$/u.test(trimmed) && !trimmed.includes("<") && !trimmed.includes("[")) return undefined;
  let out = "";
  let structure = 0;
  for (let i = 0; i < trimmed.length;) {
    if (trimmed.startsWith("(<", i)) {
      const end = trimmed.indexOf(">)", i);
      if (end < 0) return undefined;
      out += "\\([^)\\n]+\\)";
      structure += 1;
      i = end + 2;
      continue;
    }
    if (trimmed[i] === "<") {
      const end = trimmed.indexOf(">", i);
      if (end < 0) return undefined;
      const inner = trimmed.slice(i + 1, end);
      out += /description|summary|text|body/iu.test(inner) ? ".+" : "\\S+";
      structure += 1;
      i = end + 1;
      continue;
    }
    if (trimmed[i] === "[") {
      const end = trimmed.indexOf("]", i);
      if (end < 0) return undefined;
      const inner = trimmed.slice(i + 1, end);
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/u.test(inner)) return undefined;
      out += "\\[[^\\]\\n]+\\]";
      structure += 1;
      i = end + 1;
      continue;
    }
    let next = trimmed.length;
    for (const mark of ["(<", "<", "["]) {
      const at = trimmed.indexOf(mark, i);
      if (at >= 0 && at < next) next = at;
    }
    const chunk = trimmed.slice(i, next);
    i = next;
    if (i >= trimmed.length && /^(?::\s*|\s+)(?:brief\s+)?description\s*$/iu.test(chunk)) {
      out += /^\s*:/u.test(chunk) ? ": .+" : " .+";
      structure += 1;
      continue;
    }
    if (/[A-Za-z]/u.test(chunk)) structure += 1;
    out += escapeRegex(chunk);
  }
  if (structure < 1) return undefined;
  const pattern = "^" + out + "$";
  return pattern.length <= 200 ? pattern : undefined;
}

function deriveTitle(sentence: string): PracticeCheck | undefined {
  if (sentenceProhibits(sentence)) return undefined;
  const aboutTitle = /\b(?:pull[- ]request|PR)\s+titles?\b/iu.test(sentence) || /\btitle (?:an?|the|your)\b/iu.test(sentence);
  if (!aboutTitle) return undefined;
  if (/\bcommit messages?\b/iu.test(sentence) && !/\b(?:pull[- ]request|PR)\s+titles?\b/iu.test(sentence)) return undefined;
  const patterns = [...sentence.matchAll(/`([^`\n]+)`/gu)].map(match => titlePattern(match[1]!)).filter((item): item is string => item !== undefined);
  if (patterns.length !== 1) return undefined;
  return { form: "pr-title", pattern: patterns[0] };
}

function aboutChangelog(sentence: string): boolean {
  return /\b(?:changelogs?|towncrier|news fragments?)\b/iu.test(sentence)
    || (/\bfragments?\b/iu.test(sentence) && /\.changelog|changelog\.md/iu.test(sentence));
}

function isChangelog(path: string): boolean {
  const norm = path.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  return /(?:^|\/)(?:CHANGELOG|CHANGES|NEWS)(?:\.(?:md|markdown))?$/iu.test(norm)
    || /(?:^|\/)\.changelog$/iu.test(norm)
    || /(?:^|\/)changelog\.md$/iu.test(norm);
}

function asGlob(path: string): string {
  let glob = path.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (glob.endsWith("/")) glob += "**";
  else if (/(?:^|\/)\.changelog$/u.test(glob)) glob += "/**";
  return glob;
}

const fragmentDirectory = /^(?:[\w.-]+\/)*[\w.-]+\/?$/u;

function directoryGlob(path: string): string | undefined {
  const dir = path.replace(/^\.\//u, "").replace(/\/$/u, "");
  if (!fragmentDirectory.test(dir) || dir.split("/").some(part => part === "." || part === "..")) return undefined;
  return dir + "/**";
}

/** Read the configured location without assuming a Towncrier directory name. */
export function towncrierDirectory(config: string | undefined): string | undefined {
  if (!config) return undefined;
  try {
    const tool = parse(config).tool;
    if (!tool || typeof tool !== "object" || !("towncrier" in tool)) return undefined;
    const towncrier = tool.towncrier;
    if (!towncrier || typeof towncrier !== "object" || !("directory" in towncrier)) return undefined;
    return typeof towncrier.directory === "string" && directoryGlob(towncrier.directory) ? towncrier.directory : undefined;
  } catch { return undefined; }
}

function deriveFragment(sentence: string, configuredDirectory?: string): PracticeCheck | undefined {
  // A code change is the observable proxy for a behavior change. A rule for a
  // particular package, file, or kind of change needs its own trigger instead.
  if (!/^(?:add|include|create|write)\s+(?:an?\s+)?(?:towncrier|changelog)\s+fragment\b/iu.test(sentence)) return undefined;
  const contrast = /\s+(?:instead of|rather than)\s+(?:editing|changing|updating)\s+(?:the\s+)?`(CHANGELOG(?:\.md|\.rst)?)`(?:\s+directly)?[.!]?$/iu;
  const without = contrast.exec(sentence)?.[1];
  const rule = sentence.replace(contrast, "");
  const match = /^(?:add|include|create|write)\s+(?:an?\s+)?(towncrier|changelog)\s+fragment(?:\s+(?:in|under)\s+`([^`]+)`)?(?:\s+for\s+(?:every|each)\s+(?:behaviou?r|code)\s+change(?:,\s*including\s+small\s+bug\s+fixes)?)?(?:;\s*documentation-only changes do not require one)?[.!]?$/iu.exec(rule);
  if (!match) return undefined;
  const dir = match[2] ?? (match[1]!.toLowerCase() === "towncrier" ? configuredDirectory : undefined);
  const glob = dir && directoryGlob(dir);
  if (!glob) return undefined;
  // A bare directory name can name the fragment directory of an independent package.
  const target = glob.indexOf("/") === glob.lastIndexOf("/") ? "**/" + glob : glob;
  return {
    form: "co-change", when: "**", productionOnly: true, addedOnly: true, also: [target],
    ...(without ? { without: "**/" + without } : {}),
  };
}

function deriveCoChange(sentence: string): PracticeCheck | undefined {
  if (!aboutChangelog(sentence) || !/\b(?:when|if|for)\b/iu.test(sentence)) return undefined;
  if (sentenceProhibits(sentence) && !/\b(?:add|include|put|write|create)\b/iu.test(sentence)) return undefined;
  const paths = [...sentence.matchAll(/`([^`\n]+)`/gu)].flatMap(match => {
    const raw = match[1]!.trim();
    const pathish = /[/*]/u.test(raw) || /\.[A-Za-z0-9]{1,8}$/u.test(raw) || isChangelog(raw);
    if (raw.includes("<") || /\s/u.test(raw) || !pathish) return [];
    const at = match.index ?? 0;
    const before = sentence.slice(Math.max(0, at - 48), at);
    const forbidden = /\b(?:do not|don't|never|instead of|rather than)\s+(?:edit(?:ing)?|chang(?:e|ing)|updat(?:e|ing)|touch(?:ing)?|modify(?:ing)?)\s+(?:the\s+)?$/iu.test(before);
    return [{ raw, forbidden }];
  });
  const changelog = paths.filter(item => isChangelog(item.raw) && !item.forbidden);
  const triggers = paths.filter(item => !isChangelog(item.raw));
  if (!changelog.length || changelog.length > 4 || triggers.length !== 1) return undefined;
  const addsFragment = /\b(?:add|include|create|write)\b[^;.!?]*\bfragments?\b/iu.test(sentence)
    && changelog.every(item => /(?:^|\/)\.changelog\/?$/u.test(item.raw));
  const forbidden = paths.filter(item => item.forbidden && isChangelog(item.raw));
  if (forbidden.length > 1) return undefined;
  return {
    form: "co-change", when: asGlob(triggers[0]!.raw), also: changelog.map(item => asGlob(item.raw)),
    ...(addsFragment ? { addedOnly: true } : {}),
    ...(forbidden[0] ? { without: asGlob(forbidden[0].raw) } : {}),
  };
}

function deriveHeading(sentence: string): PracticeCheck | undefined {
  if (sentenceProhibits(sentence)) return undefined;
  const filled = /\b(?:fill(?:\s+in)?|complete|must not be empty|not left empty)\b/iu.test(sentence);
  const quoted = /\b(?:in|under|add|include|use|fill(?:\s+in)?|complete)\s+(?:the\s+|a\s+|an\s+)?`([^`\n#]{1,80})`\s+(?:section|heading)\b/iu.exec(sentence);
  const named = quoted ? null : /\b(?:section|heading)\s+(?:called|named|titled)\s+`([^`\n#]{1,80})`/iu.exec(sentence);
  const plain = quoted || named ? null : /\b(?:in|under)\s+the\s+([A-Z][A-Za-z0-9][A-Za-z0-9 /-]{0,80}?)\s+(?:section|heading)\b/u.exec(sentence);
  const heading = (quoted?.[1] ?? named?.[1] ?? plain?.[1])?.trim().replace(/\s+/gu, " ");
  if (!heading || heading.length > 120 || /[#\r\n]/u.test(heading)) return undefined;
  if (/^(?:section|heading|body|pull request body)$/iu.test(heading)) return undefined;
  return { form: "pr-body-section", heading, ...(filled ? { filled: true } : {}) };
}

function mentionsBranchFrom(sentence: string): boolean {
  return /\bbranch(?:ed|ing)?\s+from\s+(?:the\s+)?`(?![^`]*<)[^`]+`/iu.test(sentence);
}

/** One check, or none. A valid check the writer emitted is applied by the caller, not here. */
export function derivePracticeCheck(text: string, fragmentDirectory?: string): PracticeCheck | undefined {
  const found: PracticeCheck[] = [];
  let branchFrom = false;
  for (const sentence of sentencesOf(text)) {
    if (mentionsBranchFrom(sentence)) branchFrom = true;
    const forms = [deriveBase, deriveHead, deriveCommit, deriveTitle, deriveCoChange, deriveHeading,
      (sentence: string) => deriveFragment(sentence, fragmentDirectory)].flatMap(derive => {
      const check = derive(sentence);
      return check ? [check] : [];
    });
    if (forms.length > 1) return undefined;
    if (forms[0]) found.push(forms[0]);
  }
  if (found.length !== 1) return undefined;
  // "Branch from `main` and use `feat/`" names two constraints. Scoring only the prefix would pass a pull request that targets the wrong base.
  if (branchFrom && found[0].form !== "base-branch") return undefined;
  return parsePracticeCheck(found[0]);
}
