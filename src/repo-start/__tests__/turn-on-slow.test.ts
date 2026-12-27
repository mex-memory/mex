import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openRecord } from "../../record/index.js";
import { realPath } from "../../record/project.js";
import { turnOnRepository } from "../turn-on.js";

vi.mock("../../git-run.js", async () => {
  const actual = await vi.importActual<typeof import("../../git-run.js")>("../../git-run.js");
  return {
    ...actual,
    runGit: (options: Parameters<typeof actual.runGit>[0]) => {
      if (options.args.includes("worktree")) return { kind: "unanswered" as const, cause: "timeout" as const, stderr: "" };
      return actual.runGit(options);
    },
  };
});

const temps: string[] = [];
afterEach(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("turning a repo on when worktree list does not finish", () => {
  it("registers this checkout and says the others will be added later", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-turn-on-slow-")));
    temps.push(base);
    const root = join(base, "repo");
    mkdirSync(root);
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    writeFileSync(join(root, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const sibling = join(base, "wt");
    git("worktree", "add", "-q", sibling, "-b", "wt");
    const writer = openRecord({ home: join(base, "home"), isNetwork: () => false });
    try {
      const turned = turnOnRepository(writer, root);
      expect(turned.registered).toBe(true);
      expect(turned.worktrees).toBe(0);
      expect(turned.checkout.path).toBe(realPath(root));
      expect(turned.note).toMatch(/other checkouts/);
      expect(turned.note).toMatch(/next time/);
      expect(turned.note).not.toMatch(/no worktree/i);
      expect(writer.checkout(realPath(sibling))).toBeUndefined();
    } finally { writer.close(); }
  });
});
