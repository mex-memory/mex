import { expect, it } from "vitest";
import type { PinnedTree } from "../git.js";
import { gatePrompt, type GateEvidence, type GateRule } from "../norm-gate.js";
import { normPrompt, packObservations, parseNorms, writerSources } from "../norm-writer.js";
import { proveEntry } from "../prove.js";
import { routeEntry } from "../route.js";
import { candidate, fixtureAt, fixturePath, observation } from "./fixtures/observations.js";

const paths = [fixturePath, "src/other.ts"];
const quote = "Use the original dispatch key on retries";
const passage = quote + " only when the peer has not acknowledged delivery.";
const line = { id: "IC_fixture1", role: "maintainer" as const, text: passage, at: fixtureAt, path: fixturePath };
const current = candidate(1, passage, { lines: [line], prState: "merged" });
const map = new Map([[current.id, current]]);
const item = observation(1, { quote, source: { id: current.id, node: line.id, hash: current.hash, link: current.link } });
const sources = writerSources([item], map, paths);
const action = "On retries, reuse the original dispatch key only when the peer has not acknowledged delivery.";
const parse = (text: string, reason?: string, enabled = true) => parseNorms(JSON.stringify({
  norms: [{ text, reason, patternable: false, kind: "api-design", support: ["o1"], scope: [fixturePath] }],
}), [item], [], map, paths, false, true, true, true, undefined, enabled);

it("keeps the complete action on the agent line even when proof removes a reason", async () => {
  const draft = parse(action, "This reduces external billing costs.").drafts[0]!;
  expect(draft.entry.claim).toBe(action);
  expect(draft.entry.why).toBe("This reduces external billing costs.");
  const proof = await proveEntry(draft.entry, draft.support, {
    tree: { root: process.cwd(), paths: () => paths } as unknown as PinnedTree, check: { projectPath: "." }, gaps: new Set(),
  });
  expect(proof.reasons).toEqual([]);
  const result = routeEntry(proof, { host: "github.com", slug: "acme/transport" }, { id: "gpt", version: "1" });
  if ("dropped" in result) throw new Error(result.dropped);
  expect(result.proposal.oneLine).toBe(action);
  expect(result.proposal.text).toBe(action);
});

it("never converts a second obligation or exception into a removable explanation", () => {
  for (const tail of ["Only when the peer is offline.", "Unless the peer has acknowledged delivery.", "Use a new key otherwise."]) {
    const split = quote + ". " + tail;
    expect(parse(split).drafts).toHaveLength(0);
    expect(parse(quote, tail).drafts).toHaveLength(0);
    expect(parse(quote, "This applies only on retries.").drafts).toHaveLength(0);
    expect(parse(split, undefined, false).drafts[0]?.entry.claim).toBe(quote + ".");
  }
  expect(parse(action, "This preserves identity.", false).drafts).toHaveLength(0);
});

it("gives the writer and reviewer the same speaker's restriction, without changing the citation", () => {
  expect(sources.get(item.id)).toEqual({ file: fixturePath, context: passage });
  const older = normPrompt([item], [], false, true, { decisions: true });
  expect(older).not.toContain(passage);
  expect(older).toContain("Do not repeat a policy inventory");
  const prompt = normPrompt([item], [], false, true, { decisions: true, sources });
  expect(prompt).toContain(passage);
  expect(prompt).toContain("policies");
  const rule: GateRule = { id: "one", text: action, kind: "rule", route: "code-rule", source: "review",
    scope: [fixturePath], support: [quote] };
  const evidence: GateEvidence = { manifests: [], configs: [], workflows: [], instructions: [], earlier: [], drafts: [], named: new Map() };
  expect(gatePrompt([rule], evidence)).not.toContain(passage);
  const target = gatePrompt([{ ...rule, contexts: [passage] }], evidence);
  expect(target).toContain(JSON.stringify([quote]));
  expect(target).toContain(JSON.stringify([[1, passage]]));
  expect(gatePrompt([{ ...rule, contexts: ["A different review."] }], evidence)).not.toContain("A different review.");
  expect(parse(action).drafts[0]?.entry.clauses[0]?.quotes).toEqual([{ id: item.id, quote }]);
});

it("withholds changed, unsafe, clipped and unrelated speaker context", () => {
  for (const replacement of [
    { ...line, id: "IC_other" }, { ...line, role: "PR author" as const }, { ...line, hash: "different" },
    { ...line, text: passage + " <private>confidential</private>" }, { ...line, text: passage + "界".repeat(200) },
    { ...line, text: "A different request." },
  ]) {
    const changed = new Map([[current.id, { ...current, lines: [replacement] }]]);
    expect(writerSources([item], changed, paths).get(item.id)?.context).toBeUndefined();
  }
  const withheld = observation(2, { sourceKind: "closed-pr", form: "decision" });
  expect(writerSources([withheld], new Map(), paths).get(withheld.id)).toEqual({ contextOnly: true });
});

it("defers an earlier instruction if the same reviewer explicitly qualifies it later", async () => {
  const reviewer = current.reviewers[0]!;
  const original = { ...line, reviewer, hash: current.hash };
  const reply = { ...original, id: "reply", at: "2026-11-16T00:00:00.000Z", text: "Only for the offline queue." };
  const get = (next: typeof reply) => {
    const evidence = { ...current, kind: "review-thread" as const, nodeIds: [original.id, next.id], lines: [original, next] };
    return writerSources([{ ...item, sourceKind: "review-thread" }], new Map([[current.id, evidence]]), paths);
  };
  const qualified = get(reply);
  expect(qualified.get(item.id)?.needsReview).toBe(true);
  expect(get({ ...reply, text: "It's fine to keep the old key." }).get(item.id)?.needsReview).toBe(true);
  for (const unchanged of [
    { ...reply, reviewer: "someone else" }, { ...reply, at: line.at }, { ...reply, text: "Looks good!" },
    { ...reply, text: "> Only for the offline queue.\n\nNo, the same instruction applies everywhere." },
    { ...reply, text: "The test is called `only for the offline queue`." },
    { ...reply, text: "```\nonly for the offline queue\n```" },
  ]) expect(get(unchanged).get(item.id)?.needsReview).toBeUndefined();
  const prompt = (data: typeof sources) => normPrompt([item], [], false, true, { decisions: true, sources: data });
  expect(prompt(qualified)).toBe(prompt(sources));
  const { entry, support } = parse(action).drafts[0]!;
  const proof = await proveEntry(entry, support, {
    tree: { root: process.cwd(), paths: () => paths } as unknown as PinnedTree, check: { projectPath: "." }, gaps: new Set(),
  });
  const route = (reviewSources?: typeof sources) => routeEntry(proof, { host: "github.com", slug: "acme/transport" },
    { id: "gpt", version: "1" }, { checkPreferences: true, reviewSources });
  expect(route(qualified)).toMatchObject({ status: "proposed", proposal: { oneLine: action } });
  expect(route(sources)).toMatchObject({ status: "active" });
  expect(route()).toMatchObject({ status: "active" });
});

it("recognizes a draft heading without treating a mention of a future ticket as a draft", () => {
  const check = (text: string) => writerSources([item], new Map([[current.id, { ...current, lines: [{ ...line, text }] }]]), paths);
  expect(check("## Draft proposal\n" + passage).get(item.id)?.needsReview).toBe(true);
  expect(check(passage + "\nSee the follow-up ticket.").get(item.id)?.needsReview).toBeUndefined();
});

it("includes the cost of each passage in the actual writer request", () => {
  const batch = Array.from({ length: 180 }, (_, n) => observation(n));
  const options = { decisions: true, sources: new Map(batch.map(({ id }) => [id, { context: "context ".repeat(62) }])) };
  const packed = packObservations(batch, [], false, true, options);
  expect(packed.length).toBeGreaterThan(1);
  expect(packed.flat()).toHaveLength(batch.length);
  for (const group of packed) expect(normPrompt(group, [], false, true, options).length).toBeLessThanOrEqual(90_000);
});
