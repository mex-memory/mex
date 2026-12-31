import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("describes 0.9.0 for people installing it from npm, with its limits and the way back to 0.8.5", () => {
  const notes = readFileSync(new URL("../../../RELEASE_NOTES.md", import.meta.url), "utf8");
  expect(/^# MEX 0\.9\.0(?:\r\n|\n)/.test(notes)).toBe(true);
  expect(notes).toContain("npm i -g mex-agent");
  expect(notes).toContain("Deep analysis");
  expect(notes).toContain("after you approve");
  expect(notes).toContain("dashboard");
  expect(notes).toContain("mex upgrade");
  expect(notes).toContain("mex check");
  expect(notes).toContain("unsigned");
  expect(notes).toContain("fallback");
  expect(notes).toContain("This release supports Claude Code and Codex.");
  expect(notes).toContain("Run `mex uninstall` before replacing the CLI");
  expect(notes).toContain("# MEX 0.9.0-beta.2.1");
  expect(notes).toContain("https://github.com/mex-memory/mex/releases/tag/v0.9.0-beta.2.1");
  expect(notes).not.toContain("audit");
});
