import { beforeEach, describe, expect, it, vi } from "vitest";

const git = vi.hoisted(() => {
  class GitReadError extends Error { constructor(message: string) { super(message); this.name = "GitReadError"; } }
  return {
    GitReadError,
    daysSinceLastChange: vi.fn(),
    commitsSinceLastChange: vi.fn(),
    commitsTouchingPathsSinceLastChange: vi.fn(),
  };
});
vi.mock("../../git.js", () => git);

import { checkStaleness } from "../checkers/staleness.js";

const missed = "Git didn't finish, so MEX didn't check how old this file is. Run this again.";

beforeEach(() => {
  git.daysSinceLastChange.mockReset();
  git.commitsSinceLastChange.mockReset();
  git.commitsTouchingPathsSinceLastChange.mockReset();
});

describe("staleness when git does not answer", () => {
  it("reports the miss and does not call the file fresh or stale", async () => {
    git.daysSinceLastChange.mockRejectedValue(new git.GitReadError(missed));
    git.commitsSinceLastChange.mockRejectedValue(new git.GitReadError(missed));
    const issues = await checkStaleness("doc.md", "doc.md", "unused");
    expect(issues.map(issue => issue.code)).toEqual(["GIT_UNREAD"]);
    expect(issues[0]?.message).toMatch(/didn't finish/);
    expect(issues.some(issue => /threshold|days old/.test(issue.message))).toBe(false);
  });

  it("still reports a file that really is stale", async () => {
    git.daysSinceLastChange.mockResolvedValue(400);
    git.commitsSinceLastChange.mockResolvedValue(0);
    const issues = await checkStaleness("doc.md", "doc.md", "unused");
    expect(issues.map(issue => issue.code)).toEqual(["STALE_FILE"]);
    expect(issues.some(issue => issue.code === "GIT_UNREAD")).toBe(false);
  });
});
