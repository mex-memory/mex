import { z } from "zod";
import { tokenCount } from "../model-runner/consent.js";
import { firstSecretOffset, hasSecret, stripHidden } from "../knowledge/gates.js";
import { RECENT_QUOTE_CHARS } from "../knowledge/recent-decision.js";
import { claimHash } from "../knowledge/state.js";
import { promptEstimate, quoteCeiling, reviewWindow } from "./plan.js";
import { duplicateMatcher } from "./existing-knowledge.js";
import { distinctReason, polarityMismatch, quoteExpansions, repeatsSubject, squash, statesAction, unclippedQuote } from "./lesson-text.js";
import { processConfirmed } from "./prove.js";
import { replyJson } from "./reply.js";
import { findQuote } from "./triage.js";
import { recentDecisionWriter } from "./writer-prompts.js";
import type { Candidate, HarvestPlan, HarvestPoint } from "./harvest/types.js";

export const RECENT_PROMPT_BYTES = 120_000;
export const RECENT_LIMIT = 8;
export const RECENT_SETTING = "learning.deep.recent.v1";
export const recentEstimate = (prompt: string, agent: HarvestPlan["agent"]) => promptEstimate(prompt, agent, 0);

export function recentReservation(agent: HarvestPlan["agent"], prompt?: string) {
  const reserved = tokenCount(recentEstimate(" ".repeat(RECENT_PROMPT_BYTES), agent));
  return { estimate: prompt ? tokenCount(recentEstimate(prompt, agent)) : reserved, ceiling: quoteCeiling(reserved) };
}

export type RecentPullRef = { source: "merged" | "closed"; point: HarvestPoint; reverted?: true };
export interface RecentText { text: string; at: string; cite: boolean; link?: string; node?: string; hash?: string; path?: string; actedOn?: boolean;
  where?: "description" | "comment" | "review" | "thread"; code?: string; writeVerified?: true }
export interface RecentPull extends RecentPullRef { merge?: string; title: string; paths: string[]; texts: RecentText[] }

/** Keep the eight-file budget without letting forge order crowd out a named
 * file. Text can rank existing evidence only, never supply a new path. */
export function recentDecisionPaths(paths: string[], text: string): string[] {
  if (paths.length <= 8) return paths;
  const normalized = text.replaceAll("\\", "/");
  const names = new Set((normalized.match(/[\p{L}\p{N}_@./+-]+/gu) ?? [])
    .map(token => token.replace(/\.$/u, "")));
  // Require explicit delimiters for extensionless basenames so ordinary verbs like "run" don't rank files.
  const quoted = new Set(Array.from(normalized.matchAll(/([`'"])([\p{L}\p{N}_@+-]+)\1/gu), match => match[2]!));
  const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  const counts = new Map<string, number>();
  for (const path of paths) counts.set(basename(path), (counts.get(basename(path)) ?? 0) + 1);
  const named = (path: string) => {
    const name = basename(path);
    if (names.has("./" + path) || (path.includes("/") && names.has(path))) return true;
    return counts.get(name) === 1 && (name.includes(".") ? names.has(name) : quoted.has(name));
  };
  return [...paths.filter(named), ...paths.filter(path => !named(path))].slice(0, 8);
}

export interface RecentSource extends RecentText { id: string; kind: "merged" | "closed" | "revert" | "doc" | "adr"; link: string;
  paths: string[]; pull?: number; merge?: string; completed?: string; candidate?: Candidate; reverted?: boolean }

export function beforeRecentCutoff(at: string, until: string): boolean {
  return Number.isFinite(Date.parse(at)) && Date.parse(at) < Date.parse(until);
}

export function newestRecentPulls<T extends RecentPullRef>(refs: readonly T[], until: string): T[] {
  const seen = new Set<string>(), counts = { merged: 0, closed: 0 };
  const since = reviewWindow(new Date(until)).since;
  return [...refs].filter(ref => ref.point.at >= since && beforeRecentCutoff(ref.point.at, until))
    .sort((a, b) => b.point.at.localeCompare(a.point.at) || Number(b.point.id) - Number(a.point.id))
    .filter(ref => {
      if (seen.has(ref.point.id) || counts[ref.source] >= (ref.source === "merged" ? 40 : 25)) return false;
      seen.add(ref.point.id);
      counts[ref.source]++;
      return true;
    });
}

export function recentInput(pulls: readonly RecentPull[], local: readonly Candidate[], until: string, requireClosedWriter = false,
  repeatedEvidence = requireClosedWriter, scoped = false) {
  const sources = new Map<string, RecentSource>();
  const parts = [recentDecisionWriter(repeatedEvidence, scoped)];
  let bytes = Buffer.byteLength(parts[0]!);
  let evidence = false;
  const append = (record: unknown, ceiling = RECENT_PROMPT_BYTES) => {
    const line = JSON.stringify(record), size = Buffer.byteLength(line) + 1;
    if (bytes + size > ceiling) return false;
    bytes += size;
    parts.push(line);
    return true;
  };
  const add = (source: Omit<RecentSource, "id">, ceiling?: number) => {
    const id = "s" + (sources.size + 1);
    const { text, at, cite, actedOn, path, where, code, pull } = source;
    if (!append({ id, pr: "p" + pull, at, cite, actedOn, path, where, text, code }, ceiling)) return;
    evidence ||= cite;
    sources.set(id, { ...source, id });
  };
  // Only the forge can grant permission. Keep unverified discussion for context
  // without letting it trigger a paid call or supply a citation.
  const selected = newestRecentPulls(pulls, until).map(pull => !requireClosedWriter || pull.source !== "closed" ? pull : {
    ...pull, texts: pull.texts.map(item => item.writeVerified === true && item.node && item.hash ? item : { ...item, cite: false }),
  });
  // Contributor guides already have a writer. Use them as context here only
  // when the run has a decision source to compare with them.
  const decisionSource = selected.some(pull => !pull.reverted && pull.texts.some(text => text.cite && beforeRecentCutoff(text.at, until)))
    || local.some(item => beforeRecentCutoff(item.at, until) && (item.kind === "adr" || item.kind === "revert" && item.recentMessage));
  if (!decisionSource) return { prompt: "", sources };
  // Include every selected header, even when a long discussion uses up the text budget.
  for (const pull of selected) {
    const { source, point, paths, title, reverted } = pull;
    const link = pull.texts.find(item => item.link)?.link?.split("#", 1)[0] ?? "";
    const id = "p" + point.id;
    // Path hints are compact so every PR title can be compared for reversals.
    append({ id, state: source, completed: point.at, title, paths: paths.slice(0, 4).map(path => path.slice(0, 120)), reverted });
    sources.set(id, { id, kind: source, at: point.at, completed: point.at, pull: Number(point.id),
      paths, text: title, link, cite: false, reverted });
  }
  // Reserve room for recent local evidence before filling in the PR discussions.
  const candidates = local.filter(item => ["revert", "doc", "adr"].includes(item.kind) && beforeRecentCutoff(item.at, until))
    .sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  for (const candidate of candidates) {
    const text = (candidate.kind === "revert" ? candidate.recentMessage : candidate.text)?.slice(0, 1600);
    if (!text || candidate.kind === "revert" && candidate.related?.reland) continue;
    const id = "s" + (sources.size + 1);
    if (!append({ id, at: candidate.at, kind: candidate.kind, path: candidate.path, text, cite: true }, 34_000)) continue;
    evidence = true;
    sources.set(id, { id, kind: candidate.kind as "revert" | "doc" | "adr", at: candidate.at, cite: true,
      text, link: candidate.link, paths: candidate.kind === "revert" ? candidate.changedPaths ?? [] : [],
      path: candidate.path, candidate });
  }
  // Give each PR a chance to contribute before spending the remaining space on longer discussions.
  const discussions = selected.map(pull => ({ ...pull, texts: pull.texts.filter(item => beforeRecentCutoff(item.at, until)) }));
  const rounds = Math.max(0, ...discussions.map(pull => pull.texts.length));
  for (let index = 0; index < rounds && bytes < RECENT_PROMPT_BYTES; index++) {
    for (const { point, source, texts, paths, reverted, merge } of discussions) {
      const item = texts[index];
      if (!item) continue;
      const cite = item.cite && (!reverted || item.where === "comment" || item.where === "review" || item.where === "thread");
      add({ ...item, ...(merge ? { merge } : {}), cite, text: item.text.slice(0, item.where === "description" ? 1200 : 800),
        kind: source, completed: point.at, pull: Number(point.id),
        paths: [...new Set([...(item.path ? [item.path] : []), ...paths])], link: item.link ?? "", reverted });
    }
  }
  return { prompt: evidence ? parts.join("\n") : "", sources };
}

// A verbatim quote can be the whole cited passage. The stored excerpt is clipped later.
const quote = z.string().trim().min(10).max(2_000);
const citation = z.object({ source: z.string().max(16), quote });
const SINGLE_PR_EXCERPTS = 6;
const finding = z.object({
  headline: z.string().trim().min(4).max(80), why: z.string().trim().min(1).max(240),
  for_agent: z.string().trim().min(10).max(200),
  kind: z.enum(["decided", "ruled_out", "watch_out", "process"]),
  scope: z.enum(["repo", "files"]).optional(),
  evidence: z.array(citation).min(1).max(SINGLE_PR_EXCERPTS),
  superseded_by: z.array(citation).max(6).optional(),
});
// A writer can supply more than its requested sample for a repeated decision.
// Each excerpt can cost a check. Leave eight of the entry's 32 for file scope.
const repeatedFinding = finding.extend({ evidence: z.array(citation).min(1).max(24) });
// Process findings are observations for the policy writer, never delivered
// verbatim. Use the observation bound so the writer gets the whole condition.
const processFinding = repeatedFinding.extend({ kind: z.literal("process"), for_agent: z.string().trim().min(10).max(600) });
const currentFinding = repeatedFinding.or(processFinding);
// Writers still target 200 characters. Allow a little overflow so an
// exception or replacement at the end survives intact. Longer actions
// are ineligible. A word boundary cannot establish a safe cut point.
const completeFinding = repeatedFinding.extend({
  for_agent: z.string().trim().min(10).max(240), why: z.string().trim().min(1).max(320),
}).or(processFinding.extend({ why: z.string().trim().min(1).max(320) }));
const response = z.object({ findings: z.array(z.unknown()).max(32) });
const QUOTE_WORDS = 25;

/** Ask once more, without sending the rejected reply back. */
export function recentRepairPrompt(prompt: string): string {
  return "The previous reply was not JSON. Return only the JSON object, with no other text.\n\n" + prompt;
}

/** Text kept when a reply cannot be read. Stops before a secret. */
export function recentDiagnosis(text: string): string {
  const clean = stripHidden(text);
  const secret = firstSecretOffset(clean);
  const end = secret === undefined ? clean.length : secret === 0 ? 0 : clean.lastIndexOf("\n", Math.max(0, secret - 1)) + 1;
  const body = clean.slice(0, end);
  if (!body.trim() || hasSecret(body)) return "";
  return body.length <= 20_000 ? body : body.slice(0, 20_000);
}

function clipField(value: unknown, max: number, min: number): unknown {
  if (typeof value !== "string") return value;
  const text = squash(stripHidden(value));
  if (text.length <= max) return text;
  const limit = text.slice(0, max);
  const space = limit.lastIndexOf(" ");
  return (space >= min ? limit.slice(0, space) : limit).trim();
}

function wordPrefix(text: string, count: number): string {
  let words = 0;
  for (let i = 0; i < text.length; i++) {
    if (!/\s/u.test(text[i]!) && (i === 0 || /\s/u.test(text[i - 1]!))) {
      words++;
      if (words > count) return text.slice(0, i).trimEnd();
    }
  }
  return text;
}

/** The source's own characters, shortened when the model quoted more than the excerpt we keep. */
function storedQuote(source: string, recovered: string): string | undefined {
  if (!unclippedQuote(recovered, source, true)) return undefined;
  const total = recovered.split(/\s+/u).filter(Boolean).length;
  if (total <= QUOTE_WORDS && recovered.length <= RECENT_QUOTE_CHARS) return recovered;
  for (let count = Math.min(QUOTE_WORDS, total); count <= total; count++) {
    const prefix = wordPrefix(recovered, count);
    if (prefix.length < 10) continue;
    if (prefix.length > RECENT_QUOTE_CHARS) return undefined;
    if (unclippedQuote(prefix, source, true)) return prefix;
  }
  return undefined;
}

function prepareFinding(row: unknown, keepProcess: boolean, complete: boolean): unknown {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const item = row as Record<string, unknown>;
  const instruction = typeof item.for_agent === "string" ? squash(stripHidden(item.for_agent)) : item.for_agent;
  if (complete) {
    const why = typeof item.why === "string" ? squash(stripHidden(item.why)) : item.why;
    return { ...item, headline: clipField(item.headline, 80, 4), why, for_agent: instruction };
  }
  const clipped = keepProcess && item.kind === "process" ? instruction : clipField(instruction, 200, 10);
  const for_agent = typeof instruction === "string" && typeof clipped === "string" && clipped !== instruction
    && !unclippedQuote(clipped, instruction, true) ? instruction : clipped;
  return { ...item, headline: clipField(item.headline, 80, 4), why: clipField(item.why, 240, 1), for_agent };
}

function prepareReply(value: unknown, keepProcess: boolean, complete: boolean): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const findings = (value as { findings?: unknown }).findings;
  if (!Array.isArray(findings)) return value;
  return { ...(value as Record<string, unknown>), findings: findings.slice(0, 32).map(row => prepareFinding(row, keepProcess, complete)) };
}
type Citation = { source: RecentSource; quote: string };
export type RecentFinding = z.infer<typeof finding> & { citations: Citation[]; date: string; support: number };
const processFormat = /\b(?:branch(?:es)? (?:names?|prefix(?:es)?)|(?:name|prefix) (?:your |all |new )?branch(?:es)?)\b/iu;
const releaseBranch = /\b(?:oldest|earliest) (?:affected |maintained |supported |release )+branch\b/iu;

function reverses(instruction: string, newer: string): boolean {
  if (polarityMismatch(instruction, newer)) return true;
  const trim = (value: string) => value.replace(/^\s*[\w-]+(?:\([\w-]+\))?!?:\s*/u, "")
    .replace(/\s+\(#\d+\)\s*$/u, "").replace(/\s+(?:here|in this (?:repo(?:sitory)?|project))[.!]?$/iu, "");
  return polarityMismatch(trim(instruction), trim(newer));
}

function cited(item: z.infer<typeof citation>, sources: ReadonlyMap<string, RecentSource>, instruction?: string): Citation | undefined {
  const source = sources.get(item.source);
  // findQuote recovers the source characters, including when the answer only changed spacing.
  const recovered = source && findQuote(source.text, item.quote, false);
  if (!source || !recovered) return;
  if (instruction === undefined) {
    const quote = storedQuote(source.text, recovered);
    return quote ? { source, quote } : undefined;
  }
  const safe = (quote: string) => stripHidden(quote) === quote && !hasSecret(quote)
    && !quote.includes("[reviewer]") && !polarityMismatch(instruction, quote);
  if (!source.cite || !safe(recovered)) return;
  const quote = unclippedQuote(recovered, source.text, true)
    ? storedQuote(source.text, recovered)
    : quoteExpansions(recovered, source.text).find(excerpt => excerpt.length <= RECENT_QUOTE_CHARS
      && safe(excerpt) && unclippedQuote(excerpt, source.text, true));
  if (quote && safe(quote)) return { source, quote };
}

export function parseRecent(text: string, sources: ReadonlyMap<string, RecentSource>, duplicate: (text: string, line: string) => boolean,
  guardEchoes = true, repeatedEvidence = guardEchoes, complete = false) {
  const result = response.safeParse(prepareReply(replyJson(text), repeatedEvidence, complete));
  if (!result.success) return undefined;
  const supported: RecentFinding[] = [];
  const superseded = new Map<string, number>();
  let valid = 0;
  const merged = [...sources.values()].filter(source => source.kind === "merged" && !source.reverted && source.pull !== undefined);
  for (const row of result.data.findings) {
    const parsed = (complete ? completeFinding : repeatedEvidence ? currentFinding : finding).safeParse(row);
    if (!parsed.success) continue;
    valid++;
    const data = parsed.data;
    const clean = [data.headline, data.why, data.for_agent];
    if (clean.some(value => squash(value) !== value || stripHidden(value) !== value || hasSecret(value))
      || !statesAction(data.for_agent)) continue;
    const checked = data.evidence.flatMap(item => {
      const match = cited(item, sources, data.for_agent);
      return match ? [match] : [];
    });
    // Each quote can supply a different part of the instruction.
    if (checked.length !== data.evidence.length) continue;
    // Check every quote before deduplicating. Identical statements from
    // different PRs are independent evidence, and a source can qualify itself.
    const seen = new Set<string>();
    const citations = repeatedEvidence ? checked.filter(({ source }, index) => {
      const key = source.id + "\n" + squash(data.evidence[index]!.quote);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }) : checked;
    if (citations.length !== checked.length) data.evidence = citations.map(({ source, quote }) => ({ source: source.id, quote }));
    const pulls = citations.filter(({ source }) => source.pull !== undefined);
    const current = pulls.filter(({ source }) => !source.reverted);
    if (!current.length && pulls.length) continue;
    // More quotes from a single discussion do not establish recurrence.
    if (checked.length > SINGLE_PR_EXCERPTS && new Set(current.map(({ source }) => source.pull)).size < 2) continue;
    // An edit to an ADR does not make the PR that established a decision newer.
    const date = (current.length ? current : citations).map(({ source }) =>
      source.completed && source.completed > source.at ? source.completed : source.at).sort().at(-1)!;
    const newer = (source: RecentSource) => !!source.completed && source.completed > date;
    const reported = data.superseded_by?.flatMap(item => {
      const match = cited(item, sources);
      return match && merged.includes(match.source) && newer(match.source) ? [match.source] : [];
    })[0];
    const reversal = reported ?? merged.find(source => newer(source) && source.text.split(/\n|(?<=[.!?])\s+/u)
      .some(line => reverses(data.for_agent, line)));
    if (reversal?.pull !== undefined) {
      superseded.set(claimHash(data.for_agent), reversal.pull);
      continue;
    }
    if (duplicate(data.for_agent, data.for_agent)) continue;
    if (guardEchoes) {
      if (repeatsSubject(data.for_agent, citations.map(({ source }) => {
        if (source.kind === "revert") return source.text.split("\n", 1)[0];
        if (source.pull !== undefined) return sources.get("p" + source.pull)?.text;
      }))) continue;
      data.why = distinctReason(data.for_agent, data.why);
    }
    const kind = data.kind === "process" || processConfirmed({ claim: data.for_agent, why: data.why })
      || processFormat.test(data.for_agent) || releaseBranch.test(data.for_agent) ? "process" : data.kind;
    const support = new Set(pulls.map(({ source }) => source.pull)).size;
    if (kind !== "process" && (!support || data.scope === "repo" && support < 2
      && !citations.some(({ source }) => source.kind === "doc" || source.kind === "adr"))) continue;
    supported.push({ ...data, kind, citations, date, support });
  }
  if (!valid && result.data.findings.length) return undefined;
  const accepted: RecentFinding[] = [];
  for (const item of supported) {
    if (superseded.has(claimHash(item.for_agent))) continue;
    if (duplicateMatcher(accepted.map(old => old.for_agent))(item.for_agent, item.for_agent)) continue;
    accepted.push(item);
    if (accepted.length === RECENT_LIMIT) break;
  }
  return { decisions: accepted.filter(item => item.kind !== "process"),
    process: accepted.filter(item => item.kind === "process"), superseded };
}
