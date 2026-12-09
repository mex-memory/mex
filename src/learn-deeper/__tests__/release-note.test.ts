import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("describes beta.2.1 for people installing it from npm, with its limits and the way back to 0.8.5", () => {
  const notes = readFileSync(new URL("../../../RELEASE_NOTES.md", import.meta.url), "utf8");
  expect(notes).toContain("# MEX 0.9.0-beta.2.1");
  expect(notes).toContain("npm i -g mex-agent");
  expect(notes).toContain("This release supports Claude Code and Codex.");
  expect(notes).toContain("Run `mex uninstall` before replacing the CLI");
  expect(notes).not.toContain("audit");
});
