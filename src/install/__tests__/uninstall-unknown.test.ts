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

function fallbackPath(home: string): string {
  return join(home, "bin", "mex-hook.cjs");
}

function purgeRequest(home: string): string | undefined {
  const reader = openRecordReadOnly({ home })!;
  try { return reader.setting("install", "purge-on-exit"); }
  finally { reader.close(); }
}

function fallbackRuntimeRows(home: string): Array<{ old_value: string; new_value: string }> {
  const reader = openRecordReadOnly({ home })!;
  try {
    return reader.all<{ old_value: string; new_value: string }>(
      "SELECT old_value,new_value FROM installs WHERE key='file-v1:runtime' AND path=? ORDER BY id",
      fallbackPath(home),
    );
  } finally { reader.close(); }
}

it("refuses deferred purge finish when a future recovery journal appears after Hub scheduling", async () => {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  expect(readFileSync(f.claude)).toEqual(f.original);
  const marker = readFileSync(join(f.home, PURGE_ON_EXIT));
  writeFutureHooks(f.home, HOOKS_SCHEMA_VERSION);
  const notes = join(f.home, "projects", "fixture", "notes.json");
  write(notes, "private fixture notes after deferred purge\n");
  const recovery = recoveryFile(f.home);
  const future = Buffer.from(`${JSON.stringify({ version: 2, home: f.home, rows: [] })}\n`);
  writeFileSync(recovery, future);
  expect(() => installationChanges({ home: f.home })).toThrow(/Unrecognized installation recovery journal/);
  const kept = [f.claude, recovery, notes, join(f.home, "hooks.db")];
  const before = [f.original, future, readFileSync(notes), readFileSync(join(f.home, "hooks.db"))];
  await expect(purgeIfAsked(location)).rejects.toThrow(/Unrecognized installation recovery journal/);
  expect(purgeRequest(f.home)).toBeUndefined();
  expect(existsSync(join(f.home, PURGE_ON_EXIT))).toBe(false);
  expect(snapshot(kept)).toEqual(before);
  expect(existsSync(f.home)).toBe(true);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(preservedHook(f.home)).toBe("keep-me");
  expect(await purgeIfAsked(location)).toBe(false);
  expect(snapshot(kept)).toEqual(before);
  writeFileSync(join(f.home, PURGE_ON_EXIT), marker, { mode: 0o600 });
  expect(await purgeIfAsked(location)).toBe(false);
  expect(snapshot(kept)).toEqual(before);
  expect(readFileSync(recovery)).toEqual(future);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("refuses deferred purge finish when an unknown active installs key appears after Hub scheduling", async () => {
  const f = await installed();
  const location = recordLocation({ home: f.home, create: false });
  expect(await uninstallAgents({ home: f.home, purge: true, purgeOnExit: true })).toMatchObject({ conflicts: [], purged: true });
  expect(readFileSync(f.claude)).toEqual(f.original);
  const marker = readFileSync(join(f.home, PURGE_ON_EXIT));
  writeFutureHooks(f.home, HOOKS_SCHEMA_VERSION);
  const notes = join(f.home, "projects", "fixture", "notes.json");
  write(notes, "private fixture notes after deferred purge\n");
  const unknown = join(f.home, "future-plugin.js");
  const unknownBytes = Buffer.from("future journal file\n");
  write(unknown, unknownBytes);
  const writer = openRecord({ home: f.home });
  try {
    writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
      .run("mex", unknown, "file-v2:runtime", snap(null, 0o600), snap(unknownBytes, 0o600), new Date().toISOString());
  } finally { writer.close(); }
  expect(() => installationChanges({ home: f.home })).toThrow(/Unrecognized installation journal record/);
  const recovery = recoveryFile(f.home);
  const kept = [f.claude, unknown, recovery, notes, join(f.home, "hooks.db")];
  const before = snapshot(kept);
  await expect(purgeIfAsked(location)).rejects.toThrow(/Unrecognized installation journal record/);
  expect(purgeRequest(f.home)).toBeUndefined();
  expect(existsSync(join(f.home, PURGE_ON_EXIT))).toBe(false);
  expect(snapshot(kept)).toEqual(before);
  expect(existsSync(f.home)).toBe(true);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(preservedHook(f.home)).toBe("keep-me");
  expect(await purgeIfAsked(location)).toBe(false);
  expect(snapshot(kept)).toEqual(before);
  writeFileSync(join(f.home, PURGE_ON_EXIT), marker, { mode: 0o600 });
  expect(await purgeIfAsked(location)).toBe(false);
  expect(snapshot(kept)).toEqual(before);
  expect(readFileSync(unknown)).toEqual(unknownBytes);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("restores a missing fallback runner after delete and reinstall without conflict", async () => {
  const f = fixture();
  const fallback = fallbackPath(f.home);
  expect(existsSync(fallback)).toBe(false);
  await installAgents(f.options);
  const generated = readFileSync(fallback);
  expect(generated.equals(readFileSync(f.options.fallbackFile!))).toBe(true);
  rmSync(fallback);
  expect(existsSync(fallback)).toBe(false);
  await installAgents(f.options);
  expect(readFileSync(fallback)).toEqual(generated);
  const rows = fallbackRuntimeRows(f.home);
  expect(rows).toHaveLength(2);
  expect(rows.every(row => (JSON.parse(row.old_value) as { data: unknown }).data === null)).toBe(true);
  expect(rows.every(row => typeof (JSON.parse(row.new_value) as { sha256?: unknown }).sha256 === "string")).toBe(true);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(existsSync(fallback)).toBe(false);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
});

it("keeps a nonempty fallback edit after delete and reinstall", async () => {
  const f = fixture();
  const fallback = fallbackPath(f.home);
  expect(existsSync(fallback)).toBe(false);
  await installAgents(f.options);
  rmSync(fallback);
  await installAgents(f.options);
  const edited = Buffer.from("author fallback edit\n");
  write(fallback, edited);
  const result = await uninstallAgents({ home: f.home, purge: true });
  expect(result.conflicts).toContain(fallback);
  expect(result.purged).toBe(false);
  expect(readFileSync(fallback)).toEqual(edited);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
});

const FALLBACK_EDIT = Buffer.from("author fallback edit\n");
const REPAIRED_FALLBACK = "// fixture fallback v2\n";

function recorded(value: string): { data?: string | null; sha256?: string } {
  return JSON.parse(value) as { data?: string | null; sha256?: string };
}

async function installedFallback() {
  const f = fixture();
  const fallback = fallbackPath(f.home);
  expect(existsSync(fallback)).toBe(false);
  await installAgents(f.options);
  return { ...f, fallback };
}

type FallbackFixture = Awaited<ReturnType<typeof installedFallback>>;

/** Reinstall over a person's edit, so the journal keeps that edit in full. */
async function recordedFallbackEdit() {
  const f = await installedFallback();
  write(f.fallback, FALLBACK_EDIT);
  await installAgents(f.options);
  const rows = fallbackRuntimeRows(f.home);
  expect(rows).toHaveLength(2);
  expect(recorded(rows[0].old_value).data).toBeNull();
  expect(recorded(rows[1].old_value).data).toBe(FALLBACK_EDIT.toString("base64"));
  const generated = readFileSync(f.fallback);
  expect(generated.equals(FALLBACK_EDIT)).toBe(false);
  return f;
}

async function reinstallDeletedFallback(f: FallbackFixture) {
  rmSync(f.fallback);
  expect(existsSync(f.fallback)).toBe(false);
  write(f.options.fallbackFile!, REPAIRED_FALLBACK);
  await installAgents(f.options);
  expect(readFileSync(f.fallback, "utf8")).toBe(REPAIRED_FALLBACK);
  const rows = fallbackRuntimeRows(f.home);
  expect(recorded(rows[rows.length - 1].old_value).data).toBeNull();
  return rows;
}

/** Journal a fallback upgrade, then stop before its bytes are written. */
async function interruptFallbackUpgrade(f: FallbackFixture) {
  const before = readFileSync(f.fallback);
  const count = fallbackRuntimeRows(f.home).length;
  write(f.options.fallbackFile!, "// fixture fallback v3\n");
  await expect(installAgents({ ...f.options, beforeWrite: change => {
    if (change.path === f.fallback) throw new Error("simulated crash");
  } })).rejects.toThrow("simulated crash");
  const rows = fallbackRuntimeRows(f.home);
  expect(rows).toHaveLength(count + 1);
  expect(readFileSync(f.fallback)).toEqual(before);
  return rows;
}

async function expectFallbackRestored(f: FallbackFixture) {
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(existsSync(f.fallback)).toBe(false);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
}

/** Uninstall reports a conflict and leaves the fallback and its journal rows as they were. */
async function expectFallbackConflict(f: FallbackFixture) {
  const before = readSnapshot(f.fallback);
  const rows = fallbackRuntimeRows(f.home);
  const result = await uninstallAgents({ home: f.home, purge: true });
  expect(result.conflicts).toContain(f.fallback);
  expect(result.purged).toBe(false);
  expect(readSnapshot(f.fallback)).toEqual(before);
  expect(fallbackRuntimeRows(f.home)).toEqual(rows);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(existsSync(join(f.home, "record.db"))).toBe(true);
  expect(existsSync(f.home)).toBe(true);
}

it("restores a missing fallback runner after delete and reinstall when the earlier version is a full snapshot", async () => {
  const f = await installedFallback();
  const generated = readSnapshot(f.fallback);
  const writer = openRecord({ home: f.home });
  try {
    const rows = writer.db.prepare("SELECT id,path FROM installs WHERE key='file-v1:runtime'").all() as Array<{ id: number; path: string }>;
    const update = writer.db.prepare("UPDATE installs SET old_value=?,new_value=? WHERE id=?");
    for (const row of rows) {
      update.run(snap(null, 0o600), JSON.stringify(readSnapshot(row.path)), row.id);
    }
  } finally { writer.close(); }
  const rows = await reinstallDeletedFallback(f);
  expect(rows).toHaveLength(2);
  expect(JSON.parse(rows[0].new_value)).toEqual(generated);
  expect(typeof recorded(rows[1].new_value).sha256).toBe("string");
  await expectFallbackRestored(f);
  expect(existsSync(runtimePath(f.home))).toBe(false);
});

it("restores a reinstalled fallback runner when a later upgrade stopped before writing", async () => {
  const f = await installedFallback();
  await reinstallDeletedFallback(f);
  const rows = await interruptFallbackUpgrade(f);
  expect(rows).toHaveLength(3);
  const repaired = recorded(rows[1].new_value).sha256;
  expect(typeof repaired).toBe("string");
  expect(recorded(rows[0].new_value).sha256).not.toBe(repaired);
  expect(recorded(rows[2].old_value).sha256).toBe(repaired);
  expect(recorded(rows[2].new_value).sha256).not.toBe(repaired);
  expect(readFileSync(f.fallback, "utf8")).toBe(REPAIRED_FALLBACK);
  await expectFallbackRestored(f);
});

it("keeps a fallback edit that an interrupted upgrade recorded after delete and reinstall", async () => {
  const f = await installedFallback();
  await reinstallDeletedFallback(f);
  write(f.fallback, FALLBACK_EDIT);
  const rows = await interruptFallbackUpgrade(f);
  expect(recorded(rows[2].old_value).data).toBe(FALLBACK_EDIT.toString("base64"));
  await expectFallbackConflict(f);
});

it("fails safe on an interrupted upgrade when a nonempty fallback edit was recorded before a repair", async () => {
  const f = await recordedFallbackEdit();
  await reinstallDeletedFallback(f);
  const rows = await interruptFallbackUpgrade(f);
  expect(rows).toHaveLength(4);
  expect(typeof recorded(rows[3].old_value).sha256).toBe("string");
  expect(recorded(rows[3].old_value).sha256).toBe(recorded(rows[2].new_value).sha256);
  await expectFallbackConflict(f);
});

it("fails safe when a nonempty fallback edit is recorded and the generated runner is present", async () => {
  await expectFallbackConflict(await recordedFallbackEdit());
});

it("fails safe when a nonempty fallback edit is recorded before another disappearance", async () => {
  const f = await recordedFallbackEdit();
  rmSync(f.fallback);
  expect(existsSync(f.fallback)).toBe(false);
  await expectFallbackConflict(f);
});

it("fails safe when a nonempty fallback edit is recorded before another disappearance and reinstall", async () => {
  const f = await recordedFallbackEdit();
  rmSync(f.fallback);
  await installAgents(f.options);
  expect(readFileSync(f.fallback).equals(FALLBACK_EDIT)).toBe(false);
  const afterRepair = fallbackRuntimeRows(f.home);
  expect(afterRepair).toHaveLength(3);
  expect(recorded(afterRepair[1].old_value).data).toBe(FALLBACK_EDIT.toString("base64"));
  expect(recorded(afterRepair[2].old_value).data).toBeNull();
  await expectFallbackConflict(f);
});
