import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyGitError, gitReadsOnly, markGitSpent, resetGitPace, runGit } from "./git-run.js";

const calls: Array<{ args: string[]; timeout?: number }> = [];
const scripted = vi.hoisted(() => ({
  results: [] as Array<"ok" | "timeout" | "signal" | "start" | "missing" | "exit" | "refused" | "huge">,
}));

vi.mock("node:child_process", () => ({
  execFileSync: (file: string, args: string[], options: { timeout?: number }) => {
    if (file !== "git") throw new Error(`unexpected ${file}`);
    calls.push({ args, timeout: options.timeout });
    const next = scripted.results.shift() ?? "ok";
    if (next === "ok") return "answered\n";
    if (next === "timeout") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stderr: "" });
    if (next === "signal") throw Object.assign(new Error("killed"), { signal: "SIGKILL", status: null, stderr: "" });
    if (next === "start") throw Object.assign(new Error("spawn git EPERM"), { code: "EPERM", status: null, signal: null });
    if (next === "missing") throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    if (next === "huge") throw Object.assign(new Error("maxBuffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", status: null, stderr: "" });
    if (next === "refused") throw Object.assign(new Error("refused"), { status: 128, signal: null, stderr: "fatal: detected dubious ownership in repository at '/keep'\n" });
    throw Object.assign(new Error("no match"), { status: 1, signal: null, stderr: "error: pathspec 'x' did not match any file(s) known to git\n" });
  },
}));

beforeEach(() => {
  calls.length = 0;
  scripted.results = [];
  resetGitPace();
});
afterEach(() => { resetGitPace(); });

describe("runGit", () => {
  it("returns a normal answer on the short look", () => {
    scripted.results = ["ok"];
    expect(runGit({ args: ["status"] })).toMatchObject({ kind: "ok", stdout: "answered\n" });
    expect(calls.map(call => call.timeout)).toEqual([1_500]);
  });

  it("keeps git's own refusal and does not look again", () => {
    scripted.results = ["refused"];
    const result = runGit({ args: ["status"] });
    expect(result).toMatchObject({ kind: "exit", status: 128 });
    expect(calls).toHaveLength(1);
  });

  it("treats a non-zero exit as an answer, including not tracked", () => {
    scripted.results = ["exit"];
    expect(runGit({ args: ["ls-files"] })).toMatchObject({ kind: "exit", status: 1 });
    expect(calls).toHaveLength(1);
  });

  it("treats a missing git program as missing, not as a failed start", () => {
    scripted.results = ["missing"];
    expect(runGit({ args: ["status"] })).toMatchObject({ kind: "missing" });
    expect(calls).toHaveLength(1);
  });

  it("looks once more after a timeout, a signal, or a failed start, then remembers git is slow", () => {
    for (const kind of ["timeout", "signal", "start"] as const) {
      resetGitPace();
      calls.length = 0;
      scripted.results = [kind, "ok"];
      expect(runGit({ args: ["status"] }).kind).toBe("ok");
      expect(calls.map(call => call.timeout)).toEqual([1_500, 10_000]);
      scripted.results = ["ok"];
      expect(runGit({ args: ["status"] }).kind).toBe("ok");
      expect(calls.map(call => call.timeout)).toEqual([1_500, 10_000, 10_000]);
    }
  });

  it("after a full miss, a later call still gets one long look", () => {
    scripted.results = ["timeout", "timeout", "ok", "timeout"];
    expect(runGit({ args: ["status"] })).toMatchObject({ kind: "unanswered", cause: "timeout" });
    expect(runGit({ args: ["status"] }).kind).toBe("ok");
    // The later look is one call at the long ceiling, not another 1.5s miss.
    expect(calls.map(call => call.timeout)).toEqual([1_500, 10_000, 10_000]);
    expect(runGit({ args: ["status"] })).toMatchObject({ kind: "unanswered" });
    expect(calls.map(call => call.timeout)).toEqual([1_500, 10_000, 10_000, 10_000]);
  });

  it("keeps the long ceiling after a slow answer, and a fast git still uses one short look", () => {
    markGitSpent();
    scripted.results = ["ok", "ok"];
    expect(runGit({ args: ["status"] }).kind).toBe("ok");
    expect(runGit({ args: ["status"] }).kind).toBe("ok");
    expect(calls.map(call => call.timeout)).toEqual([10_000, 10_000]);
    resetGitPace();
    calls.length = 0;
    scripted.results = ["ok"];
    expect(runGit({ args: ["status"] }).kind).toBe("ok");
    expect(calls.map(call => call.timeout)).toEqual([1_500]);
  });

  it("does not look twice for a single-attempt command, and does not spend the longer look", () => {
    scripted.results = ["timeout", "ok"];
    expect(runGit({ args: ["rev-list"], mode: "once", timeoutMs: 20_000 })).toMatchObject({ kind: "unanswered" });
    expect(runGit({ args: ["status"] }).kind).toBe("ok");
    expect(calls.map(call => call.timeout)).toEqual([20_000, 1_500]);
  });

  it("never starts a write again after it did not answer, and a read still gets its second look", () => {
    // A slow Windows git can create the branch and then be killed: a second run says "already exists".
    scripted.results = ["timeout", "ok"];
    const write = ["-C", "/repo", "-c", "core.longpaths=true", "worktree", "add", "--quiet", "-b", "mex/upgrade-x", "/wt", "HEAD"];
    expect(runGit({ args: write })).toMatchObject({ kind: "unanswered", cause: "timeout" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.timeout).toBe(10_000);
    expect(calls[0]!.args.slice(-6)).toEqual(write.slice(-6));
    // A write does not teach the reads anything: the next read still starts short.
    calls.length = 0;
    scripted.results = ["timeout", "ok"];
    expect(runGit({ args: ["-C", "/repo", "rev-parse", "--verify", "--quiet", "refs/heads/x"] }).kind).toBe("ok");
    expect(calls.map(call => call.timeout)).toEqual([1_500, 10_000]);
  });

  it("gives every write one look, whatever the subcommand", () => {
    for (const args of [["commit", "-q", "-m", "x"], ["branch", "-d", "x"], ["push", "origin", "x"], ["update-ref", "refs/heads/x", "HEAD"],
      ["checkout", "-b", "x"], ["read-tree", "-mu", "HEAD"], ["worktree", "remove", "/wt"], ["symbolic-ref", "HEAD", "refs/heads/x"],
      ["hash-object", "-w", "--stdin"], ["config", "user.name", "x"], ["remote", "add", "o", "u"], ["--literal-pathspecs", "rm", "--cached", "x"]]) {
      calls.length = 0;
      scripted.results = ["signal", "ok"];
      expect(runGit({ args }).kind, args.join(" ")).toBe("unanswered");
      expect(calls, args.join(" ")).toHaveLength(1);
    }
  });

  it("tells reads from writes past git's own options", () => {
    for (const args of [["status"], ["-C", "/r", "-c", "a=b", "symbolic-ref", "--quiet", "HEAD"], ["--literal-pathspecs", "-C", "/r", "ls-files", "-z"],
      ["hash-object", "--stdin-paths"], ["worktree", "list", "--porcelain"], ["remote", "get-url", "origin"], ["config", "--get", "user.name"],
      ["--git-dir", "/r/.git", "log", "-1"]]) expect(gitReadsOnly(args), args.join(" ")).toBe(true);
    for (const args of [[], ["-C", "/r"], ["-C", "/r", "commit"], ["-c", "rev-parse", "commit"], ["symbolic-ref", "-d", "HEAD"], ["worktree", "add", "/w"], ["stash"]]) {
      expect(gitReadsOnly(args), args.join(" ")).toBe(false);
    }
  });

  it("does not look again when the output is too large", () => {
    scripted.results = ["huge"];
    expect(runGit({ args: ["diff"] })).toMatchObject({ kind: "exit" });
    expect(calls).toHaveLength(1);
  });
});

describe("classifyGitError", () => {
  it("reads the exit code the async git call puts on code, and a failed start stays unanswered", () => {
    const stderr = "fatal: not a git repository (or any of the parent directories): .git\n";
    const refused = classifyGitError(Object.assign(new Error("Command failed"), { code: 128, killed: false, signal: null, stderr }));
    expect(refused).toMatchObject({ kind: "exit", status: 128 });
    expect(refused.kind).not.toBe("unanswered");
    if (refused.kind === "exit") expect(refused.stderr).toContain("not a git repository");
    expect(classifyGitError(Object.assign(new Error("spawn git EPERM"), { code: "EPERM", signal: null }))).toMatchObject({ kind: "unanswered", cause: "start" });
  });
});
