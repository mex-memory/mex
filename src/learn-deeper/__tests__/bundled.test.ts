import { expect, it } from "vitest";
import { bundledDrafts, keptRepairs, splitBundledNorm } from "../bundled.js";
import type { GateRule } from "../norm-gate.js";
import type { Draft } from "../norm-writer.js";
import type { ProofResult } from "../prove.js";

const joined = "Read history only through `listForView`. Take tokens only through `RotatingConnectionTokenService`.";
const oneSentence = "Read history only through `listForView` and take tokens only through `RotatingConnectionTokenService`.";

it("does not turn a directory description or an inherited condition into a separate rule", () => {
  const layout = "Put adapter documentation in `docs/` and serverless edge functions for custom logic in `functions/`.";
  expect(splitBundledNorm(layout)).toBeUndefined();
  expect(splitBundledNorm(layout, false)).toHaveLength(2);
  expect(splitBundledNorm("When changing `docs/`, refresh `index.json` and update `guide.md`.")).toBeUndefined();
  expect(splitBundledNorm("Use `a and b` and register `c`.")).toBeUndefined();
  expect(splitBundledNorm("Read `state.json` and update `output.log` unless offline.")).toBeUndefined();
  expect(splitBundledNorm("Update `history.md` and regenerate `api.json`.")).toHaveLength(2);
});

it("splits a bundled norm into one action each and drops one that cannot be split", () => {
  expect(splitBundledNorm(joined)).toEqual([
    "Read history only through `listForView`.",
    "Take tokens only through `RotatingConnectionTokenService`.",
  ]);
  expect(splitBundledNorm(oneSentence)?.map(part => part.includes("`"))).toEqual([true, true]);
  expect(splitBundledNorm("Add a changelog fragment because the notes are generated from it.")).toBeUndefined();
  expect(splitBundledNorm("Prefer the shared helper and keep the tests nearby.")).toBeUndefined();
  expect(splitBundledNorm("Keep the tests green.")).toBeUndefined();
});

it("keeps each part's sources and drops a part the repair gate does not keep", () => {
  const support = { key: "cluster", source: "review" as const, members: [], pulls: [4, 9], reviewers: 1, reviewerKeys: ["r"],
    support: 2, commits: [], observations: [] };
  const draft = { entry: { cluster: "cluster", route: "code-rule", kind: "rule", claim: joined, why: "",
    clauses: [], scope: ["src/queue.ts"], when: [], aliases: [] }, support, patternable: false } as Draft;
  const proof = { cluster: support, draft: draft.entry, pairs: [], claim: joined, reasons: [], quotes: [{ id: "q", quote: joined }],
    scope: ["src/queue.ts"], when: [], notAlwaysFollowed: false, alternatives: [], failures: [] } as ProofResult;
  const rule = { id: "cluster", text: joined, kind: "rule", route: "code-rule", scope: ["src/queue.ts"], source: "review" } as GateRule;
  const parts = bundledDrafts(proof, draft, rule);
  expect(parts).toHaveLength(2);
  expect(parts!.map(part => part.proof.cluster.key)).toEqual(["cluster:1", "cluster:2"]);
  expect(parts!.every(part => part.proof.quotes[0]?.quote === joined && part.proof.cluster.pulls.join() === "4,9")).toBe(true);
  expect(parts!.every(part => part.draft.entry.scope[0] === "src/queue.ts")).toBe(true);
  expect(new Set(parts!.map(part => part.rule.id)).size).toBe(2);
  const verdicts = new Map([[parts![0]!.rule.id, "keep" as const], [parts![1]!.rule.id, "drop-bundled" as const]]);
  expect(keptRepairs(parts!, verdicts, part => part.rule.id).map(part => part.rule.id)).toEqual([parts![0]!.rule.id]);
  expect(keptRepairs(parts!, new Map(), part => part.rule.id)).toEqual([]);
  expect(bundledDrafts(proof, draft, { ...rule, text: "Prefer the shared helper and keep the tests nearby." })).toBeUndefined();
});
