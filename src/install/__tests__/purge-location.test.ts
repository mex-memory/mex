import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runBrowserUninstall } from "../../hub/machine/uninstall-run.js";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { recordLocation } from "../../record/location.js";
import { shortHash } from "../../record/project.js";
import { runUninstall } from "../cli.js";
import { installAgents, uninstallAgents, type InstallOptions } from "../index.js";

const temps: string[] = [];
const links: string[] = [];
let writer: RecordWriter | undefined;

afterEach(() => {
  try { writer?.close(); } catch { /* closed */ }
  writer = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  for (const path of links.splice(0)) dropLink(path);
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function write(path: string, value: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function directoryLinkType(): "junction" | "dir" {
  return process.platform === "win32" ? "junction" : "dir";
}

function dropLink(path: string): void {
  try {
    if (!lstatSync(path).isSymbolicLink()) return;
    if (process.platform === "win32") rmdirSync(path);
    else unlinkSync(path);
  } catch { /* already gone */ }
}

function linkDir(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, directoryLinkType());
  links.push(path);
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
}

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-purge-location-")));
  temps.push(base);
  const user = join(base, "user");
  const home = join(user, ".mex");
  const repo = join(base, "repo");
  mkdirSync(repo);
  const entry = join(base, "cli.js"); write(entry, "// fixture cli\n");
  const fallback = join(base, "hook-fallback.cjs"); write(fallback, "// fixture fallback\n");
  const binary = join(base, "native"); write(binary, "fixture native");
  const claude = join(user, ".claude", "settings.json");
  const original = Buffer.from('{\r\n  "env": {"FIXTURE": "preserved"}, "hooks": {"Notification": [{"hooks": [{"type": "command", "command": "user-hook"}]}]}\r\n}\r\n');
  write(claude, original);
  vi.stubEnv("HOME", user);
  vi.stubEnv("USERPROFILE", user);
  vi.stubEnv("MEX_HOME", user);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(user, ".claude"));
  vi.stubEnv("CODEX_HOME", join(user, ".codex"));
  const options: InstallOptions = {
    home, userHome: user, cwd: repo, entry, fallbackFile: fallback, nativeBinary: binary,
    selfTest: () => ({ ok: true }), available: agent => agent === "claude-code" || agent === "codex", env: {},
  };
  return { base, user, home, repo, claude, original, options };
}

async function installed() {
  const f = fixture();
  await installAgents(f.options);
  const installedClaude = readFileSync(f.claude);
  expect(installedClaude.equals(f.original)).toBe(false);
  return { ...f, installedClaude };
}

function redirectedHome(home: string, base: string) {
  const requested = join(base, "requested", ".mex");
  const sentinel = join(home, "unrelated-sentinel");
  write(sentinel, "unrelated sentinel\n");
  linkDir(home, requested);
  expect(realpathSync.native(requested)).toBe(realpathSync.native(home));
  return { requested, sentinel };
}

it("refuses browser purge of a redirected home before cancelling deep analysis", async () => {
  const f = await installed();
  const { requested, sentinel } = redirectedHome(f.home, f.base);
  writer = openRecord({ home: f.home, isNetwork: () => false });
  writer.db.prepare("INSERT INTO jobs(id,kind,state,created_at,updated_at) VALUES('job-deep','learn-deeper','running',datetime('now'),datetime('now'))").run();
  await expect(runBrowserUninstall({ home: requested, isNetwork: () => false }, { purge: true, typed: "delete", deepStopMs: 0 }))
    .rejects.toThrow(/redirected/);
  expect(writer.db.prepare("SELECT state, request FROM jobs WHERE id='job-deep'").get()).toMatchObject({ state: "running", request: null });
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(readFileSync(sentinel, "utf8")).toBe("unrelated sentinel\n");
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(lstatSync(requested).isSymbolicLink()).toBe(true);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
});

it("refuses browser purge when the default alias is redirected and Hub passed the canonical home", async () => {
  const f = await installed();
  const aliasParent = join(f.base, "alias");
  mkdirSync(aliasParent, { recursive: true });
  const alias = join(aliasParent, ".mex");
  const sentinel = join(f.home, "unrelated-sentinel");
  write(sentinel, "unrelated sentinel\n");
  linkDir(f.home, alias);
  vi.stubEnv("MEX_HOME", aliasParent);
  writer = openRecord({ home: f.home, isNetwork: () => false });
  writer.db.prepare("INSERT INTO jobs(id,kind,state,created_at,updated_at) VALUES('job-deep','learn-deeper','running',datetime('now'),datetime('now'))").run();
  const canonical = recordLocation({ home: f.home, create: false }).home;
  await expect(runBrowserUninstall({ home: canonical, isNetwork: () => false }, { purge: true, typed: "delete", deepStopMs: 0 }))
    .rejects.toThrow(/redirected/);
  expect(writer.db.prepare("SELECT state, request FROM jobs WHERE id='job-deep'").get()).toMatchObject({ state: "running", request: null });
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(readFileSync(sentinel, "utf8")).toBe("unrelated sentinel\n");
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(lstatSync(alias).isSymbolicLink()).toBe(true);
});

it("refuses purge when the selected per-home cache leaf is a symlink or junction", async () => {
  const f = fixture();
  mkdirSync(f.home, { recursive: true });
  const cache = join(f.base, "cache");
  mkdirSync(cache, { recursive: true });
  const options = { home: f.home, cache, isNetwork: () => true };
  const opened = openRecord(options);
  opened.close();
  const location = recordLocation({ ...options, create: false });
  expect(location.directory).not.toBe(location.home);
  const cacheLeaf = join(cache, shortHash(location.home));
  expect(existsSync(join(cacheLeaf, "record.db"))).toBe(true);
  const unrelated = join(f.base, "unrelated-cache");
  renameSync(cacheLeaf, unrelated);
  const sentinel = join(unrelated, "unrelated-sentinel");
  write(sentinel, "unrelated sentinel\n");
  const notes = join(unrelated, "kept-notes");
  write(notes, "cache notes\n");
  linkDir(unrelated, cacheLeaf);
  await expect(uninstallAgents({ ...options, purge: true })).rejects.toThrow(/redirected/);
  expect(lstatSync(cacheLeaf).isSymbolicLink()).toBe(true);
  expect(existsSync(join(unrelated, "record.db"))).toBe(true);
  expect(readFileSync(sentinel, "utf8")).toBe("unrelated sentinel\n");
  expect(readFileSync(notes, "utf8")).toBe("cache notes\n");
  expect(readdirSync(unrelated).sort()).toEqual(expect.arrayContaining(["kept-notes", "record.db", "unrelated-sentinel"]));
  expect((await uninstallAgents(options)).conflicts).toEqual([]);
  expect(existsSync(join(unrelated, "record.db"))).toBe(true);
  expect(readFileSync(sentinel, "utf8")).toBe("unrelated sentinel\n");
});

it("refuses CLI purge preview when the default home leaf is redirected", async () => {
  const f = await installed();
  const moved = join(f.base, "moved-home");
  const sentinel = join(f.home, "unrelated-sentinel");
  write(sentinel, "unrelated sentinel\n");
  renameSync(f.home, moved);
  linkDir(moved, f.home);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true, purge: true })).rejects.toThrow(/redirected/);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(readFileSync(join(moved, "unrelated-sentinel"), "utf8")).toBe("unrelated sentinel\n");
  expect(existsSync(join(moved, "record.db"))).toBe(true);
  expect(lstatSync(f.home).isSymbolicLink()).toBe(true);
});

it("still purges a real home whose ancestor is a symlink or junction", async () => {
  const f = fixture();
  const realParent = join(f.base, "real-parent");
  const aliasParent = join(f.base, "alias-parent");
  const realHome = join(realParent, ".mex");
  mkdirSync(realParent, { recursive: true });
  await installAgents({ ...f.options, home: realHome });
  linkDir(realParent, aliasParent);
  const result = await uninstallAgents({ home: join(aliasParent, ".mex"), purge: true });
  expect(result).toMatchObject({ conflicts: [], purged: true });
  expect(existsSync(realHome)).toBe(false);
});

it("allows purge when the home is missing", async () => {
  const f = fixture();
  const missing = join(f.base, "missing", ".mex");
  await expect(uninstallAgents({ home: missing, purge: true })).resolves.toMatchObject({ purged: false, conflicts: [] });
});
