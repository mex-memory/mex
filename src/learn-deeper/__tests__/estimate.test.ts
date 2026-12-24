import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { PinnedTree } from "../git.js";
import { BYTES_PER_TOKEN, censusFor, estimateCensus, harvestRawCeiling, projectHarvestSpend, type Census } from "../harvest/estimate.js";
import { leftOutLines, rankCandidates } from "../harvest/evidence.js";
import { harvestBatch, previewHarvest, type HarvestPlan } from "../harvest/index.js";
import { quoteCeiling } from "../plan.js";
import { packUnits, prUnits } from "../pr-units.js";
import { triageParts, triagePrompt } from "../triage.js";
import { promptText } from "../prompt-parts.js";
import { candidate, fixtureAt, fixturePath } from "./fixtures/observations.js";

// Successful Codex backfills from the two recorded evaluations. Usage includes
// input, output and cache tokens for the learning calls.
const runs: { repo: string; real: number; oldEstimate: number; census: Census }[] =
  JSON.parse(readFileSync(new URL("fixtures/harvest/recorded-spend.json", import.meta.url), "utf8"));

it("forecasts recorded Codex spend while retaining the original hard ceilings", () => {
  expect(runs).toHaveLength(18);
  const ratios = runs.map(({ repo, real, oldEstimate, census }) => {
    const { total, ceiling } = estimateCensus(census, "codex");
    const ratio = real / total;
    expect(ratio, repo).toBeGreaterThanOrEqual(0.6);
    expect(ratio, repo).toBeLessThanOrEqual(1.4);
    expect(real * 1.2, repo).toBeLessThanOrEqual(ceiling);
    expect(ceiling, repo).toBe(quoteCeiling(oldEstimate));
    return ratio;
  }).sort((a, b) => a - b);
  const middle = ratios.length / 2;
  const median = (ratios[middle - 1]! + ratios[middle]!) / 2;
  expect(median).toBeGreaterThanOrEqual(0.85);
  expect(median).toBeLessThanOrEqual(1.15);
});

it("measures UTF-8 triage savings from the calibrated layout and keeps the existing ceiling", () => {
  const hunk = " const label = '界';\n".repeat(140);
  const change = candidate(1, undefined, { lines: ["First policy.", "Second policy."].map(text => ({
    id: text, text, at: fixtureAt, role: "maintainer", path: fixturePath, hunk,
  })) });
  const census = censusFor([change], { paths: () => [fixturePath] });
  const units = prUnits([change]);
  const saved = Buffer.byteLength(promptText(triageParts(units, 22, true)))
    - Buffer.byteLength(promptText(triageParts(units, 24, true)));
  expect(saved).toBeGreaterThan(0);
  expect(census.triagePromptBytesSaved).toBe(saved);
  const legacy = estimateCensus({ ...census, triagePromptBytesSaved: undefined }, "codex");
  const compact = estimateCensus(census, "codex");
  expect(compact.triage).toBe(legacy.triage - Math.trunc(saved / BYTES_PER_TOKEN));
  expect(compact.writer).toBeLessThan(legacy.writer);
  expect(compact.gate).toBeLessThan(legacy.gate);
  expect(compact.ceiling).toBe(legacy.ceiling);
});

it("credits the grouped header's UTF-8 savings in the quote while preserving the harvest limit", () => {
  const paths = Array.from({ length: 24 }, (_, index) => `src/core/設定/transport/adapter-${index}.ts`);
  const changes = [candidate(1, undefined, { changedPaths: paths })];
  const census = censusFor(changes, { paths: () => paths });
  const [batch] = packUnits(prUnits(changes, true));
  const before = triagePrompt(batch!.map(({ header, lines }) => ({ header, lines })));
  const after = triagePrompt(batch!);
  const saved = Buffer.byteLength(before) - Buffer.byteLength(after);
  expect(saved).toBeGreaterThan(before.length - after.length);
  expect(census.triageFileBytesSaved).toBe(saved);

  const legacy = { ...census, triageFileBytesSaved: undefined };
  for (const [agent, bytesPerToken] of [["codex", BYTES_PER_TOKEN], ["claude", 1.6], ["claude-code", 1.6]] as const) {
    expect(estimateCensus(census, agent, "harvest")).toEqual(estimateCensus(legacy, agent, "harvest"));
    const original = estimateCensus(legacy, agent);
    const saving = Math.trunc(saved / bytesPerToken);
    expect(estimateCensus(census, agent)).toEqual({ ...original, triage: original.triage - saving, total: original.total - saving });
  }
  expect(estimateCensus(census, "claude-code")).toEqual(estimateCensus(census, "claude"));
});

it("calibrates a dense Claude read without changing the harvest limit or hard ceiling", () => {
  // Counts and observed spend from a Claude backfill. The completed job cleared
  // its source snapshot, so approximate the packed sizes using the harvest limit.
  const census: Census = {
    candidates: { "review-thread": 391, conversation: 365, revert: 5, adr: 14, "pr-text": 224,
      doc: 181, "closed-pr": 62, "review-summary": 33 },
    documentBytes: 148_400, ruleWords: 178, ruleWordsPerKiB: 1.23, decisions: 100, agentFiles: 25,
    prUnits: 578, units: 597, triageBatches: 25, triageCharacters: 1_143_000, triagePromptBytesSaved: 0, docBatches: 2,
  };
  const used = 1_064_474;
  const harvest = estimateCensus(census, "claude", "harvest");
  const estimate = estimateCensus(census, "claude");
  expect(harvest.total).toBeCloseTo(960_000, -4);
  expect(Math.abs(estimate.total - used)).toBeLessThan(used * 0.03);
  expect(Math.abs(estimate.triage - 840_090)).toBeLessThan(840_090 * 0.03);
  expect(estimate.pattern + estimate.patternRepair).toBeLessThan(harvest.pattern / 4);
  expect(estimate.ceiling).toBe(harvest.ceiling);
  expect(estimateCensus(census, "codex")).toEqual(estimateCensus(census, "codex", "harvest"));
});

it("scales the Claude quote down for a short triage batch", () => {
  const census = censusFor([candidate(1)], { paths: () => [fixturePath] });
  expect(census.triageBatches).toBe(1);
  const harvest = estimateCensus(census, "claude", "harvest");
  const estimate = estimateCensus(census, "claude");
  expect(estimate.triage).toBeGreaterThan(3_000);
  expect(estimate.triage).toBeLessThan(harvest.triage / 2);
  expect(estimate.ceiling).toBe(harvest.ceiling);
});

it("keeps contributor docs the raw bound would drop when their quote still fits", async () => {
  const checkout = process.cwd(), head = "a".repeat(40), at = "2026-01-02T00:00:00.000Z";
  const adr = "docs/adr/001.md", doc = "CONTRIBUTING.md";
  const bodies = new Map([
    [adr, "# Adapter\n\n## Considered options\n\nA second transport adds a deployment boundary.\n\n## Decision\n\nKeep the in-process transport."],
    [doc, "# Development\n\nYou must run smoke tests.\n\n## Release\n\nYou must update the changelog."],
  ]);
  const tree = new PinnedTree(checkout, head, new Map([[adr, head], [doc, head]]));
  vi.spyOn(tree, "lastChanged").mockResolvedValue(at);
  vi.spyOn(tree, "read").mockImplementation(async path => bodies.get(path));
  // These numbers are the uncalibrated quote of the two decision sections alone.
  // The raw bound used to stop there and leave the contributor file out.
  const decisionOnly = { estimate: 49_688, ceiling: 74_532 };
  const plan = {
    checkout, head, defaultHead: head, id: "fixture", source: { host: "github.com", slug: "example/transport" },
    agent: "codex", since: "2026-01-01T00:00:00.000Z", until: at, mode: "backfill",
    budget: 92_000, requestBudget: 0, gaps: [], ...decisionOnly,
    inventory: { bands: [], hotPaths: [], revertLinks: {}, local: { revert: [], cause: [], adr: [{ id: adr, at }], doc: [{ id: doc, at }] } },
  } satisfies HarvestPlan;
  const kept = await harvestBatch(plan, undefined, { tree });
  const ids = [
    `doc:${adr}#considered-options`, `doc:${adr}#decision`,
    `doc:${doc}#development`, `doc:${doc}#release`,
  ];
  expect(kept.candidates.map(item => item.id).sort()).toEqual([...ids].sort());
  const quote = estimateCensus(censusFor(kept.candidates, tree), "codex");
  const raw = projectHarvestSpend(kept.cursor.run!.evidence, "codex");
  expect(raw).toBeGreaterThan(plan.budget);
  expect(quote.total).toBeLessThanOrEqual(plan.budget);
  expect(kept.gaps.join("\n")).not.toMatch(/to stay within its limit|would pass the run's limit/u);
  const calibrated = await previewHarvest(plan, { tree });
  expect(calibrated.estimate).toBe(quote.total);
  expect(calibrated.ceiling).toBe(quote.ceiling);
  expect(calibrated.estimate).toBeLessThan(decisionOnly.estimate);
  expect(calibrated.ceiling).toBeGreaterThan(decisionOnly.ceiling);
  const again = await harvestBatch(calibrated, undefined, { tree });
  expect(again.candidates.map(item => item.id).sort()).toEqual([...ids].sort());
  expect(again.gaps).toEqual(kept.gaps);
});

it("keeps a person's review ahead of a description when nothing else ranks them", () => {
  const text = "Keep the queue in one place.";
  const thread = candidate(1, text, { kind: "review-thread" });
  const description = candidate(2, text, { kind: "pr-text" });
  expect([description, thread].sort(rankCandidates).map(item => item.kind)).toEqual(["review-thread", "pr-text"]);
  const chosen = candidate(3, text, { kind: "pr-text" });
  chosen.signal = "strong";
  expect([thread, chosen].sort(rankCandidates)[0]?.kind).toBe("pr-text");
});

it("says how many of the read pull requests the analysis keeps", async () => {
  const checkout = process.cwd(), head = "a".repeat(40), at = "2026-06-01T00:00:00.000Z";
  const plan: HarvestPlan = {
    checkout, head, defaultHead: head, id: "pulls", source: { host: "github.com", slug: "example/transport" },
    agent: "codex", since: "2026-01-01T00:00:00.000Z", until: at, mode: "backfill",
    budget: 0, requestBudget: 0, gaps: [], estimate: 0, ceiling: 0,
    inventory: { bands: [], hotPaths: [], revertLinks: {}, local: { revert: [], cause: [], adr: [], doc: [] },
      pulls: [3, 2, 1].map(id => ({ source: "merged" as const, point: { id: String(id), at: `2026-0${id}-01T00:00:00.000Z` } })) },
  };
  const stopped = await harvestBatch(plan, undefined, {});
  const sentence = "Analyses 0 of the 3 pull requests with comments from people (the newest); the rest would pass the run's limit.";
  expect(stopped.gaps).toContain(sentence);
  expect(stopped.gaps.join("\n")).not.toContain("later pull requests");
  expect(leftOutLines(stopped.gaps).join("\n")).toContain(sentence);
  expect(leftOutLines([
    "Analyses 1,060 of the 1,189 pull requests with comments from people (the newest); the rest would pass the run's limit.",
  ]).join("\n")).toContain("Analyses 1,060 of the 1,189 pull requests with comments from people (the newest); the rest would pass the run's limit.");
});

it("includes evidence the quote can afford when the raw bound cannot, and the raw ceiling still stops a giant set", async () => {
  const checkout = process.cwd(), head = "b".repeat(40), at = "2026-06-01T00:00:00.000Z";
  const path = "CONTRIBUTING.md";
  const sections = 5000;
  const body = ["# Development", "", "Keep the queue in one place.", "",
    ...Array.from({ length: sections }, (_, i) => `## Rule ${i + 1}\n\nKeep the queue in one place.`)].join("\n");
  const tree = new PinnedTree(checkout, head, new Map([[path, head]]));
  vi.spyOn(tree, "lastChanged").mockResolvedValue(at);
  vi.spyOn(tree, "read").mockImplementation(async file => file === path ? body : undefined);
  const plan = {
    checkout, head, defaultHead: head, id: "sections", source: { host: "github.com", slug: "example/transport" },
    agent: "codex", since: "2026-01-01T00:00:00.000Z", until: at, mode: "backfill",
    budget: 960_000, requestBudget: 0, gaps: [], estimate: 1, ceiling: 1,
    inventory: { bands: [], hotPaths: [], revertLinks: {}, local: { revert: [], cause: [], adr: [], doc: [{ id: path, at }] } },
  } satisfies HarvestPlan;
  const full = await harvestBatch(plan, undefined, { tree });
  const quote = estimateCensus(censusFor(full.candidates, tree), "codex").total;
  const raw = projectHarvestSpend(full.cursor.run!.evidence, "codex");
  expect(full.candidates.length).toBeGreaterThan(1000);
  expect(raw).toBeGreaterThan(plan.budget);
  expect(quote).toBeLessThanOrEqual(plan.budget);
  expect(raw).toBeLessThanOrEqual(harvestRawCeiling(plan.budget));
  expect(full.gaps.join("\n")).not.toMatch(/would pass the run's limit|to stay within its limit/u);
  const giantBudget = 200_000;
  expect(quote).toBeLessThanOrEqual(giantBudget);
  expect(raw).toBeGreaterThan(harvestRawCeiling(giantBudget));
  const giant = await harvestBatch({ ...plan, budget: giantBudget }, undefined, { tree });
  expect(giant.candidates.length).toBeGreaterThan(0);
  expect(giant.candidates.length).toBeLessThan(full.candidates.length);
  expect(estimateCensus(censusFor(giant.candidates, tree), "codex").total).toBeLessThanOrEqual(giantBudget);
  expect(projectHarvestSpend(giant.cursor.run!.evidence, "codex")).toBeLessThanOrEqual(harvestRawCeiling(giantBudget));
  expect(giant.gaps.join("\n")).toMatch(/to stay within its limit/u);
}, 30_000);
