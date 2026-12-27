import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uninstallAgents } from "../../install/index.js";
import { openRecord } from "../../record/index.js";
import { canonicalExcludeLine, commandNeedsPersonalExcludeHeal } from "../personal-exclude-fast.js";
import { healPersonalExclude, healPersonalRulesIn, healPersonalRulesRequest } from "../personal-exclude.js";
import { planNative } from "../native-plan.js";
import { allowedExcludeLine, excludeFile, writeNative } from "../native-write.js";
import { EXCLUDE_START } from "../native-journal.js";
import { entry } from "./fixtures.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const scoped = () => ({
  level: "personal" as const,
  entry: entry("mx_scoped01", { scope: ["src/original/**"] }, "Keep generated models consistent with the schema."),
});
const team = () => ({
  level: "team" as const,
  entry: entry("mx_team01", { scope: ["team/shared/**"] }, "Rule mx_team01."),
});

function gitText(root: string, args: string[]): string {
  try { return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }); }
  catch (error) {
    const failed = error as { status?: number; stdout?: string };
    if (failed.status === 1) return String(failed.stdout ?? "");
    throw error;
  }
}
const status = (root: string) => gitText(root, ["status", "--porcelain", "--untracked-files=all"]);
const staged = (root: string) => gitText(root, ["diff", "--cached", "--name-only", "-z"]).split("\0").filter(Boolean);
const excludeText = (root: string) => readFileSync(excludeFile(root)!, "utf8");

function setup() {
  const base = mkdtempSync(join(tmpdir(), "mex-personal-"));
  dirs.push(base);
  const parent = join(base, "mex");
  const root = join(base, "repo");
  mkdirSync(root, { recursive: true });
  vi.stubEnv("MEX_HOME", parent);
  vi.stubEnv("HOME", parent);
  vi.stubEnv("USERPROFILE", parent);
  execFileSync("git", ["init", "-q", "repo"], { cwd: base });
  execFileSync("git", ["-C", root, "config", "core.ignorecase", "false"]);
  execFileSync("git", ["-C", root, "config", "core.quotePath", "false"]);
  const writer = openRecord({ projectPath: root, home: join(parent, ".mex"), isNetwork: () => false });
  const projectId = writer.checkout(root)!.project_id;
  const project = join(parent, ".mex", "projects", projectId);
  mkdirSync(project, { recursive: true });
  writer.close();
  return { root, project, projectId, home: join(parent, ".mex"), base };
}

function move(root: string, from: string, to: string) {
  mkdirSync(dirname(join(root, to)), { recursive: true });
  renameSync(join(root, from), join(root, "move-tmp"));
  renameSync(join(root, "move-tmp"), join(root, to));
}

function writeRules(root: string, project: string) {
  const area = join(root, "src/original");
  mkdirSync(area, { recursive: true });
  const ignore = Buffer.from("# Handwritten\n*.log\n");
  writeFileSync(join(area, ".gitignore"), ignore);
  mkdirSync(join(root, "notes"));
  const authored = Buffer.from("# Authored instructions\nKeep this file.\n");
  writeFileSync(join(root, "notes/AGENTS.md"), authored);
  writeNative(planNative(root, ["codex"], [scoped(), team()]), { root, projectDirectory: project });
  return { ignore, authored };
}

const moves = [
  ["renaming the scope", "src/original", "src/renamed", "src/renamed"],
  ["moving the scope into a subfolder", "src/original", "nested/original", "nested/original"],
  ["renaming the parent", "src", "renamed", "renamed/original"],
  ["changing only the folder case", "src/original", "src/Original", "src/Original"],
] as const;

describe("personal rules stay exact paths", () => {
  beforeEach(() => vi.stubEnv("MEX_EARLY_AGENTS", "1"));
  afterEach(() => vi.unstubAllEnvs());

  describe.each([
    ["a hook call", (root: string, projectId: string) => healPersonalRulesRequest(JSON.stringify({ root, projectId })).notes.map(note => note.note)],
    ["a mex command", (root: string, _projectId: string) => healPersonalRulesIn(root)],
  ] as const)("after %s", (_label, touch) => {
    it.each(moves)("hides the personal rule after %s and still shows a file the person wrote", (_name, from, to, target) => {
      const { root, project, projectId } = setup();
      const { ignore, authored } = writeRules(root, project);
      move(root, from, to);

      // Nothing has run since the move. Git shows the personal rule, and add would take it.
      expect(status(root)).toContain(`${target}/AGENTS.md`);
      gitText(root, ["add", "-A"]);
      expect(staged(root)).toContain(`${target}/AGENTS.md`);
      expect(staged(root)).toContain("notes/AGENTS.md");
      expect(staged(root)).toContain("team/shared/AGENTS.md");
      gitText(root, ["rm", "-q", "--cached", "-r", "--", "."]);

      touch(root, projectId);
      gitText(root, ["add", "-A"]);
      const names = staged(root);
      expect(names).not.toContain(`${target}/AGENTS.md`);
      expect(names).toContain("notes/AGENTS.md");
      expect(names).toContain("team/shared/AGENTS.md");
      expect(readFileSync(join(root, target, ".gitignore"))).toEqual(ignore);
      expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authored);
      const hidden = excludeText(root);
      expect(hidden).toContain(`\n/${target}/AGENTS.md\n`);
      expect(hidden).not.toMatch(/(^|\n)AGENTS\.md\n/u);
      expect(hidden).not.toContain("\n!");
      expect(hidden).not.toContain("team/shared/AGENTS.md");
    });
  });

  it("shows an AGENTS.md the person adds in the root, the rule folder, a sibling and a new folder", () => {
    const { root, project } = setup();
    const { ignore } = writeRules(root, project);
    const authored = Buffer.from("# Added later\n");
    const added = ["AGENTS.md", "src/original/nested/AGENTS.md", "src/sibling/AGENTS.md", "new-folder/AGENTS.md"];
    for (const path of added) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), authored);
    }
    const git = vi.mocked(execFileSync);
    git.mockClear();
    expect(commandNeedsPersonalExcludeHeal(root)).toBe(false);
    expect(git).not.toHaveBeenCalled();
    expect(healPersonalRulesIn(root)).toEqual([]);
    expect(git).not.toHaveBeenCalled();

    const porcelain = status(root);
    for (const path of added) expect(porcelain).toContain(path);
    expect(porcelain).not.toContain("src/original/AGENTS.md");
    gitText(root, ["add", "-A"]);
    const names = staged(root);
    for (const path of added) expect(names).toContain(path);
    expect(names).not.toContain("src/original/AGENTS.md");
    expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(ignore);
    expect(excludeText(root)).not.toMatch(/(^|\n)AGENTS\.md\n/u);
  });

  it("does not call Git while every recorded personal file is still at its path, and does when one is gone", () => {
    const { root, project } = setup();
    writeRules(root, project);
    const git = vi.mocked(execFileSync);
    git.mockClear();
    expect(commandNeedsPersonalExcludeHeal(root)).toBe(false);
    expect(git).not.toHaveBeenCalled();
    move(root, "src/original", "src/renamed");
    git.mockClear();
    expect(commandNeedsPersonalExcludeHeal(root)).toBe(true);
    expect(git).not.toHaveBeenCalled();
  });

  it("keeps a sentence the hook could not show and says it on the next mex command", () => {
    const { root, project, projectId } = setup();
    writeRules(root, project);
    move(root, "src/original", "src/renamed");
    gitText(root, ["add", "--", "src/renamed/AGENTS.md"]);
    const sentence = "src/renamed/AGENTS.md is a personal rule and it is staged. Unstage it with: git rm --cached -- src/renamed/AGENTS.md";
    const hooked = healPersonalRulesRequest(JSON.stringify({ root, projectId })).notes.map(note => note.note);
    expect(hooked).toContain(sentence);
    expect(hooked.join("\n")).not.toContain("git restore");
    expect(healPersonalRulesIn(root)).toEqual([sentence]);
    expect(healPersonalRulesIn(root)).toEqual([]);
    gitText(root, ["rm", "-q", "--cached", "--", "src/renamed/AGENTS.md"]);
    gitText(root, ["add", "-A"]);
    expect(staged(root)).not.toContain("src/renamed/AGENTS.md");
    expect(staged(root)).toContain("notes/AGENTS.md");
  });

  it("says once when the moved rule is already staged, then leaves it unstaged after the person unstages it", () => {
    const { root, project } = setup();
    writeRules(root, project);
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["commit", "--allow-empty", "-q", "-m", "Initial"]);
    move(root, "src/original", "src/renamed");
    gitText(root, ["add", "-A"]);
    const first = healPersonalRulesIn(root);
    expect(first).toContain("src/renamed/AGENTS.md is a personal rule and it is staged. Unstage it with: git restore --staged -- src/renamed/AGENTS.md");
    expect(first.join("\n")).not.toContain("git rm --cached");
    expect(healPersonalRulesIn(root)).toEqual([]);
    gitText(root, ["restore", "--staged", "--", "src/renamed/AGENTS.md"]);
    gitText(root, ["add", "-A"]);
    const names = staged(root);
    expect(names).not.toContain("src/renamed/AGENTS.md");
    expect(names).toContain("notes/AGENTS.md");
  });

  it("says once when the moved rule is already committed, and does not stage it again after it stops being tracked", () => {
    const { root, project } = setup();
    writeRules(root, project);
    move(root, "src/original", "src/renamed");
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["add", "--", "src/renamed/AGENTS.md"]);
    gitText(root, ["commit", "-q", "-m", "Record a generated rule"]);
    const first = healPersonalRulesIn(root);
    expect(first).toContain("src/renamed/AGENTS.md is a personal rule and it is already committed. To stop tracking it without deleting the file: git rm --cached -- src/renamed/AGENTS.md");
    expect(first.join("\n")).not.toContain("git restore");
    expect(healPersonalRulesIn(root)).toEqual([]);
    gitText(root, ["rm", "-q", "--cached", "--", "src/renamed/AGENTS.md"]);
    gitText(root, ["add", "-A"]);
    expect(staged(root)).not.toContain("src/renamed/AGENTS.md");
    expect(staged(root)).toContain("notes/AGENTS.md");
  });

  it("does not hide a generated file whose contents are not the personal rule", () => {
    const { root, project } = setup();
    writeRules(root, project);
    move(root, "src/original", "src/renamed");
    const personal = readFileSync(join(root, "src/renamed/AGENTS.md"), "utf8");
    mkdirSync(join(root, "src/decoy"));
    writeFileSync(join(root, "src/decoy/AGENTS.md"), personal + "\nAn authored line.\n");
    healPersonalRulesIn(root);
    const hidden = excludeText(root);
    expect(hidden).toContain("\n/src/renamed/AGENTS.md\n");
    expect(hidden).not.toContain("src/decoy/AGENTS.md");
    gitText(root, ["add", "-A"]);
    const names = staged(root);
    expect(names).toContain("src/decoy/AGENTS.md");
    expect(names).not.toContain("src/renamed/AGENTS.md");
  });

  it("leaves an edited moved rule visible and drops the path that no longer matches it", () => {
    const { root, project } = setup();
    writeRules(root, project);
    move(root, "src/original", "src/renamed");
    writeFileSync(join(root, "src/renamed/AGENTS.md"), readFileSync(join(root, "src/renamed/AGENTS.md"), "utf8") + "\nEdited.\n");
    healPersonalRulesIn(root);
    const hidden = excludeText(root);
    expect(hidden).not.toContain("src/renamed/AGENTS.md");
    expect(hidden).not.toContain("/src/original/AGENTS.md");
    expect(status(root)).toContain("src/renamed/AGENTS.md");
    gitText(root, ["add", "-A"]);
    expect(staged(root)).toContain("src/renamed/AGENTS.md");
  });

  it("keeps the old path when Git does not answer, and does not guess a new one", () => {
    const { root, project } = setup();
    writeRules(root, project);
    move(root, "src/original", "src/renamed");
    const git = vi.mocked(execFileSync);
    const run = git.getMockImplementation()!;
    git.mockImplementation(((file: string, args: readonly string[], opts: Parameters<typeof execFileSync>[2]) => {
      if (args.includes("ls-files") || args.includes("diff")) throw new Error("Git did not answer");
      return run(file, args, opts);
    }) as typeof execFileSync);
    try { healPersonalRulesIn(root); }
    finally { git.mockImplementation(run); }
    const hidden = excludeText(root);
    expect(hidden).toContain("\n/src/original/AGENTS.md\n");
    expect(hidden).not.toContain("src/renamed/AGENTS.md");
    expect(status(root)).toContain("src/renamed/AGENTS.md");
    gitText(root, ["add", "-A"]);
    expect(staged(root)).toContain("src/renamed/AGENTS.md");
  });

  it("drops a bare name and a re-include without hiding a file the person added", () => {
    const { root, project } = setup();
    writeRules(root, project);
    const file = excludeFile(root)!;
    const text = readFileSync(file, "utf8").replace(`${EXCLUDE_START}\n`, `${EXCLUDE_START}\nAGENTS.md\n!/notes/AGENTS.md\n`);
    writeFileSync(file, text);
    writeFileSync(join(root, "AGENTS.md"), "# Added later\n");
    healPersonalRulesIn(root);
    const hidden = excludeText(root);
    expect(hidden).not.toMatch(/(^|\n)AGENTS\.md\n/u);
    expect(hidden).not.toContain("\n!");
    expect(hidden).toContain("\n/src/original/AGENTS.md\n");
    gitText(root, ["add", "-A"]);
    expect(staged(root)).toContain("AGENTS.md");
    expect(staged(root)).toContain("notes/AGENTS.md");
    expect(staged(root)).not.toContain("src/original/AGENTS.md");
  });

  it("restores the exclude file byte for byte on uninstall, including a repair made after a move", async () => {
    const { root, project, home } = setup();
    const area = join(root, "src/original");
    mkdirSync(area, { recursive: true });
    writeFileSync(join(area, ".gitignore"), "# Handwritten\n*.log\n");
    const before = readFileSync(excludeFile(root)!);
    const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
    try { writeNative(planNative(root, ["codex"], [scoped()]), { root, projectDirectory: project, writer }); }
    finally { writer.close(); }
    move(root, "src/original", "src/renamed");
    const healer = openRecord({ existingOnly: true });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }
    const healed = excludeText(root);
    expect(healed).toContain("\n/src/renamed/AGENTS.md\n");
    expect(healed).not.toContain("/src/original/AGENTS.md");
    const removed = await uninstallAgents({ home, isNetwork: () => false });
    expect(removed.conflicts).toEqual([]);
    expect(readFileSync(excludeFile(root)!)).toEqual(before);
  });

  it("writes an escaped exact line and refuses a line git would widen", () => {
    expect(canonicalExcludeLine("src/original/AGENTS.md")).toBe("/src/original/AGENTS.md");
    expect(canonicalExcludeLine("my notes/AGENTS.md")).toBe("/my\\ notes/AGENTS.md");
    expect(canonicalExcludeLine("[draft]/AGENTS.md")).toBe("/\\[draft\\]/AGENTS.md");
    expect(canonicalExcludeLine("#notes/AGENTS.md")).toBe("/\\#notes/AGENTS.md");
    expect(canonicalExcludeLine("!important/AGENTS.md")).toBe("/\\!important/AGENTS.md");
    expect(canonicalExcludeLine("notes /AGENTS.md")).toBe("/notes\\ /AGENTS.md");
    expect(canonicalExcludeLine("a'b/AGENTS.md")).toBe("/a\\'b/AGENTS.md");
    expect(canonicalExcludeLine('a"b/AGENTS.md')).toBe('/a\\"b/AGENTS.md');
    expect(canonicalExcludeLine("a*b/AGENTS.md")).toBe("/a\\*b/AGENTS.md");
    expect(canonicalExcludeLine("a?b/AGENTS.md")).toBe("/a\\?b/AGENTS.md");
    expect(canonicalExcludeLine("笔记/AGENTS.md")).toBe("/笔记/AGENTS.md");
    expect(canonicalExcludeLine("../AGENTS.md")).toBeUndefined();
    if (process.platform === "win32") expect(canonicalExcludeLine("a\\b/AGENTS.md")).toBeUndefined();
    else expect(canonicalExcludeLine("a\\b/AGENTS.md")).toBe("/a\\\\b/AGENTS.md");
    expect(allowedExcludeLine("/src/original/AGENTS.md")).toBe(true);
    expect(allowedExcludeLine("/my\\ notes/AGENTS.md")).toBe(true);
    expect(allowedExcludeLine("/\\[draft\\]/AGENTS.md")).toBe(true);
    expect(allowedExcludeLine("/[draft]/AGENTS.md")).toBe(false);
    expect(allowedExcludeLine("/a*b/AGENTS.md")).toBe(false);
    expect(allowedExcludeLine("AGENTS.md")).toBe(false);
    expect(allowedExcludeLine("!/notes/AGENTS.md")).toBe(false);
  });

  it("quotes a staged path the shell would split", () => {
    const { root, project } = setup();
    writeRules(root, project);
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["commit", "--allow-empty", "-q", "-m", "Initial"]);
    move(root, "src/original", "my notes");
    gitText(root, ["add", "-A"]);
    const first = healPersonalRulesIn(root);
    expect(first).toContain('my notes/AGENTS.md is a personal rule and it is staged. Unstage it with: git restore --staged -- "my notes/AGENTS.md"');
    expect(first.join("\n")).not.toContain("git rm --cached");
    expect(first.join("\n")).not.toContain("git restore --staged -- my notes/AGENTS.md");
  });

  it("can create the folder names every platform must hide", () => {
    const kept = new Set(folderNamesThisOsKeeps().map(item => item.dir));
    for (const name of ["my notes", "[draft]", "#notes", "!important", "笔记"]) expect(kept.has(name), name).toBe(true);
  });

  it.each(folderNamesThisOsKeeps())("hides a personal rule in a folder with $label and not a sibling", ({ dir, sibling, needle, also }) => {
    const { root, project } = setup();
    const { ignore } = writeRules(root, project);
    const personal = `${dir}/AGENTS.md`;
    const extra = [sibling === "notes" ? undefined : `${sibling}/AGENTS.md`, ...(also ?? [])].filter((path): path is string => path !== undefined);
    for (const path of extra) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "# A different note\n");
    }
    move(root, "src/original", dir);
    expect(ignoredBy(root, personal)).toBeUndefined();
    healPersonalRulesIn(root);
    const hit = ignoredBy(root, personal);
    expect(hit).toContain(".git/info/exclude");
    expect(hit).toContain(personal);
    expect(ignoredBy(root, "notes/AGENTS.md")).toBeUndefined();
    expect(ignoredBy(root, "team/shared/AGENTS.md")).toBeUndefined();
    for (const path of extra) expect(ignoredBy(root, path)).toBeUndefined();
    healPersonalExclude(root, { projectDirectory: project });
    expect(ignoredBy(root, personal)).toContain(personal);
    const hidden = excludeText(root);
    expect(hidden).toContain(needle);
    expect(hidden).not.toMatch(/(^|\n)AGENTS\.md\n/u);
    expect(hidden).not.toContain("\n!");
    expect(readFileSync(join(root, dir, ".gitignore"))).toEqual(ignore);
    gitText(root, ["add", "-A"]);
    const names = staged(root);
    expect(names).not.toContain(personal);
    expect(names).toContain("notes/AGENTS.md");
    expect(names).toContain("team/shared/AGENTS.md");
    for (const path of extra) expect(names).toContain(path);
  });

  // Creating and staging the thousand-file fixture is the slow part. The product search budget stays 2s.
  it("finds a moved personal rule past a thousand other AGENTS.md files", () => {
    const { root, project } = setup();
    writeRules(root, project);
    for (let i = 0; i < 1000; i++) {
      const rel = `crowd/${String(i).padStart(4, "0")}/AGENTS.md`;
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), "# Other\n");
    }
    move(root, "src/original", "zzz-kept");
    mkdirSync(join(root, "zzz-other"));
    writeFileSync(join(root, "zzz-other/AGENTS.md"), "# Other\n");
    expect(ignoredBy(root, "zzz-kept/AGENTS.md")).toBeUndefined();
    // The hook's 2 s search budget is about speed; this test is about finding the file under load.
    healPersonalRulesIn(root, { searchBudgetMs: 60_000 });
    const hit = ignoredBy(root, "zzz-kept/AGENTS.md");
    expect(hit).toContain(".git/info/exclude");
    expect(hit).toContain("zzz-kept/AGENTS.md");
    expect(ignoredBy(root, "crowd/0000/AGENTS.md")).toBeUndefined();
    expect(ignoredBy(root, "crowd/0999/AGENTS.md")).toBeUndefined();
    expect(ignoredBy(root, "zzz-other/AGENTS.md")).toBeUndefined();
    expect(ignoredBy(root, "notes/AGENTS.md")).toBeUndefined();
    const hidden = excludeText(root);
    expect(hidden).toContain("\n/zzz-kept/AGENTS.md\n");
    expect(hidden).not.toContain("crowd/");
    gitText(root, ["add", "-A"]);
    const names = staged(root);
    expect(names).not.toContain("zzz-kept/AGENTS.md");
    expect(names).toContain("crowd/0000/AGENTS.md");
    expect(names).toContain("zzz-other/AGENTS.md");
    expect(names).toContain("notes/AGENTS.md");
    expect(names).toContain("team/shared/AGENTS.md");
  }, 60_000);

  it("keeps the old path when the search has no time left", () => {
    const { root, project } = setup();
    writeRules(root, project);
    move(root, "src/original", "src/renamed");
    const healer = openRecord({ existingOnly: true });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer, searchBudgetMs: 0 }); }
    finally { healer.close(); }
    const hidden = excludeText(root);
    expect(hidden).toContain("\n/src/original/AGENTS.md\n");
    expect(hidden).not.toContain("src/renamed/AGENTS.md");
    expect(status(root)).toContain("src/renamed/AGENTS.md");
    gitText(root, ["add", "-A"]);
    expect(staged(root)).toContain("src/renamed/AGENTS.md");
    expect(staged(root)).toContain("notes/AGENTS.md");
  });

  it("still records a case-only rename when the search has no time left", () => {
    const { root, project } = setup();
    writeRules(root, project);
    move(root, "src/original", "src/Original");
    const healer = openRecord({ existingOnly: true });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer, searchBudgetMs: 0 }); }
    finally { healer.close(); }
    const hidden = excludeText(root);
    expect(hidden).toContain("\n/src/Original/AGENTS.md\n");
    expect(hidden).not.toContain("/src/original/AGENTS.md");
    gitText(root, ["add", "-A"]);
    expect(staged(root)).not.toContain("src/Original/AGENTS.md");
    expect(staged(root)).toContain("notes/AGENTS.md");
  });
});

/** True when this operating system stores `name` as its own directory name. */
function filesystemKeeps(name: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), "mex-name-"));
  try {
    mkdirSync(join(dir, name));
    return readdirSync(dir).includes(name);
  } catch { return false; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function folderNamesThisOsKeeps() {
  const candidates = [
    { label: "a space", dir: "my notes", sibling: "mynotes", needle: "my\\ notes" },
    { label: "brackets", dir: "[draft]", sibling: "d", needle: "\\[draft\\]", also: ["draft/AGENTS.md", "nested/[draft]/AGENTS.md"] },
    { label: "a hash", dir: "#notes", sibling: "notes", needle: "\\#notes" },
    { label: "a bang", dir: "!important", sibling: "important", needle: "\\!important" },
    { label: "unicode", dir: "笔记", sibling: "notes", needle: "笔记" },
    { label: "a trailing space", dir: "notes ", sibling: "notes", needle: "notes\\ " },
    { label: "a quote", dir: "a'b", sibling: "ab", needle: "a\\'b" },
    { label: "a double quote", dir: 'a"b', sibling: "ab", needle: 'a\\"b' },
    { label: "a star", dir: "a*b", sibling: "axb", needle: "a\\*b", also: ["ab/AGENTS.md"] },
    { label: "a question mark", dir: "a?b", sibling: "axb", needle: "a\\?b" },
    { label: "a backslash", dir: "a\\b", sibling: "ab", needle: "a\\\\b" },
  ];
  return candidates.filter(item => filesystemKeeps(item.dir));
}

function ignoredBy(root: string, rel: string): string | undefined {
  try {
    // -z keeps a quote or a backslash in the path. The default line quotes
    // those characters, so the path this test created would not appear in it.
    // This git only accepts -z together with --stdin.
    const raw = execFileSync("git", ["-C", root, "check-ignore", "-v", "-z", "--no-index", "--stdin"], { encoding: "utf8", input: `${rel}\0` });
    return raw.replaceAll("\0", "\n");
  } catch (error) {
    const failed = error as { status?: number };
    if (failed.status === 1) return undefined;
    throw error;
  }
}
