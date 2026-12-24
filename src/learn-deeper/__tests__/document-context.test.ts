import { expect, it } from "vitest";
import { documentSupport, withDocumentContext } from "../document-support.js";
import type { PinnedTree } from "../git.js";
import { newCandidate } from "../harvest/evidence.js";
import { completeInstructionParagraph } from "../lesson-text.js";
import { parseDocs } from "../norm-writer.js";
import { proveEntry } from "../prove.js";
import { routeEntry } from "../route.js";
import { sourceDigest } from "../source.js";

const file = "docs/tests.md";
const first = "The worker measures its deadline with a monotonic clock.";
const second = "A stub that only changes wall time does not advance that clock.";
const last = "Stub the monotonic clock too if you are testing that deadline.";
const paragraph = [first, second, last].join(" ");
const quotes = [last, first, second];
const claim = "When testing worker deadlines, stub the monotonic clock because changing only wall time does not advance it.";
const tree = { paths: () => [file], root: process.cwd() } as unknown as PinnedTree;

it.each([
  "Use `anyhow!(<SOME MESSAGE>)` for ad hoc errors.",
  'Use `scan("🚀。 naïve? Oui! 中")` in parser tests.',
  "Use ``a. `b`? End!`` as the sample input.",
  "Use the default input for parser tests.",
])("keeps the whole instruction before a separate explanation: %s", instruction => {
  const why = "This keeps the examples consistent.";
  const text = instruction + " " + why;
  const doc = newCandidate({ kind: "doc", id: "doc:" + file, path: file, text, link: file, hash: sourceDigest(text),
    at: "2026-05-01T00:00:00Z", nodeIds: [], reviewers: [], document: { headings: ["Tests"], consumerUsage: false } });
  const rules = [{ text, kind: "tests", scope: "repo", source: file, quote: instruction }];
  const draft = parseDocs(JSON.stringify({ rules }), [doc], [file], true, true, true).drafts[0];
  expect(draft?.entry).toMatchObject({ claim: instruction, why });
});

async function example() {
  const text = "The worker runs background tasks.\n\n" + paragraph;
  const doc = newCandidate({ kind: "doc", id: "doc:" + file, path: file, text, link: file, hash: sourceDigest(text),
    at: "2026-05-01T00:00:00Z", nodeIds: [], reviewers: [], document: { headings: ["Tests"], consumerUsage: false } });
  const reply = { rules: [{ text: claim, kind: "tests", scope: "repo", source: file, quote: last,
    also: [first, second].map(quote => ({ source: file, quote })) }] };
  const { entry, support } = parseDocs(JSON.stringify(reply), [doc], [file], true, true, true).drafts[0]!;
  const proof = await proveEntry(entry, support, { tree, check: { projectPath: tree.root } });
  return { entry, proof };
}

it("retains preceding explanations only for the gate and complete source checks", async () => {
  const { entry, proof } = await example();
  expect(proof.quotes.map(q => q.quote)).toEqual([last]);
  expect(documentSupport(entry, proof)).toBeUndefined();
  const restored = withDocumentContext(entry, proof);
  expect(restored).toEqual({ ...proof, quotes: entry.clauses[0]!.quotes });
  expect(documentSupport(entry, restored)).toEqual({ support: quotes, documentPaths: quotes.map(() => file) });
  const route = routeEntry(restored, { host: "github.com", slug: "acme/app" }, { id: "best", version: "test" });
  if ("dropped" in route) throw new Error(route.dropped);
  expect(route.proposal.source.quote).toBe(last);
  expect(route.proposal.oneLine).toBe(claim);
  expect(route.proposal.anchors?.when).toBeUndefined();
  expect(route.proposal.checks?.filter(c => c.kind === "quote")).toEqual(quotes.map(exact =>
    expect.objectContaining({ role: "complete", target: expect.objectContaining({ file, exact }) })));
  expect(proof.quotes.map(q => q.quote)).toEqual([last]);
});

it("cannot create proof, rescue a different source, supply another action, or allow hand-in", async () => {
  const { entry, proof } = await example();
  for (const changed of [
    { ...proof, dropped: "declined" }, { ...proof, failures: ["unverified"] }, { ...proof, quotes: [] },
    { ...proof, quotes: [{ id: "other", quote: last }] }, { ...proof, claim: "Always stub both clocks." },
    { ...proof, cluster: { ...proof.cluster, source: "review" as const } },
  ]) expect(withDocumentContext(entry, changed)).toBe(changed);
  expect(withDocumentContext({ ...entry, route: "process-rule" }, proof)).toBe(proof);
  const wrong = entry.clauses[0]!.quotes.map((q, i) => i === 1 ? { ...q, id: "doc:other" } : q);
  expect(withDocumentContext({ ...entry, clauses: [{ text: claim, quotes: wrong }] }, proof)).toBe(proof);
});

it("rejects gaps, orphan conditions, follow-ons, duplicate matches, altered operands and unrelated actions", () => {
  expect(completeInstructionParagraph(paragraph, quotes, claim)).toBe(true);
  expect(completeInstructionParagraph(paragraph, [last, first], claim)).toBe(false);
  expect(completeInstructionParagraph(paragraph, [first, last, second], claim)).toBe(false);
  expect(completeInstructionParagraph(paragraph, quotes, claim.replace("When testing worker deadlines, ", ""))).toBe(false);
  expect(completeInstructionParagraph(paragraph, quotes, claim.replace("does not", "does"))).toBe(false);
  expect(completeInstructionParagraph(paragraph, quotes, "Always " + claim)).toBe(false);
  for (const text of [first + "\n\n" + paragraph, paragraph + " Unless the task has expired.",
    paragraph + "\n\n- Except for legacy workers.", first + "\n\n" + second + " " + last,
    "Before deployment, " + paragraph, paragraph.replace("only", "usually")]) {
    expect(completeInstructionParagraph(text, quotes, claim)).toBe(false);
  }
  for (const start of ["Delete the clock first.", "Only use this for tests.", "If the clock is paused, wait.",
    "The worker compares two spaces in `x  y`."]) {
    expect(completeInstructionParagraph([start, second, last].join(" "), [last, start, second], claim)).toBe(false);
  }
});
