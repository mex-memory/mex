import { hasSecret, stripHidden } from "../../knowledge/gates.js";
import { repoPath } from "../git.js";
import type { Reviewers } from "../reviewers.js";
import { sourceDigest } from "../source.js";
import type { Candidate } from "./types.js";

export const TEXT_BYTES = 4096;
export const PR_BYTES = 1536;
/** What was proposed, beside the reason it was turned down. */
export const PROPOSAL_BYTES = 512;

export function evidenceDigest(bodies: string[]): string {
  return sourceDigest(bodies.join("\n\n"));
}
const privateMarker = /<\s*\/?\s*private\b/iu;
const guideline = /(?:https?:\/\/[^\s)>\]]+|\]\([^\s)]+\))/giu;
export const generalising = /\b(?:always|never|we don['’]t|in this repo(?:sitory)?|instead use|conventions?|prefer\b[^\n.!?]{1,100}\bover)\b/iu;

const contrast = new RegExp(`\\b(?:${[
  "instead|rather than|ruled out|reject(?:ed|ing)|reverted because|we(?:['’]ve| have)? decided|decided (?:against|not)",
  "won['’]t|will not|not going to|should(?:n['’]t| not)|we (?:don['’]t|do not|can['’]t|cannot)",
  "do(?:es)?(?:n['’]t| not) (?:want|need|add|support|plan|think|use|accept|allow|belong)",
  "not (?:needed|necessary|required|worth|appropriate)|unnecessary|useless|no need|out of scope|by design|intentional(?:ly)?|on purpose|prefer",
].join("|")})\\b`, "iu");

/** Whether someone turns something down, with a reason or a preference. "Superseded by #12" is only a status. */
export function contrastive(text: string): boolean {
  return contrast.test(text);
}

export class Gaps {
  readonly messages = new Set<string>();
  private privateText = 0;
  private privateRegions = 0;

  withheld(region: boolean): void {
    if (region) this.privateRegions++;
    else this.privateText++;
  }

  list(): string[] {
    const texts = this.privateText;
    const regions = this.privateRegions;
    return [...this.messages,
      ...(texts ? [`Privacy checks withheld ${texts} source ${texts === 1 ? "text" : "texts"}.`] : []),
      ...(regions ? [`Privacy checks withheld ${regions} code ${regions === 1 ? "region or hunk" : "regions or hunks"}.`] : [])];
  }
}

const withheldText = /^Privacy checks withheld (\d+) source texts?\.?$/u;
const withheldRegion = /^Privacy checks withheld (\d+) code regions?(?: or hunks?)?\.?$/u;
const withheldBoth = /^Privacy checks withheld (\d+) source texts? and (\d+) code regions?\.?$/u;

/** One privacy line, with the counts added, so a long read does not repeat itself. */
export function mergeGapLines(gaps: readonly string[]): string[] {
  let texts = 0, regions = 0;
  const rest: string[] = [];
  const textLines: string[] = [];
  const regionLines: string[] = [];
  for (const gap of gaps) {
    const text = withheldText.exec(gap);
    const region = withheldRegion.exec(gap);
    if (text) { texts += Number(text[1]); textLines.push(gap); }
    else if (region) { regions += Number(region[1]); regionLines.push(gap); }
    else if (!rest.includes(gap)) rest.push(gap);
  }
  // Both kinds become one line, and that line drops "or hunks". One kind keeps its own wording.
  if (texts && regions) {
    const textPart = `${texts} source ${texts === 1 ? "text" : "texts"}`;
    const regionPart = `${regions} code ${regions === 1 ? "region" : "regions"}`;
    return [...rest, `Privacy checks withheld ${textPart} and ${regionPart}.`];
  }
  if (textLines.length > 1) return [...rest, `Privacy checks withheld ${texts} source ${texts === 1 ? "text" : "texts"}.`];
  if (regionLines.length > 1) return [...rest, `Privacy checks withheld ${regions} code ${regions === 1 ? "region or hunk" : "regions or hunks"}.`];
  return [...rest, ...textLines, ...regionLines];
}

const LEFT_OUT_GROUPS = [
  { id: "not-read", label: "Not read" },
  { id: "cut-short", label: "Cut short" },
  { id: "held-back", label: "Held back" },
  { id: "couldnt-check", label: "Couldn't check" },
  { id: "stopped-early", label: "Stopped early" },
] as const;
type LeftOutGroup = typeof LEFT_OUT_GROUPS[number]["id"];

const FORGE_STOP = "the review read reached its request limit";
const counted = (n: number) => n.toLocaleString("en-US");

/**
 * Harvest gap lines, beside the short dry-run phrase for each group.
 * A line that matches nothing is shown under Other, so a gap from outside this table
 * still appears and the dry run still finishes.
 */
const GAP_GROUPS: readonly { match: RegExp; group: LeftOutGroup; text: string | ((count: number) => string); sum?: boolean; detail?: boolean; whole?: boolean }[] = [
  { match: /^Local history was limited to the newest commit\.$/u, group: "not-read",
    text: "history before the newest commit" },
  { match: /^Local history was limited to the newest ([\d,]+) commits\.$/u, group: "not-read",
    text: count => `history before the newest ${counted(count)} commits` },
  { match: /^Review threads on changes the team later reverted were left out\.$/u, group: "not-read",
    text: "threads on changes the team later reverted" },
  { match: /^Review history requires an authenticated GitHub source\.$/u, group: "not-read",
    text: "review history without a signed-in GitHub source" },
  { match: /^GitLab merge requests are not read in this version\.$/u, group: "not-read",
    text: "GitLab merge requests" },
  { match: /^GitHub search can expose at most 1,000 changes at the same timestamp\.$/u, group: "not-read",
    text: "changes past the 1,000 GitHub can list at one time" },
  { match: /^Some changes were no longer readable at the inventoried time\.$/u, group: "not-read",
    text: "changes that were no longer readable" },
  { match: /^Some older pull requests could not be reread for recent decisions\.$/u, group: "not-read",
    text: "older pull requests needed to recheck recent decisions" },
  { match: /^Some discussion comments or reviews exceeded the page limit\.$/u, group: "cut-short",
    text: "long discussions" },
  { match: /^Some thread replies exceeded the reply limit\.$/u, group: "cut-short",
    text: "long reply chains" },
  { match: /^Some changed paths exceeded the file page limit\.$/u, group: "cut-short",
    text: "pull requests with many changed files" },
  { match: /^The thread page limit left (\d+) review threads unread\.$/u, group: "cut-short", sum: true,
    text: count => `${counted(count)} review ${count === 1 ? "thread" : "threads"} past the page limit` },
  { match: /^Some review hunks exceeded the size limit\.$/u, group: "cut-short", text: "long review hunks" },
  { match: /^Some long decision sections were excerpted\.$/u, group: "cut-short", text: "long decision records" },
  { match: /^Some contributor documents were missing or exceeded the read limit\.$/u, group: "cut-short",
    text: "contributor documents that were missing or too long" },
  { match: /^Some code regions exceeded the local read limit\.$/u, group: "cut-short",
    text: "code regions past the local read limit" },
  { match: /^Some closed changes exceeded the label page limit\.$/u, group: "cut-short",
    text: "labels on changes with a long list" },
  { match: /^Some authors' write access could not be verified\.$/u, group: "couldnt-check",
    text: "write access for some authors" },
  { match: /^GitHub returned an incomplete list of changed files\.$/u, group: "couldnt-check",
    text: "some changed files on GitHub" },
  { match: /^GitHub returned an incomplete list of (?:comments|reviews)\.$/u, group: "couldnt-check",
    text: "some comments or reviews on GitHub" },
  { match: /^GitHub returned an incomplete list of (?:review threads|thread replies)\.$/u, group: "couldnt-check",
    text: "some review threads or replies on GitHub" },
  { match: /^GitHub returned an incomplete list of labels\.$/u, group: "couldnt-check",
    text: "labels on some closed changes on GitHub" },
  { match: /^Some author permissions exceeded the lookup limit\.$/u, group: "couldnt-check",
    text: "write access past the lookup limit" },
  { match: /^Some reverts had no recorded reason\.$/u, group: "couldnt-check",
    text: "the reason for some reverts" },
  { match: /^Some reviewed files could not be read from GitHub\.$/u, group: "couldnt-check",
    text: "some reviewed files on GitHub" },
  { match: /^Some reviewed files could not be read from GitLab\.$/u, group: "couldnt-check",
    text: "some reviewed files on GitLab" },
  { match: /^Some commit changes had unavailable file contents\.$/u, group: "couldnt-check",
    text: "file contents for some commits" },
  { match: /^Some left-side review bases could not be recovered\.$/u, group: "couldnt-check",
    text: "the earlier side of some review hunks" },
  { match: /^Some left-side review bases did not match the recorded hunk\.$/u, group: "couldnt-check",
    text: "some review hunks against their earlier side" },
  { match: /^Some merged review anchors could not be located uniquely\.$/u, group: "couldnt-check",
    text: "where some review comments sit after the merge" },
  { match: /^Some merged review files were unavailable and had no unique rename\.$/u, group: "couldnt-check",
    text: "a renamed file for some merged reviews" },
  { match: /^Some reviews had no readable merge commit\.$/u, group: "couldnt-check",
    text: "a merge commit for some reviews" },
  { match: /^Some cause-naming commits had no readable production code region\.$/u, group: "couldnt-check",
    text: "the code a past fix changed" },
  { match: /^Some re-lands had no readable contrast on a common path\.$/u, group: "couldnt-check",
    text: "what a re-land changed on a shared path" },
  { match: /^Some closed changes had no verifiable closing actor\.$/u, group: "couldnt-check",
    text: "who closed some changes" },
  { match: /^Analyses [\d,]+ of the [\d,]+ pull requests with comments from people \(the newest\); the rest would pass the run's limit\.$/u,
    group: "stopped-early", text: "", whole: true },
  { match: /^Analyses the newest [\d,]+ pull requests with comments from people; the rest would pass the run's limit\.$/u,
    group: "stopped-early", text: "", whole: true },
  { match: /^Some pull requests with comments from people were left out; they would pass the run's limit\.$/u,
    group: "stopped-early", text: "", whole: true },
  { match: /^Learning left out (.+) to stay within its limit\.$/u, group: "stopped-early", text: "", detail: true },
  { match: /^Learning reached its forge request budget\.$/u, group: "stopped-early", text: FORGE_STOP },
  { match: /^Some reviewed files exceeded the forge request budget\.$/u, group: "stopped-early", text: FORGE_STOP },
  { match: /^Local history could not be read within the work limit\.$/u, group: "stopped-early",
    text: "the local history read hit its work limit" },
];

export interface LeftOutRow { label: string; text: string }

function privacyCounts(gap: string): { texts: number; regions: number } | undefined {
  const both = withheldBoth.exec(gap);
  if (both) return { texts: Number(both[1]), regions: Number(both[2]) };
  const text = withheldText.exec(gap);
  if (text) return { texts: Number(text[1]), regions: 0 };
  const region = withheldRegion.exec(gap);
  if (region) return { texts: 0, regions: Number(region[1]) };
  return undefined;
}

function privacyPhrase(texts: number, regions: number): string {
  const parts: string[] = [];
  if (texts) parts.push(`${counted(texts)} ${texts === 1 ? "text" : "texts"}`);
  if (regions) parts.push(`${counted(regions)} code ${regions === 1 ? "region" : "regions"}`);
  return `${parts.join(" and ")}, by the privacy check`;
}

/** One row per group that has something. The same phrase is kept once. Counts of the same kind are added. An unmatched line keeps its text under Other. */
export function groupLeftOut(gaps: readonly string[]): LeftOutRow[] {
  if (!gaps.length) return [];
  let texts = 0, regions = 0;
  const hits = GAP_GROUPS.map(() => ({ seen: false, count: 0, detail: "", verbatim: false }));
  const other: string[] = [];
  for (const gap of gaps) {
    const privacy = privacyCounts(gap);
    if (privacy) { texts += privacy.texts; regions += privacy.regions; continue; }
    const index = GAP_GROUPS.findIndex(rule => rule.match.test(gap));
    const rule = index >= 0 ? GAP_GROUPS[index] : undefined;
    // A display table must not stop the dry run. Outside lines, a stored plan, and another forge still have to show.
    if (!rule) { if (!other.includes(gap)) other.push(gap); continue; }
    const hit = hits[index]!;
    hit.seen = true;
    if ("whole" in rule && rule.whole) { hit.detail = gap; hit.verbatim = true; continue; }
    if (rule.detail) { hit.detail = rule.match.exec(gap)?.[1] ?? hit.detail; continue; }
    if (typeof rule.text !== "function") continue;
    const amount = Number(rule.match.exec(gap)?.[1]?.replaceAll(",", "") ?? 0);
    hit.count = rule.sum ? hit.count + amount : Math.max(hit.count, amount);
  }
  const rows: LeftOutRow[] = LEFT_OUT_GROUPS.flatMap(group => {
    const phrases: string[] = [];
    if (group.id === "held-back" && (texts || regions)) phrases.push(privacyPhrase(texts, regions));
    for (const [index, rule] of GAP_GROUPS.entries()) {
      if (rule.group !== group.id || !hits[index]!.seen) continue;
      const phrase = hits[index]!.verbatim ? hits[index]!.detail
        : hits[index]!.detail ? `${hits[index]!.detail}, so this run stays within its limit`
        : typeof rule.text === "function" ? rule.text(hits[index]!.count) : rule.text;
      if (phrase && !phrases.includes(phrase)) phrases.push(phrase);
    }
    return phrases.length ? [{ label: group.label, text: phrases.join(" · ") }] : [];
  });
  if (other.length) rows.push({ label: "Other", text: other.join(" · ") });
  return rows;
}

const LEFT_OUT_LABEL = 16;

/** Plain lines, or the same lines with the labels passed through `dim` on a rich screen. Nothing when nothing was left out. */
export function leftOutLines(gaps: readonly string[], dim?: (label: string) => string): string[] {
  const rows = groupLeftOut(gaps);
  if (!rows.length) return [];
  return ["What MEX left out", ...rows.map(row => {
    const label = row.label.padEnd(LEFT_OUT_LABEL);
    return `  ${dim ? dim(label) : label}${row.text}`;
  })];
}

export function safeRaw(raw: string): string | undefined {
  const clean = stripHidden(raw);
  if (privateMarker.test(raw) || privateMarker.test(clean) || hasSecret(raw) || hasSecret(clean)) return undefined;
  return clean;
}

export function safePath(path: unknown): path is string {
  return repoPath(path) && safeRaw(path) === path;
}

export function excerpt(text: string, max: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  let end = max;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

export function cleanText(raw: string, gaps: Gaps, reviewers: Reviewers, max = TEXT_BYTES): string | undefined {
  if (!raw.trim()) return undefined;
  const clean = safeRaw(raw);
  if (clean === undefined) { gaps.withheld(false); return undefined; }
  const redacted = reviewers.redact(clean, "all").trim();
  if (hasSecret(redacted)) { gaps.withheld(false); return undefined; }
  return excerpt(redacted, max).trim() || undefined;
}

export function reviewerKey(slug: string, login: string): string {
  return sourceDigest(`reviewer\n${slug.toLowerCase()}\n${login.toLowerCase()}`);
}

/** `judged` is the text whose wording counts: a pull request's description says nothing about what a reviewer meant. */
export function newCandidate(source: Omit<Candidate, "weights" | "signal">,
  weights: Partial<Candidate["weights"]> = {}, judged = source.text): Candidate {
  const guidelineLink = [...judged.matchAll(guideline)].some(([link]) =>
    /(?:^|[./#_(-])(?:contributing|docs?|style[-_]?guide|wiki|adrs?|decisions)(?:[./#_?)-]|$)/iu.test(link));
  const flags = { actedOn: false, familiar: false, guidelineLink, generalising: generalising.test(judged),
    smallPr: false, hotUnknown: false, ...weights };
  return { ...source, weights: flags, signal: candidateSignal(flags, source.reviewers) };
}

export function candidateSignal(flags: Candidate["weights"], reviewers: Candidate["reviewers"]): Candidate["signal"] {
  return flags.guidelineLink || (flags.actedOn && flags.familiar) || (flags.generalising && reviewers.length > 0) ? "strong" : "weak";
}

export function rankCandidates(a: Candidate, b: Candidate): number {
  // A description is evidence only when nobody reviewed it, and it is strong only
  // under a Decisions heading. On a tie, keep a person's comment ahead of it.
  return Number(b.weights.hotUnknown) - Number(a.weights.hotUnknown)
    || Number(b.signal === "strong") - Number(a.signal === "strong")
    || Number(b.weights.actedOn) - Number(a.weights.actedOn)
    || Number(b.weights.familiar) - Number(a.weights.familiar)
    || Number(b.weights.smallPr) - Number(a.weights.smallPr)
    || Number(a.kind === "pr-text") - Number(b.kind === "pr-text");
}
