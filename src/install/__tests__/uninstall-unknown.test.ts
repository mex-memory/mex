import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { binaryFileName } from "../../hooks/shim/binary.js";
import { HOOKS_SCHEMA_VERSION, RECORD_SCHEMA_VERSION } from "../../record/schema.js";
import { openHooksReadOnly, openRecord, openRecordReadOnly } from "../../record/index.js";
import { recordLocation } from "../../record/location.js";
import { runUninstall } from "../cli.js";
import { assertCompatibleInstallData, installAgents, installationChanges, recoveryFile, uninstallAgents, type InstallOptions } from "../index.js";
import { applyOrphanRecovery } from "../recovery.js";
import { purgeIfAsked, PURGE_ON_EXIT } from "../purge-home.js";
import { readSnapshot } from "../files.js";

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
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-uninstall-unknown-"))); temps.push(base);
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

function snapshot(paths: string[]): Buffer[] {
  return paths.map(path => readFileSync(path));
}

function guidance(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  expect(message).toContain("Current agent hooks were left intact.");
  expect(message).toContain("same or a newer compatible mex version that wrote this data");
  expect(message).toContain("mex uninstall --dry-run");
  expect(message).toContain("mex uninstall");
  expect(message).toContain("before removing the package");
  expect(message).not.toMatch(/--purge|curl |wget |https?:\/\//u);
  return message;
}

async function installed() {
  const f = fixture();
  await installAgents(f.options);
  const installedClaude = readFileSync(f.claude);
  expect(installedClaude.equals(f.original)).toBe(false);
  expect(JSON.parse(installedClaude.toString("utf8")).env).toEqual({ FIXTURE: "preserved" });
  return { ...f, installedClaude };
}

async function refuse(home: string, user: string, kept: string[], bytes: Buffer[]) {
  vi.stubEnv("MEX_HOME", user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(snapshot(kept)).toEqual(bytes);
  await expect(runUninstall({ purge: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(snapshot(kept)).toEqual(bytes);
  await expect(uninstallAgents({ home, purge: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(snapshot(kept)).toEqual(bytes);
  expect(existsSync(home)).toBe(true);
  expect(existsSync(join(home, "record.db"))).toBe(true);
}

it("refuses a future record schema and keeps installed hooks, unrelated settings, and the newer record", async () => {
  const f = await installed();
  const recovery = recoveryFile(f.home);
  const kept = [f.claude, recovery, join(f.home, "bin", "launcher.json")];
  const before = snapshot(kept);
  const db = new DatabaseSync(join(f.home, "record.db"));
  db.exec(`PRAGMA user_version=${RECORD_SCHEMA_VERSION + 1}`);
  db.close();
  const reader = openRecordReadOnly({ home: f.home })!;
  try { expect(reader.version).toBe(RECORD_SCHEMA_VERSION + 1); }
  finally { reader.close(); }
  expect(() => installationChanges({ home: f.home })).toThrow(/schema version/);
  await refuse(f.home, f.user, kept, before);
  const after = openRecordReadOnly({ home: f.home })!;
  try { expect(after.version).toBe(RECORD_SCHEMA_VERSION + 1); }
  finally { after.close(); }
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
});

it("refuses unfamiliar journal records instead of treating them as runtime files", async () => {
  const f = await installed();
  const unknown = join(f.home, "future-plugin.js");
  const unknownBytes = Buffer.from("future journal file\n");
  write(unknown, unknownBytes);
  const writer = openRecord({ home: f.home });
  try {
    writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
      .run("mex", unknown, "file-v1:plugin", JSON.stringify({ data: null, mode: 0 }),
        JSON.stringify({ data: unknownBytes.toString("base64"), mode: 0o600 }), new Date().toISOString());
    writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
      .run("claude-code", f.claude, "file-v2:settings", JSON.stringify({ data: f.original.toString("base64"), mode: 0o600 }),
        JSON.stringify({ data: f.installedClaude.toString("base64"), mode: 0o600 }), new Date().toISOString());
  } finally { writer.close(); }
  const kept = [f.claude, unknown, recoveryFile(f.home)];
  const before = snapshot(kept);
  expect(() => installationChanges({ home: f.home })).toThrow(/Unrecognized installation journal record/);
  await refuse(f.home, f.user, kept, before);
  expect(readFileSync(unknown)).toEqual(unknownBytes);
  expect(JSON.parse(readFileSync(f.claude, "utf8")).env).toEqual({ FIXTURE: "preserved" });
  expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
});

it("refuses an unrecognized recovery journal and leaves hooks and settings bytes unchanged", async () => {
  const f = await installed();
  const recovery = recoveryFile(f.home);
  const future = Buffer.from(`${JSON.stringify({ version: 2, home: f.home, rows: [] })}\n`);
  writeFileSync(recovery, future);
  const kept = [f.claude, recovery];
  await refuse(f.home, f.user, kept, [f.installedClaude, future]);
  expect(readFileSync(recovery)).toEqual(future);
});

it("still restores a current schema installation byte for byte", async () => {
  const f = await installed();
  expect(installationChanges({ home: f.home }).every(row => row.key === "file-v1:settings" || row.key === "file-v1:runtime")).toBe(true);
  vi.stubEnv("MEX_HOME", f.user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await runUninstall({ dryRun: true });
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

function writeFutureHooks(home: string, version = HOOKS_SCHEMA_VERSION + 1): string {
  const path = join(home, "hooks.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE preserved(id TEXT PRIMARY KEY); INSERT INTO preserved VALUES('keep-me');");
  db.exec(`PRAGMA user_version=${version}`);
  db.close();
  return path;
}

function preservedHook(home: string): string | undefined {
  const reader = openHooksReadOnly({ home })!;
  try { return reader.get<{ id: string }>("SELECT id FROM preserved")?.id; }
  finally { reader.close(); }
}

it("refuses a future hooks schema beside a current record and keeps the newer hooks row", async () => {
  const f = await installed();
  writeFutureHooks(f.home);
  const recovery = recoveryFile(f.home);
  const kept = [f.claude, recovery];
  const before = snapshot(kept);
  const reader = openHooksReadOnly({ home: f.home })!;
  try { expect(reader.version).toBe(HOOKS_SCHEMA_VERSION + 1); }
  finally { reader.close(); }
  expect(preservedHook(f.home)).toBe("keep-me");
  expect(() => installationChanges({ home: f.home })).toThrow(/hooks\.db schema version/);
  await refuse(f.home, f.user, kept, before);
  const after = openHooksReadOnly({ home: f.home })!;
  try { expect(after.version).toBe(HOOKS_SCHEMA_VERSION + 1); }
  finally { after.close(); }
  expect(preservedHook(f.home)).toBe("keep-me");
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
});

it("refuses an unreadable hooks.db and leaves installed hooks and settings unchanged", async () => {
  const f = await installed();
  const hooks = join(f.home, "hooks.db");
  const junk = Buffer.from("not a sqlite database\n");
  writeFileSync(hooks, junk);
  const kept = [f.claude, recoveryFile(f.home)];
  await refuse(f.home, f.user, kept, [f.installedClaude, readFileSync(recoveryFile(f.home))]);
  expect(readFileSync(hooks)).toEqual(junk);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it("still restores hooks when hooks.db is the current schema", async () => {
  const f = await installed();
  writeFutureHooks(f.home, HOOKS_SCHEMA_VERSION);
  expect(preservedHook(f.home)).toBe("keep-me");
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(preservedHook(f.home)).toBe("keep-me");
});

it("refuses deferred purge when hooks.db becomes newer after uninstall asked to delete later", async () => {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  expect(existsSync(join(f.home, PURGE_ON_EXIT))).toBe(true);
  writeFutureHooks(f.home);
  await expect(purgeIfAsked(location)).rejects.toThrow(/hooks\.db schema version/);
  expect(preservedHook(f.home)).toBe("keep-me");
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(existsSync(f.home)).toBe(true);
});

it("refuses a version-1 recovery journal that names a future settings row or another home", async () => {
  for (const mutate of [
    (journal: { home: string; rows: Array<Record<string, unknown>> }) => {
      journal.rows = [...journal.rows, { ...journal.rows[0], key: "file-v2:settings" }];
    },
    (journal: { home: string; rows: Array<Record<string, unknown>> }) => {
      journal.home = join(journal.home, "..", "other-mex");
    },
    (journal: { home: string; rows: Array<Record<string, unknown>> }) => {
      journal.rows[0] = { ...journal.rows[0], old_value: "{not-a-snapshot" };
    },
  ]) {
    const f = await installed();
    const recovery = recoveryFile(f.home);
    const journal = JSON.parse(readFileSync(recovery, "utf8")) as { version: number; home: string; rows: Array<Record<string, unknown>> };
    expect(journal.version).toBe(1);
    expect(journal.rows.length).toBeGreaterThan(0);
    expect(journal.rows.every(row => row.key === "file-v1:settings")).toBe(true);
    mutate(journal);
    const future = Buffer.from(`${JSON.stringify(journal)}\n`);
    writeFileSync(recovery, future);
    const kept = [f.claude, recovery];
    await refuse(f.home, f.user, kept, [f.installedClaude, future]);
    expect(readFileSync(recovery)).toEqual(future);
    expect(readFileSync(f.claude)).toEqual(f.installedClaude);
    expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
  }
});

it("does not replay an unknown recovery row after the CLI is gone, and keeps unrelated hooks", async () => {
  const f = await installed();
  const recovery = recoveryFile(f.home);
  const journal = JSON.parse(readFileSync(recovery, "utf8")) as { version: number; home: string; rows: Array<Record<string, unknown>> };
  journal.rows = journal.rows.map(row => ({ ...row, key: "file-v2:settings" }));
  const future = Buffer.from(`${JSON.stringify(journal)}\n`);
  writeFileSync(recovery, future);
  rmSync(f.options.entry!);
  expect(await applyOrphanRecovery(f.home)).toBe(false);
  expect(readFileSync(recovery)).toEqual(future);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
  expect(JSON.parse(readFileSync(f.claude, "utf8")).env).toEqual({ FIXTURE: "preserved" });
  expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
});

it("still recovers a current recovery journal after the CLI is gone", async () => {
  const f = await installed();
  const journal = JSON.parse(readFileSync(recoveryFile(f.home), "utf8")) as { version: number; home: string; rows: Array<{ key: string; agent: string }> };
  expect(journal.version).toBe(1);
  expect(journal.rows.every(row => row.key === "file-v1:settings" && (row.agent === "claude-code" || row.agent === "codex"))).toBe(true);
  rmSync(f.options.entry!);
  expect(await applyOrphanRecovery(f.home)).toBe(true);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
});

function runtimePath(home: string): string {
  return join(home, "bin", binaryFileName(process.platform));
}

function snap(bytes: Buffer | null, mode: number): string {
  return JSON.stringify({ data: bytes === null ? null : bytes.toString("base64"), mode });
}

it("refuses a known runtime key whose agent or snapshot shape is unfamiliar, and keeps the file", async () => {
  const f = await installed();
  const unknown = join(f.home, "future-plugin.js");
  const unknownBytes = Buffer.from("future plugin bytes\n");
  write(unknown, unknownBytes);
  const writer = openRecord({ home: f.home });
  try {
    writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
      .run("future-plugin", unknown, "file-v1:runtime", snap(null, 0o600), snap(unknownBytes, 0o600), new Date().toISOString());
  } finally { writer.close(); }
  const kept = [f.claude, unknown, runtimePath(f.home), recoveryFile(f.home)];
  const before = snapshot(kept);
  expect(() => installationChanges({ home: f.home })).toThrow(/Unrecognized installation journal record/);
  expect(() => assertCompatibleInstallData({ home: f.home })).toThrow(/Unrecognized installation journal record/);
  await refuse(f.home, f.user, kept, before);
  expect(readFileSync(unknown)).toEqual(unknownBytes);
  expect(existsSync(runtimePath(f.home))).toBe(true);
});

it("refuses a snapshot that stores absence plus unknown fields", async () => {
  const f = await installed();
  const writer = openRecord({ home: f.home });
  try {
    writer.db.prepare("UPDATE installs SET old_value=? WHERE key='file-v1:runtime' AND path=?")
      .run(JSON.stringify({ data: null, mode: 0o600, future: true }), runtimePath(f.home));
  } finally { writer.close(); }
  const kept = [f.claude, runtimePath(f.home), recoveryFile(f.home)];
  await refuse(f.home, f.user, kept, snapshot(kept));
  expect(existsSync(runtimePath(f.home))).toBe(true);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it("still restores legacy settings rows and older full runtime snapshots", async () => {
  const f = await installed();
  const legacy = join(f.repo, ".claude", "settings.json");
  const originalLegacy = Buffer.from('{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"mex --mex-managed"}]}]}}\n');
  const cleanedLegacy = Buffer.from("{}\n");
  write(legacy, cleanedLegacy);
  const legacyMode = lstatSync(legacy).mode & 0o777;
  const runtime = runtimePath(f.home);
  const runtimeBytes = readFileSync(runtime);
  const writer = openRecord({ home: f.home });
  try {
    writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
      .run("legacy", legacy, "file-v1:settings", snap(originalLegacy, legacyMode), snap(cleanedLegacy, legacyMode), new Date().toISOString());
    const rows = writer.db.prepare("SELECT id,path FROM installs WHERE key='file-v1:runtime'").all() as Array<{ id: number; path: string }>;
    const update = writer.db.prepare("UPDATE installs SET old_value=?,new_value=? WHERE id=?");
    for (const row of rows) {
      update.run(snap(null, 0o600), JSON.stringify(readSnapshot(row.path)), row.id);
    }
  } finally { writer.close(); }
  expect(installationChanges({ home: f.home }).some(row => row.agent === "legacy")).toBe(true);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(readFileSync(legacy)).toEqual(originalLegacy);
  if (process.platform !== "win32") expect(lstatSync(legacy).mode & 0o777).toBe(legacyMode);
  expect(existsSync(runtime)).toBe(false);
  expect(runtimeBytes.length).toBeGreaterThan(0);
});

it("refuses uninstall when the record was emptied but the recovery journal still names installed hooks", async () => {
  const f = await installed();
  const recovery = recoveryFile(f.home);
  const receipts = readFileSync(recovery);
  expect(JSON.parse(receipts.toString("utf8")).rows.length).toBeGreaterThan(0);
  const writer = openRecord({ home: f.home });
  try { writer.db.exec("DELETE FROM installs"); }
  finally { writer.close(); }
  const kept = [f.claude, runtimePath(f.home), recovery];
  const before = snapshot(kept);
  expect(() => installationChanges({ home: f.home })).toThrow(/recovery journal is not explained/);
  await refuse(f.home, f.user, kept, before);
  expect(readFileSync(recovery)).toEqual(receipts);
  expect(JSON.parse(readFileSync(recovery, "utf8")).rows.length).toBeGreaterThan(0);
  expect(existsSync(runtimePath(f.home))).toBe(true);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it("refuses uninstall when the record is missing and a valid recovery journal remains", async () => {
  const f = await installed();
  const recovery = recoveryFile(f.home);
  const receipts = readFileSync(recovery);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(f.home, "record.db") + suffix, { force: true });
  expect(existsSync(join(f.home, "record.db"))).toBe(false);
  const kept = [f.claude, runtimePath(f.home), recovery];
  const before = snapshot(kept);
  vi.stubEnv("MEX_HOME", f.user);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runUninstall({ dryRun: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(snapshot(kept)).toEqual(before);
  await expect(uninstallAgents({ home: f.home, purge: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(snapshot(kept)).toEqual(before);
  expect(readFileSync(recovery)).toEqual(receipts);
  expect(existsSync(f.home)).toBe(true);
  expect(existsSync(runtimePath(f.home))).toBe(true);
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it("still finishes uninstall when restored rows explain leftover recovery receipts", async () => {
  const f = await installed();
  const recovery = recoveryFile(f.home);
  const receipts = readFileSync(recovery);
  const writer = openRecord({ home: f.home });
  try { writer.db.exec("UPDATE installs SET key='restored:'||key WHERE key IN ('file-v1:settings','file-v1:runtime')"); }
  finally { writer.close(); }
  writeFileSync(f.claude, f.original);
  expect(JSON.parse(receipts.toString("utf8")).rows.length).toBeGreaterThan(0);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(JSON.parse(readFileSync(recovery, "utf8")).rows).toEqual([]);
});

it("still finishes uninstall when a cancelled settings row explains a leftover recovery receipt", async () => {
  const f = await installed();
  const recovery = recoveryFile(f.home);
  const journal = JSON.parse(readFileSync(recovery, "utf8")) as { rows: Array<{ path: string; old_value: string; new_value: string; agent: string; key: string }> };
  const receipt = journal.rows.find(row => row.agent === "claude-code")!;
  const writer = openRecord({ home: f.home });
  try {
    writer.db.prepare("UPDATE installs SET key='cancelled:file-v1:settings' WHERE key='file-v1:settings' AND path=?").run(f.claude);
  } finally { writer.close(); }
  writeFileSync(f.claude, f.original);
  expect(receipt.key).toBe("file-v1:settings");
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("restores original runtime bytes after a continuous upgrade", async () => {
  const f = fixture();
  const runtime = runtimePath(f.home);
  const originalRuntime = Buffer.from("person's earlier runtime\n");
  write(runtime, originalRuntime);
  await installAgents(f.options);
  const secondEntry = join(f.base, "cli-v2.js"); write(secondEntry, "// fixture cli v2\n");
  write(f.options.nativeBinary!, "fixture native v2");
  write(f.options.fallbackFile!, "// fixture fallback v2\n");
  await installAgents({ ...f.options, entry: secondEntry });
  expect(readFileSync(runtime, "utf8")).toBe("fixture native v2");
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(runtime)).toEqual(originalRuntime);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("keeps a user's runtime edit that an upgrade recorded as a discontinuous before snapshot", async () => {
  const f = await installed();
  const runtime = runtimePath(f.home);
  const edited = Buffer.from("author runtime edit\n");
  write(runtime, edited);
  const secondEntry = join(f.base, "cli-v2.js"); write(secondEntry, "// fixture cli v2\n");
  write(f.options.nativeBinary!, "fixture native v2");
  await installAgents({ ...f.options, entry: secondEntry });
  expect(readFileSync(runtime, "utf8")).toBe("fixture native v2");
  write(runtime, edited);
  const result = await uninstallAgents({ home: f.home, purge: true });
  expect(result.conflicts).toContain(runtime);
  expect(result.purged).toBe(false);
  expect(readFileSync(runtime)).toEqual(edited);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
});
