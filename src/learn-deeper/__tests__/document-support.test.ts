import { expect, it } from "vitest";
import { documentSupport } from "../document-support.js";
import { newCandidate } from "../harvest/evidence.js";
import { docsParts, parseDocs } from "../norm-writer.js";
import type { ProofResult } from "../prove.js";
import { sourceDigest } from "../source.js";

const guide = "CONTRIBUTING.md", policy = "docs/review.md";
const first = "Before changing the API, request review.";
const second = "Use the interface proposal form for API reviews.";
const other = "Only public APIs require a form.";
const text = "Before changing a public API, request review using the interface proposal form.";
function candidate(path: string, passage: string) {
  return newCandidate({ kind: "doc", id: "doc:" + path, path, text: passage, link: path, hash: sourceDigest(passage),
    at: "2026-05-01T00:00:00Z", nodeIds: [], reviewers: [], document: { headings: ["Review"], consumerUsage: false } });
}
const docs = [candidate(guide, first), candidate(policy, second + "\n\n" + other)];
const also = [{ source: policy, quote: second }, { source: policy, quote: other }];
const parse = (extra = also, current = true) => parseDocs(JSON.stringify({ rules: [
  { text, kind: "process", scope: "repo", source: guide, quote: first, also: extra },
] }), docs, [guide, policy], true, true, current);

it("keeps each obligation and exception from the verified publication sources in order", () => {
  const draft = parse().drafts[0]!;
  const quotes = draft.entry.clauses[0]!.quotes;
  expect(quotes.map(q => q.quote)).toEqual([first, second, other]);
  expect(draft.support.members.map(m => m.candidate.path)).toEqual([guide, policy]);
  const proof = { claim: text, draft: draft.entry, cluster: draft.support, quotes, pairs: [], reasons: [], scope: ["**"],
    when: [], failures: [], alternatives: [], notAlwaysFollowed: false } satisfies ProofResult;
  expect(documentSupport(draft.entry, proof)).toEqual({ support: [first, second, other], documentPaths: [guide, policy, policy] });
  expect(documentSupport(draft.entry, { ...proof, quotes: quotes.slice(0, 2) })).toBeUndefined();
  expect(documentSupport(draft.entry, { ...proof, quotes: quotes.slice(1) })).toBeUndefined();
  expect(documentSupport(draft.entry, { ...proof, claim: "Always request review." })).toBeUndefined();
  expect(documentSupport(draft.entry, { ...proof, cluster: { ...proof.cluster, members: proof.cluster.members.slice(0, 1) } })).toBeUndefined();
});

it("never borrows a passage from the wrong path or accepts a partial list", () => {
  expect(parse([{ source: guide, quote: second }]).drops).toEqual({ "quote-not-found": 1 });
  expect(parse([...also, { source: policy, quote: "Made up." }]).drafts).toHaveLength(0);
  expect(parse([...also, ...also]).drops).toEqual({ format: 1 });
  expect(parse([also[0]!, also[0]!]).drafts[0]!.entry.clauses[0]!.quotes).toHaveLength(2);
});

it("keeps old paid requests and their strict reply format unchanged", () => {
  expect(docsParts(docs, true, false)).toEqual(docsParts(docs));
  expect(docsParts(docs, true).fixed).not.toContain("include also");
  expect(docsParts(docs, true, true).fixed).toContain("include also");
  expect(parse(also, false).drops).toEqual({ format: 1 });
});
