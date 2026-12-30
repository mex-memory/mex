import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGitPace } from "../../git-run.js";
import { uninstallAgents } from "../../install/index.js";
import { openRecord } from "../../record/index.js";
import { projectIdentity, realPath } from "../../record/project.js";
import { healPersonalExclude } from "../personal-exclude.js";
import { planNative } from "../native-plan.js";
import { excludeFile, readNativeManifest, restoreLegacyNativeFiles, restoreMovedNativeFiles, writeNative, type NativeManifest } from "../native-write.js";
import { activeJournalPaths, restoreNativeFiles, uninstallReceipts } from "../native-journal.js";
import { localReceipts } from "../native-manifest.js";
import { rawSha256 } from "../personal-exclude-fast.js";
import { GENERATED_MARK } from "../rule-files.js";
import { restoreExcludeBlocks } from "../../repo-start/exclude.js";
import { restoreFolderMarkers } from "../../repo-start/folder.js";
import { entry } from "./fixtures.js";

const unlinkGate = vi.hoisted(() => ({ failSuffix: "" }));
const denyRead = vi.hoisted(() => ({ suffix: "" }));
const gitGate = vi.hoisted(() => ({ failLsFiles: false }));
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
    openSync: ((path: Parameters<typeof actual.openSync>[0], flags: Parameters<typeof actual.openSync>[1], mode?: Parameters<typeof actual.openSync>[2]) => {
      if (denied(path)) fail();
      return actual.openSync(path, flags, mode);
    }) as typeof actual.openSync,
    unlinkSync: ((path: Parameters<typeof actual.unlinkSync>[0]) => {
      const portable = String(path).replace(/\\/gu, "/");
      if (unlinkGate.failSuffix && portable.endsWith(unlinkGate.failSuffix)) {
        throw Object.assign(new Error("unlink unavailable"), { code: "EPERM" });
      }
      return actual.unlinkSync(path);
    }) as typeof actual.unlinkSync,
  };
});
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: ((file: Parameters<typeof actual.execFileSync>[0], args?: Parameters<typeof actual.execFileSync>[1], opts?: Parameters<typeof actual.execFileSync>[2]) => {
      if (gitGate.failLsFiles && file === "git" && Array.isArray(args) && args.includes("ls-files")) {
        throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stderr: "" });
      }
      return actual.execFileSync(file, args as never, opts as never);
    }) as typeof actual.execFileSync,
  };
});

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

function writeGeneratedPair(root: string, project: string, home: string, siblingCheckouts?: readonly string[]) {
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  writeFileSync(excludeFile(root)!, authoredExclude);
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes/AGENTS.md"), authoredNotes);
  const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
  try {
    writeNative(planNative(root, ["codex"], [scoped(), kept(), team()]), { root, projectDirectory: project, writer, siblingCheckouts });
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
    const restored: string[] = [];
    const conflicts: string[] = [];
    for (const undone of [restoreMovedNativeFiles(writer), restoreNativeFiles(writer), restoreLegacyNativeFiles(writer), restoreExcludeBlocks(writer), restoreFolderMarkers(writer)]) {
      restored.push(...undone.restored);
      conflicts.push(...undone.conflicts);
    }
    return { restored, conflicts };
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

const healedRel = "src/renamed/AGENTS.md";
const invalidHash = "not-a-valid-hash";
const otherHash = `sha256:${"0".repeat(64)}`;
const receiptFiles = (manifest: NativeManifest, root: string) => manifest.checkouts?.[root] ?? manifest.files;
const receiptMaps = (manifest: NativeManifest, rel: string) =>
  [manifest.files, ...Object.values(manifest.checkouts ?? {})].filter(files => Object.hasOwn(files, rel));
const rawReceipt = (manifestPath: string) => JSON.parse(readFileSync(manifestPath, "utf8")) as NativeManifest;

function healFileOnlyRename(root: string, project: string, home: string) {
  const bytes = readFileSync(join(root, "src/original/AGENTS.md"));
  mkdirSync(join(root, "src/renamed"), { recursive: true });
  renameSync(join(root, "src/original/AGENTS.md"), join(root, healedRel));
  const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
  try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
  finally { healer.close(); }
  const manifestPath = join(project, "native-local.json");
  const digest = receiptFiles(readNativeManifest(manifestPath), root)[healedRel];
  expect(digest).toBeDefined();
  expect(existsSync(join(root, "src/renamed/.gitignore"))).toBe(false);
  expectHidden(root, healedRel, bytes);
  return { bytes, manifestPath, digest };
}

/** Move the whole folder, then heal so its generated ignore is retargeted to the new path. */
function healFolderMove(root: string, project: string, home: string) {
  const bytes = readFileSync(join(root, "src/original/AGENTS.md"));
  const movedIgnore = readFileSync(join(root, "src/original/.gitignore"));
  expect(movedIgnore.toString("utf8")).toMatch(generatedIgnore);
  move(root, "src/original", "src/renamed");
  const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
  try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
  finally { healer.close(); }
  const manifestPath = join(project, "native-local.json");
  const digest = receiptFiles(readNativeManifest(manifestPath), root)[healedRel];
  expect(digest).toBeDefined();
  const ignorePath = join(root, "src/renamed/.gitignore");
  const ignore = readFileSync(ignorePath);
  expect(ignore.toString("utf8")).toMatch(generatedIgnore);
  expect(ignore).not.toEqual(movedIgnore);
  const reader = openRecord({ home, isNetwork: () => false });
  try {
    const rows = reader.db.prepare("SELECT old_value,new_value FROM installs WHERE path=? AND key=? ORDER BY id")
      .all(ignorePath, "native-v1:file") as Array<{ old_value: string; new_value: string }>;
    expect(rows.map(row => [row.old_value, row.new_value].map(value => (JSON.parse(value) as { data: string | null }).data)))
      .toContainEqual([movedIgnore.toString("base64"), ignore.toString("base64")]);
  } finally { reader.close(); }
  expectHidden(root, healedRel, bytes);
  expect(ignoredBy(root, healedRel)).toContain("src/renamed/.gitignore");
  return { bytes, manifestPath, digest, ignorePath, ignore };
}

/** Replace only this path's hash, in every map of the receipt that records it. */
function damageReceipt(manifestPath: string, rel: string, replacement = invalidHash): number {
  const manifest = rawReceipt(manifestPath);
  const maps = receiptMaps(manifest, rel);
  expect(maps.length).toBeGreaterThan(0);
  let text = readFileSync(manifestPath, "utf8");
  for (const files of maps) {
    text = text.replaceAll(`${JSON.stringify(rel)}: ${JSON.stringify(files[rel])}`, `${JSON.stringify(rel)}: ${JSON.stringify(replacement)}`);
    files[rel] = replacement;
  }
  expect(JSON.parse(text)).toEqual(manifest);
  writeFileSync(manifestPath, text);
  return maps.length;
}

function journaledReceipt(home: string, project: string): NativeManifest {
  const path = journalPath(home, project, "/native-local.json");
  const reader = openRecord({ home, isNetwork: () => false });
  try {
    const row = reader.db.prepare("SELECT new_value FROM installs WHERE path=? AND key='native-v1:file' ORDER BY id DESC LIMIT 1")
      .get(path) as { new_value: string };
    const { data } = JSON.parse(row.new_value) as { data: string };
    return JSON.parse(Buffer.from(data, "base64").toString("utf8")) as NativeManifest;
  } finally { reader.close(); }
}

/** Commit, add a linked worktree, and register both checkouts under one promoted project. */
function addLinkedWorktree(root: string, home: string, name: string) {
  execFileSync("git", ["-C", root, "config", "user.email", "fixture@example.invalid"]);
  execFileSync("git", ["-C", root, "config", "user.name", "Fixture"]);
  execFileSync("git", ["-C", root, "config", "commit.gpgsign", "false"]);
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "commit", "-q", "-m", "Initial"]);
  const linked = join(dirname(root), name);
  execFileSync("git", ["-C", root, "worktree", "add", "-q", linked, "-b", name]);
  const canon = realPath(linked);
  const writer = openRecord({ projectPath: root, home, isNetwork: () => false });
  try {
    writer.register(projectIdentity(canon));
    const projectId = writer.checkout(root)!.project_id;
    expect(writer.checkout(canon)!.project_id).toBe(projectId);
    const project = join(home, "projects", projectId);
    mkdirSync(project, { recursive: true });
    return { root: canon, project };
  } finally { writer.close(); }
}

describe("native journal restore", () => {
  beforeEach(() => vi.stubEnv("MEX_EARLY_AGENTS", "1"));
  afterEach(() => {
    unlinkGate.failSuffix = "";
    denyRead.suffix = "";
    gitGate.failLsFiles = false;
    resetGitPace();
    vi.unstubAllEnvs();
  });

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

  it("keeps a healed file-only rename hidden when uninstall cannot remove the moved file", async () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const bytes = readFileSync(join(root, "src/original/AGENTS.md"));
    const keptBytes = readFileSync(join(root, "src/kept/AGENTS.md"));
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }
    const manifestPath = join(project, "native-local.json");
    const recorded = readNativeManifest(manifestPath);
    const files = recorded.checkouts?.[root] ?? recorded.files;
    expect(files["src/renamed/AGENTS.md"]).toBeDefined();
    expect(existsSync(join(root, "src/renamed/.gitignore"))).toBe(false);
    expect(existsSync(join(root, "src/original"))).toBe(true);
    expectHidden(root, "src/renamed/AGENTS.md", bytes);
    expectDryHidden(root, "src/renamed/AGENTS.md");
    expectHidden(root, "src/kept/AGENTS.md", keptBytes);

    unlinkGate.failSuffix = "/src/renamed/AGENTS.md";
    let first: { restored: string[]; conflicts: string[] };
    try { first = await uninstallAgents({ home, isNetwork: () => false }); }
    finally { unlinkGate.failSuffix = ""; }

    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(true);
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(bytes);
    expectHidden(root, "src/renamed/AGENTS.md", bytes);
    expectDryHidden(root, "src/renamed/AGENTS.md");
    expect(status(root)).not.toContain("src/renamed/AGENTS.md");
    expect(existsSync(manifestPath)).toBe(true);
    const retained = readNativeManifest(manifestPath);
    expect((retained.checkouts?.[root] ?? retained.files)["src/renamed/AGENTS.md"]).toBeDefined();
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(excludeFile(root)!).subarray(0, authoredExclude.length)).toEqual(authoredExclude);

    const retry = await uninstallAgents({ home, isNetwork: () => false });
    expect(existsSync(join(root, "src/renamed/AGENTS.md"))).toBe(false);
    expect(status(root)).not.toContain("src/renamed/AGENTS.md");
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
    expect(retry.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(false);
  });

  it("keeps a healed file-only rename hidden when Git cannot say whether the moved file is tracked", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const bytes = readFileSync(join(root, "src/original/AGENTS.md"));
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }
    const manifestPath = join(project, "native-local.json");
    expectHidden(root, "src/renamed/AGENTS.md", bytes);
    expectDryHidden(root, "src/renamed/AGENTS.md");

    gitGate.failLsFiles = true;
    let first: { restored: string[]; conflicts: string[] };
    try { first = nativeUninstall(home); }
    finally { gitGate.failLsFiles = false; resetGitPace(); }

    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(true);
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(bytes);
    expectHidden(root, "src/renamed/AGENTS.md", bytes);
    expectDryHidden(root, "src/renamed/AGENTS.md");
    expect(existsSync(manifestPath)).toBe(true);
    expect((readNativeManifest(manifestPath).checkouts?.[root] ?? readNativeManifest(manifestPath).files)["src/renamed/AGENTS.md"]).toBeDefined();
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);

    const retry = nativeUninstall(home);
    expect(existsSync(join(root, "src/renamed/AGENTS.md"))).toBe(false);
    expect(status(root)).not.toContain("src/renamed/AGENTS.md");
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
    expect(retry.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(false);
  });

  it("keeps a healed file-only rename hidden when the moved file cannot be read", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const bytes = readFileSync(join(root, "src/original/AGENTS.md"));
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
    const healer = openRecord({ existingOnly: true, home, isNetwork: () => false });
    try { healPersonalExclude(root, { projectDirectory: project, writer: healer }); }
    finally { healer.close(); }
    const manifestPath = join(project, "native-local.json");
    expectHidden(root, "src/renamed/AGENTS.md", bytes);

    denyRead.suffix = "/src/renamed/AGENTS.md";
    let first: { restored: string[]; conflicts: string[] };
    try { first = nativeUninstall(home); }
    finally { denyRead.suffix = ""; }

    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(true);
    expect(readFileSync(join(root, "src/renamed/AGENTS.md"))).toEqual(bytes);
    expectHidden(root, "src/renamed/AGENTS.md", bytes);
    expectDryHidden(root, "src/renamed/AGENTS.md");
    expect(existsSync(manifestPath)).toBe(true);
    expect((readNativeManifest(manifestPath).checkouts?.[root] ?? readNativeManifest(manifestPath).files)["src/renamed/AGENTS.md"]).toBeDefined();
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
  });

  it.each(["replace", "edit"] as const)("shows an authored healed file-only rename after uninstall (%s)", how => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    mkdirSync(join(root, "src/renamed"));
    renameSync(join(root, "src/original/AGENTS.md"), join(root, "src/renamed/AGENTS.md"));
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
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(true);
  });

  it("keeps repo A moved generated bytes hidden and leaves repo B authored bytes visible", () => {
    const a = setup();
    const b = addRepo(dirname(a.root), a.home, "repo-b");
    writeGeneratedPair(a.root, a.project, a.home);
    hideWithExclude(b.root, b.project, a.home);
    const generated = readFileSync(join(a.root, "src/original/AGENTS.md"));
    mkdirSync(join(a.root, "src/renamed"));
    renameSync(join(a.root, "src/original/AGENTS.md"), join(a.root, "src/renamed/AGENTS.md"));
    const healer = openRecord({ existingOnly: true, home: a.home, isNetwork: () => false });
    try { healPersonalExclude(a.root, { projectDirectory: a.project, writer: healer }); }
    finally { healer.close(); }
    writeFileSync(join(b.root, "src/original/AGENTS.md"), replacedRule);
    const authored = readFileSync(join(b.root, "src/original/AGENTS.md"));
    expectHidden(a.root, "src/renamed/AGENTS.md", generated);

    unlinkGate.failSuffix = "/src/renamed/AGENTS.md";
    let first: { restored: string[]; conflicts: string[] };
    try { first = nativeUninstall(a.home); }
    finally { unlinkGate.failSuffix = ""; }

    expect(readFileSync(join(a.root, "src/renamed/AGENTS.md"))).toEqual(generated);
    expectHidden(a.root, "src/renamed/AGENTS.md", generated);
    expectDryHidden(a.root, "src/renamed/AGENTS.md");
    expect(readFileSync(join(b.root, "src/original/AGENTS.md"))).toEqual(authored);
    expectShown(b.root, "src/original/AGENTS.md", authored);
    expect(readFileSync(excludeFile(b.root)!)).toEqual(authoredExclude);
    expect(first.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith("/src/renamed/AGENTS.md"))).toBe(true);
  });

  const receiptLayouts: Array<[string, string[] | undefined]> = [["flat", undefined], ["per-checkout", []]];

  it.each(receiptLayouts)("keeps a healed file-only rename hidden and its receipt when the destination hash is damaged (%s)", (_layout, siblings) => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home, siblings);
    const { bytes, manifestPath } = healFileOnlyRename(root, project, home);
    const damaged = damageReceipt(manifestPath, healedRel);

    for (let pass = 0; pass < 2; pass++) {
      nativeUninstall(home);
      expectHidden(root, healedRel, bytes);
      expectDryHidden(root, healedRel);
      expect(existsSync(manifestPath)).toBe(true);
      expect(receiptMaps(rawReceipt(manifestPath), healedRel).map(files => files[healedRel])).toEqual(Array(damaged).fill(invalidHash));
    }
  });

  it.each(receiptLayouts)("keeps a healed file-only rename hidden when another valid digest replaces the journaled destination hash (%s)", (_layout, siblings) => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home, siblings);
    const { bytes, manifestPath, digest } = healFileOnlyRename(root, project, home);
    const original = readFileSync(manifestPath);
    expect(digest).toBe(rawSha256(bytes));
    expect(otherHash).not.toBe(digest);
    const damaged = damageReceipt(manifestPath, healedRel, otherHash);
    expect(receiptFiles(readNativeManifest(manifestPath), root)[healedRel]).toBe(otherHash);

    for (let pass = 0; pass < 2; pass++) {
      const undone = nativeUninstall(home);
      expect(undone.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith(`/${healedRel}`))).toBe(true);
      expectHidden(root, healedRel, bytes);
      expectDryHidden(root, healedRel);
      expect(receiptMaps(rawReceipt(manifestPath), healedRel).map(files => files[healedRel])).toEqual(Array(damaged).fill(otherHash));
      expect(receiptFiles(journaledReceipt(home, project), root)[healedRel]).toBe(digest);
    }

    writeFileSync(manifestPath, original);
    const retry = nativeUninstall(home);
    expect(existsSync(join(root, healedRel))).toBe(false);
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
    expect(retry.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith(`/${healedRel}`))).toBe(false);
  });

  it.each(receiptLayouts)("keeps a healed folder move hidden by its retargeted ignore when another valid digest replaces the journaled destination hash (%s)", (_layout, siblings) => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home, siblings);
    const { bytes, manifestPath, digest, ignorePath, ignore } = healFolderMove(root, project, home);
    const original = readFileSync(manifestPath);
    expect(digest).toBe(rawSha256(bytes));
    expect(otherHash).not.toBe(digest);
    const damaged = damageReceipt(manifestPath, healedRel, otherHash);
    expect(receiptFiles(readNativeManifest(manifestPath), root)[healedRel]).toBe(otherHash);

    for (let pass = 0; pass < 2; pass++) {
      const undone = nativeUninstall(home);
      expect(undone.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith(`/${healedRel}`))).toBe(true);
      expect(readFileSync(join(root, healedRel))).toEqual(bytes);
      expect(existsSync(ignorePath)).toBe(true);
      expect(readFileSync(ignorePath)).toEqual(ignore);
      expectHidden(root, healedRel, bytes);
      expectDryHidden(root, healedRel);
      expect(receiptMaps(rawReceipt(manifestPath), healedRel).map(files => files[healedRel])).toEqual(Array(damaged).fill(otherHash));
      expect(receiptFiles(journaledReceipt(home, project), root)[healedRel]).toBe(digest);
    }

    writeFileSync(manifestPath, original);
    const retry = nativeUninstall(home);
    expect(existsSync(join(root, healedRel))).toBe(false);
    expect(existsSync(ignorePath)).toBe(false);
    expect(existsSync(join(root, "src/kept/AGENTS.md"))).toBe(false);
    expect(readFileSync(join(root, "notes/AGENTS.md"))).toEqual(authoredNotes);
    expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
    expect(retry.conflicts).toEqual([]);
  });

  const authoredCases: Array<[string, "replace" | "edit", string[] | undefined]> = receiptLayouts.flatMap(([layout, siblings]) =>
    (["replace", "edit"] as const).map(how => [layout, how, siblings] as [string, "replace" | "edit", string[] | undefined]));
  it.each(authoredCases)(
    "shows an authored healed file-only rename when another valid digest replaces its hash (%s, %s)", (_layout, how, siblings) => {
      const { root, project, home } = setup();
      writeGeneratedPair(root, project, home, siblings);
      const { bytes, manifestPath } = healFileOnlyRename(root, project, home);
      const authored = how === "replace" ? replacedRule : Buffer.concat([bytes, Buffer.from("\nEdited by the person.\n")]);
      writeFileSync(join(root, healedRel), authored);
      // Even a matching digest does not prove bytes without the generated marker.
      damageReceipt(manifestPath, healedRel, how === "replace" ? rawSha256(authored) : otherHash);

      for (let pass = 0; pass < 2; pass++) {
        nativeUninstall(home);
        expectShown(root, healedRel, authored);
        expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
      }
    });

  it.each(authoredCases)(
    "shows an authored healed folder move when another valid digest replaces its hash (%s, %s)", (_layout, how, siblings) => {
      const { root, project, home } = setup();
      writeGeneratedPair(root, project, home, siblings);
      const { bytes, manifestPath, ignorePath } = healFolderMove(root, project, home);
      const authored = how === "replace" ? replacedRule : Buffer.concat([bytes, Buffer.from("\nEdited by the person.\n")]);
      writeFileSync(join(root, healedRel), authored);
      // Even a matching digest does not prove bytes without the generated marker.
      damageReceipt(manifestPath, healedRel, how === "replace" ? rawSha256(authored) : otherHash);

      for (let pass = 0; pass < 2; pass++) {
        nativeUninstall(home);
        expectShown(root, healedRel, authored);
        expect(existsSync(ignorePath)).toBe(false);
        expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
      }
    });

  type HealMove = typeof healFileOnlyRename;
  const healedMoves: Array<[string, HealMove]> = [["file-only rename", healFileOnlyRename], ["folder move", healFolderMove]];
  const matchingEditCases: Array<[string, string, HealMove, string[] | undefined]> = healedMoves.flatMap(([kind, heal]) =>
    receiptLayouts.map(([layout, siblings]) => [kind, layout, heal, siblings] as [string, string, HealMove, string[] | undefined]));
  it.each(matchingEditCases)(
    "shows an authored edit that keeps the generated marker when its receipt matches the edit but the journal does not (%s, %s)",
    (_kind, _layout, heal, siblings) => {
      const { root, project, home } = setup();
      writeGeneratedPair(root, project, home, siblings);
      const { bytes, manifestPath, digest } = heal(root, project, home);
      const authored = Buffer.concat([bytes, Buffer.from("\nEdited by the person.\n")]);
      expect(authored.toString("utf8")).toContain(GENERATED_MARK);
      writeFileSync(join(root, healedRel), authored);
      expect(digest).toBe(rawSha256(bytes));
      damageReceipt(manifestPath, healedRel, rawSha256(authored));
      expect(receiptFiles(readNativeManifest(manifestPath), root)[healedRel]).toBe(rawSha256(authored));
      expect(receiptFiles(journaledReceipt(home, project), root)[healedRel]).toBe(digest);

      for (let pass = 0; pass < 2; pass++) {
        nativeUninstall(home);
        expect(existsSync(join(root, healedRel))).toBe(true);
        expectShown(root, healedRel, authored);
        expect(existsSync(join(root, "src/renamed/.gitignore"))).toBe(false);
        expect(readFileSync(excludeFile(root)!)).toEqual(authoredExclude);
      }
    });

  it.each(receiptLayouts)("keeps a healed file-only rename hidden when its receipt is gone but the journal proves the destination (%s)", (_layout, siblings) => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home, siblings);
    const { bytes, manifestPath, digest } = healFileOnlyRename(root, project, home);
    unlinkSync(manifestPath);
    expect(existsSync(manifestPath)).toBe(false);
    expect(receiptFiles(journaledReceipt(home, project), root)[healedRel]).toBe(digest);

    for (let pass = 0; pass < 2; pass++) {
      nativeUninstall(home);
      expectHidden(root, healedRel, bytes);
      expectDryHidden(root, healedRel);
    }
  });

  // Checkouts are restored in path order, so these names put B before and after A.
  it.each(["linked", "repo-b"])("keeps A's shared hide through clean linked worktree %s when A's healed file cannot be removed", name => {
    const a = setup();
    const b = addLinkedWorktree(a.root, a.home, name);
    expect(realPath(excludeFile(b.root)!)).toBe(realPath(excludeFile(a.root)!));
    writeGeneratedPair(a.root, b.project, a.home, [b.root]);
    const writer = openRecord({ projectPath: b.root, home: a.home, isNetwork: () => false });
    try {
      writeNative(planNative(b.root, ["codex"], [kept()]), { root: b.root, projectDirectory: b.project, writer, siblingCheckouts: [a.root] });
    } finally { writer.close(); }
    const { bytes, manifestPath } = healFileOnlyRename(a.root, b.project, a.home);
    expect(readNativeManifest(manifestPath).checkouts?.[b.root]?.["src/kept/AGENTS.md"]).toBeDefined();
    expect(existsSync(join(b.root, healedRel))).toBe(false);

    unlinkGate.failSuffix = `/repo/${healedRel}`;
    try {
      for (let pass = 0; pass < 2; pass++) {
        const undone = nativeUninstall(a.home);
        expect(undone.conflicts.map(path => path.replace(/\\/gu, "/")).some(path => path.endsWith(`/repo/${healedRel}`))).toBe(true);
        expect(existsSync(join(b.root, "src/kept/AGENTS.md"))).toBe(false);
        expect(readFileSync(excludeFile(b.root)!, "utf8")).toContain(`/${healedRel}`);
        expectHidden(a.root, healedRel, bytes);
        expectDryHidden(a.root, healedRel);
      }
    } finally { unlinkGate.failSuffix = ""; }

    nativeUninstall(a.home);
    expect(existsSync(join(a.root, healedRel))).toBe(false);
    expect(readFileSync(excludeFile(a.root)!)).toEqual(authoredExclude);
  });

  it("keeps B's manual copy of A's rule after uninstall when B has no receipt and A's migrated manifest retains legacy flat files", () => {
    const a = setup();
    const b = addLinkedWorktree(a.root, a.home, "linked");
    const rel = "src/original/AGENTS.md";
    const manifestPath = join(b.project, "native-local.json");
    hideWithExclude(a.root, b.project, a.home);
    const bytes = readFileSync(join(a.root, rel));
    const legacy = { [rel]: rawSha256(bytes) };
    expect(readNativeManifest(manifestPath)).toEqual({ version: 1, files: legacy });

    const writer = openRecord({ projectPath: a.root, home: a.home, isNetwork: () => false });
    try {
      writeNative(planNative(a.root, ["codex"], [scoped()]), { root: a.root, projectDirectory: b.project, writer, siblingCheckouts: [b.root] });
    } finally { writer.close(); }
    const migrated = readNativeManifest(manifestPath);
    expect(migrated.files).toEqual(legacy);
    expect(migrated.checkouts?.[a.root]).toEqual(legacy);
    expect(migrated.checkouts?.[b.root]).toBeUndefined();
    expect(readFileSync(join(a.root, rel))).toEqual(bytes);

    expect(existsSync(join(b.root, rel))).toBe(false);
    mkdirSync(dirname(join(b.root, rel)), { recursive: true });
    writeFileSync(join(b.root, rel), bytes);
    expect(rawSha256(readFileSync(join(b.root, rel)))).toBe(migrated.files[rel]);
    expect(indexed(b.root)).not.toContain(rel);

    // The journal and A's own receipt both prove A's bytes, so removing them is safe.
    expect(staleKeys(a.home, journalPath(a.home, a.root, `/${rel}`))).toContain("native-v1:file");
    expect(journaledReceipt(a.home, b.project).checkouts?.[a.root]).toEqual(legacy);

    for (let pass = 0; pass < 2; pass++) {
      nativeUninstall(a.home);
      expect(existsSync(join(b.root, rel))).toBe(true);
      expect(readFileSync(join(b.root, rel))).toEqual(bytes);
      expect(indexed(b.root)).not.toContain(rel);
      expect(existsSync(join(a.root, rel))).toBe(false);
    }
  });

  it("limits flat receipts to the exact paths the other snapshot assigns to the same checkout, in both directions", () => {
    const { root, project, home } = setup();
    const linked = join(dirname(root), "linked"), unnamed = join(dirname(root), "unnamed");
    const shared = "src/original/AGENTS.md", foreign = "src/kept/AGENTS.md";
    const digest = `sha256:${"1".repeat(64)}`;
    const flat: NativeManifest = { version: 1, files: { [shared]: digest, [foreign]: digest, "src/Case/AGENTS.md": digest } };
    const owned = { [shared]: otherHash, [healedRel]: digest, "src/case/AGENTS.md": digest };
    const migrated: NativeManifest = { version: 1, files: flat.files, checkouts: { [root]: owned, [linked]: { [foreign]: digest } } };
    const common = { [shared]: digest };

    expect(localReceipts(flat, root, migrated)).toEqual(common);
    expect(localReceipts(migrated, root, flat)).toEqual(owned);
    expect(localReceipts(flat, linked, migrated)).toEqual({ [foreign]: digest });
    expect(localReceipts(flat, unnamed, migrated)).toEqual({});
    expect(localReceipts(migrated, unnamed, flat)).toEqual({});
    const plain: Array<NativeManifest | null | undefined> = [undefined, null, flat, { ...flat, checkouts: {} }];
    for (const other of plain) expect(localReceipts(flat, root, other)).toEqual(flat.files);

    const manifestPath = join(project, "native-local.json");
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      const insert = writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES('mex',?,'native-v1:file',?,?,?)");
      const select = (current: NativeManifest, journaled: NativeManifest) => {
        insert.run(manifestPath, snapshotOf(null), snapshotOf(JSON.stringify(journaled)), new Date().toISOString());
        return uninstallReceipts(activeJournalPaths(writer, []), manifestPath, current, root);
      };
      expect(select(flat, migrated)).toEqual({ files: common, journaled: owned });
      expect(select(migrated, flat)).toEqual({ files: owned, journaled: common });
      expect(select(flat, flat)).toEqual({ files: flat.files, journaled: flat.files });
    } finally { writer.close(); }
  });

  it("keeps B's manual copy of A's rule when uninstall restores A's flat manifest and B owned only another path", async () => {
    const a = setup();
    const b = addLinkedWorktree(a.root, a.home, "linked");
    const rel = "src/original/AGENTS.md", own = "src/kept/AGENTS.md";
    const manifestPath = join(b.project, "native-local.json");
    // Written before journaling, so uninstall restores this flat manifest.
    writeNative(planNative(a.root, ["codex"], [scoped()]), { root: a.root, projectDirectory: b.project });
    const bytes = readFileSync(join(a.root, rel));
    const legacy = { [rel]: rawSha256(bytes) };
    expect(readNativeManifest(manifestPath)).toEqual({ version: 1, files: legacy });

    for (const [root, sibling, rule] of [[a.root, b.root, scoped()], [b.root, a.root, kept()]] as const) {
      const writer = openRecord({ projectPath: root, home: a.home, isNetwork: () => false });
      try {
        writeNative(planNative(root, ["codex"], [rule]), { root, projectDirectory: b.project, writer, siblingCheckouts: [sibling] });
      } finally { writer.close(); }
    }
    const owned = { [own]: rawSha256(readFileSync(join(b.root, own))) };
    const migrated = { version: 1, files: legacy, checkouts: { [a.root]: legacy, [b.root]: owned } };
    expect(readNativeManifest(manifestPath)).toEqual(migrated);
    expect(journaledReceipt(a.home, b.project)).toEqual(migrated);
    const journaled = journalPath(a.home, b.project, "/native-local.json");

    mkdirSync(dirname(join(b.root, rel)), { recursive: true });
    writeFileSync(join(b.root, rel), bytes);
    expect(indexed(b.root)).not.toContain(rel);

    await uninstallAgents({ home: a.home, isNetwork: () => false });
    // The journal restored the flat manifest and legacy cleanup then consumed it.
    expect(staleKeys(a.home, journaled)).toEqual([]);
    expect(existsSync(manifestPath)).toBe(false);
    expect(existsSync(join(b.root, rel))).toBe(true);
    expect(readFileSync(join(b.root, rel))).toEqual(bytes);
    expect(existsSync(join(a.root, rel))).toBe(false);
    expect(existsSync(join(b.root, own))).toBe(false);
  });

  it("rejects a manifest whose checkouts field is not a map and accepts legacy manifests", () => {
    const { root, project } = setup();
    const manifestPath = join(project, "native-local.json");
    const files = { [healedRel]: otherHash };
    for (const checkouts of [null, false, true, 0, "", "repo", []]) {
      writeFileSync(manifestPath, JSON.stringify({ version: 1, files, checkouts }));
      expect(() => readNativeManifest(manifestPath)).toThrow(/manifest is invalid/u);
    }
    for (const manifest of [{ version: 1, files }, { version: 1, files: {}, checkouts: {} }, { version: 1, files, checkouts: { [root]: files } }]) {
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(readNativeManifest(manifestPath)).toEqual(manifest);
    }
  });

  it("leaves manifests and files the journal still claims out of legacy cleanup", () => {
    const { root, project, home } = setup();
    writeGeneratedPair(root, project, home);
    const shared = join(root, ".mex", "native.json");
    const local = join(project, "native-local.json");
    const kept = [shared, local, join(root, "team/shared/AGENTS.md"), join(root, "src/kept/AGENTS.md")];
    const before = kept.map(path => readFileSync(path));
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      expect(restoreLegacyNativeFiles(writer)).toEqual({ restored: [], conflicts: [] });
      // An unclaimed manifest still cannot discard a claimed file.
      writer.db.prepare("UPDATE installs SET key='restored:'||key WHERE path LIKE '%native.json'").run();
      expect(restoreLegacyNativeFiles(writer)).toEqual({ restored: [], conflicts: [] });
    } finally { writer.close(); }
    expect(kept.map(path => readFileSync(path))).toEqual(before);
  });

  it("stops moved and legacy cleanup when restored journal rows push a manifest past the bound", () => {
    const { root, project, home } = setup();
    const rel = "src/original/AGENTS.md";
    const manifestPath = join(project, "native-local.json");
    writeNative(planNative(root, ["codex"], [scoped()]), { root, projectDirectory: project });
    const bytes = readFileSync(join(root, rel));
    const flat = readFileSync(manifestPath, "utf8");
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      const now = new Date().toISOString();
      const insert = writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES('mex',?,'restored:native-v1:file',?,?,?)");
      insert.run(manifestPath, snapshotOf(flat), snapshotOf(JSON.stringify({ version: 1, files: { [rel]: otherHash } })), now);
      writer.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<16384)
        INSERT INTO installs(agent,path,key,old_value,new_value,ts)
        SELECT 'mex',?||i||'/AGENTS.md','restored:native-v1:file',?,?,? FROM n`)
        .run(`${dirname(root)}/filler-`, snapshotOf(null), snapshotOf("old\n"), now);

      expect(activeJournalPaths(writer, [])).toBeUndefined();
      expect(restoreMovedNativeFiles(writer)).toEqual({ restored: [], conflicts: [], notes: [] });
      expect(restoreLegacyNativeFiles(writer)).toEqual({ restored: [], conflicts: [] });
      expect(readFileSync(join(root, rel))).toEqual(bytes);
      expect(readFileSync(manifestPath, "utf8")).toBe(flat);

      // Within the bound, agreeing evidence lets the same cleanup proceed.
      writer.db.prepare("DELETE FROM installs WHERE path<>?").run(manifestPath);
      insert.run(manifestPath, snapshotOf(flat), snapshotOf(flat), now);
      expect(activeJournalPaths(writer, [])?.manifests.size).toBe(1);
      restoreLegacyNativeFiles(writer);
      expect(existsSync(join(root, rel))).toBe(false);
    } finally { writer.close(); }
  });

  it("guards a shared exclude from legacy cleanup while a linked checkout has a journal claim", () => {
    const a = setup();
    const b = addLinkedWorktree(a.root, a.home, "linked");
    hideGenerated(b.root, b.project, a.home);
    const exclude = readFileSync(excludeFile(a.root)!);
    const writer = openRecord({ home: a.home, isNetwork: () => false });
    try {
      writer.db.prepare("UPDATE installs SET key='restored:'||key WHERE key LIKE 'native-v1:%'").run();
      writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
        .run("mex", join(a.root, "AGENTS.md"), "native-v1:file", snapshotOf(null), snapshotOf("claimed\n"), new Date().toISOString());
      restoreLegacyNativeFiles(writer);
      expect(existsSync(join(b.root, "src/original/AGENTS.md"))).toBe(false);
      expect(readFileSync(excludeFile(a.root)!)).toEqual(exclude);
    } finally { writer.close(); }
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
