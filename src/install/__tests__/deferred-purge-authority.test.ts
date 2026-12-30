import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HOOKS_SCHEMA_VERSION } from "../../record/schema.js";
import { openHooksReadOnly } from "../../record/index.js";
import { recordLocation } from "../../record/location.js";
import { withContainedArtifactLock } from "../../team/artifacts/filesystem.js";
import { installAgents, uninstallAgents, type InstallOptions } from "../index.js";
import { purgeIfAsked, withInstallLock, PURGE_ON_EXIT } from "../purge-home.js";

const temps: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

function write(path: string, value: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mdp-"))); temps.push(base);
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
  expect(home.startsWith(base)).toBe(true);
  expect(user.startsWith(base)).toBe(true);
  expect(claude.startsWith(base)).toBe(true);
  return { base, user, home, repo, claude, original, options };
}

async function installed() {
  const f = fixture();
  await installAgents(f.options);
  const installedClaude = readFileSync(f.claude);
  expect(installedClaude.equals(f.original)).toBe(false);
  expect(JSON.parse(installedClaude.toString("utf8")).env).toEqual({ FIXTURE: "preserved" });
  return { ...f, installedClaude };
}

function writeHooks(home: string, version: number): string {
  mkdirSync(home, { recursive: true });
  const path = join(home, "hooks.db");
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS preserved(id TEXT PRIMARY KEY); INSERT OR IGNORE INTO preserved VALUES('keep-me');");
    db.exec(`PRAGMA user_version=${version}`);
  } finally { db.close(); }
  return path;
}

function writeFutureHooks(home: string): string {
  return writeHooks(home, HOOKS_SCHEMA_VERSION + 1);
}

function restoreSupportedHooks(home: string): void {
  writeHooks(home, HOOKS_SCHEMA_VERSION);
  const reader = openHooksReadOnly({ home })!;
  try { expect(reader.version).toBe(HOOKS_SCHEMA_VERSION); }
  finally { reader.close(); }
  expect(preservedHook(home)).toBe("keep-me");
}

function preservedHook(home: string): string | undefined {
  const reader = openHooksReadOnly({ home })!;
  try { return reader.get<{ id: string }>("SELECT id FROM preserved")?.id; }
  finally { reader.close(); }
}

function markerPath(home: string): string {
  return join(home, PURGE_ON_EXIT);
}

function persistStaleMarker(home: string, marker: Buffer): void {
  writeFileSync(markerPath(home), marker, { mode: 0o600 });
}

function writePrivateNotes(home: string, text: string): string {
  const notes = join(home, "projects", "fixture", "notes.json");
  write(notes, text);
  return notes;
}

function keptHome(home: string, notes: string, notesBytes: Buffer): void {
  expect(existsSync(home)).toBe(true);
  expect(existsSync(join(home, "record.db"))).toBe(true);
  expect(existsSync(join(home, "hooks.db"))).toBe(true);
  expect(preservedHook(home)).toBe("keep-me");
  expect(readFileSync(notes)).toEqual(notesBytes);
}

async function deferredCheckKeepsData(location: { home: string; directory: string }, notes: string, notesBytes: Buffer): Promise<void> {
  let purged = false;
  try { purged = await purgeIfAsked(location); }
  catch { purged = false; }
  expect(purged).toBe(false);
  keptHome(location.home, notes, notesBytes);
}

async function refusedDeferredPurge() {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(existsSync(markerPath(f.home))).toBe(true);
  const marker = readFileSync(markerPath(f.home));
  writeFutureHooks(f.home);
  await expect(purgeIfAsked(location)).rejects.toThrow(/hooks\.db schema version/);
  expect(preservedHook(f.home)).toBe("keep-me");
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(existsSync(f.home)).toBe(true);
  persistStaleMarker(f.home, marker);
  return { ...f, location, marker };
}

it("never deletes newer data after a refused deferred purge, restored store, reinstall, and ordinary uninstall", async () => {
  const f = await refusedDeferredPurge();
  restoreSupportedHooks(f.home);
  persistStaleMarker(f.home, f.marker);
  await installAgents(f.options);
  expect(readFileSync(f.claude).equals(f.original)).toBe(false);
  const notes = writePrivateNotes(f.home, "private fixture notes after reinstall\n");
  const notesBytes = readFileSync(notes);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
  persistStaleMarker(f.home, f.marker);
  await deferredCheckKeepsData(f.location, notes, notesBytes);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("keeps data when ordinary uninstall runs while a stale purge marker persists without reinstall", async () => {
  const f = await refusedDeferredPurge();
  restoreSupportedHooks(f.home);
  persistStaleMarker(f.home, f.marker);
  const notes = writePrivateNotes(f.home, "private fixture notes without reinstall\n");
  const notesBytes = readFileSync(notes);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
  persistStaleMarker(f.home, f.marker);
  await deferredCheckKeepsData(f.location, notes, notesBytes);
});

it("keeps refusing repeated purgeIfAsked after a deferred purge refusal", async () => {
  const f = await refusedDeferredPurge();
  const notes = writePrivateNotes(f.home, "private fixture notes after refusal\n");
  const notesBytes = readFileSync(notes);
  await expect(purgeIfAsked(f.location)).rejects.toThrow(/hooks\.db schema version/);
  keptHome(f.home, notes, notesBytes);
  restoreSupportedHooks(f.home);
  persistStaleMarker(f.home, f.marker);
  await deferredCheckKeepsData(f.location, notes, notesBytes);
  persistStaleMarker(f.home, f.marker);
  await deferredCheckKeepsData(f.location, notes, notesBytes);
});

it("treats a legacy empty purge-on-exit marker as inert", async () => {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  writeHooks(f.home, HOOKS_SCHEMA_VERSION);
  expect(preservedHook(f.home)).toBe("keep-me");
  const notes = writePrivateNotes(f.home, "private fixture notes beside a legacy marker\n");
  const notesBytes = readFileSync(notes);
  writeFileSync(markerPath(f.home), "", { mode: 0o600 });
  expect(await purgeIfAsked(location)).toBe(false);
  keptHome(f.home, notes, notesBytes);
  expect(readFileSync(f.claude).equals(f.original)).toBe(false);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
  writeFileSync(markerPath(f.home), "", { mode: 0o600 });
  expect(await purgeIfAsked(location)).toBe(false);
  keptHome(f.home, notes, notesBytes);
});

it("completes an authentic fresh deferred purge once", async () => {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  const notes = writePrivateNotes(f.home, "private fixture notes for a fresh purge\n");
  expect(existsSync(notes)).toBe(true);
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(existsSync(markerPath(f.home))).toBe(true);
  expect(existsSync(f.home)).toBe(true);
  expect(await purgeIfAsked(location)).toBe(true);
  expect(existsSync(f.home)).toBe(false);
  expect(existsSync(notes)).toBe(false);
  expect(await purgeIfAsked(location)).toBe(false);
  expect(existsSync(f.home)).toBe(false);
});

it("does not create a missing home when deferred purge is a no-op", async () => {
  const f = fixture();
  const location = { home: f.home, directory: f.home };
  expect(existsSync(f.home)).toBe(false);
  expect(await purgeIfAsked(location)).toBe(false);
  expect(existsSync(f.home)).toBe(false);
});

it("waits for a held install lock before completing deferred purge", async () => {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  expect(existsSync(markerPath(f.home))).toBe(true);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const lock = withContainedArtifactLock(f.home, "install", ".install.lock", async () => {
    entered();
    await held;
  });
  await started;
  let settled = false;
  const purge = purgeIfAsked(location).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(settled).toBe(false);
  expect(existsSync(f.home)).toBe(true);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(existsSync(markerPath(f.home))).toBe(true);
  release();
  await lock;
  expect(await purge).toBe(true);
  expect(existsSync(f.home)).toBe(false);
});

it("ordinary invalidation keeps unknown or linked purge-on-exit data", async () => {
  const f = await installed();
  const unknown = Buffer.from("unknown purge-on-exit bytes\n");
  writeFileSync(markerPath(f.home), unknown, { mode: 0o600 });
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(markerPath(f.home))).toEqual(unknown);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);

  const linkedHome = await installed();
  const target = join(linkedHome.base, "outside-marker");
  writeFileSync(target, "linked marker target\n");
  symlinkSync(target, markerPath(linkedHome.home), "file");
  expect((await uninstallAgents({ home: linkedHome.home })).conflicts).toEqual([]);
  expect(readFileSync(target, "utf8")).toBe("linked marker target\n");
  expect(existsSync(markerPath(linkedHome.home))).toBe(true);
  expect(existsSync(join(linkedHome.home, "record.db"))).toBe(true);
});

it("stores a bounded hashed purge authorization before deferred deletion", async () => {
  const f = await installed();
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  const marker = readFileSync(markerPath(f.home));
  expect(marker.byteLength).toBeLessThanOrEqual(1024);
  const parsed = JSON.parse(marker.toString("utf8")) as { home: string; generation: string; pid: number; version: number };
  expect(parsed).toMatchObject({ version: 1, pid: process.pid });
  expect(parsed.generation).toMatch(/^[a-f0-9]{32}$/u);
  expect(parsed.home).toMatch(/^[a-f0-9]{64}$/u);
  expect(parsed.home).not.toContain(f.home);
});

it("ignores an oversized purge-on-exit marker and keeps the data", async () => {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  writeHooks(f.home, HOOKS_SCHEMA_VERSION);
  const notes = writePrivateNotes(f.home, "private fixture notes beside an oversized marker\n");
  const notesBytes = readFileSync(notes);
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  writeFileSync(markerPath(f.home), `${"x".repeat(1024)}é`, { mode: 0o600 });
  expect(Buffer.byteLength(readFileSync(markerPath(f.home)))).toBeGreaterThan(1024);
  expect(await purgeIfAsked(location)).toBe(false);
  keptHome(f.home, notes, notesBytes);
});

async function listenFixtureSocket(path: string): Promise<() => Promise<void>> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error) => { server.off("listening", ready); reject(error); };
      const ready = () => { server.off("error", fail); resolve(); };
      server.once("error", fail);
      server.once("listening", ready);
      server.listen(path);
    });
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }
  return () => new Promise(resolve => server.close(() => resolve()));
}

async function refusedSpecialFile(kind: "fifo" | "socket"): Promise<void> {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  writeHooks(f.home, HOOKS_SCHEMA_VERSION);
  const notes = writePrivateNotes(f.home, `private fixture notes beside a ${kind}\n`);
  const notesBytes = readFileSync(notes);
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  const marker = readFileSync(markerPath(f.home));
  const special = join(f.home, kind === "socket" ? "s" : `purge-${kind}`);
  let closeSocket: (() => Promise<void>) | undefined;
  try {
    if (kind === "fifo") {
      execFileSync("mkfifo", [special], { stdio: "ignore" });
      expect(lstatSync(special).isFIFO()).toBe(true);
    } else {
      const listenPath = join(f.base, "s");
      closeSocket = await listenFixtureSocket(listenPath);
      renameSync(listenPath, special);
      expect(lstatSync(special).isSocket()).toBe(true);
    }
    await expect(purgeIfAsked(location)).rejects.toThrow(/unexpected file type|kept/i);
    keptHome(f.home, notes, notesBytes);
    expect(existsSync(special)).toBe(true);
    expect(existsSync(markerPath(f.home))).toBe(false);
  } finally {
    if (closeSocket) await closeSocket();
    if (existsSync(special)) unlinkSync(special);
  }
  expect(await purgeIfAsked(location)).toBe(false);
  keptHome(f.home, notes, notesBytes);
  persistStaleMarker(f.home, marker);
  expect(await purgeIfAsked(location)).toBe(false);
  keptHome(f.home, notes, notesBytes);
}

function directoryLinkType(): "junction" | "dir" {
  return process.platform === "win32" ? "junction" : "dir";
}

async function redirectedPurgeHome() {
  const f = await installed();
  const notes = writePrivateNotes(f.home, "private fixture notes behind a redirected home\n");
  const notesBytes = readFileSync(notes);
  const sentinel = join(f.home, "unrelated-sentinel");
  write(sentinel, "unrelated sentinel\n");
  const parent = join(f.base, "requested");
  const requested = join(parent, ".mex");
  mkdirSync(parent, { recursive: true });
  symlinkSync(f.home, requested, directoryLinkType());
  expect(requested.startsWith(f.base)).toBe(true);
  expect(sentinel.startsWith(f.home)).toBe(true);
  expect(lstatSync(requested).isSymbolicLink()).toBe(true);
  expect(realpathSync.native(requested)).toBe(realpathSync.native(f.home));
  return { ...f, notes, notesBytes, sentinel, parent, requested };
}

function redirectedHomeIntact(f: Awaited<ReturnType<typeof redirectedPurgeHome>>): void {
  expect(lstatSync(f.requested).isSymbolicLink()).toBe(true);
  expect(existsSync(f.home)).toBe(true);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(readFileSync(f.notes)).toEqual(f.notesBytes);
  expect(readFileSync(f.sentinel, "utf8")).toBe("unrelated sentinel\n");
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(existsSync(markerPath(f.home))).toBe(false);
}

async function ordinaryUninstallControl(home: string, claude: string, original: Buffer): Promise<void> {
  expect((await uninstallAgents({ home })).conflicts).toEqual([]);
  expect(readFileSync(claude)).toEqual(original);
  expect(existsSync(join(home, "record.db"))).toBe(true);
}

it.skipIf(process.platform === "win32")("keeps every file when deferred purge finds a FIFO", async () => {
  await refusedSpecialFile("fifo");
});

it.skipIf(process.platform === "win32")("keeps every file when deferred purge finds a socket", async () => {
  await refusedSpecialFile("socket");
});

it.each([
  ["explicit", true, false],
  ["explicit deferred", true, true],
  ["default", false, false],
  ["default deferred", false, true],
] as const)("refuses redirected %s purge when requested .mex is a symlink or junction", async (_label, explicit, deferred) => {
  const f = await redirectedPurgeHome();
  redirectedHomeIntact(f);
  if (!explicit) vi.stubEnv("MEX_HOME", f.parent);
  await expect(uninstallAgents({
    ...(explicit ? { home: f.requested } : {}),
    purge: true,
    ...(deferred ? { purgeOnExit: true } : {}),
  })).rejects.toThrow(/redirected|kept/i);
  redirectedHomeIntact(f);
  await ordinaryUninstallControl(f.home, f.claude, f.original);
  expect(existsSync(f.home)).toBe(true);
  expect(readFileSync(f.notes)).toEqual(f.notesBytes);
  expect(readFileSync(f.sentinel, "utf8")).toBe("unrelated sentinel\n");
  expect(lstatSync(f.requested).isSymbolicLink()).toBe(true);
});

it("does not repeat an install-lock callback that already started", async () => {
  const f = fixture();
  mkdirSync(f.home, { recursive: true });
  let calls = 0;
  await expect(withInstallLock(f.home, () => {
    calls += 1;
    throw new Error("Artifact lock .install.lock is held by live process 4242.");
  })).rejects.toThrow(/held by live process 4242/);
  expect(calls).toBe(1);
});

it("does not spin on an invalid or linked install lock", async () => {
  const invalid = fixture();
  mkdirSync(join(invalid.home, "install"), { recursive: true });
  writeFileSync(join(invalid.home, "install", ".install.lock"), "not canonical lock metadata\n");
  const invalidStarted = Date.now();
  await expect(withInstallLock(invalid.home, () => "ran")).rejects.toThrow(/Artifact lock \.install\.lock/);
  expect(Date.now() - invalidStarted).toBeLessThan(5_000);
  expect(readFileSync(join(invalid.home, "install", ".install.lock"), "utf8")).toBe("not canonical lock metadata\n");

  const linked = fixture();
  mkdirSync(join(linked.home, "install"), { recursive: true });
  const target = join(linked.base, "lock-target");
  writeFileSync(target, "outside lock target\n");
  symlinkSync(target, join(linked.home, "install", ".install.lock"), "file");
  const linkedStarted = Date.now();
  await expect(withInstallLock(linked.home, () => "ran")).rejects.toThrow(/symbolic link|regular file|Artifact lock \.install\.lock/);
  expect(Date.now() - linkedStarted).toBeLessThan(5_000);
  expect(readFileSync(target, "utf8")).toBe("outside lock target\n");
  expect(lstatSync(join(linked.home, "install", ".install.lock")).isSymbolicLink()).toBe(true);
});
