import type { Proposal, ProposedCheck } from "../knowledge/gate.js";
import { producerEntryId } from "../knowledge/producers.js";
import { RECENT_DECISION_LABEL } from "../knowledge/recent-decision.js";
import { claimHash } from "../knowledge/state.js";
import type { WriterModel } from "./entries.js";
import { newCandidate } from "./harvest/evidence.js";
import type { Candidate } from "./harvest/types.js";
import { squash } from "./lesson-text.js";
import type { LearningPlan } from "./plan.js";
import { derivePracticeCheck } from "./practice-derive.js";
import { handInProcessRule, uncheckedPractice } from "./practice.js";
import { citedRecentReason } from "./recent-reason.js";
import { recentDecisionPaths, type RecentFinding } from "./recent-decisions.js";
import { recentAdvice } from "./review-force.js";
import { sourceDigest } from "./source.js";
import type { Observation } from "./triage.js";
import { LEARNED_TRIAL_LABEL } from "./trial-outcomes.js";

export function recentProposal(item: RecentFinding, plan: LearningPlan, model: WriterModel, hasPath: (path: string) => boolean,
  completeLabel = true, qualify = false) {
  const citations = [...item.citations].sort((a, b) => Number(!!b.source.node) - Number(!!a.source.node)
    || b.source.at.localeCompare(a.source.at));
  const [{ source: first, quote }] = citations;
  const files = [...new Set(citations.flatMap(({ source }) =>
    source.pull === undefined ? [] : source.path ? [source.path] : source.paths))]
    .filter(path => !/[*?\[\]{}]/u.test(path) && hasPath(path));
  const scope = item.scope === "repo" ? ["**"] : recentDecisionPaths(files, item.for_agent);
  if (!scope.length) return undefined;
  const checks: ProposedCheck[] = scope.map(glob => ({ kind: "scope", role: "complete", target: { glob } }));
  const reviews = new Map<string, { url: string; hash: string; nodes: string[] }>();
  const links = new Set<string>();
  for (const { source, quote } of citations) {
    links.add(recentLink(source, plan));
    if (first.node && source.node && source.hash && source.link) {
      const key = source.link + "\n" + source.hash;
      const group = reviews.get(key) ?? { url: source.link, hash: source.hash, nodes: [] };
      if (!group.nodes.includes(source.node)) group.nodes.push(source.node);
      reviews.set(key, group);
    } else if (source.path && (source.kind === "adr" || source.kind === "doc")) {
      const exact = squash(quote), text = squash(source.text), at = text.indexOf(exact);
      checks.push({ kind: "quote", role: "complete", target: { file: source.path, exact,
        prefix: text.slice(Math.max(0, at - 60), at).trim(), suffix: text.slice(at + exact.length, at + exact.length + 60).trim(),
        ...(source.candidate?.document?.headings.at(-1) ? { heading: source.candidate.document.headings.at(-1)! } : {}) } });
    }
  }
  for (const { url, hash } of reviews.values()) checks.push({ kind: "source", role: "supporting", target: { url }, saw: { hash } });
  const id = producerEntryId("learn-deeper", JSON.stringify([plan.source.host, plan.source.slug.toLowerCase(), "recent decision", claimHash(item.for_agent)]));
  const type = first.kind === "adr" || first.kind === "doc" ? "docs" : "review";
  // Recent decisions are not labeled process rules, but hand-in still shows one whose line names a contribution step.
  const practice = handInProcessRule({ learned: true, kind: "decision", oneLine: item.for_agent, when: undefined })
    ? uncheckedPractice(derivePracticeCheck(item.for_agent)) : undefined;
  // The hook displays this heading next to the action. A partial heading
  // can cut off an exception or the final member of a list.
  const prefix = LEARNED_TRIAL_LABEL + RECENT_DECISION_LABEL;
  // Keep the source identity and sweep key stable across publication formats.
  const advice = qualify && !practice ? citedRecentReason(recentAdvice(item)) : item;
  const label = prefix + advice.headline;
  const proposal: Proposal = { producer: "learn-deeper", id, kind: "decision", status: "active", model,
    text: advice.why ? advice.for_agent + "\n\n" + advice.why : advice.for_agent, oneLine: advice.for_agent, ...(practice ? { practice } : {}),
    label: completeLabel && label.length > 80 ? prefix + (first.pull ? "PR #" + first.pull : "Project guidance")
      : label.slice(0, 80).trimEnd(),
    source: { type, ref: recentLink(first, plan), quote, text: first.text }, evidenceClass: type,
    evidence: [...links], anchors: { scope }, checks };
  return { proposal, id, item, groups: [...reviews.values()].map(group => ({ ...group, complete: true })), links: [...links] };
}

/** A file scope needs a witness in the same pinned index the gate checks. */
export function retainRecentScopes(proposal: Proposal, indexed: ReadonlySet<string>): Proposal {
  const scope = proposal.anchors?.scope;
  if (!scope || scope.includes("**")) return proposal;
  const proven = scope.filter(path => indexed.has(path));
  // Keep a wholly unproven scope for the gate to reject and diagnose.
  if (!proven.length || proven.length === scope.length) return proposal;
  return { ...proposal, anchors: { ...proposal.anchors, scope: proven },
    checks: proposal.checks?.filter(check => check.kind !== "scope" || indexed.has(check.target.glob)) };
}

function recentLink(source: RecentFinding["citations"][number]["source"], plan: LearningPlan): string {
  if (source.kind === "revert" && source.candidate) {
    const commit = source.candidate.id.slice("git:revert:".length);
    return `https://${plan.source.host}/${plan.source.slug}/${plan.source.host === "gitlab.com" ? "-/" : ""}commit/${commit}`;
  }
  if (source.kind !== "adr" && source.kind !== "doc" || !source.path) return source.link;
  const path = source.path.split("/").map(encodeURIComponent).join("/");
  const fragment = source.link.split("#", 2)[1];
  return `https://${plan.origin.host}/${plan.origin.slug}/${plan.origin.host === "gitlab.com" ? "-/" : ""}blob/${plan.head}/${path}${fragment ? "#" + fragment : ""}`;
}

/** Send quotes about submission to the normal writer with their original evidence. */
export function recentProcess(findings: readonly RecentFinding[]) {
  const candidates: Candidate[] = [], observations: Observation[] = [];
  for (const item of findings) for (const { source, quote } of item.citations) {
    const kind = source.candidate?.kind ?? (source.kind === "closed" ? "closed-pr" : "conversation");
    const hash = source.hash ?? source.candidate?.hash ?? sourceDigest(source.text);
    const id = "recent:" + (source.node ?? source.candidate?.id ?? hash);
    const candidate = newCandidate({ ...source.candidate, id, kind, hash, text: source.text,
      at: source.at, link: source.link, path: source.path, pull: source.pull, changedPaths: source.paths,
      ...(kind === "closed-pr" && source.node && source.hash && source.writeVerified === true ? {
        lines: [{ id: source.node, hash, at: source.at, role: "maintainer" as const, text: source.text, writeVerified: true as const }],
      } : {}),
      nodeIds: source.node ? [source.node] : [], reviewers: [] }, { actedOn: source.actedOn });
    candidates.push(candidate);
    observations.push({
      id: sourceDigest(JSON.stringify([id, quote, item.for_agent])), source: { id, link: source.link, hash, node: source.node },
      at: source.at, pull: source.pull, sourceKind: kind, quote, norm: item.for_agent, why: item.why,
      kind: "process", scope: "repo", form: "decision", stated_as_rule: false, response: source.actedOn ? "changed" : "unknown",
    });
  }
  return { candidates, observations };
}
