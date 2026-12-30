import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HOOKS_SCHEMA_VERSION, RECORD_SCHEMA_VERSION } from "../../record/schema.js";
import { runUninstall } from "../cli.js";
import { additionalUninstallPaths, assertCompatibleInstallData, installAgents, installationChanges, previewRemovableDirectories, recoveryFile, uninstallAgents, type InstallOptions } from "../index.js";

const temps: string[] = [];
const live: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  for (const db of live.splice(0)) db.close();
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

function write(path: string, value: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-uninstall-closed-wal-"))); temps.push(base);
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
  const options: InstallOptions = {
    home, userHome: user, cwd: repo, entry, fallbackFile: fallback, nativeBinary: binary,
    selfTest: () => ({ ok: true }), available: agent => agent === "claude-code" || agent === "codex", env: {},
  };
  return { base, user, home, repo, claude, original, options };
}

function guidance(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  expect(message).toContain("Current agent hooks were left intact.");
  expect(message).toContain("same or a newer compatible mex version that wrote this data");
  expect(message).toContain("mex uninstall --dry-run");
  expect(message).toContain("mex uninstall");
  expect(message).toContain("before removing the package");
  return message;
}

function sidecars(home: string): string[] {
  return existsSync(home) ? readdirSync(home).filter(name => /\.db-(?:wal|shm|journal)$/u.test(name)).sort() : [];
}

function mainUserVersion(path: string): number {
  return readFileSync(path).readUInt32BE(60);
}

function settleClosedWal(path: string): void {
  expect(existsSync(path)).toBe(true);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  const wal = `${path}-wal`;
  if (existsSync(wal)) expect(statSync(wal).size).toBe(0);
  rmSync(wal, { force: true });
  rmSync(`${path}-shm`, { force: true });
  rmSync(`${path}-journal`, { force: true });
  const header = readFileSync(path);
  expect(header.subarray(0, 16).toString("latin1")).toBe("SQLite format 3\0");
  expect(header[18]).toBe(2);
  expect(header[19]).toBe(2);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
}

function writeClosedWalHooks(home: string, version = HOOKS_SCHEMA_VERSION): string {
  mkdirSync(home, { recursive: true });
  const path = join(home, "hooks.db");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("CREATE TABLE preserved(id TEXT PRIMARY KEY); INSERT INTO preserved VALUES('keep-me');");
    db.exec(`PRAGMA user_version=${version}`);
  } finally { db.close(); }
  settleClosedWal(path);
  expect(mainUserVersion(path)).toBe(version);
  return path;
}

function holdLiveNewerWal(path: string, current: number): DatabaseSync {
  const db = new DatabaseSync(path);
  live.push(db);
  db.exec("PRAGMA busy_timeout=5000");
  expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  expect(mainUserVersion(path)).toBe(current);
  db.exec(`PRAGMA user_version=${current + 1}`);
  expect(Number(db.prepare("PRAGMA user_version").get()!.user_version)).toBe(current + 1);
  expect(mainUserVersion(path)).toBe(current);
  expect(existsSync(`${path}-wal`)).toBe(true);
  expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
  return db;
}

async function installedClosedWal() {
  const f = fixture();
  await installAgents(f.options);
  const installedClaude = readFileSync(f.claude);
  expect(installedClaude.equals(f.original)).toBe(false);
  writeClosedWalHooks(f.home);
  settleClosedWal(join(f.home, "record.db"));
  expect(sidecars(f.home)).toEqual([]);
  return { ...f, installedClaude, record: join(f.home, "record.db"), hooks: join(f.home, "hooks.db") };
}

async function previewUninstall(user: string) {
  vi.stubEnv("MEX_HOME", user);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await runUninstall({ dryRun: true, json: true });
  return JSON.parse(String(out.mock.calls.at(-1)?.[0])) as { dryRun: boolean; paths: string[] };
}

it("previews uninstall of closed WAL record and hooks without changing main bytes or creating sidecars", async () => {
  const f = await installedClosedWal();
  const before = { record: readFileSync(f.record), hooks: readFileSync(f.hooks), claude: readFileSync(f.claude) };
  const preview = await previewUninstall(f.user);
  expect(preview.dryRun).toBe(true);
  expect(preview.paths).toContain(f.claude);
  expect(installationChanges({ home: f.home }).some(row => row.path === f.claude)).toBe(true);
  expect(additionalUninstallPaths({ home: f.home })).toEqual(expect.any(Array));
  expect(previewRemovableDirectories({ home: f.home })).toEqual(expect.objectContaining({ directories: expect.any(Array), notes: expect.any(Array) }));
  expect(readFileSync(f.record)).toEqual(before.record);
  expect(readFileSync(f.hooks)).toEqual(before.hooks);
  expect(readFileSync(f.claude)).toEqual(before.claude);
  expect(sidecars(f.home)).toEqual([]);
  expect(existsSync(`${f.record}-wal`)).toBe(false);
  expect(existsSync(`${f.record}-shm`)).toBe(false);
  expect(existsSync(`${f.hooks}-wal`)).toBe(false);
  expect(existsSync(`${f.hooks}-shm`)).toBe(false);
});

it("still restores a closed WAL installation after a dry-run preview", async () => {
  const f = await installedClosedWal();
  await previewUninstall(f.user);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(sidecars(f.home)).toEqual([]);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
});

it("still previews uninstall when record and hooks stores are missing", async () => {
  const f = fixture();
  vi.stubEnv("MEX_HOME", f.user);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  await runUninstall({ dryRun: true, json: true });
  expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({ dryRun: true, paths: [] });
  expect(existsSync(f.home)).toBe(false);
  expect(installationChanges({ home: f.home })).toEqual([]);
  expect(additionalUninstallPaths({ home: f.home })).toEqual([]);
  expect(previewRemovableDirectories({ home: f.home })).toEqual({ directories: [], notes: [] });
  expect(existsSync(f.home)).toBe(false);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("refuses a newer closed WAL record schema and leaves main bytes and sidecars unchanged", async () => {
  const f = await installedClosedWal();
  const db = new DatabaseSync(f.record);
  db.exec(`PRAGMA user_version=${RECORD_SCHEMA_VERSION + 1}`);
  db.close();
  settleClosedWal(f.record);
  const before = { record: readFileSync(f.record), hooks: readFileSync(f.hooks), claude: readFileSync(f.claude) };
  expect(mainUserVersion(f.record)).toBe(RECORD_SCHEMA_VERSION + 1);
  expect(() => installationChanges({ home: f.home })).toThrow(/schema version/);
  vi.stubEnv("MEX_HOME", f.user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true, json: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(readFileSync(f.record)).toEqual(before.record);
  expect(readFileSync(f.hooks)).toEqual(before.hooks);
  expect(readFileSync(f.claude)).toEqual(before.claude);
  expect(sidecars(f.home)).toEqual([]);
});

it("refuses a newer closed WAL hooks schema and leaves main bytes and sidecars unchanged", async () => {
  const f = await installedClosedWal();
  const db = new DatabaseSync(f.hooks);
  db.exec(`PRAGMA user_version=${HOOKS_SCHEMA_VERSION + 1}`);
  db.close();
  settleClosedWal(f.hooks);
  const before = { record: readFileSync(f.record), hooks: readFileSync(f.hooks), claude: readFileSync(f.claude) };
  expect(mainUserVersion(f.hooks)).toBe(HOOKS_SCHEMA_VERSION + 1);
  expect(() => assertCompatibleInstallData({ home: f.home })).toThrow(/hooks\.db schema version/);
  vi.stubEnv("MEX_HOME", f.user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true, json: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(readFileSync(f.record)).toEqual(before.record);
  expect(readFileSync(f.hooks)).toEqual(before.hooks);
  expect(readFileSync(f.claude)).toEqual(before.claude);
  expect(sidecars(f.home)).toEqual([]);
});

it("refuses a live record WAL whose newer schema exists only in the WAL", async () => {
  const f = await installedClosedWal();
  holdLiveNewerWal(f.record, RECORD_SCHEMA_VERSION);
  const claude = readFileSync(f.claude);
  expect(() => installationChanges({ home: f.home })).toThrow(/schema version/);
  vi.stubEnv("MEX_HOME", f.user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true, json: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(mainUserVersion(f.record)).toBe(RECORD_SCHEMA_VERSION);
  expect(readFileSync(f.claude)).toEqual(claude);
  expect(existsSync(f.home)).toBe(true);
});

it("refuses a live hooks WAL whose newer schema exists only in the WAL", async () => {
  const f = await installedClosedWal();
  holdLiveNewerWal(f.hooks, HOOKS_SCHEMA_VERSION);
  const claude = readFileSync(f.claude);
  expect(() => assertCompatibleInstallData({ home: f.home })).toThrow(/hooks\.db schema version/);
  vi.stubEnv("MEX_HOME", f.user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true, json: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(mainUserVersion(f.hooks)).toBe(HOOKS_SCHEMA_VERSION);
  expect(readFileSync(f.claude)).toEqual(claude);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
});

it("refuses uninstall dry-run when the record is missing and a recovery journal remains", async () => {
  const f = await installedClosedWal();
  const recovery = recoveryFile(f.home);
  const receipts = readFileSync(recovery);
  expect(JSON.parse(receipts.toString("utf8")).rows.length).toBeGreaterThan(0);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(f.record + suffix, { force: true });
  expect(existsSync(f.record)).toBe(false);
  const kept = [f.claude, f.hooks, recovery];
  const before = kept.map(path => readFileSync(path));
  vi.stubEnv("MEX_HOME", f.user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true, json: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(kept.map(path => readFileSync(path))).toEqual(before);
  expect(readFileSync(recovery)).toEqual(receipts);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(existsSync(`${f.hooks}-wal`)).toBe(false);
  expect(existsSync(`${f.hooks}-shm`)).toBe(false);
});

it("refuses an unreadable closed hooks store and leaves installed hooks unchanged", async () => {
  const f = await installedClosedWal();
  const junk = Buffer.from("not a sqlite database\n");
  writeFileSync(f.hooks, junk);
  const claude = readFileSync(f.claude);
  vi.stubEnv("MEX_HOME", f.user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true, json: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(readFileSync(f.hooks)).toEqual(junk);
  expect(readFileSync(f.claude)).toEqual(claude);
});
