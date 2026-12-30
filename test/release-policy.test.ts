import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const readText = (path: string): string =>
  readFileSync(join(repoRoot, path), "utf8").replace(/\r\n/g, "\n");

describe("0.9 release policy", () => {
  it("raises the direct cross-spawn floor and keeps packaged skills", () => {
    const pkg = JSON.parse(readText("package.json")) as {
      dependencies: Record<string, string>;
      files: string[];
    };

    expect(pkg.dependencies["cross-spawn"]).toBe("^7.1.2");
    expect(pkg.files).toContain("skills");
    expect(pkg.files).not.toContain("templates");
    expect(pkg.files.some((entry) => entry === "templates" || entry.startsWith("templates/"))).toBe(false);
    expect(existsSync(join(repoRoot, "templates/SETUP.md"))).toBe(true);
    expect(existsSync(join(repoRoot, "templates/AGENTS.md"))).toBe(true);
    expect(existsSync(join(repoRoot, "skills/mex-statechart/SKILL.md"))).toBe(true);
    expect(existsSync(join(repoRoot, "skills/mex-inbox"))).toBe(false);
    expect(existsSync(join(repoRoot, "skills/mex-relay"))).toBe(false);
  });

  it("keeps Vim and Neovim guidance on current skills and commands", () => {
    const guide = readText("docs/vim-neovim.md");

    expect(guide).toContain("mex-statechart");
    expect(guide).toContain("mex upgrade");
    expect(guide).toContain("mex install");
    expect(guide).not.toMatch(/mex-inbox|mex-relay|mex skills sync/u);
    expect(guide).not.toMatch(/mex setup/u);
  });

  it("retires the source marketplace listing without pointing it at the Git skill tree", () => {
    const marketplace = JSON.parse(readText(".claude-plugin/marketplace.json")) as {
      description: string;
      plugins: Array<{ skills?: string[]; source?: string }>;
    };
    const listed = JSON.stringify(marketplace);

    expect(marketplace.plugins).toEqual([]);
    expect(listed).not.toMatch(/mex-inbox|mex-relay|skills\/mex-statechart/u);
    expect(marketplace.description).toContain("mex-agent");
    expect(marketplace.description).toContain("mex-statechart");
  });

  it("keeps npm-packaged mex-statechart, contributor credits, and real TLC checks", () => {
    const skill = readText("skills/mex-statechart/SKILL.md");
    const provenance = readText("skills/mex-statechart/PROVENANCE.md");

    expect(skill).toContain('mex recall "<subject>"');
    expect(skill).toContain("mex expand <id>");
    expect(skill).not.toMatch(/mex wiki query|mex timeline/u);
    expect(skill).toContain("Preserve TLA+ and real TLC checks in normal generation.");
    expect(skill).toContain("Run `check` on the artifact to record actual TLC results.");
    expect(skill).toContain("unavailable/cancelled/resource-limited checking is never success.");
    expect(provenance).toContain("backnotprop/pstack");
    expect(provenance).toContain("TLC: 1.7.4");
  });

  it("supports current 0.9 releases without promising older patch lines", () => {
    const policy = readText("SECURITY.md");

    expect(policy).toContain("| 0.9.x   | :white_check_mark: |");
    expect(policy).toContain("| < 0.9   | :x:                |");
    expect(policy).not.toContain("0.2.x");
    expect(policy).not.toMatch(/\|\s*0\.8/u);
  });
});
