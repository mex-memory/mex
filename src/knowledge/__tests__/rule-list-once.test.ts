import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resetGitPace } from "../../git-run.js";
import { readRules } from "../../repo-start/command.js";
import { listRepositoryFilesAsync, listRuleSources, scanRuleFiles } from "../rule-files.js";

const SECRET = "IGNORED_RULE_BODY_4c1e";
const VISIBLE = "VISIBLE_RULE_BODY_4c1e";
const state = vi.hoisted(() => ({ mode: "real" as "real" | "timeout" | "refused" | "not-a-repo" | "ok", execLists: 0, syncLists: 0 }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((file: string, args?: readonly string[], options?: unknown, callback?: unknown) => {
    const list = args ?? [];
    const done = (typeof options === "function" ? options : callback) as ((error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void) | undefined;
    if (file === "git" && list.includes("ls-files") && state.mode !== "real" && done) {
      state.execLists += 1;
      if (state.mode === "timeout") done(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), "", "");
      else if (state.mode === "refused") {
        const stderr = "fatal: detected dubious ownership in repository\n";
        done(Object.assign(new Error("refused"), { status: 128, stderr }), "", stderr);
      } else if (state.mode === "not-a-repo") {
        const stderr = "fatal: not a git repository\n";
        done(Object.assign(new Error("not a repo"), { status: 128, stderr }), "", stderr);
      } else done(null, "AGENTS.md\0", "");
      return { kill() {} } as ReturnType<typeof actual.execFile>;
    }
    return actual.execFile(file, args as string[], options as never, callback as never);
  }) as typeof actual.execFile;
  const execFileSync = ((file: string, args?: readonly string[], options?: unknown) => {
    const list = args ?? [];
    if (file === "git" && list.includes("ls-files")) state.syncLists += 1;
    return actual.execFileSync(file, args as string[], options as never);
  }) as typeof actual.execFileSync;
  return { ...actual, execFile, execFileSync };
});

const roots: string[] = [];
afterEach(() => {
  state.mode = "real";
  state.execLists = 0;
  state.syncLists = 0;
  resetGitPace();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tree(): { base: string; root: string } {
  const base = mkdtempSync(join(tmpdir(), "mex-rule-once-"));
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

it("does not start a second git list when the first one does not answer", async () => {
  const { base, root } = tree();
  gitInit(root);
  vi.stubEnv("MEX_HOME", join(base, "home"));
  state.mode = "timeout";
  const listed = await listRepositoryFilesAsync(root);
  expect(listed).toMatchObject({ files: [], note: expect.stringMatching(/didn't finish/) });
  expect(state.execLists).toBe(1);
  const rules = await readRules(root, Promise.resolve(listed));
  listRuleSources(root, listed.files);
  expect(state.execLists).toBe(1);
  expect(state.syncLists).toBe(0);
  expect(rules?.scan.files).toEqual([]);
  expect(rules?.scan.note).toMatch(/didn't finish/);
  const packed = JSON.stringify(rules);
  expect(packed).not.toContain(SECRET);
  expect(packed).not.toContain(VISIBLE);
});

it("does not start a second git list when git refuses", async () => {
  const { base, root } = tree();
  gitInit(root);
  vi.stubEnv("MEX_HOME", join(base, "home"));
  state.mode = "refused";
  const listed = await listRepositoryFilesAsync(root);
  expect(listed.files).toEqual([]);
  expect(listed.note).toMatch(/Git said/);
  const rules = await readRules(root, Promise.resolve(listed));
  expect(state.execLists).toBe(1);
  expect(state.syncLists).toBe(0);
  expect(rules?.scan.files).toEqual([]);
  const packed = JSON.stringify(rules);
  expect(packed).not.toContain(SECRET);
  expect(packed).not.toContain(VISIBLE);
});

it("uses one answered list and does not list again", async () => {
  const { root } = tree();
  state.mode = "ok";
  const listed = await listRepositoryFilesAsync(root);
  expect(listed).toEqual({ files: ["AGENTS.md"] });
  expect(listed.note).toBeUndefined();
  const scan = scanRuleFiles(root, "2026-12-07", listed.files, undefined, process.env, listed.note);
  listRuleSources(root, listed.files);
  expect(state.execLists).toBe(1);
  expect(state.syncLists).toBe(0);
  expect(scan.files.map(file => file.path)).toContain("AGENTS.md");
  expect(scan.files.map(file => file.path)).not.toContain("hidden/AGENTS.md");
  expect(scan.note).toBeUndefined();
  const packed = JSON.stringify(scan);
  expect(packed).toContain(VISIBLE);
  expect(packed).not.toContain(SECRET);
});

it("walks once, without git, when the folder is not a repository", async () => {
  const { root } = tree();
  state.mode = "not-a-repo";
  const listed = await listRepositoryFilesAsync(root);
  const scan = scanRuleFiles(root, "2026-12-07", listed.files, undefined, process.env, listed.note);
  expect(state.execLists).toBe(1);
  expect(state.syncLists).toBe(0);
  expect(scan.files.map(file => file.path)).toContain("AGENTS.md");
  expect(scan.files.map(file => file.path)).not.toContain("hidden/AGENTS.md");
  expect(scan.files.map(file => file.path)).not.toContain("skip/CLAUDE.md");
  expect(scan.note).toBeUndefined();
  expect(JSON.stringify(scan)).not.toContain(SECRET);
  expect(JSON.stringify(scan)).toContain(VISIBLE);
});

it("lists once when the scan is the first look", () => {
  const { root } = tree();
  gitInit(root);
  resetGitPace();
  state.mode = "real";
  const scan = scanRuleFiles(root);
  expect(state.syncLists).toBe(1);
  expect(state.execLists).toBe(0);
  expect(scan.files.map(file => file.path)).toContain("AGENTS.md");
  expect(scan.files.map(file => file.path)).not.toContain("hidden/AGENTS.md");
  expect(scan.note).toBeUndefined();
  expect(JSON.stringify(scan)).not.toContain(SECRET);
});
