import { describe, expect, it } from "vitest";
import { blockerLine, diffFiles } from "../cli.js";

describe("upgrade preview summary", () => {
  it("lists each file a diff touches with what happens to it", () => {
    const diff = [
      "diff --git a/.agents/skills/mex-inbox/SKILL.md b/.agents/skills/mex-inbox/SKILL.md", "deleted file mode 100644", "--- a/x", "+++ /dev/null", "@@ -1 +0,0 @@", "-x",
      "diff --git a/.mex/learned/mx_a.md b/.mex/learned/mx_a.md", "new file mode 100644", "--- /dev/null", "+++ b/x", "@@ -0,0 +1 @@", "+x",
      "diff --git a/AGENTS.md b/AGENTS.md", "--- a/AGENTS.md", "+++ b/AGENTS.md", "@@ -1 +1 @@", "-a", "+b",
    ].join("\n");
    expect(diffFiles(diff)).toEqual([
      { path: ".agents/skills/mex-inbox/SKILL.md", change: "removed" },
      { path: ".mex/learned/mx_a.md", change: "new" },
      { path: "AGENTS.md", change: "changed" },
    ]);
  });
});

describe("upgrade blockers", () => {
  it("says in one line what to do about each", () => {
    for (const code of ["UNCOMMITTED_OUTPUT", "DESTINATION_EXISTS", "TRACKED_CACHE_REVIEW", "LEGACY_DUPLICATE_ENTITY_ID", "SOMETHING_NEW"]) {
      const line = blockerLine({ code, path: ".mex/x.md", blocking: true });
      expect(line).not.toContain("\n");
      expect(line).toMatch(/run mex upgrade again\.$/u);
    }
    expect(blockerLine({ code: "UNCOMMITTED_OUTPUT", path: ".claude/rules/mex.md" })).toBe("Commit or undo your change to .claude/rules/mex.md; MEX writes that file. Then run mex upgrade again.");
  });
});
