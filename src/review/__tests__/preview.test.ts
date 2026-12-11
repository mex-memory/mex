import { describe, expect, it } from "vitest";
import { canRecordPreview } from "../preview.js";

describe("who can let a rule update go ahead", () => {
  const terminal = { stdinTTY: true, stdoutTTY: true };
  it("is a person at an interactive terminal", () => {
    expect(canRecordPreview(false, { ...terminal, env: {} })).toBe(true);
  });
  it("is never an agent's shell, a pipe, CI or a JSON reader", () => {
    for (const name of ["CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI"]) {
      expect(canRecordPreview(false, { ...terminal, env: { [name]: "1" } })).toBe(false);
    }
    expect(canRecordPreview(false, { stdinTTY: false, stdoutTTY: true, env: {} })).toBe(false);
    expect(canRecordPreview(false, { stdinTTY: true, stdoutTTY: false, env: {} })).toBe(false);
    expect(canRecordPreview(false, { ...terminal, env: { CI: "true" } })).toBe(false);
    expect(canRecordPreview(true, { ...terminal, env: {} })).toBe(false);
  });
});
