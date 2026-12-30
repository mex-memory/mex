import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetGitPace } from "./git-run.js";
import { commitsSinceLastChange, commitsTouchingPathsSinceLastChange, daysSinceLastChange, getGitDiff } from "./git.js";

const calls: Array<{ args: string[]; timeout?: number }> = [];
const scripted = vi.hoisted(() => ({
  steps: [] as Array<{ kind: "ok"; stdout: string } | { kind: "timeout" } | { kind: "exit"; status: number; stderr: string }>,
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFileSync: (file: string, args: string[], options: { timeout?: number }) => {
      if (file !== "git") return actual.execFileSync(file, args, options as never);
      calls.push({ args, timeout: options.timeout });
      const step = scripted.steps.shift() ?? { kind: "ok" as const, stdout: "" };
      if (step.kind === "ok") return step.stdout;
      if (step.kind === "timeout") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stderr: "" });
      throw Object.assign(new Error("git"), { status: step.status, signal: null, stderr: step.stderr, stdout: "" });
    },
  };
});

beforeEach(() => {
  calls.length = 0;
  scripted.steps = [];
  resetGitPace();
});

describe("bounded git reads", () => {
  it("does not turn a missed diff into an empty diff", async () => {
    scripted.steps = [{ kind: "timeout" }];
    await expect(getGitDiff(["src/a.ts"], "unused")).rejects.toThrow(/didn't finish/);
    expect(calls.map(call => call.timeout)).toEqual([10_000]);
    scripted.steps = [{ kind: "exit", status: 128, stderr: "fatal: ambiguous argument 'HEAD~5'\n" }];
    await expect(getGitDiff(["src/a.ts"], "unused")).rejects.toThrow(/Git said/);
    expect(calls).toHaveLength(2);
  });

  it("keeps a real empty diff and a real diff", async () => {
    scripted.steps = [{ kind: "ok", stdout: "" }, { kind: "ok", stdout: "diff --git a/src/a.ts\n+line\n" }];
    await expect(getGitDiff(["src/a.ts"])).resolves.toBe("");
    await expect(getGitDiff(["src/a.ts"])).resolves.toContain("diff --git");
    expect(calls.map(call => call.timeout)).toEqual([10_000, 10_000]);
  });

  it("reads a folder with no repository as no history, and still reports a real git error", async () => {
    const stderr = "fatal: not a git repository (or any of the parent directories): .git\n";
    scripted.steps = [{ kind: "exit", status: 128, stderr }];
    await expect(daysSinceLastChange("src/a.ts", "unused")).resolves.toBeNull();
    expect(calls).toHaveLength(1);
    scripted.steps = [{ kind: "exit", status: 128, stderr }];
    await expect(getGitDiff(["src/a.ts"], "unused")).resolves.toBe("");
    scripted.steps = [{ kind: "exit", status: 128, stderr: "fatal: ambiguous argument 'HEAD~5'\n" }];
    await expect(getGitDiff(["src/a.ts"], "unused")).rejects.toThrow(/Git said/);
  });

  it("does not treat a missed age as a file that was never committed", async () => {
    scripted.steps = [{ kind: "timeout" }, { kind: "timeout" }];
    await expect(daysSinceLastChange("src/a.ts")).rejects.toThrow(/didn't finish/);
    expect(calls.map(call => call.timeout)).toEqual([1_500, 10_000]);
    resetGitPace();
    calls.length = 0;
    scripted.steps = [{ kind: "ok", stdout: "\n" }];
    await expect(daysSinceLastChange("src/a.ts")).resolves.toBeNull();
    expect(calls.map(call => call.timeout)).toEqual([1_500]);
  });

  it("does not count commits from a log that did not finish", async () => {
    scripted.steps = [{ kind: "timeout" }, { kind: "timeout" }];
    await expect(commitsSinceLastChange("src/a.ts")).rejects.toThrow(/didn't finish/);
    expect(calls.some(call => call.args.includes("rev-list"))).toBe(false);
    calls.length = 0;
    await expect(commitsTouchingPathsSinceLastChange("src/a.ts", [])).resolves.toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("does not count path-touching commits from a read that did not finish", async () => {
    scripted.steps = [{ kind: "timeout" }, { kind: "timeout" }];
    await expect(commitsTouchingPathsSinceLastChange("src/a.ts", ["src/b.ts"])).rejects.toThrow(/didn't finish/);
    expect(calls.some(call => call.args.includes("rev-list"))).toBe(false);
    resetGitPace();
    calls.length = 0;
    scripted.steps = [{ kind: "ok", stdout: "abc123\n" }, { kind: "timeout" }];
    await expect(commitsSinceLastChange("src/a.ts")).rejects.toThrow(/didn't finish/);
    expect(calls.map(call => call.timeout)).toEqual([1_500, 10_000]);
    resetGitPace();
    calls.length = 0;
    scripted.steps = [{ kind: "ok", stdout: "abc123\n" }, { kind: "timeout" }];
    await expect(commitsTouchingPathsSinceLastChange("src/a.ts", ["src/b.ts"])).rejects.toThrow(/didn't finish/);
    expect(calls.map(call => call.timeout)).toEqual([1_500, 10_000]);
  });
});
