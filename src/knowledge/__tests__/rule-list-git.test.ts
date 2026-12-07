import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ruleFindings } from "../../repo-start/command.js";
import { formatRules, readRuleFiles, refreshRuleFiles } from "../rule-cache.js";
import { scanRuleFiles } from "../rule-files.js";

const SECRET = "IGNORED_RULE_BODY_9f3c";
const VISIBLE = "VISIBLE_RULE_BODY_9f3c";
const scripted = vi.hoisted(() => ({ mode: "real" as "real" | "unanswered" | "refused" | "not-a-repo" }));
vi.mock("../../git-run.js", async () => {
  const actual = await vi.importActual<typeof import("../../git-run.js")>("../../git-run.js");
  return {
    ...actual,
    runGit: (options: Parameters<typeof actual.runGit>[0]) => {
      if (scripted.mode === "unanswered") return { kind: "unanswered" as const, cause: "timeout" as const, stderr: "" };
      if (scripted.mode === "refused") return { kind: "exit" as const, status: 128, stdout: "", stderr: "fatal: detected dubious ownership in repository\n" };
      if (scripted.mode === "not-a-repo") return { kind: "exit" as const, status: 128, stdout: "", stderr: "fatal: not a git repository\n" };
      return actual.runGit(options);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  scripted.mode = "real";
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tree(): { base: string; root: string } {
  const base = mkdtempSync(join(tmpdir(), "mex-rule-list-"));
  roots.push(base);
  const root = join(base, "repo");
  mkdirSync(join(root, "hidden"), { recursive: true });
  mkdirSync(join(root, "skip"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "hidden/\nskip/*.md\n");
  writeFileSync(join(root, "hidden", "AGENTS.md"), `# Hidden\n\n${SECRET}\n`);
  writeFileSync(join(root, "skip", "CLAUDE.md"), `# Skip\n\n${SECRET}\n`);
  writeFileSync(join(root, "AGENTS.md"), `# Visible\n\n${VISIBLE}\n`);
  return { base, root };
}

function gitInit(root: string): void {
  execFileSync("git", ["init", "-q", root], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "config", "user.email", "t@example.test"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "config", "user.name", "T"], { stdio: "ignore" });
}

describe("rule files when git cannot list them", () => {
  it("does not publish ignored paths, or any path, when git does not answer", () => {
    const { root } = tree();
    gitInit(root);
    scripted.mode = "unanswered";
    const scan = scanRuleFiles(root);
    const packed = JSON.stringify(scan);
    expect(scan.files).toEqual([]);
    expect(scan.note).toMatch(/didn't finish/);
    expect(packed).not.toContain(SECRET);
    expect(packed).not.toContain(VISIBLE);
    expect(formatRules(scan)).toBe(scan.note);
    expect(formatRules(scan)).not.toContain("No rule files found.");
    const findings = ruleFindings(scan, root).map(finding => finding.text).join("\n");
    expect(findings).toMatch(/didn't finish/);
    expect(findings).not.toMatch(/0 rule/);
  });

  it("does not walk the disk when git refuses", () => {
    const { root } = tree();
    gitInit(root);
    scripted.mode = "refused";
    const scan = scanRuleFiles(root);
    expect(scan.files).toEqual([]);
    expect(scan.note).toMatch(/Git said/);
    expect(JSON.stringify(scan)).not.toContain(SECRET);
    expect(JSON.stringify(scan)).not.toContain(VISIBLE);
  });

  it("keeps an ignored file out of a real git list", () => {
    const { root } = tree();
    gitInit(root);
    const scan = scanRuleFiles(root);
    expect(scan.files.map(file => file.path)).toContain("AGENTS.md");
    expect(scan.files.map(file => file.path)).not.toContain("hidden/AGENTS.md");
    expect(scan.files.map(file => file.path)).not.toContain("skip/CLAUDE.md");
    expect(JSON.stringify(scan)).not.toContain(SECRET);
    expect(scan.note).toBeUndefined();
  });

  it("applies root gitignore when this folder is not a repository, and drops a pattern it cannot apply", () => {
    const { root } = tree();
    scripted.mode = "not-a-repo";
    const walked = scanRuleFiles(root);
    expect(walked.files.map(file => file.path)).toContain("AGENTS.md");
    expect(walked.files.map(file => file.path)).not.toContain("hidden/AGENTS.md");
    expect(walked.files.map(file => file.path)).not.toContain("skip/CLAUDE.md");
    expect(JSON.stringify(walked)).not.toContain(SECRET);
    expect(walked.note).toBeUndefined();
    writeFileSync(join(root, ".gitignore"), "hidden/\n[unreadable\n");
    const abandoned = scanRuleFiles(root);
    expect(abandoned.files).toEqual([]);
    expect(abandoned.note).toMatch(/Git said/);
    expect(JSON.stringify(abandoned)).not.toContain(SECRET);
    expect(JSON.stringify(abandoned)).not.toContain(VISIBLE);
  });

  it("does not replace a saved scan with an empty miss", () => {
    const { base, root } = tree();
    gitInit(root);
    vi.stubEnv("MEX_HOME", join(base, "home"));
    const saved = refreshRuleFiles({ projectPath: root });
    expect(saved.files.map(file => file.path)).toContain("AGENTS.md");
    writeFileSync(join(root, ".gitignore"), "[\n");
    scripted.mode = "not-a-repo";
    const missed = refreshRuleFiles({ projectPath: root });
    expect(missed.files).toEqual([]);
    expect(missed.note).toMatch(/Git said/);
    expect(readRuleFiles({ projectPath: root })?.files.map(file => file.path)).toContain("AGENTS.md");
  });
});
