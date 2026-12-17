import { expect, it } from "vitest";
import { newCandidate } from "../harvest/evidence.js";
import { parseDocs } from "../norm-writer.js";
import { bundledDrafts } from "../bundled.js";
import type { ProofResult } from "../prove.js";
import { sourceDigest } from "../source.js";

const action = "Run the formatter before submitting.";
const source = "CONTRIBUTING.md";
const heading = "Before submitting (if applicable)";
function parse(claim: string, options: { heading?: string; legacy?: boolean; plain?: boolean } = {}) {
  const text = "- [ ] " + action + "\n\nRun the formatter after installing the tools.";
  const passage = options.plain ? "Run the formatter after installing the tools." : action;
  const candidate = newCandidate({ kind: "doc", text, id: "doc:steps", path: source, link: source,
    hash: sourceDigest(text), at: "2026-05-01T00:00:00Z", nodeIds: [], reviewers: [],
    document: { headings: [options.heading ?? heading, "Documentation"], consumerUsage: false } });
  const rules = [{ text: claim, kind: "process", scope: "repo", source, quote: passage }];
  return parseDocs(JSON.stringify({ rules }), [candidate], [source], true, !options.legacy).drafts[0];
}

it("keeps the checklist condition in the claim, proof and identity but leaves the quote intact", () => {
  const previous = parse(action, { legacy: true })!, current = parse(action)!;
  expect(previous.entry.claim).toBe(action);
  expect(current.entry.claim).toBe("If applicable, run the formatter before submitting.");
  expect(current.entry.clauses[0]).toMatchObject({ text: current.entry.claim, quotes: [{ quote: action }] });
  expect(current.entry.check).toBeUndefined();
  expect(current.support.key).not.toBe(previous.support.key);
  expect(parse(current.entry.claim)?.entry.claim).toBe(current.entry.claim);
});

it("does not qualify another paragraph, unrelated headings or make pasted comments actionable", () => {
  expect(parse(action, { plain: true })?.entry.claim).toBe(action);
  expect(parse(action, { heading: "Required actions" })?.entry.claim).toBe(action);
  expect(parse("Maybe run the formatter.")).toBeUndefined();
});

it("keeps inherited conditions on every action sent back to the gate after a split", () => {
  const draft = parse(action)!;
  const { entry } = draft;
  const proof = { draft: entry, cluster: draft.support, claim: entry.claim, reasons: [], pairs: [],
    quotes: [], scope: entry.scope, when: [], failures: [], alternatives: [], notAlwaysFollowed: false } satisfies ProofResult;
  const parts = bundledDrafts(proof, draft, { id: entry.cluster, source: "docs", kind: "rule",
    route: entry.route, text: entry.claim + " Update the release notes.", scope: entry.scope });
  expect(parts?.map(item => item.rule.text)).toEqual([entry.claim, "If applicable, update the release notes."]);
  expect(parts?.map(item => item.proof.claim)).toEqual(parts?.map(item => item.rule.text));
});
