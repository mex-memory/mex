import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../check.js";

const scripted = vi.hoisted(() => ({ fail: false }));
vi.mock("../../git-run.js", async () => {
  const actual = await vi.importActual<typeof import("../../git-run.js")>("../../git-run.js");
  return {
    ...actual,
    runGit: (options: Parameters<typeof actual.runGit>[0]) => {
      if (scripted.fail) return { kind: "unanswered" as const, cause: "timeout" as const, stderr: "" };
      return actual.runGit(options);
    },
  };
});

const roots: string[] = [];
afterEach(() => { scripted.fail = false; vi.unstubAllEnvs(); });

function repo(): string {
  const base = mkdtempSync(join(tmpdir(), "mex-check-git-"));
  roots.push(base);
  const root = join(base, "repo");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "T");
  git("commit", "--allow-empty", "-qm", "init");
  vi.stubEnv("MEX_HOME", join(base, "home"));
  return root;
}

describe("mex check when git does not answer", () => {
  it("says git didn't finish and does not ask for the native binary", () => {
    const root = repo();
    scripted.fail = true;
    expect(() => runCheck({ projectPath: root, diff: "HEAD", binary: null })).toThrow(/didn't finish/);
    scripted.fail = true;
    expect(() => runCheck({ projectPath: root, diff: "HEAD", binary: null })).not.toThrow(/native binary/);
  });

  it("a fast git still reports the missing native binary", () => {
    const root = repo();
    expect(() => runCheck({ projectPath: root, diff: "HEAD", binary: null })).toThrow(/native binary/);
    try { runCheck({ projectPath: root, diff: "HEAD", binary: null }); }
    catch (error) { expect(error instanceof Error ? error.message : "").not.toMatch(/didn't finish/); }
  });
});

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
