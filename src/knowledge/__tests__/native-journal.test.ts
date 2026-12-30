import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRecord } from "../../record/index.js";
import { realPath } from "../../record/project.js";
import { healPersonalExclude } from "../personal-exclude.js";
import { planNative } from "../native-plan.js";
import { excludeFile, readNativeManifest, restoreLegacyNativeFiles, restoreMovedNativeFiles, writeNative } from "../native-write.js";
import { restoreNativeFiles } from "../native-journal.js";
import { entry } from "./fixtures.js";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const scoped = () => ({
  level: "personal" as const,
  entry: entry("mx_scoped01", { scope: ["src/original/**"] }, "Keep generated models consistent with the schema."),
});
const kept = () => ({
  level: "personal" as const,
  entry: entry("mx_kept0001", { scope: ["src/kept/**"] }, "Keep the kept folder consistent."),
});
const team = () => ({
  level: "team" as const,
  entry: entry("mx_team01", { scope: ["team/shared/**"] }, "Rule mx_team01."),
});
const authoredExclude = Buffer.from("# Own ignores\r\n*.secret\r\n");
const authoredNotes = Buffer.from("# Authored instructions\r\nKeep this file.\r\n");
const replacedRule = Buffer.from("# Replaced by the person.\nKeep this instruction.\n");
const handwrittenIgnore = Buffer.from("# Handwritten\r\n*.log\r\n");
const generatedIgnore = /^# mex: personal rules sha256:[a-f0-9]{64}\n\/AGENTS\.md\n\/\.gitignore\n\/\.mex-install-\*\n$/u;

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
const status = (root: string) => gitText(root, ["status", "--porcelain", "--untracked-files=all"]);
const indexed = (root: string) => gitText(root, ["ls-files", "-z"]).split("\0").filter(Boolean);

function setup() {
  const base = mkdtempSync(join(tmpdir(), "mex-native-journal-"));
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
  writeFileSync(join(root, "CLAUDE.md"), "# Ours\n");
  const writer = openRecord({ projectPath: root, home: join(parent, ".mex"), isNetwork: () => false });
  const projectId = writer.checkout(root)!.project_id;
  const project = join(parent, ".mex", "projects", projectId);
  mkdirSync(project, { recursive: true });
  const canon = realPath(root);
  writer.close();
  return { root: canon, project, home: join(parent, ".mex") };
}

function move(root: string, from: string, to: string) {
  mkdirSync(dirname(join(root, to)), { recursive: true });
  renameSync(join(root, from), join(root, "move-tmp"));
  renameSync(join(root, "move-tmp"), join(root, to));
}

function writeGeneratedPair(root: string, project: string, home: string) {
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  writeFileSync(excludeFile(root)!, authoredExclude);
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
  const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
  try {
    writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project, writer });
  } finally { writer.close(); }
}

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
  expect(indexed(root)).not.toContain(rel);
  expect(readFileSync(join(root, rel))).toEqual(bytes);
}

function nativeUninstall(home: string) {
  const writer = openRecord({ home, isNetwork: () => false });
  try {
    const moved = restoreMovedNativeFiles(writer);
    const journal = restoreNativeFiles(writer);
    const legacy = restoreLegacyNativeFiles(writer);
    return {
      restored: [...moved.restored, ...journal.restored, ...legacy.restored],
      conflicts: [...moved.conflicts, ...journal.conflicts, ...legacy.conflicts],
    };
  } finally { writer.close(); }
}

function staleKeys(home: string, path: string): string[] {
  const writer = openRecord({ home, isNetwork: () => false });
  try {
    return (writer.db.prepare("SELECT key FROM installs WHERE path=? AND key LIKE 'native-v1:%' ORDER BY id").all(path) as Array<{ key: string }>)
      .map(row => row.key);
  } finally { writer.close(); }
}

function snapshotOf(text: string | null, mode = 0o644) {
  return JSON.stringify({ data: text === null ? null : Buffer.from(text).toString("base64"), mode });
}

function addRepo(base: string, home: string, name: string) {
  const root = join(base, name);
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "-q", name], { cwd: base });
  execFileSync("git", ["-C", root, "config", "core.ignorecase", "false"]);
  execFileSync("git", ["-C", root, "config", "core.quotePath", "false"]);
  writeFileSync(join(root, "CLAUDE.md"), "# Ours\n");
  const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
  const projectId = writer.checkout(root)!.project_id;
  const project = join(home, "projects", projectId);
  mkdirSync(project, { recursive: true });
  const canon = realPath(root);
  writer.close();
  return { root: canon, project };
}

function hideWithExclude(root: string, project: string, home: string) {
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  hideGenerated(root, project, home);
}

function hideGenerated(root: string, project: string, home: string) {
  writeFileSync(excludeFile(root)!, authoredExclude);
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
  mkdirSync(join(root, "src/original"), { recursive: true });
  writeFileSync(join(root, "src/original/.gitignore"), handwrittenIgnore);
  const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
  try {
    writeNative(planNative(root, ["codex"], [scoped()]), { root, projectDirectory: project, writer });
  } finally { writer.close(); }
}

function journalPath(home: string, root: string, suffix: string): string {
  const writer = openRecord({ home, isNetwork: () => false });
  try {
    const rows = writer.db.prepare("SELECT path FROM installs WHERE key LIKE 'native-v1:%'").all() as Array<{ path: string }>;
    const fold = (value: string) => process.platform === "win32" ? value.replace(/\\/gu, "/").toLowerCase() : value.replace(/\\/gu, "/");
    const prefix = `${fold(root)}/`;
    const tail = fold(suffix);
    const found = rows.map(row => row.path).find(path => {
      const portable = fold(path);
      return portable.startsWith(prefix) && portable.endsWith(tail);
    });
    if (!found) throw new Error(`Missing journal path ${suffix}`);
    return found;
  } finally { writer.close(); }
}

function setupSeparateGitDir(parentGit = false) {
  const base = mkdtempSync(join(tmpdir(), "mex-native-journal-"));
  dirs.push(base);
  const parent = join(base, "mex");
  const root = join(base, "repo");
  mkdirSync(root, { recursive: true });
  vi.stubEnv("MEX_HOME", parent);
  vi.stubEnv("HOME", parent);
  vi.stubEnv("USERPROFILE", parent);
  if (parentGit) {
    mkdirSync(join(base, "super"), { recursive: true });
    execFileSync("git", ["init", "-q", "super"], { cwd: base });
  }
  const gitdir = parentGit ? join(base, "super", "gitdir") : join(base, "gitdir");
  execFileSync("git", ["init", "-q", "--separate-git-dir", gitdir, "repo"], { cwd: base });
  execFileSync("git", ["-C", root, "config", "core.ignorecase", "false"]);
  execFileSync("git", ["-C", root, "config", "core.quotePath", "false"]);
  writeFileSync(join(root, "CLAUDE.md"), "# Ours\n");
  const writer = openRecord({ projectPath: root, home: join(parent, ".mex"), isNetwork: () => false });
  const projectId = writer.checkout(root)!.project_id;
  const project = join(parent, ".mex", "projects", projectId);
  mkdirSync(project, { recursive: true });
  const canon = realPath(root);
  writer.close();
  return { root: canon, project, home: join(parent, ".mex"), gitdir, superRoot: parentGit ? realPath(join(base, "super")) : undefined };
}

function conflictMode(path: string) {
  chmodSync(path, process.platform === "win32" ? 0o444 : 0o600);
}

function expectDryHidden(root: string, rel: string) {
  const beforeIndex = indexed(root);
  const bytes = readFileSync(join(root, rel));
  const dry = gitOutput(root, ["add", "--dry-run", "--", rel]);
  expect(dry.status).not.toBe(0);
  expect(dry.text).toMatch(/ignored by one of your \.gitignore files/u);
  expect(dry.text).toContain(rel);
  expect(dry.text).not.toMatch(/^add /mu);
  expect(ignoredBy(root, rel)).toBeDefined();
  expect(status(root)).not.toContain(rel);
  expect(indexed(root)).toEqual(beforeIndex);
  expect(indexed(root)).not.toContain(rel);
  expect(readFileSync(join(root, rel))).toEqual(bytes);
}

describe("native journal restore", () => {
  beforeEach(() => vi.stubEnv("MEX_EARLY_AGENTS", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it("restores a retargeted scoped ignore after a folder move and a second uninstall", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    expect(readFileSync(join(root, "src/original/.gitignore"), "utf8")).toMatch(generatedIgnore);
    expectHidden(root, "src/original/AGENTS.md", readFileSync(join(root, "src/original/AGENTS.md")));
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);

    move(root, "src/original", "src/renamed");
    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }

    const ignorePath = join(root, "src/renamed/.gitignore");
    expect(readFileSync(ignorePath, "utf8")).toMatch(generatedIgnore);
    expectHidden(root, "src/renamed/AGENTS.md", readFileSync(join(root, "src/renamed/AGENTS.md")));
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);

    const reader = openRecord({ home, isNetwork: () => false });
    try {
      const rows = reader.db.prepare("SELECT old_value,new_value FROM installs WHERE path=? AND key=? ORDER BY id")
        .all(ignorePath, "native-v1:file") as Array<{ old_value: string; new_value: string }>;
      expect(rows.some(row => {
        const before = JSON.parse(row.old_value) as { data: string | null };
        const after = JSON.parse(row.new_value) as { data: string | null };
        return before.data !== null && after.data !== null && before.data !== after.data;
      })).toBe(true);
    } finally { reader.close(); }

    const first = nativeUninstall(home);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/.gitignore"))).toBe(false);
    expect(existsSync(join(root, "src/renamed/AGENTS.md"))).toBe(false);
    expect(existsSync(ignorePath)).toBe(false);
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);

    const second = nativeUninstall(home);
    expect(second.conflicts).toEqual([]);
    expect(existsSync(join(root, "src/renamed/.gitignore"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it.each(["replace", "edit"] as const)("keeps an edited moved scoped rule after a retargeted ignore and uninstall (%s)", how => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    move(root, "src/original", "src/renamed");
    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }

    const agents = join(root, "src/renamed/AGENTS.md");
    if (how === "replace") writeFileSync(agents, replacedRule);
    else writeFileSync(agents, Buffer.concat([readFileSync(agents), Buffer.from("\nEdited by the person.\n")]));
    const bytes = readFileSync(agents);

    const first = nativeUninstall(home);
    expect(readFileSync(agents)).toEqual(bytes);
    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expect(existsSync(join(root, "src/renamed/.gitignore"))).toBe(false);
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(true);

    const second = nativeUninstall(home);
    expect(readFileSync(agents)).toEqual(bytes);
    expectShown(root, "src/renamed/AGENTS.md", bytes);
    expect(existsSync(join(root, "src/renamed/.gitignore"))).toBe(false);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/.gitignore"))).toBe(false);
  });

  it("keeps a tracked retargeted scoped ignore after a folder move", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    move(root, "src/original", "src/renamed");
    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }
    const ignorePath = join(root, "src/renamed/.gitignore");
    const generated = readFileSync(ignorePath);
    const agentsBytes = readFileSync(join(root, "src/renamed/AGENTS.md"));
    execFileSync("git", ["-C", root, "add", "-f", "--", "src/renamed/.gitignore"]);

    const first = nativeUninstall(home);
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(indexed(root)).toContain("src/renamed/.gitignore");
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(agentsBytes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md")
      || path.endsWith("/src/renamed/.gitignore"))).toBe(true);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it.each(["replace", "edit"] as const)("keeps an edited replacement visible after generated-ignore release and uninstall twice (%s)", how => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    const agents = join(root, "src/original/AGENTS.md");
    if (how === "replace") writeFileSync(agents, replacedRule);
    else writeFileSync(agents, Buffer.concat([readFileSync(agents), Buffer.from("\nEdited by the person.\n")]));
    const bytes = readFileSync(agents);

    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);

    const first = nativeUninstall(home);
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(readFileSync(agents)).toEqual(bytes);
    expect(ignoredBy(root, "src/original/AGENTS.md")).toBeUndefined();
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);

    const second = nativeUninstall(home);
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(readFileSync(agents)).toEqual(bytes);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/.gitignore"))).toBe(false);
  });

  it("keeps an arbitrary Git ignore change and its stale journal records", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const ignorePath = join(root, "src/original/.gitignore");
    writeFileSync(ignorePath, handwrittenIgnore);

    const writer = openRecord({ home, isNetwork: () => false });
    try {
      const result = restoreNativeFiles(writer);
      expect(result.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/.gitignore"))).toBe(true);
    } finally { writer.close(); }

    expect(readFileSync(ignorePath)).toEqual(handwrittenIgnore);
    expect(staleKeys(home, ignorePath).length).toBeGreaterThan(0);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("refuses an untrusted ignore journal row and keeps the generated bytes", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const ignorePath = join(root, "src/original/.gitignore");
    const generated = readFileSync(ignorePath);
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
        .run("mex", ignorePath, "native-v1:file", snapshotOf(generated.toString("utf8")), snapshotOf(handwrittenIgnore.toString("utf8")), new Date().toISOString());
      const result = restoreNativeFiles(writer);
      expect(result.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/.gitignore"))).toBe(true);
    } finally { writer.close(); }
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(staleKeys(home, ignorePath).length).toBeGreaterThan(0);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("keeps a tracked generated ignore and does not treat it as free to delete", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const ignorePath = join(root, "src/original/.gitignore");
    const generated = readFileSync(ignorePath);
    execFileSync("git", ["-C", root, "add", "-f", "--", "src/original/.gitignore"]);

    const writer = openRecord({ home, isNetwork: () => false });
    try {
      const result = restoreNativeFiles(writer);
      expect(result.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/.gitignore"))).toBe(true);
    } finally { writer.close(); }
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(indexed(root)).toContain("src/original/.gitignore");
    expect(staleKeys(home, ignorePath).length).toBeGreaterThan(0);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("keeps moved and copied shared team files after uninstall", () => {
    const { root, project, home } = setup();
    const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
    try {
      writeNative(planNative(root, ["codex"], [{
        level: "team", entry: entry("mx_team01", { scope: ["a/**"] }, "Rule mx_team01."),
      }]), { root, projectDirectory: project, writer });
    } finally { writer.close(); }
    const shared = readFileSync(join(root, "a/AGENTS.md"));
    move(root, "a", "b");
    mkdirSync(join(root, "c"));
    writeFileSync(join(root, "c/AGENTS.md"), shared);

    nativeUninstall(home);

    expect(readFileSync(join(root, "b/AGENTS.md"))).toEqual(shared);
    expect(readFileSync(join(root, "c/AGENTS.md"))).toEqual(shared);
    expect(existsSync(join(root, "b/AGENTS.md"))).toBe(true);
    expect(existsSync(join(root, "c/AGENTS.md"))).toBe(true);
  });

  it("keeps two duplicate personal copies when healing withheld the move as ambiguous", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const original = readFileSync(join(root, "src/original/AGENTS.md"));
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    move(root, "src/original", "src/renamed");
    mkdirSync(join(root, "src/copied"));
    writeFileSync(join(root, "src/copied/AGENTS.md"), original);
    writeFileSync(join(root, "src/copied/.gitignore"), readFileSync(join(root, "src/renamed/.gitignore")));
    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try {
      const healed = healPersonalExclude(root, { projectDirectory: project, writer: healer });
      expect(healed.partial).toBe(true);
    } finally { healer.close(); }
    const recorded = readNativeManifest(join(project, "native-local.json"));
    const files = recorded.checkouts?.[root] ?? recorded.files;
    expect(files["src/renamed/AGENTS.md"]).toBeUndefined();
    expect(files["src/copied/AGENTS.md"]).toBeUndefined();

    const first = nativeUninstall(home);

    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(original);
    expect(readFileSync(join(root, "src/copied/AGENTS.md"))).toEqual(original);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md")
      || path.endsWith("/src/copied/AGENTS.md"))).toBe(true);
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(keptBytes.length).toBeGreaterThan(0);
  });

  it("cleans a healed file-only rename before exclude rollback even when the original folder remains", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const bytes = readFileSync(join(root, "src/original/AGENTS.md"));
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }
    const recorded = readNativeManifest(join(project, "native-local.json"));
    const files = recorded.checkouts?.[root] ?? recorded.files;
    expect(files["src/renamed/AGENTS.md"]).toBeDefined();
    expect(existsSync(join(root, "src/original"))).toBe(true);
    expectHidden(root, "src/renamed/AGENTS.md", bytes);

    const mover = openRecord({ home, isNetwork: () => false });
    try { restoreMovedNativeFiles(mover); }
    finally { mover.close(); }
    expect(existsSync(join(root, "src/renamed/AGENTS.md"))).toBe(false);
    expect(existsSync(join(root, "src/original"))).toBe(true);

    const first = nativeUninstall(home);
    expect(existsSync(join(root, "src/renamed/AGENTS.md"))).toBe(false);
    expect(status(root)).not.toContain("src/renamed/AGENTS.md");
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps a mode-conflicted personal rule hidden after uninstall", () => {
    const { root, project, home } = setup();
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    writeFileSync(excludeFile(root)!, authoredExclude);
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
    mkdirSync(join(root, "src/original"), { recursive: true });
    writeFileSync(join(root, "src/original/.gitignore"), handwrittenIgnore);
    const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
    try {
      writeNative(planNative(root, ["codex"], [scoped()]), { root, projectDirectory: project, writer });
    } finally { writer.close(); }
    const agents = join(root, "src/original/AGENTS.md");
    const bytes = readFileSync(agents);
    expectHidden(root, "src/original/AGENTS.md", bytes);
    chmodSync(agents, 0o600);

    const first = nativeUninstall(home);
    expect(readFileSync(agents)).toEqual(bytes);
    expectHidden(root, "src/original/AGENTS.md", bytes);
    expectDryHidden(root, "src/original/AGENTS.md");
    expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);

    const second = nativeUninstall(home);
    expect(readFileSync(agents)).toEqual(bytes);
    expectHidden(root, "src/original/AGENTS.md", bytes);
    expectDryHidden(root, "src/original/AGENTS.md");
    expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);
  });

  it("preserves stale records when a snapshot is not the strict journal schema", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const ignorePath = join(root, "src/original/.gitignore");
    const generated = readFileSync(ignorePath);
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
        .run("mex", ignorePath, "native-v1:file", snapshotOf(generated.toString("utf8")),
          JSON.stringify({ data: generated.toString("base64"), mode: 0o644, extra: true }), new Date().toISOString());
      const result = restoreNativeFiles(writer);
      expect(result.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/.gitignore"))).toBe(true);
    } finally { writer.close(); }
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(staleKeys(home, ignorePath).length).toBeGreaterThan(0);
  });

  it("keeps repo A generated after a mode conflict and leaves repo B authored bytes visible", () => {
    const a = setup();
    const b = addRepo(dirname(a.root), a.home, "repo-b");
    hideWithExclude(a.root, a.project, a.home);
    hideWithExclude(b.root, b.project, a.home);
    expect(excludeFile(a.root)).not.toEqual(excludeFile(b.root));

    const generated = readFileSync(join(a.root, "src/original/AGENTS.md"));
    conflictMode(join(a.root, "src/original/AGENTS.md"));
    writeFileSync(join(b.root, "src/original/AGENTS.md"), replacedRule);
    const authored = readFileSync(join(b.root, "src/original/AGENTS.md"));

    const first = nativeUninstall(a.home);
    expect(readFileSync(join(a.root, "src/original/AGENTS.md"))).toEqual(generated);
    expectHidden(a.root, "src/original/AGENTS.md", generated);
    expectDryHidden(a.root, "src/original/AGENTS.md");
    expect(readFileSync(join(b.root, "src/original/AGENTS.md"))).toEqual(authored);
    expectShown(b.root, "src/original/AGENTS.md", authored);
    expect(readFileSync(join(b.root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(excludeFile(b.root)!)).toEqual(authoredExclude);
    expect(readFileSync(excludeFile(b.root)!, "utf8")).not.toContain("/src/original/AGENTS.md");
    expect(readFileSync(join(a.root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(join(b.root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);

    const second = nativeUninstall(a.home);
    expectHidden(a.root, "src/original/AGENTS.md", generated);
    expectDryHidden(a.root, "src/original/AGENTS.md");
    expectShown(b.root, "src/original/AGENTS.md", authored);
    expect(readFileSync(excludeFile(b.root)!)).toEqual(authoredExclude);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);
  });

  it.each(["replace", "edit"] as const)("shows replaced scoped AGENTS after uninstall without rebuilding (%s)", how => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    const agents = join(root, "src/original/AGENTS.md");
    if (how === "replace") writeFileSync(agents, replacedRule);
    else writeFileSync(agents, Buffer.concat([readFileSync(agents), Buffer.from("\nEdited by the person.\n")]));
    const bytes = readFileSync(agents);
    expect(readFileSync(join(root, "src/original/.gitignore"), "utf8")).toMatch(generatedIgnore);
    expectHidden(root, "src/original/AGENTS.md", bytes);

    const first = nativeUninstall(home);
    expect(readFileSync(agents)).toEqual(bytes);
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);
    expect(keptBytes.length).toBeGreaterThan(0);

    const second = nativeUninstall(home);
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(readFileSync(agents)).toEqual(bytes);
    expect(existsSync(join(root, "src/original/.gitignore"))).toBe(false);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/.gitignore"))).toBe(false);
  });

  it("shows exclude-hidden authored AGENTS after uninstall without rebuilding", () => {
    const { root, project, home } = setup();
    hideWithExclude(root, project, home);
    writeFileSync(join(root, "src/original/AGENTS.md"), replacedRule);
    const bytes = readFileSync(join(root, "src/original/AGENTS.md"));

    const first = nativeUninstall(home);
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);

    const second = nativeUninstall(home);
    expectShown(root, "src/original/AGENTS.md", bytes);
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/.gitignore"))).toBe(false);
  });

  it("keeps a generated scoped ignore while a mode conflict leaves generated AGENTS in place", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const agents = join(root, "src/original/AGENTS.md");
    const bytes = readFileSync(agents);
    const ignorePath = join(root, "src/original/.gitignore");
    const generated = readFileSync(ignorePath);
    conflictMode(agents);

    const first = nativeUninstall(home);
    expect(readFileSync(agents)).toEqual(bytes);
    expectHidden(root, "src/original/AGENTS.md", bytes);
    expectDryHidden(root, "src/original/AGENTS.md");
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);

    const second = nativeUninstall(home);
    expectHidden(root, "src/original/AGENTS.md", bytes);
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);
  });

  it("keeps an authored scoped ignore when AGENTS is replaced and uninstall runs", () => {
    const { root, project, home } = setup();
    hideWithExclude(root, project, home);
    writeFileSync(join(root, "src/original/AGENTS.md"), replacedRule);
    const bytes = readFileSync(join(root, "src/original/AGENTS.md"));

    nativeUninstall(home);
    expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(join(root, "src/original/AGENTS.md"))).toEqual(bytes);
    expect(indexed(root)).not.toContain("src/original/AGENTS.md");
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("keeps a tracked generated ignore when AGENTS is replaced and uninstall runs", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const ignorePath = join(root, "src/original/.gitignore");
    const generated = readFileSync(ignorePath);
    writeFileSync(join(root, "src/original/AGENTS.md"), replacedRule);
    const bytes = readFileSync(join(root, "src/original/AGENTS.md"));
    execFileSync("git", ["-C", root, "add", "-f", "--", "src/original/.gitignore"]);

    const first = nativeUninstall(home);
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(indexed(root)).toContain("src/original/.gitignore");
    expect(readFileSync(join(root, "src/original/AGENTS.md"))).toEqual(bytes);
    expect(indexed(root)).not.toContain("src/original/AGENTS.md");
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/.gitignore"))).toBe(true);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("keeps a generated scoped ignore when AGENTS is a symlink", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const agents = join(root, "src/original/AGENTS.md");
    const ignorePath = join(root, "src/original/.gitignore");
    const generated = readFileSync(ignorePath);
    const target = join(root, "notes/linked-agents.md");
    writeFileSync(target, replacedRule);
    unlinkSync(agents);
    try { symlinkSync(target, agents); }
    catch { return; }

    const first = nativeUninstall(home);
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(readFileSync(target)).toEqual(replacedRule);
    expect(indexed(root)).not.toContain("src/original/AGENTS.md");
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md")
      || path.endsWith("/src/original/.gitignore"))).toBe(true);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it("keeps exclude-hidden generated bytes when a private file journal snapshot is not canonical base64", () => {
    const a = setup();
    const b = addRepo(dirname(a.root), a.home, "repo-b");
    hideWithExclude(a.root, a.project, a.home);
    hideWithExclude(b.root, b.project, a.home);
    const generated = readFileSync(join(a.root, "src/original/AGENTS.md"));
    writeFileSync(join(b.root, "src/original/AGENTS.md"), replacedRule);
    const authored = readFileSync(join(b.root, "src/original/AGENTS.md"));
    const agentsPath = journalPath(a.home, a.root, "/src/original/AGENTS.md");
    const writer = openRecord({ home: a.home, isNetwork: () => false });
    try {
      writer.db.prepare("UPDATE installs SET old_value=? WHERE path=? AND key=?").run(
        JSON.stringify({ data: "!!!!not-canonical-base64!!!!", mode: 0o644 }),
        agentsPath,
        "native-v1:file",
      );
    } finally { writer.close(); }

    const first = nativeUninstall(a.home);
    expect(readFileSync(join(a.root, "src/original/AGENTS.md"))).toEqual(generated);
    expectHidden(a.root, "src/original/AGENTS.md", generated);
    expectDryHidden(a.root, "src/original/AGENTS.md");
    expect(readFileSync(join(a.root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(excludeFile(a.root)!, "utf8")).toContain("/src/original/AGENTS.md");
    expect(readFileSync(join(a.root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(join(b.root, "src/original/AGENTS.md"))).toEqual(authored);
    expectShown(b.root, "src/original/AGENTS.md", authored);
    expect(readFileSync(join(b.root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(excludeFile(b.root)!)).toEqual(authoredExclude);
    expect(readFileSync(join(b.root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);
    expect(staleKeys(a.home, agentsPath).length).toBeGreaterThan(0);

    const second = nativeUninstall(a.home);
    expect(readFileSync(join(a.root, "src/original/AGENTS.md"))).toEqual(generated);
    expectHidden(a.root, "src/original/AGENTS.md", generated);
    expectDryHidden(a.root, "src/original/AGENTS.md");
    expectShown(b.root, "src/original/AGENTS.md", authored);
    expect(readFileSync(excludeFile(b.root)!)).toEqual(authoredExclude);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);
    expect(staleKeys(a.home, agentsPath).length).toBeGreaterThan(0);
  });

  it("keeps an owned sibling ignore when a private file journal snapshot cannot be decoded", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const agents = join(root, "src/original/AGENTS.md");
    const bytes = readFileSync(agents);
    const ignorePath = join(root, "src/original/.gitignore");
    const generated = readFileSync(ignorePath);
    const agentsPath = journalPath(home, root, "/src/original/AGENTS.md");
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      writer.db.prepare("UPDATE installs SET old_value=? WHERE path=? AND key=?").run(
        JSON.stringify({ data: "!!!!not-canonical-base64!!!!", mode: 0o644 }),
        agentsPath,
        "native-v1:file",
      );
    } finally { writer.close(); }

    const first = nativeUninstall(home);
    expect(readFileSync(agents)).toEqual(bytes);
    expectHidden(root, "src/original/AGENTS.md", bytes);
    expectDryHidden(root, "src/original/AGENTS.md");
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);

    const second = nativeUninstall(home);
    expectHidden(root, "src/original/AGENTS.md", bytes);
    expect(readFileSync(ignorePath)).toEqual(generated);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/original/AGENTS.md"))).toBe(true);
  });

  it("treats a deleted checkout exclude as absent and does not recreate it", () => {
    const { root, project, home } = setup();
    hideWithExclude(root, project, home);
    const exclude = excludeFile(root)!;
    expect(existsSync(join(root, "src/original/AGENTS.md"))).toBe(true);
    rmSync(root, { recursive: true, force: true });
    expect(existsSync(exclude)).toBe(false);

    const first = nativeUninstall(home);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(exclude)).toBe(false);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/info/exclude"))).toBe(false);

    const second = nativeUninstall(home);
    expect(existsSync(exclude)).toBe(false);
    expect(second.conflicts).toEqual([]);
  });

  it("restores a separate-git-dir exclude from the journaled path", () => {
    const { root, project, home, gitdir } = setupSeparateGitDir();
    hideGenerated(root, project, home);
    const generated = readFileSync(join(root, "src/original/AGENTS.md"));
    expectHidden(root, "src/original/AGENTS.md", generated);
    expect(excludeFile(root)!.replace(/\\/gu, "/")).toContain("/gitdir/info/exclude");

    const first = nativeUninstall(home);
    expect(existsSync(join(root, "src/original/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(join(gitdir, "info", "exclude"))).toEqual(authoredExclude);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts).toEqual([]);
  });

  it("does not walk a separate-git-dir exclude up to a parent repository", () => {
    const { root, project, home, gitdir, superRoot } = setupSeparateGitDir(true);
    hideGenerated(root, project, home);
    mkdirSync(join(superRoot!, ".git", "info"), { recursive: true });
    writeFileSync(join(superRoot!, ".git", "info", "exclude"), authoredExclude);
    const generated = readFileSync(join(root, "src/original/AGENTS.md"));
    expectHidden(root, "src/original/AGENTS.md", generated);

    const first = nativeUninstall(home);
    expect(existsSync(join(root, "src/original/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(gitdir, "info", "exclude"))).toEqual(authoredExclude);
    expect(readFileSync(join(superRoot!, ".git", "info", "exclude"))).toEqual(authoredExclude);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts).toEqual([]);
  });

  it("restores a linked worktree exclude from the shared journaled path", () => {
    const { root, home } = setup();
    execFileSync("git", ["-C", root, "config", "user.email", "fixture@example.invalid"]);
    execFileSync("git", ["-C", root, "config", "user.name", "Fixture"]);
    execFileSync("git", ["-C", root, "config", "commit.gpgsign", "false"]);
    execFileSync("git", ["-C", root, "add", "-A"]);
    execFileSync("git", ["-C", root, "commit", "-q", "-m", "Initial"]);
    const other = join(dirname(root), "other");
    execFileSync("git", ["-C", root, "worktree", "add", "-q", other, "-b", "other"]);
    const otherRoot = realPath(other);
    const writer = openRecord({ projectPath: otherRoot, home, isNetwork: () => false });
    const projectId = writer.checkout(otherRoot)!.project_id;
    writer.close();
    const otherProject = join(home, "projects", projectId);
    mkdirSync(otherProject, { recursive: true });
    hideGenerated(otherRoot, otherProject, home);
    const generated = readFileSync(join(otherRoot, "src/original/AGENTS.md"));
    expectHidden(otherRoot, "src/original/AGENTS.md", generated);
    expect(realPath(excludeFile(otherRoot)!)).toBe(realPath(excludeFile(root)!));

    const first = nativeUninstall(home);
    expect(existsSync(join(otherRoot, "src/original/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(otherRoot, "src/original/.gitignore"))).toEqual(handwrittenIgnore);
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
    expect(readFileSync(join(otherRoot, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts).toEqual([]);
  });

  it("does not treat a symlink exclude as a missing deleted checkout", () => {
    const { root, project, home } = setup();
    hideWithExclude(root, project, home);
    const exclude = excludeFile(root)!;
    const bytes = readFileSync(exclude);
    const target = join(root, "notes", "exclude-target");
    writeFileSync(target, bytes);
    unlinkSync(exclude);
    try { symlinkSync(target, exclude); }
    catch { return; }

    const first = nativeUninstall(home);
    expect(lstatSync(exclude).isSymbolicLink()).toBe(true);
    expect(readFileSync(target)).toEqual(bytes);
    expect(existsSync(exclude)).toBe(true);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/info/exclude"))).toBe(true);

    const second = nativeUninstall(home);
    expect(lstatSync(exclude).isSymbolicLink()).toBe(true);
    expect(readFileSync(target)).toEqual(bytes);
    expect(second.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/info/exclude"))).toBe(true);
  });
});
