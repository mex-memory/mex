import { expect, it } from "vitest";
import { HOOK_DAY_MS, hookErrorEscalations, type HookErrors } from "../hook-errors.js";

it("escalates only crashes, unreadable payloads and repeated codes within a rolling day", () => {
  const now = Date.parse("2026-12-11T10:00:00Z");
  const at = new Date(now - 500).toISOString();
  const yesterday = new Date(now - HOOK_DAY_MS - 1).toISOString();
  const day = [at, at, at];
  const errors: HookErrors = { total: 20, announced: 13, counts: {}, first: yesterday, recent: [
    { at, agent: "codex", event: "Stop", kind: "panic", detail: "legacy" },
    { at, agent: "codex", event: "Stop", kind: "parse", code: "parse", detail: "legacy" },
    { at, agent: "claude-code", event: "Stop", kind: "panic", code: "panic", detail: "other agent" },
  ], lastThree: { codex: {
    notice: day, killed: [at], locked: day, delivery: [yesterday, at, at], deadline: [yesterday, yesterday, yesterday],
  } } };
  expect(hookErrorEscalations(errors, "codex", now)).toEqual(["notice", "panic", "parse"].map(code => ({ code, lastAt: at })));
  expect(hookErrorEscalations(errors, "claude-code", now).map(error => error.code)).toEqual(["panic"]);
  errors.lastThree!.codex!.killed = day;
  expect(hookErrorEscalations(errors, "codex", now).map(error => error.code)).toContain("killed");
});
