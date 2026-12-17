import { expect, it } from "vitest";
import { parseNorms } from "../norm-writer.js";
import { sourceDigest } from "../source.js";
import type { Observation } from "../triage.js";
import { candidate, fixtureNorm, fixturePath, observation } from "./fixtures/observations.js";

const paths = [fixturePath, "src/other.ts", "README.md"];
const review = observation(1, { sourceKind: "review-thread", response: "changed" });
const second = observation(2, { sourceKind: "review-summary", response: "agreed" });
const closed = observation(3, { sourceKind: "closed-pr", form: "decision", response: "agreed" });
const input = { text: fixtureNorm, scope: [fixturePath], kind: "api-design", patternable: false };

function read(items: Observation[], overrides = {}, independent = true, excerpts = new Map<number, string>()) {
  const candidates = new Map(items.map(item => {
    const text = excerpts.get(item.pull!) ?? item.quote;
    const current = candidate(item.pull!, text, { id: item.source.id, kind: item.sourceKind,
      prState: item.sourceKind === "closed-pr" ? "closed" : "merged",
      lines: [{ id: item.source.node!, text, hash: sourceDigest(text), role: "maintainer",
        at: item.at, writeVerified: item.writeVerified }] });
    return [current.id, current] as const;
  }));
  const support = items.map(item => item.id);
  return parseNorms(JSON.stringify({ norms: [{ ...input, support, ...overrides }] }),
    items, [], candidates, paths, false, true, true, true, undefined, independent);
}

it("can recover an independently cited instruction without attributing it to a closed PR", () => {
  const mixed = [closed, review, second];
  expect(read(mixed, {}, false).drops).toEqual({ "decision-evidence": 1 });
  const result = read(mixed);
  expect(result.drafts).toHaveLength(1);
  expect(result).toEqual(read([review, second]));
  expect(result.drafts[0]!.support).toMatchObject({ support: 2, reviewers: 2 });
  expect(new Set(result.drafts[0]!.support.pulls)).toEqual(new Set([1, 2]));
  expect(JSON.stringify(result)).not.toContain(closed.id);
});

it("rechecks the one-review admission rules with no credit for a redundant closed PR", () => {
  const only = { ...review, stated_as_rule: false, scope: ["src/"] };
  const action = "Use `queueTransport` for retry dispatch.";
  const one = { ...only, norm: action, quote: action, source: { ...only.source, hash: sourceDigest(action) } };
  const extra = { ...closed, norm: action, quote: action, source: { ...closed.source, hash: sourceDigest(action) } };
  expect(read([one], { text: action, scope: ["src/"] }).drops).toEqual({ support: 1 });
  expect(read([one, extra], { text: action, scope: ["src/"] }).drafts).toEqual([]);
  expect(read([review, closed])).toEqual(read([review]));
  expect(read([review, closed]).drafts[0]?.support.support).toBe(1);
});

it("will not remove a disagreement, qualifier, issue or the sole evidence for an instruction", () => {
  for (const patch of [
    { response: "disputed" }, { quote: "Do not use `queueTransport` for retry dispatch in `src/queue.ts`." },
    { quote: "Use `queueTransport` only for local retries." }, { sourceKind: "issue" },
  ] as Partial<Observation>[]) {
    expect(read([review, second, { ...closed, ...patch }]).drafts).toEqual([]);
  }
  expect(read([{ ...review, response: "disputed" }, second, closed]).drafts).toEqual([]);
  expect(read([review, second, closed], { text: "Always use `queueTransport` for every dispatch." }).drafts).toEqual([]);
  expect(read([review, second, closed], { text: fixtureNorm + " Also reset the cache." }).drafts).toEqual([]);
  expect(read([closed]).drafts).toEqual([]);
});

it("does not inherit a broader scope or new obligations from the excluded source", () => {
  for (const extra of [{ scope: ["src/"] }, { scope: [fixturePath, "src/other.ts"] }, { scope: "repo" },
    { follow: ["src/other.ts"] }, { patternable: true }, { check: {} }]) {
    expect(read([review, second, closed], extra).drafts).toEqual([]);
  }
});

it("does not clip away a condition in either quoted source or trust a changed comment", () => {
  const text = fixtureNorm + " Except when the queue is offline.";
  for (const item of [review, closed]) {
    const sources = new Map([[item.pull!, text]]);
    expect(read([review, closed], {}, true, sources).drafts).toEqual([]);
    const rows = [review, closed].map(row => row !== item ? row : { ...row, source: { ...row.source, hash: sourceDigest(text) } });
    expect(read(rows, {}, true, sources).drafts).toEqual([]);
  }
});

it("retains verified, contrastive closed-PR evidence on the original path", () => {
  const quote = "We decided against the old transport because it loses retries.";
  const valid = { ...closed, quote, writeVerified: true as const, source: { ...closed.source, hash: sourceDigest(quote) } };
  const result = read([review, valid]);
  expect(result).toEqual(read([review, valid], {}, false));
  expect(result.drafts[0]?.support.support).toBe(2);
});