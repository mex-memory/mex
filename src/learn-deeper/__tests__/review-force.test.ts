import { describe, expect, it } from "vitest";
import { claimHash } from "../../knowledge/state.js";
import type { Candidate } from "../harvest/types.js";
import type { Draft } from "../norm-writer.js";
import type { RecentFinding } from "../recent-decisions.js";
import { recentProposal } from "../recent-publication.js";
import { reviewAdvice } from "../review-force.js";
import { qualifyReviewDrafts } from "../review-target.js";

const passage = (text: string) => ({ text, quote: text });
const claim = "When adding parser tests, put them in a separate suite.";
const idea = "What about putting them in a separate suite?";
const expected = "When adding parser tests, consider putting them in a separate suite.";

function fixture() {
  const key = claimHash(claim).slice(7);
  const line = { id: "a", hash: "h", role: "maintainer", text: idea };
  const candidate = { id: "p", kind: "review-thread", pull: 2, prState: "merged", link: "l", nodeIds: ["a"], lines: [line] };
  const observation = { source: { id: "p", link: "l", node: "a", hash: "h" }, sourceKind: "review-thread", pull: 2, quote: idea };
  const entry = { claim, why: "", cluster: key, when: [], kind: "rule", route: "code-rule",
    clauses: [{ text: claim, quotes: [{ id: "o", quote: idea }] }] };
  const support = { source: "review", key, observations: [observation] };
  const draft = { entry, support, patternable: false } as unknown as Draft;
  const sources = new Map([["p", candidate as unknown as Candidate]]);
  const apply = (retired: string[] = [], known: string[] = [], blocked?: (key: string) => boolean) =>
    qualifyReviewDrafts([draft], sources, new Set(known), new Set(retired), new Map(), blocked);
  return { draft, line, observation, apply };
}

describe("the strength of review advice", () => {
  it("qualifies an exact suggestion before proof and keeps its quotes and condition", () => {
    const { draft, apply } = fixture();
    const before = structuredClone(draft.entry.clauses[0]!.quotes);
    apply();
    expect(draft.entry.claim).toBe(expected);
    expect(draft.entry.cluster).toBe(claimHash(expected).slice(7));
    expect(draft.support.key).toBe(draft.entry.cluster);
    expect(draft.entry.clauses).toEqual([{ text: expected, quotes: before }]);
    expect(draft.entry.when).toEqual([]);
  });

  it("keeps a separate explanatory clause under proof when uncertainty precedes the excerpt", () => {
    const { draft, observation, line, apply } = fixture();
    const quote = "putting them in a separate suite";
    observation.quote = quote;
    line.text = "In theory a separate suite could help. I was wondering about " + quote;
    const why = "This keeps examples short.";
    draft.entry.why = why;
    draft.entry.clauses[0]!.quotes[0]!.quote = quote;
    draft.entry.clauses.push({ text: why, quotes: draft.entry.clauses[0]!.quotes });
    const clause = structuredClone(draft.entry.clauses[1]);
    apply();
    expect(draft.entry.claim).toBe(expected);
    expect(draft.entry.clauses[1]).toEqual(clause);
    expect(draft.entry.why).toBe(why);
    for (const before of [
      "In theory this causes failures. ",
      "In theory a separate suite could help.\n\n",
      "In theory a separate suite could help. Please proceed with ",
    ]) expect(reviewAdvice(claim, [{ text: before + quote, quote }])).toBe(claim);
  });

  it("keeps mandatory or multi-sentence reasons out of the suggestion rewrite", () => {
    for (const why of ["This must pass.", "This reduces risk. Delete the fixture.", "This matters; use mocks."]) {
      const { draft, apply } = fixture();
      draft.entry.why = why;
      draft.entry.clauses.push({ text: why, quotes: draft.entry.clauses[0]!.quotes });
      apply();
      expect(draft.entry.claim).toBe(claim);
    }
  });

  it("respects stale or disputed evidence, identities and enforceable patterns", () => {
    for (const edit of [
      (x: ReturnType<typeof fixture>) => { x.line.hash = "other"; },
      (x: ReturnType<typeof fixture>) => { x.draft.support.observations[0]!.response = "disputed"; },
      (x: ReturnType<typeof fixture>) => { x.draft.patternable = true; },
      (x: ReturnType<typeof fixture>) => { x.draft.entry.follow = ["docs/**/*"]; },
      (x: ReturnType<typeof fixture>) => { x.draft.support.earlier = "already"; },
    ]) {
      const x = fixture();
      edit(x);
      x.apply();
      expect(x.draft.entry.claim).toBe(claim);
    }
    for (const id of [claimHash(claim), claimHash(expected)]) {
      const x = fixture();
      x.apply([id]);
      x.apply([], [id]);
      expect(x.draft.entry.claim).toBe(claim);
    }
  });

  it("cannot bypass a refusal on an original producer key when only a longer body was tombstoned", () => {
    const { draft, apply } = fixture();
    const before = structuredClone(draft);
    const skipped = apply([claimHash(claim + " This keeps suites small.")], [], key => key === claimHash(claim).slice(7));
    expect(skipped).toEqual(new Set([before.support.key]));
    expect(draft).toEqual(before);
  });

  it("does not fall back to the stronger wording after the suggestion was saved or retired", () => {
    const hash = claimHash(expected);
    const { draft, apply } = fixture();
    const skipped = new Set([draft.support.key]);
    expect(apply([hash])).toEqual(skipped);
    expect(apply([], [hash])).toEqual(skipped);
    expect(apply([], [], key => key === hash.slice(7))).toEqual(skipped);
    expect(draft.entry.claim).toBe(claim);
  });

  it("preserves a direct polite request, mixed evidence and multiple imperatives", () => {
    expect(reviewAdvice(claim, [passage("Could we put them in a separate suite?")])).toBe(claim);
    expect(reviewAdvice(claim, [passage(idea), passage("New tests must live separately.")])).toBe(claim);
    const two = "Use mocks and keep fixtures in a separate file.";
    expect(reviewAdvice(two, [passage(idea)])).toBe(two);
    const bundled = "Use `mocks` and delete `fixtures`.";
    expect(reviewAdvice(bundled, [passage(idea)])).toBe(bundled);
    expect(reviewAdvice(claim, [passage("What about putting them in the suite? Please do it.")])).toBe(claim);
  });

  it("keeps a closed review objection distinct from its proposed remedy, preserving id and proof", () => {
    const citations = ["No retry here. I would leave the timeout configurable.", "What about making the timeout configurable?"]
      .map((text, i) => ({ quote: text, source: { text, node: "n" + i, hash: "h" + i, writeVerified: true, pull: 1,
        at: "2026-01-01", kind: "closed", where: "thread", cite: true, link: "https://github.com/org/repo/pull/1", paths: ["a.ts"] } }));
    const item = { citations, headline: "Configurable timeouts", for_agent: "Avoid retries; let callers configure the timeout.",
      why: "Callers should configure the timeout." } as unknown as RecentFinding;
    const make = (on = false) => recentProposal(item, { source: { host: "github.com", slug: "org/repo" } } as
      Parameters<typeof recentProposal>[1], {} as Parameters<typeof recentProposal>[2], () => true, true, on)!;
    const old = make(), next = make(true);
    expect(old.proposal.oneLine).toBe(item.for_agent);
    expect(next.proposal.oneLine).toBe("Avoid retries; consider letting callers configure the timeout.");
    expect(next.proposal.text).toBe(next.proposal.oneLine);
    expect(next.proposal.checks).toEqual(old.proposal.checks);
    expect(next.proposal.source).toEqual(old.proposal.source);
    expect(next.id).toBe(old.id);
    expect(next.proposal.practice).toBeUndefined();
    citations[0]!.source.writeVerified = false;
    expect(make(true).proposal.oneLine).toBe(item.for_agent);
  });
});
