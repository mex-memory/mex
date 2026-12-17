/**
 * A slow git must not become a fact: not shared, not on a branch, a decision
 * withdrawn, a newer file, or a counted upgrade. Each case also checks the
 * answer git actually gave.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGitPace } from "./git-run.js";
import { readPosition } from "./judge/evidence.js";
import { git as shareGit } from "./knowledge/share-plan.js";
import { newWords } from "./knowledge/handoff.js";
import { runGit as decisionGit } from "./knowledge/decisions.js";
import { upgradeSetupLines } from "./upgrade/cleanup-plan.js";
import { findGaps } from "./repo-start/questions/gaps.js";
import type { RuleScan } from "./knowledge/rule-files.js";

const scripted = vi.hoisted(() => ({
  calls: [] as Array<{ args: string[]; timeout?: number }>,
  results: [] as Array<"ok" | "timeout" | "signal" | "start" | "missing" | "exit" | "refused" | "notrepo">,
  stdout: [] as string[],
}));

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileSync = ((file: string, args?: readonly string[], options?: { timeout?: number }) => {
    if (file !== "git") return actual.execFileSync(file, args as string[], options as never);
    scripted.calls.push({ args: [...(args ?? [])], timeout: options?.timeout });
    const next = scripted.results.shift() ?? "ok";
    if (next === "ok") return scripted.stdout.shift() ?? "answered\n";
    if (next === "timeout") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stderr: "" });
    if (next === "signal") throw Object.assign(new Error("killed"), { signal: "SIGKILL", status: null, stderr: "" });
    if (next === "start") throw Object.assign(new Error("spawn git EPERM"), { code: "EPERM", status: null, signal: null });
    if (next === "missing") throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    if (next === "refused") throw Object.assign(new Error("refused"), { status: 128, signal: null, stderr: "fatal: detected dubious ownership in repository at '/keep'\n" });
    if (next === "notrepo") throw Object.assign(new Error("no"), { status: 128, signal: null, stderr: "fatal: not a git repository: this folder\n" });
    throw Object.assign(new Error("no match"), { status: 1, signal: null, stderr: "" });
  }) as typeof actual.execFileSync;
  return { ...actual, execFileSync };
});

function section(path: string, text: string) {
  return { path, agents: [], entry: { text, mex: { id: "mx_rulefile", kind: "rule", scope: ["**"], one_line: `Testing: ${text}`, source: { type: "rule-file", ref: path },
    evidence: "docs", status: "active", created: "2026-11-21",
    checks: [{ kind: "section", role: "complete", target: { file: path, heading: "Testing" }, saw: { hash: "a".repeat(64) }, files: {} }] } } } as unknown as RuleScan["entries"][number];
}
function conflictScan(): RuleScan {
  return { files: [], entries: [section("CLAUDE.md", "Run `pnpm test` before a push."), section("AGENTS.md", "Run `npm test` before a push.")],
    review: [{ kind: "conflict", paths: ["AGENTS.md", "CLAUDE.md"], heading: "Testing", message: "" }] };
}

beforeEach(() => {
  scripted.calls.length = 0;
  scripted.results = [];
  scripted.stdout = [];
  resetGitPace();
});
afterEach(() => { resetGitPace(); });

describe("slow git at the call sites", () => {
  it("does not repeat a share or upgrade write after an ambiguous result", () => {
    for (const args of [
      ["worktree", "add", "-b", "topic", "dir", "HEAD"],
      ["worktree", "remove", "dir"], ["branch", "-d", "topic"],
      ["add", "--", "note.md"], ["commit", "-m", "share"], ["push", "-u", "origin", "topic"],
      ["-c", "core.hooksPath=disabled", "read-tree", "-mu", "HEAD"],
      ["symbolic-ref", "HEAD", "refs/heads/topic"], ["symbolic-ref", "--delete", "refs/test"],
    ]) {
      for (const failure of ["timeout", "signal", "start"] as const) {
        resetGitPace();
        scripted.calls.length = 0;
        scripted.results = [failure, "ok"];
        expect(() => shareGit("repo", ...args)).toThrow(/Check the result before trying again/u);
        expect(scripted.calls.map(call => call.timeout)).toEqual([10_000]);
      }
    }
  });

  it("shares from the branch git names, and does not invent one when git does not answer", () => {
    scripted.results = ["ok"];
    scripted.stdout = ["refs/heads/main\n"];
    expect(shareGit("repo", "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(scripted.calls.map(call => call.timeout)).toEqual([1_500]);
    for (const fail of ["timeout", "signal", "start"] as const) {
      scripted.calls.length = 0;
      resetGitPace();
      scripted.results = [fail, fail];
      expect(() => shareGit("repo", "symbolic-ref", "HEAD")).toThrow(/Git didn't finish, so MEX didn't share anything/u);
      expect(scripted.calls.map(call => call.timeout)).toEqual([1_500, 10_000]);
    }
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["missing"];
    expect(() => shareGit("repo", "symbolic-ref", "HEAD")).toThrow(/Git isn't available, so MEX didn't share anything/u);
    expect(scripted.calls).toHaveLength(1);
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["refused"];
    expect(() => shareGit("repo", "symbolic-ref", "HEAD")).toThrow(/dubious ownership/u);
    expect(scripted.calls).toHaveLength(1);
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["exit"];
    expect(() => shareGit("repo", "rev-parse", "--verify", "refs/heads/topic")).toThrow(/exited 1/u);
  });

  it("does not treat a slow grep as a new private word, and still flags a word git says is absent", () => {
    scripted.results = ["timeout", "timeout"];
    expect(() => newWords("mail person@example.invalid", "repo")).toThrow(/didn't change the handoff/u);
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["exit"];
    expect(newWords("mail person@example.invalid", "repo")).toEqual(["person@example.invalid"]);
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["ok"];
    expect(newWords("mail person@example.invalid", "repo")).toEqual([]);
  });

  it("does not withdraw a decision when the ancestry check does not answer", () => {
    const ask = decisionGit("repo");
    scripted.results = ["timeout"];
    expect(() => ask(["merge-base", "--is-ancestor", "aaa", "bbb"])).toThrow(/didn't change which decisions are in force/u);
    expect(scripted.calls.map(call => call.timeout)).toEqual([20_000]);
    scripted.calls.length = 0;
    scripted.results = ["exit"];
    expect(ask(["merge-base", "--is-ancestor", "aaa", "bbb"])).toBeUndefined();
    scripted.calls.length = 0;
    scripted.results = ["ok"];
    scripted.stdout = ["ok\n"];
    expect(ask(["rev-parse", "HEAD"])).toBe("ok\n");
  });

  it("reads the real branch, and does not report a move when git does not answer", () => {
    scripted.results = ["ok", "ok"];
    scripted.stdout = ["refs/heads/main\n", "abc\n"];
    expect(readPosition("repo")).toEqual({ branch: "refs/heads/main", head: "abc" });
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["exit", "ok"];
    scripted.stdout = ["abc\n"];
    expect(readPosition("repo")).toEqual({ branch: null, head: "abc" });
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["notrepo", "notrepo"];
    expect(readPosition("repo")).toEqual({ branch: null, head: null });
    expect(scripted.calls.map(call => call.timeout)).toEqual([1_500, 1_500]);
    for (const fail of ["timeout", "signal", "start"] as const) {
      scripted.calls.length = 0;
      resetGitPace();
      scripted.results = [fail, fail];
      expect(() => readPosition("repo")).toThrow(/didn't read the branch/u);
      expect(scripted.calls.map(call => call.timeout)).toEqual([1_500, 10_000]);
    }
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["refused"];
    expect(() => readPosition("repo")).toThrow(/Git said "fatal: detected dubious ownership in repository at '\/keep'"/u);
    expect(scripted.calls).toHaveLength(1);
  });

  it("suggests the newer rule only when both times are known", () => {
    scripted.results = ["ok", "ok"];
    scripted.stdout = ["100\n", "200\n"];
    expect(findGaps({ root: "repo", scan: conflictScan() })[0]?.suggested).toBe("2");
    expect(scripted.calls.map(call => call.timeout)).toEqual([10_000, 10_000]);
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["timeout", "timeout"];
    const slow = findGaps({ root: "repo", scan: conflictScan() });
    expect(slow[0]?.suggested).toBeUndefined();
    expect(slow[0]?.choices.map(choice => choice.key)).toEqual(["1", "2"]);
  });

  it("omits an upgrade count when git does not answer, and does not say there are zero files", () => {
    scripted.results = ["timeout", "timeout"];
    const lines = upgradeSetupLines("repo");
    expect(lines.join("\n")).not.toMatch(/at least 0|0 tracked/u);
    expect(lines.some(line => line.startsWith("Upgrade prepares changes"))).toBe(true);
    scripted.calls.length = 0;
    resetGitPace();
    scripted.results = ["timeout", "ok"];
    scripted.stdout = ["\0"];
    const recovered = upgradeSetupLines("repo");
    expect(scripted.calls.map(call => call.timeout)).toEqual([1_500, 10_000]);
    expect(recovered.some(line => line.startsWith("Upgrade prepares changes"))).toBe(true);
  });
});
