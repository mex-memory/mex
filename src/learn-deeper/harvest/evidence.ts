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
  return { ...source, weights: flags, signal: flags.guidelineLink || (flags.actedOn && flags.familiar)
    || (flags.generalising && source.reviewers.length > 0) ? "strong" : "weak" };
}

export function rankCandidates(a: Candidate, b: Candidate): number {
  return Number(b.weights.hotUnknown) - Number(a.weights.hotUnknown)
    || Number(b.signal === "strong") - Number(a.signal === "strong")
    || Number(b.weights.actedOn) - Number(a.weights.actedOn)
    || Number(b.weights.familiar) - Number(a.weights.familiar)
    || Number(b.weights.smallPr) - Number(a.weights.smallPr);
}
