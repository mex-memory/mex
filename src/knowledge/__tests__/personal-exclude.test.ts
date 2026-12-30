import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uninstallAgents } from "../../install/index.js";
import { openRecord } from "../../record/index.js";
import { realPath } from "../../record/project.js";
import { canonicalExcludeLine, commandNeedsPersonalExcludeHeal } from "../personal-exclude-fast.js";
import { healPersonalExclude, healPersonalRulesIn, healPersonalRulesRequest } from "../personal-exclude.js";
import { planNative } from "../native-plan.js";
import { allowedExcludeLine, excludeFile, readNativeManifest, writeNative } from "../native-write.js";
import { EXCLUDE_START } from "../native-journal.js";
import { entry } from "./fixtures.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const denyRead = vi.hoisted(() => ({ suffix: "" }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const denied = (path: unknown) => !!denyRead.suffix && String(path).replace(/\\/gu, "/").endsWith(denyRead.suffix);
  const fail = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
  return {
    ...actual,
    lstatSync: ((path: Parameters<typeof actual.lstatSync>[0], opts?: Parameters<typeof actual.lstatSync>[1]) => {
      if (denied(path)) fail();
      return actual.lstatSync(path, opts as never);
    }) as typeof actual.lstatSync,
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], opts?: Parameters<typeof actual.readFileSync>[1]) => {
      if (denied(path)) fail();
      return actual.readFileSync(path, opts as never);
    }) as typeof actual.readFileSync,
    readdirSync: ((path: Parameters<typeof actual.readdirSync>[0], opts?: Parameters<typeof actual.readdirSync>[1]) => {
      if (denied(path)) fail();
      return actual.readdirSync(path, opts as never);
    }) as typeof actual.readdirSync,
  };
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

function filesystemIsCaseSensitive(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "mex-case-"));
  try {
    mkdirSync(join(dir, "original"));
    renameSync(join(dir, "original"), join(dir, "original-tmp"));
    renameSync(join(dir, "original-tmp"), join(dir, "Original"));
    return readdirSync(dir).includes("Original") && !readdirSync(dir).includes("original");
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

const kept = () => ({
  level: "personal" as const,
  entry: entry("mx_kept0001", { scope: ["src/kept/**"] }, "Keep the kept folder consistent."),
});
const authoredExclude = Buffer.from("# Own ignores\r\n*.secret\r\n");
const handwrittenIgnore = Buffer.from("# Handwritten\r\n*.log\r\n");
const authoredNotes = Buffer.from("# Authored instructions\r\nKeep this file.\r\n");
const replacedRule = Buffer.from("# Replaced by the person.\nKeep this instruction.\n");

function gitOutput(root: string, args: string[]): { status: number; text: string } {
  try { return { status: 0, text: execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }) }; }
  catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? 1, text: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
  }
}
const indexed = (root: string) => gitText(root, ["ls-files", "-z"]).split("\0").filter(Boolean);
const dryRunAdd = (root: string, rel: string) => gitOutput(root, ["add", "--dry-run", "--", rel]);

function writeOwnedExclude(root: string) {
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  writeFileSync(excludeFile(root)!, authoredExclude);
}

function writeExcludePair(root: string, project: string) {
  writeOwnedExclude(root);
  for (const area of ["src/original", "src/kept"]) {
    mkdirSync(join(root, area), { recursive: true });
    writeFileSync(join(root, area, ".gitignore"), handwrittenIgnore);
  }
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
  writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project });
}

function writeGeneratedPair(root: string, project: string) {
  writeOwnedExclude(root);
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
  writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project });
}

function rebuildPersonal(root: string, project: string) {
  writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project });
}

function personalBytes(root: string, rel: string) {
  return readFileSync(join(root, rel));
}

function editPersonal(root: string, rel: string, how: "replace" | "edit") {
  const path = join(root, rel);
  if (how === "replace") writeFileSync(path, replacedRule);
  else writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from("\nEdited by the person.\n")]));
  return readFileSync(path);
}

function expectShown(root: string, rel: string, bytes: Buffer) {
  expect(status(root)).toContain(rel);
  expect(ignoredBy(root, rel)).toBeUndefined();
  const dry = dryRunAdd(root, rel);
  expect(dry.status).toBe(0);
  expect(dry.text).toContain(rel);
  expect(indexed(root)).not.toContain(rel);
  expect(readFileSync(join(root, rel))).toEqual(bytes);
}

function expectHidden(root: string, rel: string, bytes: Buffer) {
  expect(status(root)).not.toContain(rel);
  expect(ignoredBy(root, rel)).toBeDefined();
  const dry = dryRunAdd(root, rel);
  expect(dry.text).not.toMatch(new RegExp(`(?:^|\\n)add ['"]?${rel.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`));
  expect(indexed(root)).not.toContain(rel);
  expect(readFileSync(join(root, rel))).toEqual(bytes);
}

function expectNeighbors(root: string, keptPath: string, keptBytes: Buffer, ignorePath: string | undefined, ignoreBytes: Buffer | undefined) {
  expectHidden(root, keptPath, keptBytes);
  expect(status(root)).toContain("notes/AGENTS.md");
  expect(status(root)).toContain("team/shared/AGENTS.md");
  expect(ignoredBy(root, "notes/AGENTS.md")).toBeUndefined();
  expect(ignoredBy(root, "team/shared/AGENTS.md")).toBeUndefined();
  expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
  if (ignorePath && ignoreBytes) expect(readFileSync(join(root, ignorePath))).toEqual(ignoreBytes);
}

const changes = [
  ["replacing it at the same path", "replace"],
  ["editing its text with the marker retained", "edit"],
] as const;

describe("an edited personal AGENTS.md is no longer hidden", () => {
  beforeEach(() => vi.stubEnv("MEX_EARLY_AGENTS", "1"));
  afterEach(() => vi.unstubAllEnvs());

  describe.each([
    ["a hook call", (root: string, projectId: string, _project: string) => { healPersonalRulesRequest(JSON.stringify({ root, projectId })); }],
    ["a mex command", (root: string, _projectId: string, _project: string) => { healPersonalRulesIn(root); }],
    ["a rebuild", (root: string, _projectId: string, project: string) => { rebuildPersonal(root, project); }],
  ] as const)("after %s", (_label, touch) => {
    it.each(changes)("shows a personal rule hidden by info/exclude after %s", (_name, how) => {
      const { root, project, projectId } = setup();
      writeExcludePair(root, project);
      const path = "src/original/AGENTS.md";
      const keptPath = "src/kept/AGENTS.md";
      const keptBytes = personalBytes(root, keptPath);
      expect(excludeText(root)).toContain("\n/src/original/AGENTS.md\n");
      expectHidden(root, path, personalBytes(root, path));
      const bytes = editPersonal(root, path, how);
      if (how === "edit") expect(bytes.toString("utf8")).toContain("<!-- mex:generated");
      else expect(bytes.toString("utf8")).not.toContain("<!-- mex:generated");

      touch(root, projectId, project);

      expectShown(root, path, bytes);
      expect(excludeText(root)).not.toContain("/src/original/AGENTS.md");
      expect(excludeText(root)).toContain("\n/src/kept/AGENTS.md\n");
      expectNeighbors(root, keptPath, keptBytes, "src/original/.gitignore", handwrittenIgnore);
      expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(handwrittenIgnore);
    });

    it.each(changes)("shows a scoped rule whose folder ignore MEX generated after %s", (_name, how) => {
      const { root, project, projectId } = setup();
      writeGeneratedPair(root, project);
      const path = "src/original/AGENTS.md";
      const keptPath = "src/kept/AGENTS.md";
      const keptBytes = personalBytes(root, keptPath);
      expect(readFileSync(join(root, "src/original/.gitignore"), "utf8")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
      expect(excludeText(root)).not.toContain("/src/original/AGENTS.md");
      expect(ignoredBy(root, path)).toContain(".gitignore");
      expectHidden(root, path, personalBytes(root, path));
      const bytes = editPersonal(root, path, how);
      if (how === "edit") expect(bytes.toString("utf8")).toContain("<!-- mex:generated");

      touch(root, projectId, project);

      expectShown(root, path, bytes);
      expectNeighbors(root, keptPath, keptBytes, undefined, undefined);
      expect(readFileSync(join(root, "src/kept/.gitignore"), "utf8")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
    });
  });

  it.each(changes)("shows a moved personal rule hidden by info/exclude after %s", (_name, how) => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    move(root, "src/original", "src/renamed");
    const bytes = editPersonal(root, "src/renamed/AGENTS.md", how);
    healPersonalRulesIn(root);
    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expect(excludeText(root)).not.toContain("src/renamed/AGENTS.md");
    expect(excludeText(root)).not.toContain("/src/original/AGENTS.md");
    expectNeighbors(root, "src/kept/AGENTS.md", keptBytes, "src/renamed/.gitignore", handwrittenIgnore);
    rebuildPersonal(root, project);
    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expectNeighbors(root, "src/kept/AGENTS.md", keptBytes, "src/renamed/.gitignore", handwrittenIgnore);
  });

  it.each(changes)("shows a moved scoped rule whose folder ignore MEX generated after %s", (_name, how) => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    move(root, "src/original", "src/renamed");
    const bytes = editPersonal(root, "src/renamed/AGENTS.md", how);
    healPersonalRulesIn(root);
    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expectNeighbors(root, "src/kept/AGENTS.md", keptBytes, undefined, undefined);
    rebuildPersonal(root, project);
    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(bytes);
    expectNeighbors(root, "src/kept/AGENTS.md", keptBytes, undefined, undefined);
  });

  it.each(changes)("drops the info/exclude line after %s even when the search has no time left", (_name, how) => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    const bytes = editPersonal(root, "src/original/AGENTS.md", how);
    const healer = openRecord({ existingOnly: true });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer, searchBudgetMs: 0 }); }
    finally { healer.close(); }
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(excludeText(root)).not.toContain("/src/original/AGENTS.md");
    expectNeighbors(root, "src/kept/AGENTS.md", keptBytes, "src/original/.gitignore", handwrittenIgnore);
  });

  it.each(changes)("shows a generated-ignore scoped rule after %s even when the search has no time left", (_name, how) => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    const bytes = editPersonal(root, "src/original/AGENTS.md", how);
    const healer = openRecord({ existingOnly: true });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer, searchBudgetMs: 0 }); }
    finally { healer.close(); }
    expectShown(root, "src/original/AGENTS.md", bytes);
    expectNeighbors(root, "src/kept/AGENTS.md", keptBytes, undefined, undefined);
  });

  it.each(changes)("drops the info/exclude line after %s when Git does not answer", (_name, how) => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    const bytes = editPersonal(root, "src/original/AGENTS.md", how);
    const git = vi.mocked(execFileSync);
    const run = git.getMockImplementation()!;
    git.mockImplementation(((file: string, args: readonly string[], opts: Parameters<typeof execFileSync>[2]) => {
      if (args.includes("ls-files") || args.includes("diff")) throw new Error("Git did not answer");
      return run(file, args, opts);
    }) as typeof execFileSync);
    try { healPersonalRulesIn(root); }
    finally { git.mockImplementation(run); }
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(excludeText(root)).not.toContain("/src/original/AGENTS.md");
    expectNeighbors(root, "src/kept/AGENTS.md", keptBytes, "src/original/.gitignore", handwrittenIgnore);
  });

  it("keeps an intact personal rule hidden and does not start Git", () => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const bytes = personalBytes(root, "src/original/AGENTS.md");
    const git = vi.mocked(execFileSync);
    git.mockClear();
    expect(commandNeedsPersonalExcludeHeal(root)).toBe(false);
    expect(git).not.toHaveBeenCalled();
    expect(healPersonalRulesIn(root)).toEqual([]);
    expectHidden(root, "src/original/AGENTS.md", bytes);
    expectNeighbors(root, "src/kept/AGENTS.md", personalBytes(root, "src/kept/AGENTS.md"), "src/original/.gitignore", handwrittenIgnore);
  });

  it.each(changes)("asks for a repair after a same-path %s without calling Git", (_name, how) => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    editPersonal(root, "src/original/AGENTS.md", how);
    const git = vi.mocked(execFileSync);
    git.mockClear();
    expect(commandNeedsPersonalExcludeHeal(root)).toBe(true);
    expect(git).not.toHaveBeenCalled();
  });

  it.each(changes)("records a moved personal rule so a later %s becomes visible", (_name, how) => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    move(root, "src/original", "src/renamed");
    healPersonalRulesIn(root);
    expectHidden(root, "src/renamed/AGENTS.md", personalBytes(root, "src/renamed/AGENTS.md"));
    const bytes = editPersonal(root, "src/renamed/AGENTS.md", how);
    healPersonalRulesIn(root);
    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expectNeighbors(root, "src/kept/AGENTS.md", keptBytes, "src/renamed/.gitignore", handwrittenIgnore);
  });

  it.each(changes)("shows a same-path %s rule and keeps the old path of a moved sibling when the search times out part way", (_name, how) => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    move(root, "src/kept", "src/held");
    const bytes = editPersonal(root, "src/original/AGENTS.md", how);
    const healer = openRecord({ existingOnly: true });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer, searchBudgetMs: 0 }); }
    finally { healer.close(); }
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(excludeText(root)).not.toContain("/src/original/AGENTS.md");
    expect(excludeText(root)).toContain("\n/src/kept/AGENTS.md\n");
    expect(status(root)).toContain("src/held/AGENTS.md");
    expect(readFileSync(join(root, "src/held/AGENTS.md"))).toEqual(keptBytes);
    expect(indexed(root)).not.toContain("src/held/AGENTS.md");
    expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(join(root, "src/held/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("releases a leftover generated ignore after AGENTS.md is deleted so a later authored file is visible", () => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    unlinkSync(join(root, "src/original/AGENTS.md"));
    healPersonalRulesIn(root);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    const authored = Buffer.from("# Authored after the generated rule was removed.\n");
    writeFileSync(join(root, "src/original/AGENTS.md"), authored);
    expectShown(root, "src/original/AGENTS.md", authored);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("keeps a moved personal AGENTS.md hidden and releases the old generated ignore", () => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    const bytes = personalBytes(root, "src/original/AGENTS.md");
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    healPersonalRulesIn(root);
    expectHidden(root, "src/renamed/AGENTS.md", bytes);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    const authored = Buffer.from("# Authored in the old scope.\n");
    writeFileSync(join(root, "src/original/AGENTS.md"), authored);
    expectShown(root, "src/original/AGENTS.md", authored);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
  });

  it("retargets a moved generated ignore so a later edit is visible", () => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    move(root, "src/original", "src/renamed");
    healPersonalRulesIn(root);
    expect(readFileSync(join(root, "src/renamed/.gitignore"), "utf8")).toMatch(/^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u);
    const bytes = editPersonal(root, "src/renamed/AGENTS.md", "edit");
    healPersonalRulesIn(root);
    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
  });

  it("records a move onto a space or unicode folder without writing a manifest rebuild cannot read", async () => {
    const { root, project, home } = setup();
    writeExcludePair(root, project);
    const target = filesystemKeeps("my notes") ? "my notes" : filesystemKeeps("笔记") ? "笔记" : "src/renamed";
    move(root, "src/original", target);
    healPersonalRulesIn(root);
    const manifest = readNativeManifest(join(project, "native-local.json"));
    const files = manifest.checkouts?.[root] ?? manifest.files;
    expect(files[`${target}/AGENTS.md`]).toBeDefined();
    expect(files["src/original/AGENTS.md"]).toBeUndefined();
    expect(() => writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project })).not.toThrow();
    const removed = await uninstallAgents({ home, isNetwork: () => false });
    expect(removed.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.includes("native-local.json"))).toBe(false);
  });

  it("keeps an unreadable personal rule hidden, reports a partial repair, and still shows a known replacement", () => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    const bytes = editPersonal(root, "src/original/AGENTS.md", "edit");
    denyRead.suffix = "/src/kept/AGENTS.md";
    try {
      const healed = healPersonalExclude(root, { projectDirectory: project });
      expect(healed.partial).toBe(true);
      expectShown(root, "src/original/AGENTS.md", bytes);
      expect(excludeText(root)).toContain("\n/src/kept/AGENTS.md\n");
    } finally { denyRead.suffix = ""; }
    expect(personalBytes(root, "src/kept/AGENTS.md")).toEqual(keptBytes);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
  });

  it("does not hide a known edited AGENTS.md that lives in a linked checkout at a different path", () => {
    const { root, project, base } = setup();
    writeExcludePair(root, project);
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["add", "-A"]);
    gitText(root, ["commit", "-q", "-m", "Initial"]);
    const other = join(base, "other");
    gitText(root, ["worktree", "add", "-q", other, "-b", "other"]);
    const rootReal = realPath(root), otherReal = realPath(other);
    writeNative(planNative(root, ["codex"], [kept(), team()]), { root, projectDirectory: project, siblingCheckouts: [otherReal] });
    mkdirSync(join(other, "src/original"), { recursive: true });
    writeFileSync(join(other, "src/original/.gitignore"), handwrittenIgnore);
    writeNative(planNative(other, ["codex"], [scoped(), team()]), { root: other, projectDirectory: project, siblingCheckouts: [rootReal] });
    const otherBytes = editPersonal(other, "src/original/AGENTS.md", "edit");
    healPersonalExclude(rootReal, { projectDirectory: project });
    healPersonalExclude(otherReal, { projectDirectory: project });
    expect(readFileSync(join(other, "src/original/AGENTS.md"))).toEqual(otherBytes);
    expect(status(other)).toContain("src/original/AGENTS.md");
    expect(ignoredBy(other, "src/original/AGENTS.md")).toBeUndefined();
    expectHidden(root, "src/kept/AGENTS.md", personalBytes(root, "src/kept/AGENTS.md"));
    expect(excludeText(root)).toContain("\n/src/kept/AGENTS.md\n");
    expect(ignoredBy(root, "src/kept/AGENTS.md")).toBeDefined();
  });

  it("keeps the intact sibling generated ignore when the other scoped rule is deleted", () => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    const keptIgnore = readFileSync(join(root, "src/kept/.gitignore"));
    unlinkSync(join(root, "src/original/AGENTS.md"));
    healPersonalRulesIn(root);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(keptIgnore);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
    expect(ignoredBy(root, "src/kept/AGENTS.md")).toContain(".gitignore");
  });

  it("does not delete a tracked sibling generated ignore after the other scoped rule is deleted", () => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    const keptIgnore = readFileSync(join(root, "src/kept/.gitignore"));
    gitText(root, ["add", "-f", "--", "src/kept/.gitignore"]);
    unlinkSync(join(root, "src/original/AGENTS.md"));
    healPersonalRulesIn(root);
    expect(readFileSync(join(root, "src/kept/.gitignore"))).toEqual(keptIgnore);
    expect(indexed(root)).toContain("src/kept/.gitignore");
    expect(personalBytes(root, "src/kept/AGENTS.md")).toEqual(keptBytes);
  });

  it("keeps the old generated ignore when a moved AGENTS.md is not yet rediscovered", () => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const bytes = personalBytes(root, "src/original/AGENTS.md");
    const ignore = readFileSync(join(root, "src/original/.gitignore"));
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    const healer = openRecord({ existingOnly: true });
    try {
      const first = healPersonalExclude(root, { projectDirectory: project, writer: healer, searchBudgetMs: 0 });
      expect(first.partial).toBe(true);
    } finally { healer.close(); }
    expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(ignore);
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(bytes);
    healPersonalRulesIn(root);
    expectHidden(root, "src/renamed/AGENTS.md", bytes);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    const manifest = readNativeManifest(join(project, "native-local.json"));
    const files = manifest.checkouts?.[root] ?? manifest.files;
    expect(files["src/renamed/AGENTS.md"]).toBeDefined();
    expect(files["src/original/AGENTS.md"]).toBeUndefined();
  });

  it("does not treat two identical missing rules as one definitive move", () => {
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const original = personalBytes(root, "src/original/AGENTS.md");
    writeFileSync(join(root, "src/kept/AGENTS.md"), original);
    const manifestPath = join(project, "native-local.json");
    const manifest = readNativeManifest(manifestPath);
    const digest = (manifest.checkouts?.[root] ?? manifest.files)["src/original/AGENTS.md"]!;
    const nextFiles = { ...(manifest.checkouts?.[root] ?? manifest.files), "src/kept/AGENTS.md": digest };
    writeFileSync(manifestPath, `${JSON.stringify(manifest.checkouts ? { ...manifest, checkouts: { ...manifest.checkouts, [root]: nextFiles } } : { version: 1, files: nextFiles }, null, 2)}\n`);
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    unlinkSync(join(root, "src/kept/AGENTS.md"));
    const healed = healPersonalExclude(root, { projectDirectory: project });
    expect(healed.partial).toBe(true);
    const after = readNativeManifest(manifestPath);
    const recorded = after.checkouts?.[root] ?? after.files;
    expect(recorded["src/renamed/AGENTS.md"]).toBeUndefined();
    expect(recorded["src/original/AGENTS.md"]).toBe(digest);
    expect(recorded["src/kept/AGENTS.md"]).toBe(digest);
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(original);
  });

  it("keeps a same-path private rule hidden in the other linked worktree when one copy is edited", () => {
    const { root, project, base } = setup();
    writeExcludePair(root, project);
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["add", "-A"]);
    gitText(root, ["commit", "-q", "-m", "Initial"]);
    const other = join(base, "other");
    gitText(root, ["worktree", "add", "-q", other, "-b", "other"]);
    const rootReal = realPath(root), otherReal = realPath(other);
    writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project, siblingCheckouts: [otherReal] });
    writeNative(planNative(other, ["codex"], [scoped(), kept(), team()]), { root: other, projectDirectory: project, siblingCheckouts: [rootReal] });
    const rootBytes = personalBytes(root, "src/original/AGENTS.md");
    const otherBytes = editPersonal(other, "src/original/AGENTS.md", "edit");
    const healed = healPersonalExclude(otherReal, { projectDirectory: project });
    expect(healed.partial).toBe(true);
    expect(healed.notes.map(note => note.note).join("\n")).toContain("linked worktree");
    expect(healed.notes.map(note => note.note).join("\n")).not.toContain("could not finish checking personal rule files");
    expect(readFileSync(join(other, "src/original/AGENTS.md"))).toEqual(otherBytes);
    expectHidden(root, "src/original/AGENTS.md", rootBytes);
    expect(ignoredBy(root, "src/original/AGENTS.md")).toBeDefined();
    expect(ignoredBy(other, "src/original/AGENTS.md")).toBeDefined();
    healPersonalExclude(rootReal, { projectDirectory: project });
    expectHidden(root, "src/original/AGENTS.md", rootBytes);
    expect(readFileSync(join(other, "src/original/AGENTS.md"))).toEqual(otherBytes);
    writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project, siblingCheckouts: [otherReal] });
    expectHidden(root, "src/original/AGENTS.md", rootBytes);
    expect(ignoredBy(other, "src/original/AGENTS.md")).toBeDefined();
  });

  it("shows an edited generated-ignore rule in one worktree and keeps the other worktree private", () => {
    const { root, project, base } = setup();
    writeGeneratedPair(root, project);
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["add", "-A"]);
    gitText(root, ["commit", "-q", "-m", "Initial"]);
    const other = join(base, "other");
    gitText(root, ["worktree", "add", "-q", other, "-b", "other"]);
    const rootReal = realPath(root), otherReal = realPath(other);
    writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project, siblingCheckouts: [otherReal] });
    writeNative(planNative(other, ["codex"], [scoped(), kept(), team()]), { root: other, projectDirectory: project, siblingCheckouts: [rootReal] });
    const rootBytes = personalBytes(root, "src/original/AGENTS.md");
    const otherBytes = editPersonal(other, "src/original/AGENTS.md", "edit");
    healPersonalExclude(otherReal, { projectDirectory: project });
    healPersonalExclude(rootReal, { projectDirectory: project });
    expectShown(other, "src/original/AGENTS.md", otherBytes);
    expectHidden(root, "src/original/AGENTS.md", rootBytes);
    expect(ignoredBy(root, "src/original/AGENTS.md")).toContain(".gitignore");
    expect(ignoredBy(other, "src/original/AGENTS.md")).toBeUndefined();
    writeNative(planNative(other, ["codex"], [scoped(), kept(), team()]), { root: other, projectDirectory: project, siblingCheckouts: [rootReal] });
    expectShown(other, "src/original/AGENTS.md", otherBytes);
    expectHidden(root, "src/original/AGENTS.md", rootBytes);
  });

  it("does not treat a separate clone as a linked worktree sibling", () => {
    const { root, project, base } = setup();
    writeExcludePair(root, project);
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["add", "-A"]);
    gitText(root, ["commit", "-q", "-m", "Initial"]);
    const clone = join(base, "clone");
    execFileSync("git", ["clone", "-q", root, clone]);
    const rootReal = realPath(root), cloneReal = realPath(clone);
    writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project, siblingCheckouts: [cloneReal] });
    mkdirSync(join(clone, "src/original"), { recursive: true });
    writeFileSync(join(clone, "src/original/.gitignore"), handwrittenIgnore);
    writeNative(planNative(clone, ["codex"], [scoped(), kept(), team()]), { root: clone, projectDirectory: project, siblingCheckouts: [rootReal] });
    const cloneBytes = editPersonal(clone, "src/original/AGENTS.md", "edit");
    healPersonalExclude(cloneReal, { projectDirectory: project });
    healPersonalExclude(rootReal, { projectDirectory: project });
    expectShown(clone, "src/original/AGENTS.md", cloneBytes);
    expectHidden(root, "src/original/AGENTS.md", personalBytes(root, "src/original/AGENTS.md"));
    expect(ignoredBy(root, "src/original/AGENTS.md")).toBeDefined();
    expect(ignoredBy(clone, "src/original/AGENTS.md")).toBeUndefined();
  });

  it.each(["delete", "move"] as const)("keeps a shared exclude line after a successful %s when the other worktree still owns that path", how => {
    const { root, project, base } = setup();
    writeExcludePair(root, project);
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["add", "-A"]);
    gitText(root, ["commit", "-q", "-m", "Initial"]);
    const other = join(base, "other");
    gitText(root, ["worktree", "add", "-q", other, "-b", "other"]);
    const rootReal = realPath(root), otherReal = realPath(other);
    writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project, siblingCheckouts: [otherReal] });
    writeNative(planNative(other, ["codex"], [scoped(), kept(), team()]), { root: other, projectDirectory: project, siblingCheckouts: [rootReal] });
    const otherBytes = personalBytes(other, "src/original/AGENTS.md");
    if (how === "delete") unlinkSync(join(root, "src/original/AGENTS.md"));
    else move(root, "src/original", "src/renamed");
    healPersonalExclude(rootReal, { projectDirectory: project });
    expectHidden(other, "src/original/AGENTS.md", otherBytes);
    expect(ignoredBy(other, "src/original/AGENTS.md")).toBeDefined();
    expect(excludeText(root)).toContain("\n/src/original/AGENTS.md\n");
    if (how === "move") {
      expectHidden(root, "src/renamed/AGENTS.md", personalBytes(root, "src/renamed/AGENTS.md"));
      expect(excludeText(root)).toContain("\n/src/renamed/AGENTS.md\n");
    }
    healPersonalExclude(otherReal, { projectDirectory: project });
    expectHidden(other, "src/original/AGENTS.md", otherBytes);
  });

  it("does not record a move or drop the receipt when the same private bytes appear beside an authored file", () => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const original = personalBytes(root, "src/original/AGENTS.md");
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    mkdirSync(join(root, "src/copied"));
    writeFileSync(join(root, "src/copied/AGENTS.md"), original);
    mkdirSync(join(root, "notes-extra"));
    const authored = Buffer.from("# Authored beside the moved rule.\n");
    writeFileSync(join(root, "notes-extra/AGENTS.md"), authored);
    const manifestPath = join(project, "native-local.json");
    const digest = (readNativeManifest(manifestPath).checkouts?.[root] ?? readNativeManifest(manifestPath).files)["src/original/AGENTS.md"]!;
    const healed = healPersonalExclude(root, { projectDirectory: project });
    expect(healed.partial).toBe(true);
    const recorded = readNativeManifest(manifestPath).checkouts?.[root] ?? readNativeManifest(manifestPath).files;
    expect(recorded["src/original/AGENTS.md"]).toBe(digest);
    expect(recorded["src/renamed/AGENTS.md"]).toBeUndefined();
    expect(recorded["src/copied/AGENTS.md"]).toBeUndefined();
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(original);
    expect(readFileSync(join(root, "src/copied/AGENTS.md"))).toEqual(original);
    expectShown(root, "notes-extra/AGENTS.md", authored);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
  });

  it("keeps the receipt when a partial scan cannot finish looking for a moved rule", () => {
    const { root, project } = setup();
    writeExcludePair(root, project);
    const bytes = personalBytes(root, "src/original/AGENTS.md");
    move(root, "src/original", "src/renamed");
    const manifestPath = join(project, "native-local.json");
    const digest = (readNativeManifest(manifestPath).checkouts?.[root] ?? readNativeManifest(manifestPath).files)["src/original/AGENTS.md"]!;
    const healer = openRecord({ existingOnly: true });
    try {
      const first = healPersonalExclude(root, { projectDirectory: project, writer: healer, searchBudgetMs: 0 });
      expect(first.partial).toBe(true);
    } finally { healer.close(); }
    const recorded = readNativeManifest(manifestPath).checkouts?.[root] ?? readNativeManifest(manifestPath).files;
    expect(recorded["src/original/AGENTS.md"]).toBe(digest);
    expect(recorded["src/renamed/AGENTS.md"]).toBeUndefined();
    expect(excludeText(root)).toContain("\n/src/original/AGENTS.md\n");
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(bytes);
  });

  it.each([
    ["info/exclude", writeExcludePair],
    ["a generated ignore", writeGeneratedPair],
  ] as const)("finds a moved personal rule after %s when the old path is replaced before the first heal", (_label, writePair) => {
    const { root, project } = setup();
    writePair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    const moved = personalBytes(root, "src/original/AGENTS.md");
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    const authored = Buffer.from("# Authored after the personal rule moved.\n");
    writeFileSync(join(root, "src/original/AGENTS.md"), authored);
    healPersonalRulesIn(root);
    expectShown(root, "src/original/AGENTS.md", authored);
    expectHidden(root, "src/renamed/AGENTS.md", moved);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
    const recorded = readNativeManifest(join(project, "native-local.json"));
    const files = recorded.checkouts?.[root] ?? recorded.files;
    expect(files["src/renamed/AGENTS.md"]).toBeDefined();
    expect(files["src/original/AGENTS.md"]).toBeUndefined();
    expect(status(root)).toContain("notes/AGENTS.md");
  });

  it("releases a case-renamed generated ignore after the personal rule is edited", () => {
    if (!filesystemIsCaseSensitive()) return;
    const { root, project } = setup();
    writeGeneratedPair(root, project);
    const keptBytes = personalBytes(root, "src/kept/AGENTS.md");
    move(root, "src/original", "src/Original");
    const bytes = editPersonal(root, "src/Original/AGENTS.md", "edit");
    expect(commandNeedsPersonalExcludeHeal(root)).toBe(true);
    healPersonalRulesIn(root);
    expectShown(root, "src/Original/AGENTS.md", bytes);
    expect(existsSync(join(root, "src/Original/.gitignore"))).toBe(false);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("says once when a moved rule could not be looked up, through a mex command and a hook call", () => {
    const unresolved = "MEX could not finish checking personal rule files. Run mex again.";
    const cli = setup();
    writeExcludePair(cli.root, cli.project);
    move(cli.root, "src/original", "src/renamed");
    const first = healPersonalRulesIn(cli.root, { searchBudgetMs: 0 });
    expect(first).toContain(unresolved);
    expect(first.join("\n")).not.toContain("linked worktree");
    expect(healPersonalRulesIn(cli.root, { searchBudgetMs: 0 })).toEqual([]);
    expect(excludeText(cli.root)).toContain("\n/src/original/AGENTS.md\n");

    const hooked = setup();
    writeExcludePair(hooked.root, hooked.project);
    move(hooked.root, "src/original", "src/renamed");
    const git = vi.mocked(execFileSync);
    const run = git.getMockImplementation()!;
    git.mockImplementation(((file: string, args: readonly string[], opts: Parameters<typeof execFileSync>[2]) => {
      if (args.includes("ls-files") || args.includes("diff")) throw new Error("Git did not answer");
      return run(file, args, opts);
    }) as typeof execFileSync);
    try {
      const reply = healPersonalRulesRequest(JSON.stringify({ root: hooked.root, projectId: hooked.projectId }));
      expect(reply.partial).toBe(true);
      expect(reply.notes.map(note => note.note)).toContain(unresolved);
      expect(reply.notes.map(note => note.note).join("\n")).not.toContain("linked worktree");
      expect(reply.notes.filter(note => note.note === unresolved)).toHaveLength(1);
    } finally { git.mockImplementation(run); }
  });
});

describe("healing a missing root exclude beside an unregistered worktree", () => {
  beforeEach(() => vi.stubEnv("MEX_EARLY_AGENTS", "1"));
  afterEach(() => vi.unstubAllEnvs());

  const listed = (root: string, rel: string) => status(root).split(/\r?\n/u).some(line => line.slice(3) === rel);
  const authoredAgents = Buffer.from("# Authored in the other worktree\nKeep this file.\n");
  const rootPersonal = {
    level: "personal" as const,
    entry: entry("mx_rootn01", {}, "Keep the root instructions personal."),
  };

  function expectUnstaged(root: string, rel: string) {
    expect(indexed(root)).not.toContain(rel);
    expect(staged(root)).toEqual([]);
  }
  function expectVisible(root: string, rel: string, bytes: Buffer) {
    expect(existsSync(join(root, rel))).toBe(true);
    expect(readFileSync(join(root, rel))).toEqual(bytes);
    expect(listed(root, rel)).toBe(true);
    expect(ignoredBy(root, rel)).toBeUndefined();
    expectUnstaged(root, rel);
  }
  function expectPrivateHidden(root: string, rel: string, bytes: Buffer) {
    expect(readFileSync(join(root, rel))).toEqual(bytes);
    expect(listed(root, rel)).toBe(false);
    expect(ignoredBy(root, rel)).toBeDefined();
    expectUnstaged(root, rel);
  }
  function authoredExcludeKept(root: string) {
    expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
  }
  function commitLinked(root: string, other: string) {
    gitText(root, ["config", "user.email", "fixture@example.invalid"]);
    gitText(root, ["config", "user.name", "Fixture"]);
    gitText(root, ["config", "commit.gpgsign", "false"]);
    gitText(root, ["add", "-A"]);
    gitText(root, ["commit", "-q", "-m", "Initial"]);
    expectUnstaged(root, "AGENTS.md");
    gitText(root, ["worktree", "add", "-q", other, "-b", "other"]);
  }
  function expectUnregistered(project: string, root: string, other: string, otherReal: string) {
    const manifest = readNativeManifest(join(project, "native-local.json"));
    expect((manifest.checkouts?.[root] ?? manifest.files)["AGENTS.md"]).toBeDefined();
    expect(manifest.checkouts?.[other]).toBeUndefined();
    expect(manifest.checkouts?.[otherReal]).toBeUndefined();
    expect(Object.keys(manifest.checkouts ?? {}).some(path => {
      try { return realPath(path) === otherReal; } catch { return path === other || path === otherReal; }
    })).toBe(false);
  }

  it("keeps B's authored root AGENTS.md visible when healing a missing shared exclude, then re-hides A's private copy after that file is gone", () => {
    const { root, project, base } = setup();
    writeOwnedExclude(root);
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
    writeNative(planNative(root, ["codex"], [rootPersonal]), { root, projectDirectory: project });
    const privateBytes = personalBytes(root, "AGENTS.md");
    expect(privateBytes.toString("utf8")).toContain("<!-- mex:generated");
    expect(excludeText(root)).toContain("\n/AGENTS.md\n");
    expectPrivateHidden(root, "AGENTS.md", privateBytes);

    const other = join(base, "other");
    commitLinked(root, other);
    const rootReal = realPath(root), otherReal = realPath(other);
    expect(realPath(excludeFile(root)!)).toBe(realPath(excludeFile(other)!));
    expect(existsSync(join(other, "AGENTS.md"))).toBe(false);
    expectUnregistered(project, root, other, otherReal);

    writeFileSync(excludeFile(root)!, authoredExclude);
    expect(excludeText(root)).toBe(authoredExclude.toString("utf8"));
    expect(excludeText(root)).not.toContain("/AGENTS.md");
    authoredExcludeKept(root);
    writeFileSync(join(other, "AGENTS.md"), authoredAgents);
    expectVisible(root, "AGENTS.md", privateBytes);
    expectVisible(other, "AGENTS.md", authoredAgents);

    const healed = healPersonalExclude(rootReal, { projectDirectory: project });
    expectVisible(root, "AGENTS.md", privateBytes);
    expectVisible(other, "AGENTS.md", authoredAgents);
    expect(excludeText(root)).not.toContain("/AGENTS.md");
    authoredExcludeKept(root);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(healed.partial).toBe(true);
    const warning = healed.notes.map(note => note.note).join("\n");
    expect(warning).toMatch(/AGENTS\.md/u);
    expect(warning).toMatch(/could be visible/u);

    unlinkSync(join(other, "AGENTS.md"));
    expect(existsSync(join(other, "AGENTS.md"))).toBe(false);
    expect(excludeText(root)).not.toContain("/AGENTS.md");
    healPersonalExclude(rootReal, { projectDirectory: project });
    expect(existsSync(join(root, "AGENTS.md"))).toBe(true);
    expect(readFileSync(join(root, "AGENTS.md"))).toEqual(privateBytes);
    expect(excludeText(root)).toContain("\n/AGENTS.md\n");
    expect(listed(root, "AGENTS.md")).toBe(false);
    expect(ignoredBy(root, "AGENTS.md")).toContain(".git/info/exclude");
    expect(ignoredBy(root, "AGENTS.md")).toContain("AGENTS.md");
    expectUnstaged(root, "AGENTS.md");
    expect(staged(other)).toEqual([]);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    authoredExcludeKept(root);
  });
});
