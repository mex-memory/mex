import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGitPace } from "../../git-run.js";
import { longPathLimitSentence } from "../../record/git-checkout.js";
import { assertUntracked, clearUntrackedCache, prepareUntracked } from "../files.js";

const calls: number[] = [];
const argLines: string[][] = [];
const scripted = vi.hoisted(() => ({
  results: [] as Array<"tracked" | "untracked" | "foreign" | "timeout" | "signal" | "start" | "missing" | "refused" | "longpath">,
  stderr: "",
}));

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: (_file: string, args: string[], options: { timeout?: number }) => {
    calls.push(options.timeout ?? 0);
    argLines.push(args);
    const next = scripted.results.shift() ?? "untracked";
    if (next === "tracked") return "settings.json\n";
    if (next === "timeout") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stderr: "" });
    if (next === "signal") throw Object.assign(new Error("killed"), { signal: "SIGKILL", status: null, stderr: "" });
    if (next === "start") throw Object.assign(new Error("spawn git EPERM"), { code: "EPERM", status: null, signal: null });
    if (next === "missing") throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    if (next === "foreign") throw Object.assign(new Error("no repo"), { status: 128, signal: null, stderr: "fatal: not a git repository: this folder\n" });
    if (next === "refused") throw Object.assign(new Error("refused"), { status: 128, signal: null, stderr: "fatal: detected dubious ownership in repository at '/keep'\n" });
    if (next === "longpath") throw Object.assign(new Error("long path"), { status: 128, signal: null, stderr: scripted.stderr });
    throw Object.assign(new Error("no match"), { status: 1, signal: null, stderr: "error: pathspec did not match\n" });
  },
}));

let dir: string;
beforeEach(() => {
  calls.length = 0;
  argLines.length = 0;
  scripted.results = [];
  resetGitPace();
  clearUntrackedCache();
  dir = mkdtempSync(join(tmpdir(), "mex-untracked-"));
});
afterEach(() => {
  resetGitPace();
  clearUntrackedCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("assertUntracked when git is slow or refuses", () => {
  it("still refuses a tracked file and still allows a file git says is not tracked", () => {
    scripted.results = ["tracked"];
    expect(() => assertUntracked(join(dir, "settings.json"))).toThrow(/will not edit a tracked file/u);
    scripted.results = ["untracked"];
    expect(() => assertUntracked(join(dir, "settings.json"))).not.toThrow();
    expect(calls).toEqual([1_500, 1_500]);
  });

  it("treats a folder that is not a repository as untracked, without a second look", () => {
    scripted.results = ["foreign"];
    expect(() => assertUntracked(join(dir, "settings.json"))).not.toThrow();
    expect(calls).toEqual([1_500]);
  });

  it("allows the edit when a slow git then says the file is not tracked", () => {
    scripted.results = ["timeout", "untracked"];
    expect(() => assertUntracked(join(dir, "settings.json"))).not.toThrow();
    expect(calls).toEqual([1_500, 10_000]);
  });

  it("does not treat a timeout, a signal, or a failed start as permission to edit", () => {
    for (const kind of ["timeout", "signal", "start"] as const) {
      resetGitPace();
      calls.length = 0;
      scripted.results = [kind, kind];
      expect(() => assertUntracked(join(dir, "settings.json"))).toThrow(/Git didn't finish, so MEX didn't change/u);
      expect(calls).toEqual([1_500, 10_000]);
    }
  });

  it("does not edit when the path is past the Windows limit, and does not call the file untracked", () => {
    for (const stderr of [
      "fatal: Filename too long\n",
      "fatal: Invalid path 'C:/src/checkout': Filename too long\n",
      "fatal: cannot change to 'C:/src/checkout': Filename too long\n",
    ]) {
      resetGitPace();
      clearUntrackedCache();
      calls.length = 0;
      scripted.stderr = stderr;
      scripted.results = ["longpath"];
      expect(() => assertUntracked(join(dir, "settings.json"))).toThrow(longPathLimitSentence(dir.length));
      expect(calls).toEqual([1_500]);
    }
    resetGitPace();
    clearUntrackedCache();
    scripted.results = ["foreign"];
    expect(() => assertUntracked(join(dir, "settings.json"))).not.toThrow();
  });

  it("quotes git's refusal and does not edit", () => {
    scripted.results = ["refused"];
    expect(() => assertUntracked(join(dir, "settings.json"))).toThrow(/Git said "fatal: detected dubious ownership/u);
    expect(calls).toEqual([1_500]);
  });

  it("allows the edit when git is not installed", () => {
    scripted.results = ["missing"];
    expect(() => assertUntracked(join(dir, "settings.json"))).not.toThrow();
    expect(calls).toEqual([1_500]);
  });

  it("reuses that answer when a later check spells the same path differently", () => {
    scripted.results = ["untracked"];
    const path = join(dir, "settings.json");
    prepareUntracked([path]);
    const again = process.platform === "win32" ? join(dir, "Settings.json") : path;
    expect(() => assertUntracked(again)).not.toThrow();
    expect(calls).toEqual([1_500]);
  });

  it("asks once for every file and refuses only the tracked one", () => {
    scripted.results = ["tracked"];
    const tracked = join(dir, "settings.json");
    const clear = join(dir, "other.json");
    prepareUntracked([tracked, clear]);
    expect(() => assertUntracked(tracked)).toThrow(/will not edit a tracked file/u);
    expect(() => assertUntracked(clear)).not.toThrow();
    expect(calls).toEqual([1_500]);
    expect(argLines[0]).toContain("-z");
    expect(argLines[0]).not.toContain("--error-unmatch");
    expect(argLines[0]).toContain(tracked);
    expect(argLines[0]).toContain(clear);
  });

  it("does not treat one slow answer as permission to edit any of the files", () => {
    scripted.results = ["timeout", "timeout"];
    const first = join(dir, "a.json");
    const second = join(dir, "b.json");
    prepareUntracked([first, second]);
    expect(() => assertUntracked(first)).toThrow(/Git didn't finish, so MEX didn't change/u);
    expect(() => assertUntracked(second)).toThrow(/Git didn't finish, so MEX didn't change/u);
    expect(calls).toEqual([1_500, 10_000]);
  });

  it("treats a folder that is not a repository as untracked for every file in one look", () => {
    scripted.results = ["foreign"];
    prepareUntracked([join(dir, "a.json"), join(dir, "b.json")]);
    expect(() => assertUntracked(join(dir, "a.json"))).not.toThrow();
    expect(() => assertUntracked(join(dir, "b.json"))).not.toThrow();
    expect(calls).toEqual([1_500]);
  });

  it("allows every file in one look when git is not installed", () => {
    scripted.results = ["missing"];
    prepareUntracked([join(dir, "a.json"), join(dir, "b.json")]);
    expect(() => assertUntracked(join(dir, "a.json"))).not.toThrow();
    expect(() => assertUntracked(join(dir, "b.json"))).not.toThrow();
    expect(calls).toEqual([1_500]);
  });

  it("quotes one refusal for a repository and does not ask again per file", () => {
    mkdirSync(join(dir, ".git"));
    scripted.results = ["refused"];
    const first = join(dir, "a.json");
    const second = join(dir, "b.json");
    prepareUntracked([first, second]);
    expect(() => assertUntracked(first)).toThrow(/Git said "fatal: detected dubious ownership/u);
    expect(() => assertUntracked(second)).toThrow(/Git said "fatal: detected dubious ownership/u);
    expect(calls).toEqual([1_500]);
  });

  it("does not let one failed look outside a repository refuse a different file", () => {
    scripted.results = ["refused", "untracked", "tracked"];
    const first = join(dir, "a.json");
    const second = join(dir, "settings.json");
    prepareUntracked([first, second]);
    expect(() => assertUntracked(first)).not.toThrow();
    expect(() => assertUntracked(second)).toThrow(/will not edit a tracked file/u);
    expect(calls).toEqual([1_500, 1_500, 1_500]);
    expect(argLines[1]).toContain("--error-unmatch");
    expect(argLines[2]).toContain("--error-unmatch");
  });

  it("splits a very long file list into more than one look and still fewer looks than files", () => {
    const paths = Array.from({ length: 30 }, (_item, index) => join(dir, `${"p".repeat(240)}${index}.json`));
    prepareUntracked(paths);
    for (const path of paths) expect(() => assertUntracked(path)).not.toThrow();
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThan(paths.length);
    expect(argLines.every(args => args.includes("-z") && !args.includes("--error-unmatch"))).toBe(true);
  });
});
