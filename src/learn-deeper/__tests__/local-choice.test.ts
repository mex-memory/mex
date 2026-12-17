import { describe, expect, it, vi } from "vitest";
import { localChoices } from "../local-choice.js";
import { normPrompt, packObservations, parseNorms } from "../norm-writer.js";
import { proveEntry } from "../prove.js";
import { routeEntry } from "../route.js";
import { candidate, fixtureAt, observation } from "./fixtures/observations.js";
import type { Candidate } from "../harvest/types.js";
import type { Observation } from "../triage.js";
import type { PinnedTree } from "../git.js";

const file = "src/queue/dispatch.ts", sibling = "src/queue/metrics.ts";
const quote = "The old worker used `requestKey` as the `deliveryId`, merging retries.";
const confirmed = "For retry dispatch, use `attemptKey` instead of `requestKey` as the `deliveryId`.";
const text = quote + "\n\n" + confirmed + " The initial dispatch is unchanged.";
const current: Candidate = { ...candidate(42, text), kind: "pr-text", prText: text, prState: "merged",
  id: "gh:pr:42", link: "https://github.com/acme/transport/pull/42", nodeIds: ["p42"],
  changedPaths: [file, sibling, "src/queue/dispatch.test.ts", "src/admin/users.ts"],
  lines: [{ id: "p42", at: fixtureAt, text, role: "maintainer (PR author)" }] };
const item = observation(42, { source: { id: current.id, link: current.link, node: "p42", hash: current.hash },
  sourceKind: "pr-text", norm: "Use attemptKey as deliveryId rather than requestKey for retries.",
  quote, why: "avoid merging retries", stated_as_rule: false, scope: ["src/queue/"], form: "decision", kind: "pitfall" });
const paths = [...current.changedPaths!, "src/queue/other.ts"];
const code = "dispatch({ deliveryId: job.attemptKey })";
const tree = { root: process.cwd(), paths: () => paths, readMany: vi.fn(async (files: readonly string[]) =>
  files.map(path => path === sibling ? "const deliveryId = log.attemptKeys" : code)) };
const sources = (changes: Partial<Candidate> = {}) => new Map([[current.id, { ...current, ...changes }]]);
const row = { text: "For retry dispatch, use `attemptKey` instead of `requestKey` as the `deliveryId`.",
  support: ["o1"], kind: "pitfall", scope: [file], localQuote: confirmed, patternable: false };

describe("file-scoped choices from a maintainer's merged PR", () => {
  it("checks the same author, revision, quote, affected area and current identifiers", async () => {
    const choices = await localChoices([item], sources(), tree);
    expect(choices.get(item.id)?.sites).toEqual([{ file, terms: ["deliveryId", "attemptKey"] }]);
    expect(tree.readMany).toHaveBeenCalledWith([file, sibling]);
    for (const line of ["deliveryId: noop(),\nattemptKey: noop(),", "deliveryId = 1; attemptKey = 2;",
      "// deliveryId: job.attemptKey", "log('deliveryId: job.attemptKey')", "dispatch({deliveryId: job.attemptKeys})"]) {
      expect((await localChoices([item], sources(), { ...tree, readMany: async files => files.map(() => line) })).size).toBe(0);
    }
    for (const change of [
      { prState: "closed" as const }, { hash: "edited" }, { nodeIds: ["other"] }, { lines: [] }, { pull: 43 },
      { changedPaths: [sibling] }, { changedPaths: ["src/admin/users.ts"] }, { changedPaths: ["src/queue/dispatch.test.ts"] },
    ]) expect((await localChoices([item], sources(change), tree)).size).toBe(0);
    for (const change of [{ scope: "repo" }, { response: "disputed" }, { stated_as_rule: true }, { quote: "Absent." },
      { norm: "Use attemptKey." }, { sourceKind: "closed-pr" }] as Partial<Observation>[]) {
      expect((await localChoices([{ ...item, ...change }], sources(), tree)).size).toBe(0);
    }
    for (const extra of [" ".repeat(1600), " <private>internal</private>"]) {
      const body = text + extra;
      const changed = sources({ text: body, prText: body, lines: [{ ...current.lines![0]!, text: body }] });
      expect((await localChoices([item], changed, tree)).size).toBe(0);
    }
  });

  it("requires an exact local quote, a specific action and only verified files, with no enforcement", async () => {
    const choices = await localChoices([item], sources(), tree);
    const parse = (changes: Record<string, unknown>, enabled = true) => parseNorms(
      JSON.stringify({ norms: [{ ...row, ...changes }] }), [item], [], sources(), paths, false, true, true, enabled, enabled ? choices : undefined);
    expect(parse({}, false).drafts).toEqual([]);
    for (const changes of [{ localQuote: undefined }, { localQuote: "Never repeat a dispatch." }, { localQuote: "initial dispatch is unchanged" },
      { scope: [sibling] }, { scope: [file, sibling] }, { scope: "repo" }, { scope: ["src/queue/**"] },
      { text: "Use attemptKey." }, { follow: [sibling] }, { patternable: true }, { support: ["o1", "o1"] },
      { check: {} }, { alternatives: [] }, { refusal: "r1" }]) expect(parse(changes).drafts, JSON.stringify(changes)).toEqual([]);
    const draft = parse({}).drafts[0]!;
    expect(draft.localContext).toBe(text);
    expect(draft.patternable).toBe(false);
    expect(draft.entry.when).toEqual([]);
    const proof = await proveEntry(draft.entry, draft.support, { tree: tree as unknown as PinnedTree,
      check: { projectPath: "." }, gaps: new Set() });
    const result = routeEntry(proof, { host: "github.com", slug: "acme/transport" }, { id: "gpt", version: "1" });
    if ("dropped" in result) throw new Error(result.dropped);
    expect(result.proposal.source.quote).toBe(confirmed);
    expect(result.proposal.anchors?.scope).toEqual([file]);
    expect(result.proposal.anchors?.when ?? []).toEqual([]);
  });

  it("only puts the full passage in its own batch and counts the extra evidence when packing", async () => {
    const many = Array.from({ length: 192 }, (_, i) => ({ ...item, id: "id" + i, why: "preserve each separate retry ".repeat(9) }));
    const choices = await localChoices(many, sources(), tree);
    expect(choices.size).toBe(8);
    const options = { choices, decisions: true };
    const batches = packObservations(many, [], false, true, options);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toHaveLength(many.length);
    for (const batch of batches) {
      const prompt = normPrompt(batch, [], false, true, options);
      expect(prompt.length).toBeLessThanOrEqual(90_000);
      expect(prompt.includes("localQuote")).toBe(batch.some(x => choices.has(x.id)));
    }
    const old = normPrompt([item], [], false, true);
    expect(old).toContain("Work in two steps");
    expect(old).not.toContain("localQuote");
    expect(normPrompt([item], [], true, true, options)).toBe(normPrompt([item], [], true, true));
  });
});
