import { describe, expect, it, vi } from "vitest";
import { readScaffold } from "../plan.js";

const scripted = vi.hoisted(() => ({
  kind: "ok" as "ok" | "unanswered" | "exit" | "missing",
  calls: 0,
  timeout: 0,
  mode: "",
}));
vi.mock("../../git-run.js", async () => {
  const actual = await vi.importActual<typeof import("../../git-run.js")>("../../git-run.js");
  return {
    ...actual,
    runGit: (options: Parameters<typeof actual.runGit>[0]) => {
      scripted.calls += 1;
      scripted.timeout = options.timeoutMs ?? 0;
      scripted.mode = options.mode ?? "";
      if (scripted.kind === "unanswered") return { kind: "unanswered" as const, cause: "timeout" as const, stderr: "" };
      if (scripted.kind === "missing") return { kind: "missing" as const, stderr: "" };
      if (scripted.kind === "exit") return { kind: "exit" as const, status: 128, stdout: "", stderr: "fatal: detected dubious ownership\n" };
      return { kind: "ok" as const, status: 0 as const, stdout: "", stderr: "" };
    },
  };
});

describe("an upgrade file list", () => {
  it("does not look like an empty repo when git does not answer", () => {
    scripted.kind = "unanswered";
    scripted.calls = 0;
    expect(() => readScaffold("unused", false)).toThrow(/didn't finish/);
    expect(scripted.calls).toBe(1);
    expect(scripted.mode).toBe("once");
    expect(scripted.timeout).toBe(30_000);
    scripted.kind = "exit";
    expect(() => readScaffold("unused", false)).toThrow(/Git said/);
    scripted.kind = "missing";
    expect(() => readScaffold("unused", false)).toThrow(/isn't available/);
    try { readScaffold("unused", false); } catch (error) { expect((error as Error).message).not.toMatch(/didn't finish/); }
  });

  it("does not ask git when the checkout is already upgraded", () => {
    scripted.kind = "unanswered";
    scripted.calls = 0;
    expect(readScaffold("unused", true).documents).toEqual([]);
    expect(scripted.calls).toBe(0);
  });
});
