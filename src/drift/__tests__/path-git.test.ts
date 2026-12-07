import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Claim } from "../../types.js";
import { checkPaths } from "../checkers/path.js";

const scripted = vi.hoisted(() => ({ fail: false }));
vi.mock("../../git-run.js", async () => {
  const actual = await vi.importActual<typeof import("../../git-run.js")>("../../git-run.js");
  return {
    ...actual,
    runGit: (options: Parameters<typeof actual.runGit>[0]) => {
      if (scripted.fail && options.args[0] === "check-ignore") return { kind: "unanswered" as const, cause: "timeout" as const, stderr: "" };
      return actual.runGit(options);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  scripted.fail = false;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function claim(value: string): Claim {
  return { kind: "path", value, source: ".mex/guide.md", line: 1, section: null, negated: false };
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "mex-path-git-"));
  roots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
  mkdirSync(join(root, ".mex"));
  writeFileSync(join(root, ".gitignore"), "secret/\n");
  return root;
}

describe("ignored paths when git does not answer", () => {
  it("does not report paths from a list git did not finish", () => {
    const root = repo();
    scripted.fail = true;
    const issues = checkPaths([claim("secret/notes.md"), claim("src/missing.ts")], root, join(root, ".mex"));
    expect(issues.map(issue => issue.code)).toEqual(["GIT_UNREAD"]);
    expect(issues[0]?.message).toMatch(/didn't finish/);
    expect(issues.some(issue => issue.code === "MISSING_PATH")).toBe(false);
  });

  it("still skips a really ignored path and still reports a really missing one", () => {
    const root = repo();
    const issues = checkPaths([claim("secret/notes.md"), claim("src/missing.ts")], root, join(root, ".mex"));
    expect(issues.map(issue => issue.code)).not.toContain("GIT_UNREAD");
    expect(issues.filter(issue => issue.code === "MISSING_PATH").map(issue => issue.claim?.value)).toEqual(["src/missing.ts"]);
  });
});
