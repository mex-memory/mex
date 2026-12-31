import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGitPace } from "../../git-run.js";
import { uninstallAgents } from "../../install/index.js";
import { openRecord } from "../../record/index.js";
import { realPath } from "../../record/project.js";
import { planNative } from "../native-plan.js";
import type { Candidate } from "../native-select.js";
import { GENERATED_MARK } from "../rule-files.js";
import { healPersonalExclude } from "../personal-exclude.js";
import { generatedScopeIgnore } from "../personal-exclude-fast.js";
import { excludeFile, NativeWritePreview, releaseGeneratedScopeIgnore, restoreLegacyNativeFiles, retargetGeneratedScopeIgnore, writeNative } from "../native-write.js";
import { changeNativeFile, EXCLUDE_END, EXCLUDE_START } from "../native-journal.js";
import { entry } from "./fixtures.js";
import { fileHash } from "../sections.js";

const originalGit = vi.hoisted(() => ({
  execFileSync: undefined as typeof import("node:child_process").execFileSync | undefined,
}));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  originalGit.execFileSync = actual.execFileSync;
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function setup(): { root: string; project: string } {
  const base = mkdtempSync(join(tmpdir(), "mex-native-"));
  dirs.push(base);
  const root = join(base, "repo"), project = join(base, "home", "projects", "g-x");
  mkdirSync(project, { recursive: true });
  execFileSync("git", ["init", "-q", "repo"], { cwd: base });
  writeFileSync(join(root, "CLAUDE.md"), "# Ours\n");
  return { root, project };
}
const team = (id: string, scope = "**"): Candidate => ({ level: "team", entry: entry(id, { scope: [scope] }, `Rule ${id}.`) });
const mine = (id: string): Candidate => ({ level: "personal", entry: entry(id, {}, `Note ${id}.`) });
const scoped = (scope = "src/original/**"): Candidate => ({
  level: "personal", entry: entry("mx_scoped01", { scope: [scope] }, "Keep generated models consistent with the schema."),
});
const gitIn = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const status = (root: string) => execFileSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });

describe("writing native files", () => {
  beforeEach(() => vi.stubEnv("MEX_EARLY_AGENTS", "1"));
  afterEach(() => vi.unstubAllEnvs());
  it("previews native file and Git protection edits without writes and refuses a changed destination", () => {
    const { root, project } = setup();
    const writer = openRecord({ home: join(root, "..", "home") });
    const path = "src/original/AGENTS.md";
    const owner = join(root, path);
    const gitExclude = excludeFile(root)!;
    const before = readFileSync(gitExclude);
    const plan = planNative(root, ["codex", "claude-code"], [scoped()]);
    const preview = () => {
      const changes = new NativeWritePreview();
      expect(writeNative(plan, { root, projectDirectory: project, preview: changes, writer }).written).toContain(path);
      return changes;
    };
    try {
      const reviewed = preview();
      expect(existsSync(join(root, "src"))).toBe(false);
      expect(readFileSync(gitExclude)).toEqual(before);
      mkdirSync(dirname(owner), { recursive: true });
      writeFileSync(owner, "Written by the person.");
      expect(() => reviewed.apply(writer)).toThrow(/changed after it was checked/u);
      expect(readFileSync(owner, "utf8")).toBe("Written by the person.");
      expect(readFileSync(gitExclude)).toEqual(before);
      unlinkSync(owner);
      preview().apply(writer);
      expect(readFileSync(owner, "utf8")).toContain("Keep generated models consistent");
      expect(status(root)).not.toContain(path);
    } finally { writer.close(); }
  });

  it("writes Copilot's path-scoped instructions alongside Claude Code's rules", () => {
    const { root, project } = setup();
    const result = writeNative(planNative(root, ["claude-code", "copilot"], [team("mx_root01"), team("mx_api001", "apps/api/**"), mine("mx_note01")]), { root, projectDirectory: project });
    expect(result.written).toEqual(expect.arrayContaining([".github/instructions/mex.instructions.md"]));
    expect(read(root, ".github/instructions/mex.instructions.md")).toContain("Rule mx_root01.");
    // A rebuild reads its own manifest back, Copilot's paths included.
    expect(() => writeNative(planNative(root, ["claude-code", "copilot"], [team("mx_root01")]), { root, projectDirectory: project })).not.toThrow();
  });

  it("refuses a manifest path outside the checkout without removing its target", () => {
    const { root, project } = setup();
    const outside = join(root, "..", "AGENTS.md"), text = "<!-- mex:generated -->\nOutside rule.\n";
    writeFileSync(outside, text);
    mkdirSync(join(root, ".mex"));
    writeFileSync(join(root, ".mex/native.json"), JSON.stringify({ version: 1, files: { "../AGENTS.md": fileHash(text) } }));
    expect(() => writeNative({ files: [], notes: [] }, { root, projectDirectory: project })).toThrow();
    expect(readFileSync(outside, "utf8")).toBe(text);
  });

  it("refuses cleanup through a linked parent", () => {
    const { root, project } = setup();
    const outside = join(root, "..", "outside"), text = "<!-- mex:generated -->\nOutside rule.\n";
    mkdirSync(outside); writeFileSync(join(outside, "AGENTS.md"), text);
    try { symlinkSync(outside, join(root, "api"), process.platform === "win32" ? "junction" : "dir"); } catch { return; }
    mkdirSync(join(root, ".mex"));
    writeFileSync(join(root, ".mex/native.json"), JSON.stringify({ version: 1, files: { "api/AGENTS.md": fileHash(text) } }));
    expect(() => writeNative({ files: [], notes: [] }, { root, projectDirectory: project })).toThrow();
    expect(readFileSync(join(outside, "AGENTS.md"), "utf8")).toBe(text);
  });

  it("keeps an edited generated file when its ownership manifest is missing", () => {
    const { root, project } = setup();
    const text = "<!-- mex:generated -->\nMy edited rule.\n";
    writeFileSync(join(root, "AGENTS.md"), text);
    const result = writeNative(planNative(root, ["codex"], [team("mx_rule01")]), { root, projectDirectory: project });
    expect(read(root, "AGENTS.md")).toBe(text);
    expect(result.kept).toContain("AGENTS.md");
  });

  function convertedCheckout(autocrlf = true) {
    const { root } = setup();
    const path = ".claude/rules/mex.md";
    const options = { root, only: "shared" as const };
    gitIn(root, "config", "core.safecrlf", "false");
    gitIn(root, "config", "core.autocrlf", String(autocrlf));
    if (!autocrlf) writeFileSync(join(root, ".gitattributes"), "*.md text eol=crlf\n");
    const plan = (id?: string) => planNative(root, ["claude-code"], id ? [team(id)] : []);
    expect(writeNative(plan("mx_deepkeep1"), options).written).toContain(path);
    const original = read(root, path);
    gitIn(root, "add", "-f", "--", path, ".mex/native.json");
    unlinkSync(join(root, path));
    gitIn(root, "checkout-index", "--", path);
    const clone = read(root, path);
    expect(clone).toBe(original.replace(/\n/gu, "\r\n"));
    expect(clone).not.toBe(original);
    return { root, path, plan, options, clone };
  }

  it("recognizes the unchanged shared rule in a CRLF checkout without rewriting it", () => {
    const { root, path, plan, options, clone } = convertedCheckout();
    expect(writeNative(plan("mx_deepkeep1"), options).unchanged).toContain(path);
    expect(read(root, path)).toBe(clone);
    expect(writeNative(plan(), { ...options, preserveTrackedLearned: true }).kept).toContain(path);
    expect(read(root, path)).toBe(clone);
    expect(writeNative(plan("mx_other01"), options).written).toContain(path);
    expect(read(root, path)).toContain("mx_other01");
  });

  it("removes an unchanged generated CRLF rule checked out through Git attributes", () => {
    const { root, path, plan, options } = convertedCheckout(false);
    expect(writeNative(plan(), options).removed).toContain(path);
    expect(existsSync(join(root, path))).toBe(false);
  });

  it.each(["edit", "mixed", "staged", "untracked", "manual"])("protects %s changes to a CRLF generated file", what => {
    const { root, path, plan, options, clone } = convertedCheckout();
    if (what === "manual") gitIn(root, "config", "core.autocrlf", "false");
    if (what === "untracked") gitIn(root, "rm", "--cached", "-q", "-f", "--", path);
    if (what === "staged") {
      writeFileSync(join(root, path), clone + "Different.\r\n");
      gitIn(root, "add", "-f", "--", path);
    }
    const edited = what === "edit" ? clone + "Mine.\r\n" : what === "mixed" ? clone.replace("\r\n", "\n") : clone;
    writeFileSync(join(root, path), edited);
    expect(writeNative(plan("mx_other01"), options).kept).toContain(path);
    expect(writeNative(plan(), options).kept).toContain(path);
    expect(read(root, path)).toBe(edited);
  });

  it("updates a tracked rule file that keeps its learned lines and will not drop those lines", () => {
    const { root, project } = setup();
    const learned = team("mx_deepkeep1");
    const human = team("mx_human01");
    const options = { root, projectDirectory: project, preserveTrackedLearned: true };
    writeNative(planNative(root, ["codex"], [learned, human]), options);
    const path = "AGENTS.md";
    expect(read(root, path)).toContain("<!-- mex:mx_deepkeep1 -->");
    execFileSync("git", ["-C", root, "add", "--", path]);
    const revised = team("mx_human01");
    revised.entry.text = "Rule mx_human01 revised.";
    revised.entry.mex.one_line = revised.entry.text;
    const updated = writeNative(planNative(root, ["codex"], [learned, revised]), options);
    expect(read(root, path)).toContain("Rule mx_human01 revised.");
    expect(read(root, path)).toContain("<!-- mex:mx_deepkeep1 -->");
    expect(updated.kept).not.toContain(path);
    const dropped = writeNative(planNative(root, ["codex"], [revised]), options);
    expect(read(root, path)).toContain("<!-- mex:mx_deepkeep1 -->");
    expect(dropped.kept).toContain(path);
    expect(dropped.notes.join("\n")).toContain("shared knowledge review");
  });

  it("never writes personal content into a tracked generated file", () => {
    const { root, project } = setup();
    writeNative(planNative(root, ["claude-code"], [mine("mx_note01")]), { root, projectDirectory: project });
    const path = ".claude/rules/mex-local.md", before = read(root, path);
    execFileSync("git", ["-C", root, "add", "-f", "--", path]);
    const result = writeNative(planNative(root, ["claude-code"], [mine("mx_note02")]), { root, projectDirectory: project });
    expect(read(root, path)).toBe(before);
    expect(result.kept).toContain(path);
    expect(result.written).toEqual([]);
  });

  it("keeps a staged moved rule and an exact untracked copy after Git recovers", () => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    const note = { ...mine("mx_moved01"), entry: entry("mx_moved01", { scope: ["src/generated/**"] }, "Keep generated files untouched.") };
    writeNative(planNative(root, ["codex"], [note]), options);
    renameSync(join(root, "src/generated"), join(root, "src/gen"));
    const original = read(root, "src/gen/AGENTS.md");
    const exact = join(root, "src/exact");
    mkdirSync(exact);
    writeFileSync(join(exact, "AGENTS.md"), original);
    execFileSync("git", ["-C", root, "add", "-f", "--", "src/gen/AGENTS.md"]);
    mkdirSync(join(root, "src/other"));
    const edited = read(root, "src/gen/AGENTS.md") + "\nAn authored instruction.\n";
    writeFileSync(join(root, "src/other/AGENTS.md"), edited);

    const git = vi.mocked(execFileSync);
    const run = git.getMockImplementation()!;
    git.mockImplementation(((file: string, args: readonly string[], opts: Parameters<typeof execFileSync>[2]) => {
      if (args.includes(":(glob)**/AGENTS.md")) throw new Error("Git temporarily unavailable");
      return run(file, args, opts);
    }) as typeof execFileSync);
    try { writeNative(planNative(root, ["codex"], []), options); }
    finally { git.mockImplementation(run); }
    expect(existsSync(join(root, "src/gen/AGENTS.md"))).toBe(true);
    expect(existsSync(join(root, "src/exact/AGENTS.md"))).toBe(true);

    const rebuilt = writeNative(planNative(root, ["codex"], []), options);

    expect(rebuilt.removed).not.toContain("src/exact/AGENTS.md");
    expect(rebuilt.kept).toEqual(expect.arrayContaining(["src/exact/AGENTS.md", "src/gen/AGENTS.md"]));
    expect(read(root, "src/gen/AGENTS.md")).toBe(original);
    expect(read(root, "src/exact/AGENTS.md")).toBe(original);
    expect(read(root, "src/other/AGENTS.md")).toBe(edited);
  });

  it("keeps two duplicate personal copies when a moved rule is ambiguous", () => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    writeNative(planNative(root, ["codex"], [scoped()]), options);
    const original = read(root, "src/original/AGENTS.md");
    renameSync(join(root, "src/original"), join(root, "src/renamed"));
    mkdirSync(join(root, "src/copied"));
    writeFileSync(join(root, "src/copied/AGENTS.md"), original);
    writeFileSync(join(root, "src/copied/.gitignore"), read(root, "src/renamed/.gitignore"));

    const rebuilt = writeNative(planNative(root, ["codex"], []), options);

    expect(rebuilt.removed).not.toContain("src/renamed/AGENTS.md");
    expect(rebuilt.removed).not.toContain("src/copied/AGENTS.md");
    expect(read(root, "src/renamed/AGENTS.md")).toBe(original);
    expect(read(root, "src/copied/AGENTS.md")).toBe(original);
    expect(rebuilt.kept).toEqual(expect.arrayContaining(["src/renamed/AGENTS.md", "src/copied/AGENTS.md"]));
  });

  it.each([
    ["renaming the scope", "src/original", "src/renamed", "src/renamed"],
    ["moving the scope into a subfolder", "src/original", "nested/original", "nested/original"],
    ["renaming the parent", "src", "renamed", "renamed/original"],
    ["renaming with spaces and non-ASCII characters", "src/original", "src/model café", "src/model café"],
    ["changing only the folder case", "src/original", "src/Original", "src/Original"],
  ])("keeps personal files out of Git after %s", (_label, from, to, target) => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    const exclude = readFileSync(excludeFile(root)!);
    writeNative(planNative(root, ["codex"], [scoped()]), options);
    mkdirSync(join(root, "nested"));
    // An intermediate name also works on case-insensitive filesystems.
    renameSync(join(root, from), join(root, "move-tmp"));
    renameSync(join(root, "move-tmp"), join(root, to));
    writeFileSync(join(root, target, "model.ts"), "export const value = 1;\n");

    gitIn(root, "add", "-A");
    const staged = gitIn(root, "diff", "--cached", "--name-only", "-z").split("\0");
    expect(staged).toContain(`${target}/model.ts`);
    expect(staged).not.toContain(`${target}/AGENTS.md`);
    expect(staged).not.toContain(`${target}/.gitignore`);

    writeNative({ files: [], notes: [] }, options);
    expect(existsSync(join(root, target, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(root, target, ".gitignore"))).toBe(false);
    expect(readFileSync(excludeFile(root)!)).toEqual(exclude);
  });

  it("keeps moved personal rules out of both repositories and leaves shared rules committable", () => {
    const { root, project } = setup();
    const outside = join(root, "..", "outside");
    gitIn(root, "init", "-q", outside);
    writeNative(planNative(root, ["codex"], [scoped(), team("mx_team01", "src/shared/**")]), { root, projectDirectory: project });
    renameSync(join(root, "src/original"), join(outside, "moved"));
    gitIn(outside, "add", "-A");
    expect(gitIn(outside, "diff", "--cached", "--name-only")).toBe("");
    gitIn(root, "add", "-A");
    expect(gitIn(root, "diff", "--cached", "--name-only")).toContain("src/shared/AGENTS.md");
    expect(gitIn(root, "diff", "--cached", "--name-only")).not.toMatch(/original|\.gitignore/u);
  });

  it.each(["tracked", "untracked"])("writes a personal rule beside an existing %s Git ignore file and keeps that file committable", kind => {
    const { root, project } = setup();
    const area = join(root, "src/original");
    mkdirSync(area, { recursive: true });
    const original = Buffer.from("# Handwritten\r\n*.log");
    const excludeBefore = Buffer.from("# Own ignores\n*.log\n");
    writeFileSync(join(area, ".gitignore"), original);
    writeFileSync(excludeFile(root)!, excludeBefore);
    if (kind === "tracked") gitIn(root, "add", "src/original/.gitignore");
    const plan = planNative(root, ["codex"], [scoped(), team("mx_team01", "src/shared/**")]);
    const options = { root, projectDirectory: project };

    const result = writeNative(plan, options);

    expect(result).toMatchObject({
      written: expect.arrayContaining(["src/original/AGENTS.md", "src/shared/AGENTS.md"]),
      notes: expect.not.arrayContaining([expect.stringContaining("needs its own Git ignore file")]),
    });
    expect(read(root, "src/original/AGENTS.md")).toContain("Keep generated models consistent with the schema.");
    expect(readFileSync(join(area, ".gitignore"))).toEqual(original);
    const hidden = readFileSync(excludeFile(root)!, "utf8");
    expect(hidden).toContain("\n/src/original/AGENTS.md\n");
    expect(hidden).not.toMatch(/(^|\n)AGENTS\.md\n/u);
    expect(hidden).not.toContain("\n!");
    expect(hidden).not.toContain("src/original/.gitignore");
    expect(existsSync(join(root, "src/shared/.gitignore"))).toBe(false);
    const rebuilt = writeNative(plan, options);
    expect(rebuilt.unchanged).toEqual(expect.arrayContaining(["src/original/AGENTS.md"]));
    expect(readFileSync(excludeFile(root)!, "utf8")).toBe(hidden);
    expect(readFileSync(join(area, ".gitignore"))).toEqual(original);

    writeNative({ files: [], notes: [] }, options);
    expect(existsSync(join(area, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(root, "src/shared/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(area, ".gitignore"))).toEqual(original);
    expect(readFileSync(excludeFile(root)!)).toEqual(excludeBefore);

    writeNative(plan, options);
    gitIn(root, "add", "-A");
    const staged = gitIn(root, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
    expect(staged).toContain("src/shared/AGENTS.md");
    expect(staged).not.toContain("src/original/AGENTS.md");
    if (kind === "untracked") expect(staged).toContain("src/original/.gitignore");
    expect(readFileSync(join(area, ".gitignore"))).toEqual(original);
  });

  it("replaces an older scoped exclude with protection that moves with the folder", () => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    const plan = planNative(root, ["codex"], [scoped()]);
    const exclude = excludeFile(root)!;
    const original = "# Own ignores\r\n*.log\r\n";
    writeFileSync(exclude, original);
    writeNative(plan, options);
    unlinkSync(join(root, "src/original/.gitignore"));
    writeFileSync(exclude, `${original}${EXCLUDE_START}\n/src/original/AGENTS.md\n${EXCLUDE_END}\n`);

    expect(writeNative(plan, options).unchanged).toEqual(["src/original/AGENTS.md"]);
    expect(readFileSync(exclude, "utf8")).toBe(original);
    expect(writeNative(plan, options).unchanged).toEqual(["src/original/AGENTS.md"]);
    renameSync(join(root, "src/original"), join(root, "src/renamed"));
    gitIn(root, "add", "-A");
    expect(gitIn(root, "diff", "--cached", "--name-only")).toBe("CLAUDE.md\n");
  });

  it("keeps scoped local instruction files ignored when their agent directories move", () => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    const output = writeNative(planNative(root, ["claude-code", "copilot"], [scoped()]), options);
    expect(output.written).toHaveLength(2);
    renameSync(join(root, ".claude"), join(root, "claude-moved"));
    renameSync(join(root, ".github"), join(root, "github-moved"));
    gitIn(root, "add", "-A");
    expect(gitIn(root, "diff", "--cached", "--name-only")).toBe("CLAUDE.md\n");
    expect(writeNative({ files: [], notes: [] }, options).removed).toHaveLength(2);
    expect(readFileSync(excludeFile(root)!, "utf8")).not.toContain("mex-local");
  });

  it("checks planned and obsolete local paths in one Git call", () => {
    const { root, project } = setup();
    const plan = (areas: string[], text: string) => planNative(root, ["codex"], areas.map(area => ({
      level: "personal", entry: entry(`mx_note0${area}`, { scope: [`${area}/**`] }, text),
    })));
    const options = { root, projectDirectory: project };
    writeNative(plan(["a", "b", "c", "d"], "Original note."), options);
    execFileSync("git", ["-C", root, "add", "-f", "--", "a/AGENTS.md", "b/AGENTS.md"]);
    vi.mocked(execFileSync).mockClear();

    const result = writeNative(plan(["a", "c"], "Revised note."), options);

    expect(result.written).toEqual(["c/AGENTS.md"]);
    expect(result.removed).toEqual(["d/AGENTS.md"]);
    expect(result.kept).toEqual(["a/AGENTS.md", "b/AGENTS.md"]);
    expect(read(root, "a/AGENTS.md")).toContain("Original note.");
    expect(read(root, "b/AGENTS.md")).toContain("Original note.");
    expect(read(root, "c/AGENTS.md")).toContain("Revised note.");
    expect(vi.mocked(execFileSync).mock.calls.filter(([, args]) => Array.isArray(args) && args.includes("ls-files"))).toHaveLength(1);
  });

  it("keeps a local rule that was staged after Git listed the tracked paths", () => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    const plan = (id: string) => planNative(root, ["claude-code"], [mine(id)]);
    const path = ".claude/rules/mex-local.md";
    writeNative(plan("mx_note01"), options);
    const before = read(root, path);
    const git = vi.mocked(execFileSync);
    const run = git.getMockImplementation()!;
    const argsForStage = ["-C", root, "add", "-f", "--", path];
    const stageAfterListing = vi.fn();
    git.mockImplementation(((file: string, args: readonly string[], opts: Parameters<typeof execFileSync>[2]) => {
      const output = run(file, args, opts);
      if (args.includes("ls-files") && args.includes("-z")) {
        run("git", argsForStage, { stdio: "ignore" });
        stageAfterListing();
      }
      return output;
    }) as typeof execFileSync);
    try {
      expect(writeNative(plan("mx_note02"), options).kept).toEqual([path]);
      expect(stageAfterListing).toHaveBeenCalledOnce();
      expect(read(root, path)).toBe(before);
    } finally { git.mockImplementation(run); }
  });

  it("does not publish personal rules when its exclude file cannot be safely updated", () => {
    const { root, project } = setup();
    const outside = join(root, "..", "outside-exclude.txt");
    writeFileSync(outside, "Keep this file.\n");
    unlinkSync(excludeFile(root)!);
    try { symlinkSync(outside, excludeFile(root)!); } catch { return; }
    expect(() => writeNative(planNative(root, ["claude-code"], [mine("mx_note01")]), { root, projectDirectory: project })).toThrow();
    expect(existsSync(join(root, ".claude/rules/mex-local.md"))).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("Keep this file.\n");
  });
  it("writes, reuses, then removes its own files when entries go", () => {
    const { root, project } = setup();
    let out = writeNative(planNative(root, ["claude-code"], [team("mx_a00001"), team("mx_b00001", "apps/api/**")]), { root, projectDirectory: project });
    expect(out.written.sort()).toEqual([".claude/rules/mex-area-apps-api-b3013059e312.md", ".claude/rules/mex.md"]);
    expect(JSON.parse(read(root, ".mex/native.json")).files).toHaveProperty([".claude/rules/mex.md"]);
    out = writeNative(planNative(root, ["claude-code"], [team("mx_a00001"), team("mx_b00001", "apps/api/**")]), { root, projectDirectory: project });
    expect(out.unchanged.length).toBe(2);
    out = writeNative(planNative(root, ["claude-code"], [team("mx_a00001")]), { root, projectDirectory: project });
    expect(out.removed).toEqual([".claude/rules/mex-area-apps-api-b3013059e312.md"]);
    expect(existsSync(join(root, ".claude/rules/mex-area-apps-api-b3013059e312.md"))).toBe(false);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(true);
  });

  it("never overwrites or deletes a generated file a person edited", () => {
    const { root, project } = setup();
    writeNative(planNative(root, ["claude-code"], [team("mx_a00001")]), { root, projectDirectory: project });
    writeFileSync(join(root, ".claude/rules/mex.md"), `${read(root, ".claude/rules/mex.md")}- My own line.\n`);
    let out = writeNative(planNative(root, ["claude-code"], [team("mx_a00001"), team("mx_c00001")]), { root, projectDirectory: project });
    expect(out.kept).toEqual([".claude/rules/mex.md"]);
    expect(read(root, ".claude/rules/mex.md")).toContain("My own line.");
    out = writeNative(planNative(root, ["claude-code"], []), { root, projectDirectory: project });
    expect(out.kept).toEqual([".claude/rules/mex.md"]);
    expect(existsSync(join(root, ".claude/rules/mex.md"))).toBe(true);
  });

  it("solo: local files are written and hidden from git, and unhidden when they go", () => {
    const { root, project } = setup();
    writeNative(planNative(root, ["claude-code"], [mine("mx_n00001")]), { root, projectDirectory: project });
    expect(read(root, ".claude/rules/mex-local.md")).toContain("Note mx_n00001.");
    expect(readFileSync(excludeFile(root)!, "utf8")).toContain("/.claude/rules/mex-local.md");
    expect(status(root)).not.toContain("mex-local");
    expect(existsSync(join(root, ".mex/native.json"))).toBe(false);
    writeNative(planNative(root, ["claude-code"], []), { root, projectDirectory: project });
    expect(existsSync(join(root, ".claude/rules/mex-local.md"))).toBe(false);
    expect(readFileSync(excludeFile(root)!, "utf8")).not.toContain("mex-local");
  });

  it("keeps a rewritten local AGENTS.md ignored until a person edits it", () => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    writeNative(planNative(root, ["codex"], [mine("mx_rewrite01")]), options);
    expect(read(root, "AGENTS.md")).toContain("Note mx_rewrite01.");
    expect(read(root, "AGENTS.md")).toContain(GENERATED_MARK);
    expect(status(root)).not.toContain("AGENTS.md");
    expect(readFileSync(excludeFile(root)!, "utf8")).toContain("\n/AGENTS.md\n");

    const revised = mine("mx_rewrite01");
    revised.entry.text = "Note mx_rewrite01 revised.";
    revised.entry.mex.one_line = revised.entry.text;
    const rewritten = writeNative(planNative(root, ["codex"], [revised]), options);
    expect(rewritten.written).toContain("AGENTS.md");
    expect(read(root, "AGENTS.md")).toContain("Note mx_rewrite01 revised.");
    expect(status(root)).not.toContain("AGENTS.md");
    expect(readFileSync(excludeFile(root)!, "utf8")).toContain("\n/AGENTS.md\n");

    const unchanged = writeNative(planNative(root, ["codex"], [revised]), options);
    expect(unchanged.unchanged).toContain("AGENTS.md");
    expect(status(root)).not.toContain("AGENTS.md");
    expect(readFileSync(excludeFile(root)!, "utf8")).toContain("\n/AGENTS.md\n");

    const edited = `${read(root, "AGENTS.md")}\nEdited by the person.\n`;
    writeFileSync(join(root, "AGENTS.md"), edited);
    const kept = writeNative(planNative(root, ["codex"], [revised]), options);
    expect(kept.kept).toContain("AGENTS.md");
    expect(read(root, "AGENTS.md")).toBe(edited);
    expect(status(root)).toContain("AGENTS.md");
    expect(readFileSync(excludeFile(root)!, "utf8")).not.toContain("/AGENTS.md");
  });

  it("previews a rewritten local AGENTS.md without dropping its exclude", () => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    writeNative(planNative(root, ["codex"], [mine("mx_rewrite01")]), options);
    const before = read(root, "AGENTS.md");
    const exclude = excludeFile(root)!;
    const revised = mine("mx_rewrite01");
    revised.entry.text = "Note mx_rewrite01 revised.";
    revised.entry.mex.one_line = revised.entry.text;
    const writer = openRecord({ home: join(root, "..", "home") });
    try {
      const preview = new NativeWritePreview();
      const previewed = writeNative(planNative(root, ["codex"], [revised]), { ...options, preview, writer });
      expect(previewed.written).toContain("AGENTS.md");
      expect(read(root, "AGENTS.md")).toBe(before);
      const overlay = preview.snapshot(exclude);
      expect(overlay.data).not.toBeNull();
      expect(Buffer.from(overlay.data!, "base64").toString("utf8")).toContain("\n/AGENTS.md\n");
      preview.apply(writer);
      expect(read(root, "AGENTS.md")).toContain("Note mx_rewrite01 revised.");
      expect(status(root)).not.toContain("AGENTS.md");
      expect(readFileSync(exclude, "utf8")).toContain("\n/AGENTS.md\n");
    } finally { writer.close(); }
  });

  it("previews a rewritten local Claude rule without dropping its exclude", () => {
    const { root, project } = setup();
    const options = { root, projectDirectory: project };
    const path = ".claude/rules/mex-local.md";
    writeNative(planNative(root, ["claude-code"], [mine("mx_rewrite01")]), options);
    const before = read(root, path);
    const exclude = excludeFile(root)!;
    const revised = mine("mx_rewrite01");
    revised.entry.text = "Note mx_rewrite01 revised.";
    revised.entry.mex.one_line = revised.entry.text;
    const writer = openRecord({ home: join(root, "..", "home") });
    try {
      const preview = new NativeWritePreview();
      const previewed = writeNative(planNative(root, ["claude-code"], [revised]), { ...options, preview, writer });
      expect(previewed.written).toContain(path);
      expect(read(root, path)).toBe(before);
      const overlay = preview.snapshot(exclude);
      expect(overlay.data).not.toBeNull();
      expect(Buffer.from(overlay.data!, "base64").toString("utf8")).toContain("/.claude/rules/mex-local.md");
      preview.apply(writer);
      expect(read(root, path)).toContain("Note mx_rewrite01 revised.");
      expect(status(root)).not.toContain("mex-local");
      expect(readFileSync(exclude, "utf8")).toContain("/.claude/rules/mex-local.md");
    } finally { writer.close(); }
  });

  it("keeps the person's own exclude lines", () => {
    const { root, project } = setup();
    writeFileSync(excludeFile(root)!, "# mine\n*.log\n");
    writeNative(planNative(root, ["claude-code"], [mine("mx_n00001")]), { root, projectDirectory: project });
    writeNative(planNative(root, ["claude-code"], []), { root, projectDirectory: project });
    expect(readFileSync(excludeFile(root)!, "utf8")).toBe("# mine\n*.log\n");
  });

  it("removes a scoped folder MEX created and keeps a folder that already existed", async () => {
    const { root, project } = setup();
    const home = dirname(dirname(project));
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      const blocked = join(root, "src", "blocked", ".gitignore");
      let phase = "not called";
      expect(() => changeNativeFile(writer, blocked, { data: null, mode: 0o600 },
        { data: Buffer.from("x\n").toString("base64"), mode: 0o644 }, "file", () => {
          phase = existsSync(dirname(blocked)) ? "folder already created" : "stop";
          throw new Error(phase);
        })).toThrow("stop");
      expect(phase).toBe("stop");
      expect(existsSync(join(root, "src"))).toBe(false);
      expect(existsSync(blocked)).toBe(false);
      const cancelled = writer.db.prepare("SELECT key FROM installs WHERE path=?").get(blocked) as { key: string } | undefined;
      expect(cancelled?.key).toBe("cancelled:native-v1:file");

      const keep = Buffer.from("export const keep = 1;\n");
      const own = Buffer.from("export const owned = 1;\r\n");
      const handwritten = Buffer.from("# Handwritten\r\n*.log\n");
      const excludeBefore = Buffer.from("# Own ignores\n*.log\n");
      const claude = readFileSync(join(root, "CLAUDE.md"));
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "keep.ts"), keep);
      mkdirSync(join(root, "src", "empty"));
      mkdirSync(join(root, "src", "kept"));
      writeFileSync(join(root, "src", "kept", "own.ts"), own);
      writeFileSync(join(root, "src", "kept", ".gitignore"), handwritten);
      const excludePath = excludeFile(root)!;
      writeFileSync(excludePath, excludeBefore);
      const note = (id: string, scope: string) => ({ level: "personal" as const, entry: entry(id, { scope: [scope] }, `Keep ${id} in its folder.`) });
      const result = writeNative(planNative(root, ["codex"], [
        note("mx_fresh01", "src/fresh/**"), note("mx_empty01", "src/empty/**"), note("mx_kept001", "src/kept/**"),
        note("mx_busy001", "src/busy/**"), note("mx_edit001", "src/edited/**"),
      ]), { root, projectDirectory: project, writer });
      expect(result.notes.join("\n")).not.toContain("needs its own Git ignore file");
      expect(result.written).toEqual(expect.arrayContaining([
        "src/fresh/AGENTS.md", "src/empty/AGENTS.md", "src/kept/AGENTS.md", "src/busy/AGENTS.md", "src/edited/AGENTS.md",
      ]));
      expect(read(root, "src/fresh/.gitignore")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
      expect(readFileSync(join(root, "src", "kept", ".gitignore"))).toEqual(handwritten);
      const hidden = readFileSync(excludePath, "utf8");
      expect(hidden).toContain("\n/src/kept/AGENTS.md\n");
      expect(hidden).not.toContain("/src/fresh/AGENTS.md");
      expect(hidden).not.toContain("/src/empty/AGENTS.md");
      expect(hidden).not.toContain("/src/busy/AGENTS.md");
      expect(hidden).not.toContain("/src/edited/AGENTS.md");
      const extra = Buffer.from("export const extra = 1;\r\n");
      writeFileSync(join(root, "src", "busy", "extra.ts"), extra);
      const editedIgnore = readFileSync(join(root, "src", "edited", ".gitignore"));
      const editedFile = join(root, "src", "edited", "AGENTS.md");
      writeFileSync(editedFile, Buffer.concat([readFileSync(editedFile), Buffer.from("\nUser line.\n")]));
      const editedBytes = readFileSync(editedFile);

      writer.close();
      const removed = await uninstallAgents({ home, isNetwork: () => false });
      const conflicts = removed.conflicts.map(path => path.replace(/\\/gu, "/"));
      expect(conflicts.some(path => path.endsWith("/src/edited/AGENTS.md"))).toBe(true);
      expect(conflicts.some(path => path.endsWith("/src/fresh/AGENTS.md") || path.endsWith("/src/fresh"))).toBe(false);
      expect(existsSync(join(root, "src", "fresh"))).toBe(false);
      expect(readdirSync(join(root, "src")).sort()).toEqual(["busy", "edited", "empty", "keep.ts", "kept"]);
      expect(readdirSync(join(root, "src", "empty"))).toEqual([]);
      expect(readdirSync(join(root, "src", "busy"))).toEqual(["extra.ts"]);
      expect(readFileSync(join(root, "src", "busy", "extra.ts"))).toEqual(extra);
      expect(editedIgnore.toString("utf8")).toBe(generatedScopeIgnore(realPath(root), "src/edited/AGENTS.md"));
      expect(readFileSync(editedFile)).toEqual(editedBytes);
      expect(editedBytes.toString("utf8")).toContain(GENERATED_MARK);
      expect(editedBytes.toString("utf8")).toContain("\nUser line.\n");
      expect(readdirSync(join(root, "src", "edited")).sort()).toEqual(["AGENTS.md"]);
      expect(existsSync(join(root, "src", "edited", ".gitignore"))).toBe(false);
      expect(ignoredBy(root, "src/edited/AGENTS.md")).toBeUndefined();
      expect(status(root)).toMatch(/(?:^|\n)\?\? src\/edited\/AGENTS\.md(?:\r?\n|$)/u);
      const indexBefore = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
      const dry = gitOutput(root, ["add", "--dry-run", "--", "src/edited/AGENTS.md"]);
      expect(dry.status).toBe(0);
      expect(dry.text).toMatch(/(?:^|\n)add ['"]src\/edited\/AGENTS\.md['"]/u);
      expect(dry.text).not.toMatch(/ignored by one of your \.gitignore files/u);
      expect(execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean)).toEqual(indexBefore);
      expect(indexBefore).not.toContain("src/edited/AGENTS.md");
      expect(readdirSync(join(root, "src", "kept")).sort()).toEqual([".gitignore", "own.ts"]);
      expect(readFileSync(join(root, "src", "kept", "own.ts"))).toEqual(own);
      expect(readFileSync(join(root, "src", "kept", ".gitignore"))).toEqual(handwritten);
      expect(readFileSync(join(root, "src", "keep.ts"))).toEqual(keep);
      expect(readFileSync(join(root, "CLAUDE.md"))).toEqual(claude);
      expect(readFileSync(excludePath)).toEqual(excludeBefore);
    } finally { writer.close(); }
  });

  it.each([
    ["renaming the scope", "src/original", "src/renamed", "src/renamed"],
    ["moving the scope into a subfolder", "src/original", "nested/original", "nested/original"],
    ["renaming the parent", "src", "renamed", "renamed/original"],
    ["changing only the folder case", "src/original", "src/Original", "src/Original"],
  ])("shows a personal rule beside someone else's Git ignore after %s until MEX runs again", (_label, from, to, target) => {
    const { root, project } = setup();
    const area = join(root, "src/original");
    mkdirSync(area, { recursive: true });
    const ignore = Buffer.from("# Handwritten\n*.log\n");
    const authored = Buffer.from("# Authored instructions\nKeep this file.\n");
    writeFileSync(join(area, ".gitignore"), ignore);
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes/AGENTS.md"), authored);
    const plan = planNative(root, ["codex"], [scoped(), team("mx_team01", "team/shared/**")]);
    const options = { root, projectDirectory: project };
    gitIn(root, "config", "core.ignorecase", "false");
    writeNative(plan, options);
    mkdirSync(dirname(join(root, to)), { recursive: true });
    renameSync(join(root, from), join(root, "move-tmp"));
    renameSync(join(root, "move-tmp"), join(root, to));

    // Nothing has run since the move, so Git shows the personal rule. Hiding
    // every AGENTS.md would also hide a file the person creates afterwards.
    expect(status(root)).toContain(`${target}/AGENTS.md`);
    gitIn(root, "add", "-A");
    const staged = gitIn(root, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
    expect(staged).toContain("notes/AGENTS.md");
    expect(staged).toContain("team/shared/AGENTS.md");
    expect(staged).toContain(`${target}/AGENTS.md`);
    expect(readFileSync(join(root, target, ".gitignore"))).toEqual(ignore);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authored);
    expect(readFileSync(excludeFile(root)!, "utf8")).not.toMatch(/(^|\n)AGENTS\.md\n/u);
    gitIn(root, "rm", "-q", "--cached", "-r", "--", ".");

    const cleaned = writeNative({ files: [], notes: [] }, options);
    expect(cleaned.notes.join("\n")).not.toContain("out of this repo");
    expect(existsSync(join(root, target, "AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, target, ".gitignore"))).toEqual(ignore);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authored);
  });

  it("shows an AGENTS.md the person adds after the personal rule was hidden", () => {
    const { root, project } = setup();
    const area = join(root, "src/original");
    mkdirSync(area, { recursive: true });
    const ignore = Buffer.from("# Handwritten\n*.log\n");
    writeFileSync(join(area, ".gitignore"), ignore);
    const plan = planNative(root, ["codex"], [scoped()]);
    const options = { root, projectDirectory: project };
    writeNative(plan, options);
    const authored = Buffer.from("# Added later\n");
    const added = ["AGENTS.md", "src/original/nested/AGENTS.md", "src/sibling/AGENTS.md", "new-folder/AGENTS.md"];
    for (const path of added) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), authored);
    }

    const porcelain = status(root);
    for (const path of added) expect(porcelain).toContain(path);
    expect(porcelain).not.toContain("src/original/AGENTS.md");
    gitIn(root, "add", "-A");
    const staged = gitIn(root, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
    for (const path of added) expect(staged).toContain(path);
    expect(staged).not.toContain("src/original/AGENTS.md");
    const hidden = readFileSync(excludeFile(root)!, "utf8");
    expect(hidden).toContain("\n/src/original/AGENTS.md\n");
    expect(hidden).not.toMatch(/(^|\n)AGENTS\.md\n/u);
    expect(hidden).not.toContain("\n!");
    expect(readFileSync(join(area, ".gitignore"))).toEqual(ignore);
    for (const path of added) expect(readFileSync(join(root, path))).toEqual(authored);
  });

  it("does not write a personal rule when the folder's Git ignore shows AGENTS.md", () => {
    const { root, project } = setup();
    const area = join(root, "src/original");
    mkdirSync(area, { recursive: true });
    const ignore = Buffer.from("# Handwritten\n!AGENTS.md\n");
    writeFileSync(join(area, ".gitignore"), ignore);
    const result = writeNative(planNative(root, ["codex"], [scoped(), team("mx_team01", "team/shared/**")]), { root, projectDirectory: project });
    expect(existsSync(join(area, "AGENTS.md"))).toBe(false);
    expect(result.notes).toContain("src/original/AGENTS.md was left out. This folder's .gitignore includes AGENTS.md, so Git would show the personal rule.");
    expect(result.written).toContain("team/shared/AGENTS.md");
    expect(readFileSync(join(area, ".gitignore"))).toEqual(ignore);
    gitIn(root, "add", "-A");
    const staged = gitIn(root, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
    expect(staged).toContain("team/shared/AGENTS.md");
    expect(staged).not.toContain("src/original/AGENTS.md");
  });

  it("says when a personal rule left the repo and leaves that copy and its Git ignore untouched", async () => {
    const { root, project } = setup();
    const home = dirname(dirname(project));
    const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
    const registered = join(home, "projects", writer.checkout(root)!.project_id);
    const area = join(root, "src/original");
    mkdirSync(area, { recursive: true });
    const ignore = Buffer.from("# Handwritten\n*.log\n");
    writeFileSync(join(area, ".gitignore"), ignore);
    const parked = join(root, "..", "parked");
    try {
      writeNative(planNative(root, ["codex"], [scoped()]), { root, projectDirectory: registered, writer });
      mkdirSync(parked);
      renameSync(area, join(parked, "original"));
    } finally { writer.close(); }

    const result = await uninstallAgents({ home, isNetwork: () => false });
    expect(result.notes).toContain("If you moved src/original/AGENTS.md out of this repo, delete that generated file there. MEX can't remove files outside this repo.");
    expect(existsSync(join(parked, "original", "AGENTS.md"))).toBe(true);
    expect(readFileSync(join(parked, "original", ".gitignore"))).toEqual(ignore);
    expect(result.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.includes("parked"))).toBe(false);
  });

  it("keeps a generated file when git does not answer during uninstall", () => {
    const { root, project } = setup();
    const canon = realPath(root);
    const home = dirname(dirname(project));
    const writer = openRecord({ home, isNetwork: () => false });
    const body = `${GENERATED_MARK} -->\nKeep this.\n`;
    const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    mkdirSync(join(canon, ".mex"));
    writeFileSync(join(canon, "AGENTS.md"), body);
    writeFileSync(join(canon, ".mex", "native.json"), `${JSON.stringify({ version: 1, files: { "AGENTS.md": digest } })}\n`);
    writer.db.prepare("INSERT INTO projects(id,root_path,kind,created_at) VALUES(?,?,?,?)")
      .run("g-x", canon, "git", new Date().toISOString());
    writer.db.prepare("INSERT INTO checkouts(project_id,path) VALUES(?,?)").run("g-x", canon);
    const git = vi.mocked(execFileSync);
    const run = git.getMockImplementation()!;
    git.mockImplementation(((file: string, args: readonly string[], opts: Parameters<typeof execFileSync>[2]) => {
      if (Array.isArray(args) && args.includes("ls-files")) {
        throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stderr: "" });
      }
      return run(file, args, opts);
    }) as typeof execFileSync);
    try {
      const result = restoreLegacyNativeFiles(writer);
      expect(result.restored.map(path => path.replace(/\\/gu, "/"))).not.toContain(join(canon, "AGENTS.md").replace(/\\/gu, "/"));
      expect(readFileSync(join(canon, "AGENTS.md"), "utf8")).toBe(body);
    } finally {
      git.mockImplementation(run);
      resetGitPace();
      writer.close();
    }
  });

  const authoredExclude = Buffer.from("# Own ignores\r\n*.secret\r\n");
  const handwrittenIgnore = Buffer.from("# Handwritten\r\n*.log\r\n");
  const authoredNotes = Buffer.from("# Authored instructions\r\nKeep this file.\r\n");
  const replacedRule = Buffer.from("# Replaced by the person.\nKeep this instruction.\n");
  const kept = (scope = "src/kept/**"): Candidate => ({
    level: "personal", entry: entry("mx_kept0001", { scope: [scope] }, "Keep the kept folder consistent."),
  });
  const rebuildPlan = (root: string) => planNative(root, ["codex"], [scoped(), kept(), team("mx_team01", "team/shared/**")]);
  const changes = [
    ["replacing it at the same path", "replace"],
    ["editing its text with the marker retained", "edit"],
  ] as const;

  function gitText(root: string, args: string[]): string {
    try { return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }); }
    catch (error) {
      const failed = error as { status?: number; stdout?: string };
      if (failed.status === 1) return String(failed.stdout ?? "");
      throw error;
    }
  }
  function gitOutput(root: string, args: string[]): { status: number; text: string } {
    try { return { status: 0, text: execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }) }; }
    catch (error) {
      const failed = error as { status?: number; stdout?: string; stderr?: string };
      return { status: failed.status ?? 1, text: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
    }
  }
  function ignoredBy(root: string, rel: string): string | undefined {
    try {
      const raw = execFileSync("git", ["-C", root, "check-ignore", "-v", "-z", "--no-index", "--stdin"], { encoding: "utf8", input: `${rel}\0` });
      return raw.replaceAll("\0", "\n");
    } catch (error) {
      const failed = error as { status?: number };
      if (failed.status === 1) return undefined;
      throw error;
    }
  }
  const indexed = (root: string) => gitText(root, ["ls-files", "-z"]).split("\0").filter(Boolean);
  function expectShown(root: string, rel: string, bytes: Buffer) {
    expect(status(root)).toContain(rel);
    expect(ignoredBy(root, rel)).toBeUndefined();
    const dry = gitOutput(root, ["add", "--dry-run", "--", rel]);
    expect(dry.status).toBe(0);
    expect(dry.text).toContain(rel);
    expect(indexed(root)).not.toContain(rel);
    expect(readFileSync(join(root, rel))).toEqual(bytes);
  }
  function expectHidden(root: string, rel: string, bytes: Buffer) {
    expect(status(root)).not.toContain(rel);
    expect(ignoredBy(root, rel)).toBeDefined();
    const dry = gitOutput(root, ["add", "--dry-run", "--", rel]);
    expect(dry.text).not.toMatch(new RegExp(`(?:^|\\n)add ['"]?${rel.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`));
    expect(indexed(root)).not.toContain(rel);
    expect(readFileSync(join(root, rel))).toEqual(bytes);
  }
  function editPersonal(root: string, rel: string, how: "replace" | "edit") {
    const path = join(root, rel);
    if (how === "replace") writeFileSync(path, replacedRule);
    else writeFileSync(path, `${read(root, rel)}\nEdited by the person.\n`);
    return readFileSync(path);
  }
  function writeAuthored(root: string) {
    writeFileSync(excludeFile(root)!, authoredExclude);
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
  }
  function expectNeighbors(root: string, keptBytes: Buffer, handwritten: boolean) {
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
    expect(status(root)).toContain("notes/AGENTS.md");
    expect(status(root)).toContain("team/shared/AGENTS.md");
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
    if (handwritten) {
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
      expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(handwrittenIgnore);
    } else {
      expect(read(root, "src/kept/.gitignore")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
    }
  }

  it("rebuild leaves an intact personal rule hidden and does not rewrite it", () => {
    const { root, project } = setup();
    writeAuthored(root);
    for (const area of ["src/original", "src/kept"]) {
      mkdirSync(join(root, area), { recursive: true });
      writeFileSync(join(root, area, ".gitignore"), handwrittenIgnore);
    }
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const original = readFileSync(join(root, "src/original/AGENTS.md"));
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    writeNative(rebuildPlan(root), options);
    expectHidden(root, "src/original/AGENTS.md", original);
    expectNeighbors(root, keptBytes, true);
  });

  it.each(changes)("rebuild shows a personal rule hidden by info/exclude after %s", (_name, how) => {
    const { root, project } = setup();
    writeAuthored(root);
    for (const area of ["src/original", "src/kept"]) {
      mkdirSync(join(root, area), { recursive: true });
      writeFileSync(join(root, area, ".gitignore"), handwrittenIgnore);
    }
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    expect(readFileSync(excludeFile(root)!, "utf8")).toContain("\n/src/original/AGENTS.md\n");
    expectHidden(root, "src/original/AGENTS.md", readFileSync(join(root, "src/original/AGENTS.md")));
    const bytes = editPersonal(root, "src/original/AGENTS.md", how);
    if (how === "edit") expect(bytes.toString("utf8")).toContain(GENERATED_MARK);

    writeNative(rebuildPlan(root), options);

    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(readFileSync(excludeFile(root)!, "utf8")).not.toContain("/src/original/AGENTS.md");
    expect(readFileSync(excludeFile(root)!, "utf8")).toContain("\n/src/kept/AGENTS.md\n");
    expectNeighbors(root, keptBytes, true);
  });

  it.each(changes)("rebuild shows a scoped rule whose folder ignore MEX generated after %s", (_name, how) => {
    const { root, project } = setup();
    writeAuthored(root);
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    expect(read(root, "src/original/.gitignore")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
    expect(ignoredBy(root, "src/original/AGENTS.md")).toContain(".gitignore");
    expectHidden(root, "src/original/AGENTS.md", readFileSync(join(root, "src/original/AGENTS.md")));
    const bytes = editPersonal(root, "src/original/AGENTS.md", how);
    if (how === "edit") expect(bytes.toString("utf8")).toContain(GENERATED_MARK);

    writeNative(rebuildPlan(root), options);

    expectShown(root, "src/original/AGENTS.md", bytes);
    expectNeighbors(root, keptBytes, false);
  });

  it.each(changes)("rebuild shows a moved scoped rule whose folder ignore MEX generated after %s", (_name, how) => {
    const { root, project } = setup();
    writeAuthored(root);
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    mkdirSync(join(root, "src"), { recursive: true });
    renameSync(join(root, "src/original"), join(root, "move-tmp"));
    renameSync(join(root, "move-tmp"), join(root, "src/renamed"));
    const bytes = editPersonal(root, "src/renamed/AGENTS.md", how);

    writeNative(rebuildPlan(root), options);

    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
    expect(read(root, "src/kept/.gitignore")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
  });

  it.each(changes)("heal shows a generated-ignore scoped rule after %s even when Git listing times out", (_name, how) => {
    const { root, project } = setup();
    writeAuthored(root);
    writeNative(rebuildPlan(root), { root, projectDirectory: project });
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    const bytes = editPersonal(root, "src/original/AGENTS.md", how);
    healPersonalExclude(root, { projectDirectory: project, searchBudgetMs: 0 });
    expectShown(root, "src/original/AGENTS.md", bytes);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
    expect(read(root, "src/kept/.gitignore")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
    expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
  });

  it("previews one generated-ignore release when an edited scoped rule is rebuilt", () => {
    const { root, project } = setup();
    writeAuthored(root);
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const bytes = editPersonal(root, "src/original/AGENTS.md", "edit");
    const writer = openRecord({ home: join(root, "..", "home") });
    try {
      const preview = new NativeWritePreview();
      expect(() => writeNative(rebuildPlan(root), { ...options, preview, writer })).not.toThrow();
      preview.apply(writer);
      expectShown(root, "src/original/AGENTS.md", bytes);
      expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
      expectHidden(root, "src/kept/AGENTS.md", readFileSync(join(root, "src/kept/AGENTS.md")));
    } finally { writer.close(); }
  });

  it("does not delete a sibling generated ignore when another scoped rule is removed", () => {
    const { root, project } = setup();
    writeAuthored(root);
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const keptIgnore = readFileSync(join(root, "src/kept/.gitignore"));
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    unlinkSync(join(root, "src/original/AGENTS.md"));
    healPersonalExclude(root, { projectDirectory: project });
    expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(keptIgnore);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
    gitIn(root, "add", "-f", "--", "src/kept/.gitignore");
    writeNative(planNative(root, ["codex"], [kept(), team("mx_team01", "team/shared/**")]), options);
    expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(keptIgnore);
    expect(readFileSync(join(root, "src/kept/AGENTS.md"))).toEqual(keptBytes);
  });

  it("rebuild keeps a same-path private rule hidden when a linked worktree edits its copy", () => {
    const { root, project } = setup();
    writeAuthored(root);
    for (const area of ["src/original", "src/kept"]) {
      mkdirSync(join(root, area), { recursive: true });
      writeFileSync(join(root, area, ".gitignore"), handwrittenIgnore);
    }
    gitIn(root, "config", "user.email", "fixture@example.invalid");
    gitIn(root, "config", "user.name", "Fixture");
    gitIn(root, "config", "commit.gpgsign", "false");
    gitIn(root, "add", "-A");
    gitIn(root, "commit", "-q", "-m", "Initial");
    const other = join(root, "..", "other");
    gitIn(root, "worktree", "add", "-q", other, "-b", "other");
    const rootReal = realPath(root), otherReal = realPath(other);
    writeNative(rebuildPlan(root), { root, projectDirectory: project, siblingCheckouts: [otherReal] });
    writeNative(rebuildPlan(other), { root: other, projectDirectory: project, siblingCheckouts: [rootReal] });
    const rootBytes = readFileSync(join(root, "src/original/AGENTS.md"));
    const edited = editPersonal(other, "src/original/AGENTS.md", "edit");
    const rebuilt = writeNative(rebuildPlan(other), { root: other, projectDirectory: project, siblingCheckouts: [rootReal] });
    expect(rebuilt.notes.join("\n")).toContain("linked worktree");
    expect(readFileSync(join(other, "src/original/AGENTS.md"))).toEqual(edited);
    expectHidden(root, "src/original/AGENTS.md", rootBytes);
    expect(ignoredBy(root, "src/original/AGENTS.md")).toBeDefined();
    expect(ignoredBy(other, "src/original/AGENTS.md")).toBeDefined();
    writeNative(rebuildPlan(root), { root, projectDirectory: project, siblingCheckouts: [otherReal] });
    expectHidden(root, "src/original/AGENTS.md", rootBytes);
  });

  function linkedPair(root: string) {
    gitIn(root, "config", "user.email", "fixture@example.invalid");
    gitIn(root, "config", "user.name", "Fixture");
    gitIn(root, "config", "commit.gpgsign", "false");
    gitIn(root, "add", "-A");
    gitIn(root, "commit", "-q", "-m", "Initial");
    const other = join(root, "..", "other");
    gitIn(root, "worktree", "add", "-q", other, "-b", "other");
    return { other, otherReal: realPath(other) };
  }

  it("does not hide a linked worktree's authored AGENTS.md behind a shared exclude", () => {
    const { root, project } = setup();
    writeAuthored(root);
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a/.gitignore"), handwrittenIgnore);
    const { other, otherReal } = linkedPair(root);
    const authored = Buffer.from("# Authored in the other worktree\nKeep this file.\n");
    writeFileSync(join(other, "a/AGENTS.md"), authored);
    const plan = planNative(root, ["codex"], [{
      level: "personal", entry: entry("mx_area001", { scope: ["a/**"] }, "Keep the area consistent."),
    }]);

    const result = writeNative(plan, { root, projectDirectory: project, siblingCheckouts: [otherReal] });

    expect(result.notes.join("\n")).toMatch(/linked worktree|shared exclude/u);
    expect(existsSync(join(root, "a/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "a/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(join(other, "a/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(excludeFile(root)!, "utf8")).not.toContain("/a/AGENTS.md");
    expectShown(other, "a/AGENTS.md", authored);
  });

  it("hides a personal rule with a worktree ignore when the linked worktree already has authored AGENTS.md", () => {
    const { root, project } = setup();
    writeAuthored(root);
    mkdirSync(join(root, "a"), { recursive: true });
    const { other, otherReal } = linkedPair(root);
    const authored = Buffer.from("# Authored in the other worktree\nKeep this file.\n");
    mkdirSync(join(other, "a"), { recursive: true });
    writeFileSync(join(other, "a/AGENTS.md"), authored);
    const plan = planNative(root, ["codex"], [{
      level: "personal", entry: entry("mx_area001", { scope: ["a/**"] }, "Keep the area consistent."),
    }]);

    const result = writeNative(plan, { root, projectDirectory: project, siblingCheckouts: [otherReal] });

    expect(result.written).toContain("a/AGENTS.md");
    expect(read(root, "a/.gitignore")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
    expectHidden(root, "a/AGENTS.md", readFileSync(join(root, "a/AGENTS.md")));
    expect(readFileSync(excludeFile(root)!, "utf8")).not.toContain("/a/AGENTS.md");
    expect(existsSync(join(other, "a/.gitignore"))).toBe(false);
    expectShown(other, "a/AGENTS.md", authored);
  });

  it("refuses to delete a tracked or authored scoped ignore at apply", () => {
    const { root, project } = setup();
    writeAuthored(root);
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const generated = readFileSync(join(root, "src/original/.gitignore"));
    editPersonal(root, "src/original/AGENTS.md", "edit");
    const writer = openRecord({ home: join(root, "..", "home") });
    try {
      const authored = new NativeWritePreview();
      writeNative(rebuildPlan(root), { ...options, preview: authored, writer });
      const handwritten = Buffer.from("# Handwritten\n*.log\n");
      writeFileSync(join(root, "src/original/.gitignore"), handwritten);
      expect(() => authored.apply(writer)).toThrow(/changed after it was checked|still in use/u);
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(handwritten);

      writeFileSync(join(root, "src/original/.gitignore"), generated);
      const tracked = new NativeWritePreview();
      writeNative(rebuildPlan(root), { ...options, preview: tracked, writer });
      gitIn(root, "add", "-f", "--", "src/original/.gitignore");
      expect(() => tracked.apply(writer)).toThrow(/still in use|changed after it was checked/u);
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(generated);
    } finally { writer.close(); }
  });

  function missingGit(): void {
    const git = vi.mocked(execFileSync);
    git.mockImplementation((() => {
      throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    }) as typeof execFileSync);
  }
  function unavailableLsFiles(): () => void {
    const git = vi.mocked(execFileSync);
    const run = git.getMockImplementation()!;
    git.mockImplementation(((file: string, args: readonly string[], opts: Parameters<typeof execFileSync>[2]) => {
      if (Array.isArray(args) && args.includes("ls-files")) {
        throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
      }
      return run(file, args, opts);
    }) as typeof execFileSync);
    return () => { git.mockImplementation(run); resetGitPace(); };
  }
  function restoreGit(): void {
    const run = originalGit.execFileSync;
    if (!run) throw new Error("Git wrapper was not captured.");
    vi.mocked(execFileSync).mockImplementation(run);
    resetGitPace();
  }
  function unavailableCheckIgnore(): () => void {
    const git = vi.mocked(execFileSync);
    const run = git.getMockImplementation()!;
    git.mockImplementation(((file: string, args: readonly string[], opts: Parameters<typeof execFileSync>[2]) => {
      if (Array.isArray(args) && args.includes("check-ignore")) {
        throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stderr: "" });
      }
      return run(file, args, opts);
    }) as typeof execFileSync);
    return () => { git.mockImplementation(run); resetGitPace(); };
  }

  it("keeps a force-added scoped ignore when Git is unavailable on heal, preview, and apply", () => {
    const { root, project } = setup();
    writeAuthored(root);
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const trackedIgnore = readFileSync(join(root, "src/original/.gitignore"));
    const untrackedIgnore = readFileSync(join(root, "src/kept/.gitignore"));
    const originalBytes = editPersonal(root, "src/original/AGENTS.md", "edit");
    const keptBytes = editPersonal(root, "src/kept/AGENTS.md", "edit");
    const writer = openRecord({ home: join(root, "..", "home") });
    try {
      const preview = new NativeWritePreview();
      writeNative(rebuildPlan(root), { ...options, preview, writer });
      gitIn(root, "add", "-f", "--", "src/original/.gitignore");
      missingGit();
      expect(() => preview.apply(writer)).toThrow(/still in use|changed after it was checked/u);
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(trackedIgnore);
      expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(untrackedIgnore);

      healPersonalExclude(root, { projectDirectory: project, searchBudgetMs: 0 });
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(trackedIgnore);
      expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(untrackedIgnore);

      restoreGit();
      const stopLsFiles = unavailableLsFiles();
      try { writeNative(rebuildPlan(root), options); }
      finally { stopLsFiles(); }
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(trackedIgnore);
      expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(untrackedIgnore);

      writeNative(rebuildPlan(root), options);
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(trackedIgnore);
      expect(readFileSync(join(root, "src/original/AGENTS.md"))).toEqual(originalBytes);
      expect(existsSync(join(root, "src/kept/.gitignore"))).toBe(false);
      expectShown(root, "src/kept/AGENTS.md", keptBytes);
    } finally {
      restoreGit();
      writer.close();
    }
  });

  it("releases an untracked scoped ignore and refuses a tracked ignore without Git proof", () => {
    const { root, project } = setup();
    writeAuthored(root);
    const options = { root, projectDirectory: project };
    writeNative(rebuildPlan(root), options);
    const canon = realPath(root);
    const trackedPath = "src/original/AGENTS.md";
    const untrackedPath = "src/kept/AGENTS.md";
    const trackedIgnore = readFileSync(join(root, "src/original/.gitignore"));
    const untrackedIgnore = readFileSync(join(root, "src/kept/.gitignore"));
    gitIn(root, "add", "-f", "--", "src/original/.gitignore");
    try {
      expect(releaseGeneratedScopeIgnore(canon, trackedPath, trackedIgnore.toString("utf8"))).toBe(false);
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(trackedIgnore);

      missingGit();
      expect(releaseGeneratedScopeIgnore(canon, trackedPath, trackedIgnore.toString("utf8"))).toBe(false);
      expect(releaseGeneratedScopeIgnore(canon, untrackedPath, untrackedIgnore.toString("utf8"))).toBe(false);
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(trackedIgnore);
      expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(untrackedIgnore);

      restoreGit();
      expect(releaseGeneratedScopeIgnore(canon, untrackedPath, untrackedIgnore.toString("utf8"))).toBe(true);
      expect(existsSync(join(root, "src/kept/.gitignore"))).toBe(false);
      expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(trackedIgnore);
    } finally { restoreGit(); }
  });

  it("does not retarget a scoped ignore without positive untracked proof", () => {
    const { root, project } = setup();
    writeNative(planNative(root, ["codex"], [scoped()]), { root, projectDirectory: project });
    const canon = realPath(root);
    renameSync(join(root, "src/original"), join(root, "move-tmp"));
    renameSync(join(root, "move-tmp"), join(root, "src/renamed"));
    const before = readFileSync(join(root, "src/renamed/.gitignore"));
    gitIn(root, "add", "-f", "--", "src/renamed/.gitignore");
    try {
      expect(retargetGeneratedScopeIgnore(canon, "src/renamed/AGENTS.md", "src/original/AGENTS.md")).toBe(false);
      expect(readFileSync(join(root, "src/renamed/.gitignore"))).toEqual(before);

      gitIn(root, "rm", "--cached", "-q", "-f", "--", "src/renamed/.gitignore");
      missingGit();
      expect(retargetGeneratedScopeIgnore(canon, "src/renamed/AGENTS.md", "src/original/AGENTS.md")).toBe(false);
      expect(readFileSync(join(root, "src/renamed/.gitignore"))).toEqual(before);

      restoreGit();
      expect(retargetGeneratedScopeIgnore(canon, "src/renamed/AGENTS.md", "src/original/AGENTS.md")).toBe(true);
      expect(read(root, "src/renamed/.gitignore")).toBe(generatedScopeIgnore(canon, "src/renamed/AGENTS.md"));
    } finally { restoreGit(); }
  });

  it("still writes shared files and releases a generated scoped ignore in a folder that is not a Git checkout", () => {
    const base = mkdtempSync(join(tmpdir(), "mex-native-"));
    dirs.push(base);
    const folder = join(base, "plain");
    mkdirSync(folder);
    const root = realPath(folder);
    const plan = planNative(root, ["codex"], [team("mx_rule01")]);
    expect(writeNative(plan, { root, only: "shared" }).written).toContain("AGENTS.md");
    expect(read(root, "AGENTS.md")).toContain("Rule mx_rule01.");
    expect(writeNative({ files: [], notes: [] }, { root, only: "shared" }).removed).toContain("AGENTS.md");
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);

    const agentsPath = "src/original/AGENTS.md";
    mkdirSync(join(root, "src/original"), { recursive: true });
    const expected = generatedScopeIgnore(root, agentsPath);
    writeFileSync(join(root, agentsPath), `${GENERATED_MARK} -->\nKeep generated models consistent with the schema.\n`);
    writeFileSync(join(root, "src/original/.gitignore"), expected);
    expect(releaseGeneratedScopeIgnore(root, agentsPath, expected)).toBe(true);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);

    writeFileSync(join(root, "src/original/.gitignore"), expected);
    try {
      missingGit();
      expect(releaseGeneratedScopeIgnore(root, agentsPath, expected)).toBe(true);
      expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    } finally { restoreGit(); }
  });

  const hideCases = [
    ["root AGENTS.md", ["codex"], mine("mx_hide001"), "AGENTS.md", ".gitignore", "!/AGENTS.md\n", "*.log\n"],
    ["scoped AGENTS.md", ["codex"], scoped(), "src/original/AGENTS.md", "src/original/.gitignore", "!AGENTS.md\n", "*.log\n"],
    ["Claude rule", ["claude-code"], mine("mx_hide001"), ".claude/rules/mex-local.md", ".gitignore", "!/.claude/rules/mex-local.md\n", "*.log\n"],
  ] as Array<[string, Array<"codex" | "claude-code">, ReturnType<typeof mine>, string, string, string, string]>;

  it.each(hideCases)("refuses a new %s when a .gitignore negation is explicit, including when check-ignore is unavailable", (_label, agents, candidate, path, ignorePath, negation, harmless) => {
    const { root, project } = setup();
    mkdirSync(dirname(join(root, path)), { recursive: true });
    mkdirSync(dirname(join(root, ignorePath)), { recursive: true });
    writeFileSync(join(root, ignorePath), negation);
    const options = { root, projectDirectory: project };
    const plan = planNative(root, [...agents], [candidate]);
    const shown = writeNative(plan, options);
    expect(existsSync(join(root, path))).toBe(false);
    expect(shown.written).not.toContain(path);
    expect(shown.notes.join("\n")).toMatch(/left out|would show/u);
    expect(readFileSync(join(root, ignorePath), "utf8")).toBe(negation);

    writeFileSync(join(root, ignorePath), harmless);
    const stop = unavailableCheckIgnore();
    try {
      const timed = writeNative(plan, options);
      expect(existsSync(join(root, path))).toBe(false);
      expect(timed.written).not.toContain(path);
      expect(timed.notes.join("\n")).toContain(`Git didn't finish, so MEX didn't check whether Git hides ${path}.`);
      expect(timed.notes.join("\n")).not.toMatch(/would show/u);
      expect(readFileSync(join(root, ignorePath), "utf8")).toBe(harmless);

      writeFileSync(join(root, ignorePath), negation);
      const negatedTimeout = writeNative(plan, options);
      expect(existsSync(join(root, path))).toBe(false);
      expect(negatedTimeout.written).not.toContain(path);
      expect(negatedTimeout.notes.join("\n")).toContain(`Git didn't finish, so MEX didn't check whether Git hides ${path}.`);
      expect(negatedTimeout.notes.join("\n")).not.toMatch(/would show/u);
      expect(readFileSync(join(root, ignorePath), "utf8")).toBe(negation);
    } finally { stop(); }
  });

  it.each(hideCases)("previews the same refusal for a new %s when check-ignore is unavailable", (_label, agents, candidate, path, ignorePath, negation) => {
    const { root, project } = setup();
    mkdirSync(dirname(join(root, path)), { recursive: true });
    mkdirSync(dirname(join(root, ignorePath)), { recursive: true });
    writeFileSync(join(root, ignorePath), negation);
    const writer = openRecord({ home: join(root, "..", "home") });
    const stop = unavailableCheckIgnore();
    try {
      const preview = new NativeWritePreview();
      const previewed = writeNative(planNative(root, [...agents], [candidate]), { root, projectDirectory: project, preview, writer });
      expect(existsSync(join(root, path))).toBe(false);
      expect(previewed.written).not.toContain(path);
      expect(previewed.notes.join("\n")).toContain(`Git didn't finish, so MEX didn't check whether Git hides ${path}.`);
      expect(previewed.notes.join("\n")).not.toMatch(/would show/u);
      preview.apply(writer);
      expect(existsSync(join(root, path))).toBe(false);
      expect(readFileSync(join(root, ignorePath), "utf8")).toBe(negation);
    } finally {
      stop();
      writer.close();
    }
  });

  it.each(hideCases)("keeps an existing %s when check-ignore times out after a .gitignore negation appears", (_label, agents, candidate, path, ignorePath, negation, harmless) => {
    const { root, project } = setup();
    mkdirSync(dirname(join(root, path)), { recursive: true });
    mkdirSync(dirname(join(root, ignorePath)), { recursive: true });
    writeFileSync(join(root, ignorePath), harmless);
    const options = { root, projectDirectory: project };
    writeNative(planNative(root, [...agents], [candidate]), options);
    const before = readFileSync(join(root, path));
    expect(before.toString("utf8")).toContain(GENERATED_MARK);
    writeFileSync(join(root, ignorePath), negation);
    const revised = path === "src/original/AGENTS.md" ? scoped() : mine("mx_hide001");
    revised.entry.text = path === "src/original/AGENTS.md"
      ? "Keep generated models consistent with the schema, revised."
      : "Note mx_hide001 revised.";
    revised.entry.mex.one_line = revised.entry.text;
    const stop = unavailableCheckIgnore();
    try {
      const rebuilt = writeNative(planNative(root, [...agents], [revised]), options);
      expect(readFileSync(join(root, path))).toEqual(before);
      expect(rebuilt.removed).not.toContain(path);
      expect(rebuilt.written).not.toContain(path);
      expect(rebuilt.kept).toContain(path);
      expect(rebuilt.notes.join("\n")).toContain(`Git didn't finish, so MEX didn't check whether Git hides ${path}.`);
      expect(readFileSync(join(root, ignorePath), "utf8")).toBe(negation);

      const cleaned = writeNative({ files: [], notes: [] }, options);
      expect(readFileSync(join(root, path))).toEqual(before);
      expect(cleaned.removed).not.toContain(path);
      expect(cleaned.notes.join("\n")).toContain(`Git didn't finish, so MEX didn't check whether Git hides ${path}.`);
    } finally { stop(); }
  });

  const existingCopyPreviewCases = hideCases.filter(([label]) => label === "root AGENTS.md" || label === "Claude rule");

  it.each(existingCopyPreviewCases)("keeps an existing %s on preview timeout when check-ignore is unavailable", (_label, agents, candidate, path, ignorePath, negation, harmless) => {
    const { root, project } = setup();
    mkdirSync(dirname(join(root, path)), { recursive: true });
    mkdirSync(dirname(join(root, ignorePath)), { recursive: true });
    writeFileSync(join(root, ignorePath), harmless);
    const options = { root, projectDirectory: project };
    writeNative(planNative(root, [...agents], [candidate]), options);
    const before = readFileSync(join(root, path));
    const receipt = readFileSync(join(project, "native-local.json"));
    const exclude = readFileSync(excludeFile(root)!);
    expect(before.toString("utf8")).toContain(GENERATED_MARK);
    writeFileSync(join(root, ignorePath), negation);
    const revised = mine("mx_hide001");
    revised.entry.text = "Note mx_hide001 revised.";
    revised.entry.mex.one_line = revised.entry.text;
    const writer = openRecord({ home: join(root, "..", "home") });
    const stop = unavailableCheckIgnore();
    try {
      const preview = new NativeWritePreview();
      const previewed = writeNative(planNative(root, [...agents], [revised]), { ...options, preview, writer });
      expect(readFileSync(join(root, path))).toEqual(before);
      expect(readFileSync(join(project, "native-local.json"))).toEqual(receipt);
      expect(readFileSync(excludeFile(root)!)).toEqual(exclude);
      expect(previewed.removed).not.toContain(path);
      expect(previewed.written).not.toContain(path);
      expect(previewed.kept).toContain(path);
      expect(previewed.notes.join("\n")).toContain(`Git didn't finish, so MEX didn't check whether Git hides ${path}.`);
      expect(readFileSync(join(root, ignorePath), "utf8")).toBe(negation);
      preview.apply(writer);
      expect(readFileSync(join(root, path))).toEqual(before);
      expect(readFileSync(join(project, "native-local.json"))).toEqual(receipt);
      expect(readFileSync(excludeFile(root)!)).toEqual(exclude);
      expect(readFileSync(join(root, ignorePath), "utf8")).toBe(negation);
    } finally {
      stop();
      writer.close();
    }
  });

  it.each(["direct", "preview"] as const)("refuses Codex personal root AGENTS.md on a %s rebuild with an exclude suffix negation after the MEX block", how => {
    const { root, project } = setup();
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
    const excludePath = excludeFile(root)!;
    const authoredPrefix = Buffer.from("# Own ignores\n*.secret\n");
    writeFileSync(excludePath, authoredPrefix);
    const options = { root, projectDirectory: project };
    const localRule = ".claude/rules/mex-local.md";
    writeNative(planNative(root, ["claude-code"], [mine("mx_hide001")]), options);
    const claudeBytes = readFileSync(join(root, localRule));
    expect(claudeBytes.toString("utf8")).toContain(GENERATED_MARK);
    expectHidden(root, localRule, claudeBytes);
    const established = readFileSync(excludePath);
    expect(established.subarray(0, authoredPrefix.length)).toEqual(authoredPrefix);
    expect(established.toString("utf8")).toContain(EXCLUDE_START);
    expect(established.toString("utf8")).toContain("/.claude/rules/mex-local.md");
    const suffix = Buffer.from("!/AGENTS.md\n# authored after the MEX block\n");
    writeFileSync(excludePath, Buffer.concat([established, suffix]));
    const withSuffix = readFileSync(excludePath);
    const probe = Buffer.from("# Probe\n");
    writeFileSync(join(root, "AGENTS.md"), probe);
    // Verbose check-ignore -v reports a negated pattern as a hit and exits 0,
    // so expectShown and ignoredBy(...).toBeUndefined() cannot prove visibility.
    expect(status(root)).toContain("AGENTS.md");
    const verbose = ignoredBy(root, "AGENTS.md");
    expect(verbose).toBeDefined();
    const ignoreFields = verbose!.split("\n");
    expect(ignoreFields[0]).toMatch(/info[/\\]exclude$/u);
    expect(ignoreFields[2]).toBe("!/AGENTS.md");
    expect(ignoreFields[3]).toBe("AGENTS.md");
    expect(gitOutput(root, ["check-ignore", "-q", "--no-index", "--", "AGENTS.md"]).status).toBe(1);
    const dry = gitOutput(root, ["add", "--dry-run", "--", "AGENTS.md"]);
    expect(dry.status).toBe(0);
    expect(dry.text).toMatch(/(?:^|\n)add ['"]?AGENTS\.md['"]?/u);
    expect(indexed(root)).toEqual([]);
    expect(readFileSync(join(root, "AGENTS.md"))).toEqual(probe);
    unlinkSync(join(root, "AGENTS.md"));
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(root, ".gitignore"))).toBe(false);

    const plan = planNative(root, ["claude-code", "codex"], [mine("mx_hide001")]);
    const refuse = (result: { written: string[]; notes: string[] }) => {
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
      expect(result.written).not.toContain("AGENTS.md");
      expect(result.notes.join("\n")).toMatch(/left out|would show/u);
      expect(status(root)).not.toContain("AGENTS.md");
      const dry = gitOutput(root, ["add", "--dry-run", "--", "AGENTS.md"]);
      expect(dry.text).not.toMatch(/(?:^|\n)add ['"]?AGENTS\.md/u);
      expect(indexed(root)).not.toContain("AGENTS.md");
      expect(readFileSync(join(root, localRule))).toEqual(claudeBytes);
      expectHidden(root, localRule, claudeBytes);
      expect(readFileSync(excludePath)).toEqual(withSuffix);
      expect(readFileSync(excludePath).subarray(0, authoredPrefix.length)).toEqual(authoredPrefix);
      expect(readFileSync(excludePath).subarray(established.length)).toEqual(suffix);
      expect(readFileSync(excludePath, "utf8")).toContain("*.secret");
      expect(readFileSync(excludePath, "utf8")).toContain("!/AGENTS.md");
      expect(readFileSync(excludePath, "utf8")).toContain("# authored after the MEX block");
      expect(existsSync(join(root, ".gitignore"))).toBe(false);
      expect(read(root, "CLAUDE.md")).toBe("# Ours\n");
    };

    if (how === "direct") {
      refuse(writeNative(plan, options));
      return;
    }

    const writer = openRecord({ home: join(root, "..", "home") });
    try {
      const preview = new NativeWritePreview();
      const previewed = writeNative(plan, { ...options, preview, writer });
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
      expect(readFileSync(excludePath)).toEqual(withSuffix);
      refuse(previewed);
      preview.apply(writer);
      refuse(previewed);
    } finally { writer.close(); }
  });

  it.each(["direct", "preview"] as const)("writes Codex personal root AGENTS.md on a %s rebuild with an exclude prefix negation before the MEX block", how => {
    const { root, project } = setup();
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
    const excludePath = excludeFile(root)!;
    const authoredPrefix = Buffer.from("!/AGENTS.md\n");
    writeFileSync(excludePath, authoredPrefix);
    const options = { root, projectDirectory: project };
    const localRule = ".claude/rules/mex-local.md";
    writeNative(planNative(root, ["claude-code"], [mine("mx_hide001")]), options);
    const claudeBytes = readFileSync(join(root, localRule));
    expect(claudeBytes.toString("utf8")).toContain(GENERATED_MARK);
    expectHidden(root, localRule, claudeBytes);
    const established = readFileSync(excludePath);
    expect(established.subarray(0, authoredPrefix.length)).toEqual(authoredPrefix);
    expect(established.toString("utf8")).toContain(EXCLUDE_START);
    expect(established.toString("utf8")).toContain("/.claude/rules/mex-local.md");
    const suffix = Buffer.from("/unrelated\n");
    writeFileSync(excludePath, Buffer.concat([established, suffix]));
    const withSuffix = readFileSync(excludePath);
    const excludeText = withSuffix.toString("utf8");
    const blockLine = excludeText.slice(0, excludeText.indexOf(EXCLUDE_START)).split(/\r?\n/u).length;
    const probe = Buffer.from("# Probe\n");
    writeFileSync(join(root, "AGENTS.md"), probe);
    // Verbose check-ignore -v reports a negated pattern as a hit and exits 0,
    // so expectShown and ignoredBy(...).toBeUndefined() cannot prove visibility.
    expect(status(root)).toContain("AGENTS.md");
    const verbose = ignoredBy(root, "AGENTS.md");
    expect(verbose).toBeDefined();
    const ignoreFields = verbose!.split("\n");
    expect(ignoreFields[0]).toMatch(/info[/\\]exclude$/u);
    expect(Number(ignoreFields[1])).toBeGreaterThan(0);
    expect(Number(ignoreFields[1])).toBeLessThan(blockLine);
    expect(ignoreFields[2]).toBe("!/AGENTS.md");
    expect(ignoreFields[3]).toBe("AGENTS.md");
    expect(gitOutput(root, ["check-ignore", "-q", "--no-index", "--", "AGENTS.md"]).status).toBe(1);
    const dry = gitOutput(root, ["add", "--dry-run", "--", "AGENTS.md"]);
    expect(dry.status).toBe(0);
    expect(dry.text).toMatch(/(?:^|\n)add ['"]?AGENTS\.md['"]?/u);
    expect(indexed(root)).toEqual([]);
    expect(readFileSync(join(root, "AGENTS.md"))).toEqual(probe);
    unlinkSync(join(root, "AGENTS.md"));
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(root, ".gitignore"))).toBe(false);

    const plan = planNative(root, ["claude-code", "codex"], [mine("mx_hide001")]);
    const accept = (result: { written: string[]; notes: string[] }) => {
      const bytes = readFileSync(join(root, "AGENTS.md"));
      expect(bytes.toString("utf8")).toContain(GENERATED_MARK);
      expect(result.written).toContain("AGENTS.md");
      expect(result.notes.join("\n")).not.toMatch(/left out|would show/u);
      expectHidden(root, "AGENTS.md", bytes);
      expect(readFileSync(join(root, localRule))).toEqual(claudeBytes);
      expectHidden(root, localRule, claudeBytes);
      const hidden = readFileSync(excludePath);
      expect(hidden.subarray(0, authoredPrefix.length)).toEqual(authoredPrefix);
      expect(hidden.subarray(hidden.length - suffix.length)).toEqual(suffix);
      expect(hidden.toString("utf8")).toContain("!/AGENTS.md");
      expect(hidden.toString("utf8")).toContain("\n/AGENTS.md\n");
      expect(hidden.toString("utf8")).toContain("/unrelated");
      expect(hidden.toString("utf8")).toContain(EXCLUDE_START);
      expect(existsSync(join(root, ".gitignore"))).toBe(false);
      expect(read(root, "CLAUDE.md")).toBe("# Ours\n");
      const after = ignoredBy(root, "AGENTS.md");
      expect(after).toBeDefined();
      expect(after!.split("\n")[2]).toBe("/AGENTS.md");
    };

    if (how === "direct") {
      accept(writeNative(plan, options));
      return;
    }

    const writer = openRecord({ home: join(root, "..", "home") });
    try {
      const preview = new NativeWritePreview();
      const previewed = writeNative(plan, { ...options, preview, writer });
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
      expect(readFileSync(excludePath)).toEqual(withSuffix);
      expect(previewed.written).toContain("AGENTS.md");
      expect(previewed.notes.join("\n")).not.toMatch(/left out|would show/u);
      preview.apply(writer);
      accept(previewed);
    } finally { writer.close(); }
  });
});
