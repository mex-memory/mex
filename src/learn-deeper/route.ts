/**
 * Route a proven lesson into one producer-gate proposal: its kind, scope, triggers, fix, kept quote,
 * label, status, and the checks that keep it true (DESIGN.md 4.1-4.2):
 *
 * - a proven code rule: the before/after fixture it was proven on (complete), the presence of the
 *   literal its fix relies on (complete), the anti-pattern's count today (supporting, may only fall),
 *   scope presence (complete), and the cited review comments (supporting, re-fetched weekly);
 * - a doc or ADR lesson: its quoted passage, relocated rather than hashed whole (complete when the doc
 *   is the only evidence);
 * - a time-bound decision: its version limit (complete);
 * - every learned entry has at least one check.
 */
import { createHash } from "node:crypto";
import { slashPath } from "../file-index/glob.js";
import { pointer } from "../repo-start/recipes/source.js";
import { hasSecret } from "../knowledge/gates.js";
import { KNOWLEDGE_LIMITS } from "../knowledge/entry.js";
import type { Proposal, ProposedCheck } from "../knowledge/gate.js";
import { patternCountKey } from "../knowledge/pattern-check.js";
import type { DraftSupport } from "./draft-evidence.js";
import type { WriterSource } from "./norm-writer.js";
import type { ReviewTarget } from "./review-target.js";
import type { Candidate, Region } from "./harvest/types.js";
import type { ProofResult, ProvenPattern } from "./prove.js";
import { stoppingType } from "./prove.js";
import { squash } from "./lesson-text.js";
import type { WriterEntry } from "./write.js";
import { learnedFileWhen } from "./follow.js";
import { handInProcessRule, uncheckedPractice } from "./practice.js";
import { LEARNED_TRIAL_LABEL } from "./trial-outcomes.js";
import type { WriterModel } from "./entries.js";

export const ROUTE_LIMITS = { fixtureLines: 40, fixtureBytes: 12 << 10, sourceChecks: 6, quoteWords: KNOWLEDGE_LIMITS.sourceQuoteWords, quoteContext: 32 } as const;

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** A region cut to at most `lines` lines around its middle, with its hash and line numbers renewed. */
export function trimRegion(region: Region, lines: number = ROUTE_LIMITS.fixtureLines, focus?: string): Region {
  const all = region.text.split("\n");
  if (all.length <= lines) return region;
  let centre = Math.floor(all.length / 2);
  if (focus) {
    const at = all.findIndex(line => line.includes(focus.split("\n")[0]!.trim()));
    if (at >= 0) centre = at;
  }
  const start = Math.max(0, Math.min(all.length - lines, centre - Math.floor(lines / 2)));
  const text = all.slice(start, start + lines).join("\n");
  return { ...region, start: region.start + start, end: region.start + start + lines - 1, text, hash: sha(text) };
}

function primary(cluster: DraftSupport): Candidate {
  return cluster.members[0]!.candidate;
}

/** A pull request link without its fragment: the provenance a teammate can open. */
function pullLink(candidate: Candidate): string | undefined {
  return /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/pull\/\d+/u.exec(candidate.link)?.[0];
}

/** At most 25 words of a supporting quote, from prose rather than code, with no secret. Personal only (D9). */
export function keptQuote(proof: ProofResult, completeQuotes = true): { quote: string; text: string; candidate: Candidate } | undefined {
  const members = new Map(proof.cluster.members.map(member => [member.candidate.id, member.candidate]));
  for (const { id, quote } of proof.quotes) {
    const candidate = members.get(id);
    if (!candidate) continue;
    // One spacing on both sides: a quote may run over a line break, and is kept on one line.
    const prose = [candidate.text, candidate.prText].map(text => text?.replace(/\s+/gu, " ").trim())
      .find(text => text?.includes(quote.replace(/\s+/gu, " ").trim()));
    if (!prose) continue;
    const words = quote.trim().split(/\s+/u);
    // The writer can cite 30 words. The final five can contain the entire
    // exception. Try the next verified quote before falling back to review.
    if (completeQuotes && words.length > ROUTE_LIMITS.quoteWords) continue;
    const kept = words.slice(0, ROUTE_LIMITS.quoteWords).join(" ");
    if (kept && !hasSecret(kept) && prose.includes(kept)) return { quote: kept, text: prose, candidate };
  }
  return undefined;
}

function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function label(cluster: DraftSupport): string {
  if (cluster.source === "docs") {
    const path = primary(cluster).path ?? "the docs";
    return `Learned from ${path}`.slice(0, 80);
  }
  if (cluster.source === "history") return `Learned from ${counted(cluster.support, "past fix", "past fixes")}`;
  const people = cluster.reviewers ? `, ${counted(cluster.reviewers, "maintainer", "maintainers")}` : "";
  return `Learned from ${counted(Math.max(1, cluster.pulls.length), "PR", "PRs")}${people}`;
}

function quoteChecks(proof: ProofResult, docs: Candidate[], complete: boolean): ProposedCheck[] {
  const seen = new Set<string>();
  const checks: ProposedCheck[] = [];
  for (const { id, quote } of proof.quotes) {
    const doc = docs.find(candidate => candidate.id === id);
    if (!doc?.path) continue;
    const exact = squash(quote), text = squash(doc.text);
    const at = text.indexOf(exact);
    const key = JSON.stringify([id, exact]);
    if (at < 0 || seen.has(key)) continue;
    seen.add(key);
    const width = ROUTE_LIMITS.quoteContext;
    checks.push({ kind: "quote", role: complete ? "complete" : "supporting", target: {
      file: doc.path, exact, prefix: text.slice(Math.max(0, at - width), at).trim(),
      suffix: text.slice(at + exact.length, at + exact.length + width).trim(),
      ...(doc.document?.headings.length ? { heading: doc.document.headings.at(-1)! } : {}),
    } } as ProposedCheck);
  }
  return checks;
}

export function learnedStatus(gateKept: boolean, refused: boolean, keptQuote: boolean): "active" | "proposed" {
  return gateKept && !refused && keptQuote ? "active" : "proposed";
}

export interface Routed {
  proposal: Proposal;
  sources: Candidate[];
  status: "active" | "proposed";
  proven: boolean;
  convertedPitfall: boolean;
  route: WriterEntry["route"];
  patternCounts: ReadonlyMap<string, number>;
}

// A change description may summarize the removal, then explain which
// alternatives remain. Don't turn the summary alone into a blanket ban.
function omitsChoice(proof: ProofResult, descriptions?: ReadonlyMap<string, Candidate>): boolean {
  const [item, other] = proof.cluster.observations;
  if (!descriptions || !item || other || proof.cluster.members.length !== 1
    || item.sourceKind !== "pr-text" || proof.scope.length !== 1) return false;
  const source = descriptions.get(item.source.id), file = proof.scope[0]!, quote = item.quote;
  if (source?.kind !== "pr-text" || source.prState !== "merged" || !source.pull || source.pull !== item.pull
    || !item.source.node || !source.nodeIds.includes(item.source.node)
    || !proof.quotes.some(q => q.id === item.id && q.quote === quote)
    || source.hash !== item.source.hash || source.link !== item.source.link || !source.changedPaths?.includes(file)) return false;
  const claim = proof.claim.replace(file, "");
  const ban = /\b(?:do not|don['’]t|never|must not|avoid)\b/iu;
  if (!ban.test(claim) || ban.test(quote)
    || /\b(?:if|when|unless|except|otherwise|only|while|until|where|before|after|without)\b/iu.test(claim + " " + quote)
    || !/\b(?:this|the) (?:PR|pull request|change|patch|update)\b/iu.test(quote)
    || /\b(?:must|should)\b/iu.test(quote)) return false;
  const [before, after, repeated] = source.text.split(quote);
  if (!before || !after || repeated !== undefined) return false;
  // Compare just the nearby explanation, stopping at a new heading.
  const window = 560;
  const next = squash(after.slice(0, window).split(/^#{1,6}\s/mu, 1)[0]!);
  const choice = /^(.*?)\b(?:if|when)\b.+\b(?:otherwise|else)\b/iu.exec(next);
  if (!choice) return false;
  const words = (text: string) => new Set((text.toLowerCase().match(/[a-z]{5,}/gu) ?? []).map(w => w.replace(/s$/u, "")));
  // Require the same subject before and after the excerpt. If the claim
  // carries a distinguishing detail from a branch, leave it for the gate.
  const prior = words(before.slice(-window)), cited = words(quote);
  const subject = words(choice[1]!), detail = words(next.slice(choice[1]!.length));
  const terms = [...words(claim)].filter(word => !cited.has(word));
  return terms.some(word => prior.has(word) && subject.has(word))
    && !terms.some(word => !prior.has(word) && !subject.has(word) && detail.has(word));
}

// A one-off example cannot establish a mandate or erase a stated exception.
// Leave the proposal for a person to review, without rewriting the cited words.
function overstatesReview(proof: ProofResult, reviewSources?: ReadonlyMap<string, WriterSource>,
  descriptions?: ReadonlyMap<string, Candidate>): boolean {
  if (proof.cluster.source !== "review") return false;
  if (omitsChoice(proof, descriptions)) return true;
  const general = new Set(proof.cluster.observations.filter(item => item.stated_as_rule).map(item => item.id));
  const prose = (text: string) => text.replace(/`[^`]*`/gu, " ");
  const quotes = proof.quotes.filter(item => general.has(item.id)).map(item => prose(item.quote));
  const claim = prose(proof.claim);
  // Some reviewers describe a usual practice or explicitly compare choices.
  // Look at the advice itself, excluding the explanation ("usually costly").
  // A separate, firmer source may still establish the requirement.
  if (reviewSources && proof.quotes.length && proof.quotes.every(({ id }) => reviewSources.get(id)?.needsReview)) return true;
  if (reviewSources && proof.quotes.length && !/\b(?:prefer\w*|generally|usually|normally|ideally|where possible|when possible|consider|can|may)\b/iu.test(claim)) {
    const tentative = /\b(?:ideally|usually|preferably|(?:would|might) be (?:better|preferable))\b/iu;
    if (proof.quotes.every(({ quote }) => {
      const instruction = prose(quote).split(/(?:[.!?;]|,\s+(?:it['’]s|this|that)|\b(?:because|since|so that)\b)/iu, 1)[0]!;
      return tentative.test(instruction) && !/\b(?:always|must|require\w*|never)\b/iu.test(instruction);
    })) return true;
  }
  if (!quotes.length) return false;
  // "Every other" describes the cases left after an exclusion. A universal
  // claim still needs independent support if it leaves that exclusion out.
  const exception = /\b(?:(?:all|every)\s+other|all\s+but|except|unless|excluding|other\s+than|with\s+the\s+exception\s+of)\b/iu;
  if (/\b(?:every|each|all|always|never)\b/iu.test(claim) && !exception.test(claim)
    && quotes.every(quote => exception.test(quote))) return true;
  const preference = /\b(?:prefers?|preferred|preferably|preference)\b/iu;
  if (!quotes.every(quote => preference.test(quote))) return false;
  return /\b(?:must|mandatory|required|always|never)\b/iu.test(claim)
    || !preference.test(claim) && !/\b(?:generally|normally|ideally|where possible|when possible)\b/iu.test(claim);
}

/** Build the gate proposal for one proven lesson, or say why there is none. */
export function routeEntry(proof: ProofResult, plan: { host: string; slug: string }, model: WriterModel,
  { gateKept = true, checkPreferences = false, reviewSources, descriptions, completeQuotes = true, target }:
  { gateKept?: boolean; checkPreferences?: boolean; reviewSources?: ReadonlyMap<string, WriterSource>;
    descriptions?: ReadonlyMap<string, Candidate>; completeQuotes?: boolean; target?: ReviewTarget } = {}): Routed | { dropped: string } {
  if (proof.dropped) return { dropped: proof.dropped };
  const { cluster, draft } = proof;
  const members = cluster.members.map(member => member.candidate);
  const checks: ProposedCheck[] = [];
  const scopes = proof.scope;
  for (const scope of scopes) checks.push({ kind: "scope", role: "complete", target: { glob: scope } } as ProposedCheck);
  const kept = keptQuote(proof, completeQuotes);
  const cited = completeQuotes ? kept?.candidate : undefined;
  const reviews = members.filter(candidate => pullLink(candidate) && candidate.nodeIds.length);
  // Keep the quoted review covered by the source check budget even when
  // earlier reviews supplied only longer quotations.
  const citedIndex = cited ? reviews.indexOf(cited) : -1;
  if (citedIndex >= ROUTE_LIMITS.sourceChecks) reviews.unshift(...reviews.splice(citedIndex, 1));
  for (const candidate of [...new Map(reviews.map(candidate => [candidate.link + "\n" + candidate.hash, candidate])).values()].slice(0, ROUTE_LIMITS.sourceChecks)) {
    checks.push({ kind: "source", role: "supporting", target: { url: candidate.link }, saw: { hash: candidate.hash } } as ProposedCheck);
  }
  const docs = members.filter(candidate => candidate.kind === "doc" || candidate.kind === "adr");
  const quotes = quoteChecks(proof, docs, cluster.source === "docs");
  if (cluster.source === "docs" && !quotes.length) return { dropped: "no quoted document passage could hold it" };
  checks.push(...quotes);
  if (proof.symbol) checks.push({ kind: "symbol", role: "supporting", target: { file: proof.symbol.file, symbol: proof.symbol.name } } as ProposedCheck);
  if (draft.until) checks.push({ kind: "until", role: "complete", target: draft.until } as ProposedCheck);
  if (target && "file" in target) {
    if (scopes.length !== 1 || scopes[0] !== target.file) return { dropped: "the reviewed target changed during proof" };
    for (const symbol of target.symbols) {
      checks.push({ kind: "symbol", role: "complete", target: { file: target.file, symbol } } as ProposedCheck);
    }
    checks.push({ kind: "pattern", role: "complete", target: {
      scope: target.file, pattern: target.identifier, match: "literal", expect: "present",
    } });
  }

  const stop = stoppingType(draft);
  const stored: ProvenPattern[] = [];
  const patternChecks: ProposedCheck[] = [];
  let bytes = 0;
  if (stop && proof.fix && proof.fixLiteral) {
    patternChecks.push({ kind: "pattern", role: "complete", target: {
      scope: slashPath(proof.fix.path), pattern: proof.fixLiteral, match: "literal", expect: "present",
    } } as ProposedCheck);
    // Store a fixture whole or stay with prose. A narrowed, different sample
    // would no longer represent all the pairs selected for the check.
    for (const item of [...proof.when.filter(p => p.type === stop), ...proof.when.filter(p => p.type === "required")]) {
      if (item.type === "required" && !stored.length) break;
      const pairs = item.pairs.map(at => {
        const pair = proof.pairs[at]!;
        const before = trimRegion(pair.before, ROUTE_LIMITS.fixtureLines, pair.anchor);
        const after = trimRegion(pair.after, ROUTE_LIMITS.fixtureLines);
        return { path: slashPath(pair.after.path), commit: pair.after.commit,
          before: { start: before.start, end: before.end, text: before.text, hash: before.hash },
          after: { start: after.start, end: after.end, text: after.text, hash: after.hash } };
      });
      const size = pairs.reduce((sum, pair) => sum + Buffer.byteLength(pair.before.text) + Buffer.byteLength(pair.after.text), 0);
      const baselines: ProposedCheck[] = [];
      // Keep the stop count and the presence of a literal fixed form as separate observations.
      if (item.type === stop || item.match === "literal") {
        const expect = item.type === stop ? "at-most" : "present";
        for (const scope of scopes) baselines.push({ kind: "pattern", role: "supporting", target: {
          scope, pattern: item.pattern, match: item.match, expect,
        } } as ProposedCheck);
      }
      if (!pairs.length || bytes + size > ROUTE_LIMITS.fixtureBytes || checks.length + patternChecks.length + baselines.length + 1 > 32) continue;
      bytes += size;
      patternChecks.push({ kind: "fixture", role: "complete", target: { pairs, proves: [stored.length] }, saw: { ok: true } } as ProposedCheck, ...baselines);
      stored.push(item);
    }
  }
  const proven = stored.some(item => item.type === stop);
  if (proven) checks.push(...patternChecks);
  // Keep disabled and absent rules distinct. Recheck the pinned severity on publication.
  if (proof.lint && !proven) {
    const { config, rule, disabled } = proof.lint;
    if (disabled) {
      const path = disabled.array ? pointer("rules", rule, 0) : pointer("rules", rule);
      checks.push({ kind: "key", role: "complete", target: { file: config, pointer: path }, saw: { value: disabled.value } });
    } else {
      checks.push({ kind: "pattern", role: "complete", target: { scope: config, pattern: rule, match: "literal", expect: "exact" }, saw: { count: 0 } });
    }
  }
  if (!checks.length || checks.length > 32) return { dropped: "the checks could not hold it within the entry limit" };

  const first = cited ?? primary(cluster);
  const ref = cluster.source === "docs" ? first.path ?? first.link : pullLink(cited ?? reviews[0] ?? first) ?? first.link;
  const sourceType = cluster.source === "docs" ? "docs" : "review";
  const lint = proof.lint && !proven ? [`This repo's linter can enforce it: enable \`${proof.lint.rule}\` in \`${proof.lint.config}\`.`] : [];
  const alternatives = proof.alternatives.map(item => `Considered and ruled out: ${item.option} (${item.reason}).`);
  const newUsesOnly = proven && stored.some(item => item.newUsesOnly);
  const labelSuffix = newUsesOnly ? " · new uses only" : "";
  const text = [proof.claim, ...(newUsesOnly ? ["Leave existing uses alone."] : []), ...proof.reasons, ...lint, ...alternatives].join(" ").slice(0, 1000);
  const fixKinds = new Set(["rule", "pitfall", "decision"]);
  // A proven stop uses the ordinary rule delivery. The gate also needs the
  // existing rule fallback for a prose pitfall with no narrow scope or symbol.
  const convertedPitfall = draft.kind === "pitfall" && (proven || scopes.length === 1 && scopes[0] === "**" && !proof.symbol);
  const review = checkPreferences && overstatesReview(proof, reviewSources, proven || draft.route === "process-rule" ? undefined : descriptions);
  const status = learnedStatus(gateKept && !review && !(target && "review" in target), !!cluster.refused, !!kept);
  const key = JSON.stringify([plan.host, plan.slug.toLowerCase(), "lesson", cluster.key]);
  // Shown when work is handed in. It is not matched against an edit.
  const handIn = draft.route === "process-rule" ? [{ type: "hand-in" as const, match: "structural" as const, pattern: "hand-in" }] : [];
  const when = [...(stored.length ? stored.map(({ type, match, pattern }) => ({ type, match, pattern })) : []), ...learnedFileWhen(draft.follow), ...handIn];
  const oneLine = proof.claim.slice(0, KNOWLEDGE_LIMITS.oneLineCharacters);
  const kind = convertedPitfall ? "rule" : draft.kind;
  // Score every rule hand-in would show, including one the writer did not label a process rule.
  const practice = handInProcessRule({ learned: true, kind, oneLine, when }) ? uncheckedPractice(draft.check) : undefined;
  const proposal: Proposal = {
    producer: "learn-deeper", ...(cluster.earlier ? { id: cluster.earlier } : { key }),
    kind: kind as Proposal["kind"], text, oneLine,
    ...(draft.aliases.length ? { aliases: draft.aliases } : {}),
    ...(proof.fix && fixKinds.has(draft.kind) ? { fix: { ...proof.fix, path: slashPath(proof.fix.path) } } : {}),
    source: { type: sourceType, ref, ...(kept ? { quote: kept.quote, text: kept.text } : {}) },
    evidenceClass: sourceType, evidence: members.map(candidate => candidate.id).slice(0, 32),
    anchors: { scope: scopes, ...(when.length ? { when } : {}) },
    checks, model, label: `${status === "active" ? LEARNED_TRIAL_LABEL : ""}${label(cluster)}`.slice(0, 80 - labelSuffix.length) + labelSuffix, status,
    // Scored at the end of the run. Until then it can only add context.
    ...(practice ? { practice } : {}),
  };
  const patternCounts = new Map<string, number>();
  for (const item of stored) {
    if (item.indexCounts?.length !== scopes.length) continue;
    for (const [i, scope] of scopes.entries()) patternCounts.set(patternCountKey(scope, item.pattern), item.indexCounts[i]!);
  }
  return { proposal, sources: members, status, proven, convertedPitfall, route: convertedPitfall ? "code-rule" : draft.route, patternCounts };
}
