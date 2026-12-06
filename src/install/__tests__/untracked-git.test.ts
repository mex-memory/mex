import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGitPace } from "../../git-run.js";
import { assertUntracked } from "../files.js";

const calls: number[] = [];
const scripted = vi.hoisted(() => ({
  results: [] as Array<"tracked" | "untracked" | "foreign" | "timeout" | "signal" | "start" | "missing" | "refused">,
}));

vi.mock("node:child_process", () => ({
  execFileSync: (_file: string, _args: string[], options: { timeout?: number }) => {
    calls.push(options.timeout ?? 0);
    const next = scripted.results.shift() ?? "untracked";
    if (next === "tracked") return "settings.json\n";
    if (next === "timeout") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stderr: "" });
    if (next === "signal") throw Object.assign(new Error("killed"), { signal: "SIGKILL", status: null, stderr: "" });
    if (next === "start") throw Object.assign(new Error("spawn git EPERM"), { code: "EPERM", status: null, signal: null });
    if (next === "missing") throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    if (next === "foreign") throw Object.assign(new Error("no repo"), { status: 128, signal: null, stderr: "fatal: not a git repository: this folder\n" });
    if (next === "refused") throw Object.assign(new Error("refused"), { status: 128, signal: null, stderr: "fatal: detected dubious ownership in repository at '/keep'\n" });
    throw Object.assign(new Error("no match"), { status: 1, signal: null, stderr: "error: pathspec did not match\n" });
  },
}));

let dir: string;
beforeEach(() => {
  calls.length = 0;
  scripted.results = [];
  resetGitPace();
  dir = mkdtempSync(join(tmpdir(), "mex-untracked-"));
});
afterEach(() => {
  resetGitPace();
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
});
