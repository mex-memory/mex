import { expect, it } from "vitest";
import { activityFor } from "../activity.js";
import { emptyHarvestEvidence } from "../harvest/estimate.js";
import type { HarvestCursor, HarvestPlan } from "../harvest/types.js";
import { initialState } from "../pipeline.js";

it("reports completed pull requests alongside sorting and leaves a partial request out of the final count", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const window = { since: at, until: at };
  const plan: Pick<HarvestPlan, "id" | "mode" | "inventory"> = {
    id: "run", mode: "backfill",
    inventory: { bands: [], hotPaths: [], revertLinks: {}, local: { revert: [], cause: [], adr: [], doc: [] } },
  };
  const cursor: HarvestCursor = {
    sources: {}, run: { id: plan.id, requests: 0, evidence: emptyHarvestEvidence },
    backfill: {
      window, head: "fixture", lanes: [], next: 0, boundary: {},
      partial: [{ source: "merged", point: { at, id: "8" }, emitted: ["thread"] }],
      completed: { merged: 6, closed: 2 }, skipped: { merged: 2 }, totals: { merged: 10, closed: 6 },
    },
  };
  const state = { ...initialState(cursor), phase: "triage" as const, counts: { "harvested.review-thread": 12 } };
  expect(activityFor(state, "codex", at, 0, [], 1, plan).reading).toEqual({ done: 6, total: 14, unit: "pull requests" });
  const finished = activityFor({ ...state, harvestDone: true }, "codex", at, 0, [], 1, plan);
  expect(finished.reading).toBeUndefined();
  expect(finished.finished[0]).toBe("6 pull requests read");
});
