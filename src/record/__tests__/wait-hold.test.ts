import { describe, expect, it } from "vitest";
import { ModelWaitError, type ModelWaitReason } from "../../model-runner/budget-queue.js";
import { BackgroundAgentsDisabledError, ModelRunError } from "../../model-runner/errors.js";
import { holdForModelRun, holdForModelWait, holdForReviewRead, holdForSourceProblem, modelWaitFields, soonStillWaits, usageResetAt } from "../wait-hold.js";

describe("wait hold", () => {
  it("classifies model waits by the reason code", () => {
    const soon: ModelWaitReason[] = ["queue", "usage-window"];
    const blocked: ModelWaitReason[] = ["cap", "fallback", "off", "storage", "pricing"];
    for (const reason of soon) {
      const error = new ModelWaitError(reason, "Paused.");
      expect(holdForModelWait(reason)).toBe("soon");
      expect(modelWaitFields(error)).toEqual({ wait: "Paused.", hold: "soon" });
    }
    for (const reason of blocked) {
      const error = new ModelWaitError(reason, "Paused.");
      expect(holdForModelWait(reason)).toBe("blocked");
      expect(modelWaitFields(error)).toEqual({ wait: "Paused.", hold: "blocked" });
    }
  });

  it("classifies a model run by its category, including agents being off", () => {
    expect(modelWaitFields(new BackgroundAgentsDisabledError("codex"))).toEqual({
      wait: "Background agent commands are off.", hold: "blocked",
    });
    expect(holdForModelRun(new ModelRunError("launch", "codex"))).toBe("blocked");
    expect(holdForModelRun(new ModelRunError("authentication", "codex"))).toBe("blocked");
    expect(holdForModelRun(new ModelRunError("usage_limit", "codex"))).toBe("soon");
    expect(holdForModelRun(new ModelRunError("failed", "codex"))).toBe("blocked");
    const reset = "2026-12-08T04:00:00.000Z";
    const limited = new ModelRunError("usage_limit", "codex", reset);
    expect(modelWaitFields(limited, Date.parse("2026-12-07T00:00:00.000Z"))).toEqual({
      wait: limited.message, hold: "soon", until: Date.parse(reset),
    });
    const passed = new ModelRunError("usage_limit", "codex", "2026-12-01T00:00:00.000Z");
    expect(usageResetAt(passed, Date.parse("2026-12-07T00:00:00.000Z"))).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
    expect(modelWaitFields(new ModelRunError("usage_limit", "codex", "5:30pm"), 1_000)).toEqual({
      wait: new ModelRunError("usage_limit", "codex", "5:30pm").message, hold: "soon", until: 61_000,
    });
    expect(modelWaitFields(new ModelWaitError("queue", "Paused.", 5_000))).toEqual({ wait: "Paused.", hold: "soon", until: 5_000 });
  });

  it("keeps a soon wait only until its clear-by time plus the idle window", () => {
    expect(soonStillWaits(JSON.stringify({ waitUntil: 1_000 }), 1_499, 500)).toBe(true);
    expect(soonStillWaits(JSON.stringify({ waitUntil: 1_000 }), 1_500, 500)).toBe(false);
    expect(soonStillWaits(null, 0, 500)).toBe(false);
    expect(soonStillWaits(JSON.stringify({ retryAt: 2_000 }), 1_000, 500)).toBe(true);
    expect(soonStillWaits("{", 0, 500)).toBe(false);
  });

  it("classifies source and review problems by their codes", () => {
    for (const problem of ["offline", "rate-limit", "timeout", "temporary", "limit"]) expect(holdForSourceProblem(problem)).toBe("soon");
    for (const problem of ["login", "unavailable", "moved", "other"]) expect(holdForSourceProblem(problem)).toBe("blocked");
    expect(holdForReviewRead("shared")).toBe("soon");
    for (const kind of ["login", "private", "off", "failed", "stopped", "unread"]) expect(holdForReviewRead(kind)).toBe("blocked");
  });
});
