import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkAnchorLink } from "../checkers/anchor-link.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scaffold(): { projectRoot: string; scaffoldRoot: string } {
  const projectRoot = mkdtempSync(join(tmpdir(), "mex-anchor-link-"));
  roots.push(projectRoot);
  const scaffoldRoot = join(projectRoot, ".mex");
  mkdirSync(scaffoldRoot, { recursive: true });
  writeFileSync(join(scaffoldRoot, "ROUTER.md"), "# Router\n");
  return { projectRoot, scaffoldRoot };
}

describe("checkAnchorLink", () => {
  it("asks for a manual anchor or upgrade when no tool config exists", () => {
    const { projectRoot, scaffoldRoot } = scaffold();
    const issues = checkAnchorLink(projectRoot, scaffoldRoot);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "SCAFFOLD_ORPHANED",
      severity: "error",
      file: ".mex/ROUTER.md",
    });
    expect(issues[0]?.message).toContain("Add a line naming `.mex/ROUTER.md`");
    expect(issues[0]?.message).toContain("mex upgrade");
    expect(issues[0]?.message).not.toMatch(/mex setup/u);
  });

  it("asks for a manual ROUTER pointer or upgrade when an existing anchor never mentions .mex/", () => {
    const { projectRoot, scaffoldRoot } = scaffold();
    writeFileSync(join(projectRoot, "CLAUDE.md"), "# Project\n");
    const issues = checkAnchorLink(projectRoot, scaffoldRoot);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "SCAFFOLD_ORPHANED",
      severity: "error",
      file: "CLAUDE.md",
    });
    expect(issues[0]?.message).toContain("Add a line naming `.mex/ROUTER.md` to it");
    expect(issues[0]?.message).toContain("mex upgrade");
    expect(issues[0]?.message).not.toMatch(/mex setup/u);
  });

  it("stays quiet when an anchor already points at the scaffold", () => {
    const { projectRoot, scaffoldRoot } = scaffold();
    writeFileSync(join(projectRoot, "AGENTS.md"), "Read `.mex/ROUTER.md` first.\n");
    expect(checkAnchorLink(projectRoot, scaffoldRoot)).toEqual([]);
  });

  it("accepts an OpenCode pointer in a config with comments", () => {
    const { projectRoot, scaffoldRoot } = scaffold();
    mkdirSync(join(projectRoot, ".opencode"), { recursive: true });
    writeFileSync(
      join(projectRoot, ".opencode/opencode.json"),
      '{\n  // Project context\n  "instructions": [".mex/AGENTS.md"],\n}\n',
    );
    expect(checkAnchorLink(projectRoot, scaffoldRoot)).toEqual([]);
  });
});
