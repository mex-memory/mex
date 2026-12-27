import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shareRepo } from "../../knowledge/__tests__/share-fixtures.js";
import { prepareUpgrade } from "../plan.js";
import { discardUpgrade, finishUpgrade, pendingUpgrade, runUpgrade } from "../run.js";

// Only the branch lookup can be made slow; every other git call is real.
const slow = vi.hoisted(() => ({ branch: false }));
vi.mock("../../git-run.js", async importOriginal => {
  const real = await importOriginal<typeof import("../../git-run.js")>();
  return {
    ...real,
    runGit: (options: Parameters<typeof real.runGit>[0]) => {
      const asksBranch = options.args.includes("rev-parse") && options.args.some(arg => arg.startsWith("refs/heads/mex/upgrade-"));
      if (slow.branch && asksBranch) return { kind: "unanswered", cause: "timeout", stderr: "" } as const;
      return real.runGit(options);
    },
  };
});

const now = new Date("2026-11-15T12:00:00Z");
function put(root: string, path: string, text: string) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
function fixture() {
  const f = shareRepo(), root = realpathSync(f.root);
  put(root, "AGENTS.md", "Human prefix.\n<!-- mex-agent:skills:start -->\nOld wiki instructions.\n<!-- mex-agent:skills:end -->\nHuman suffix.\n");
  put(root, ".mex/SETUP.md", "Old setup instructions.\n");
  f.git("add", "."); f.git("commit", "-qm", "legacy scaffold");
  return { ...f, root, options: { projectPath: root } };
}
afterEach(() => { slow.branch = false; vi.unstubAllEnvs(); process.exitCode = 0; });

describe("upgrade with a git that does not answer", () => {
  it("does not read a slow branch lookup as no branch, so it never creates the branch blind", async () => {
    const f = fixture();
    const p = prepareUpgrade(f.options, now);
    expect(p.tracked.length).toBeGreaterThan(0);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter: "local" })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    slow.branch = true;
    await expect(finishUpgrade(f.options)).rejects.toMatchObject({ code: "GIT_SLOW" });
    expect(f.git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/")).toBe("");
    expect(pendingUpgrade(f.options)?.step).toBe("local");
    slow.branch = false;
    const result = await finishUpgrade(f.options);
    expect(f.git("rev-parse", `refs/heads/${result.branch}`)).toBe(result.commit);
  }, 180_000);

  it("keeps the pending upgrade when discard can't tell whether the branch exists", async () => {
    const f = fixture();
    const p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter: "worktree" })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    slow.branch = true;
    await expect(discardUpgrade(f.options)).rejects.toMatchObject({ code: "GIT_SLOW" });
    expect(pendingUpgrade(f.options)).toBeTruthy();
    slow.branch = false;
    expect(await discardUpgrade(f.options)).toMatchObject({ branch: p.branch, branchKept: false });
    expect(f.git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/")).toBe("");
    expect(pendingUpgrade(f.options)).toBeFalsy();
  }, 180_000);
});
