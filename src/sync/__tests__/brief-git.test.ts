import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncTarget } from "../../types.js";
import { buildSyncBrief } from "../brief-builder.js";

const git = vi.hoisted(() => ({ getGitDiff: vi.fn() }));
vi.mock("../../git.js", () => git);

const target: SyncTarget = {
  file: "doc.md",
  gitDiff: null,
  issues: [{
    code: "MISSING_PATH", severity: "error", file: "doc.md", line: 1,
    message: "Referenced path does not exist: src/a.ts",
    claim: { kind: "path", value: "src/a.ts", source: "doc.md", line: 1, section: null, negated: false },
  }],
};

beforeEach(() => { git.getGitDiff.mockReset(); });

describe("a brief's recent changes", () => {
  it("says when git did not finish, and does not show that as a diff", async () => {
    git.getGitDiff.mockRejectedValue(new Error("Git didn't finish, so MEX didn't read the recent changes. Run this again."));
    const text = await buildSyncBrief(target, "unused");
    expect(text).toContain("Git didn't finish");
    expect(text).not.toContain("```diff");
    expect(text).not.toMatch(/```diff[\s\S]*didn't finish/);
  });

  it("omits the section for a real empty diff and shows a real one", async () => {
    git.getGitDiff.mockResolvedValueOnce("");
    const empty = await buildSyncBrief(target, "unused");
    expect(empty).not.toContain("Recent git changes");
    expect(empty).not.toContain("didn't finish");
    git.getGitDiff.mockResolvedValueOnce("diff --git a/src/a.ts\n+line\n");
    const shown = await buildSyncBrief(target, "unused");
    expect(shown).toContain("```diff");
    expect(shown).toContain("+line");
    expect(shown).not.toContain("didn't finish");
  });
});
