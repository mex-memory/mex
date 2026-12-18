import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as settingsModule from "../settings.js";
import { withContainedArtifactLock } from "../../team/artifacts/filesystem.js";
import { fromNpxCache, installAgents, installationChanges, recoveryFile, uninstallAgents, type InstallOptions } from "../index.js";
import { applyOrphanRecovery } from "../recovery.js";
import { readSnapshot } from "../files.js";
import { hookSettingsBackupPath } from "../settings-write.js";
import { EVENTS, installSettings, parseSettings } from "../settings.js";
import { readObservations, saveObservations } from "../../learn-deeper/observations.js";
import { fixtureAt, observation } from "../../learn-deeper/__tests__/fixtures/observations.js";
import { openRecord } from "../../record/index.js";
import { enqueueModelBatch, claimModelBatch, settleModelBatch } from "../../model-runner/budget-queue.js";
import { acceptCompact, prepareCompact, type CompactSelection } from "../../compaction/control.js";
import { planNative } from "../../knowledge/native-plan.js";
import { writeNative } from "../../knowledge/native-write.js";
import { entry as knowledgeEntry } from "../../knowledge/__tests__/fixtures.js";

const temps: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });
function write(path: string, value: string | Buffer) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); }
function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-install-"))); temps.push(base);
  const user = join(base, "user");
  const home = join(user, ".mex");
  const repo = join(base, "repo");
  mkdirSync(repo);
  const entry = join(base, "package-v1", "cli.js"); write(entry, "// fixture cli\n");
  const fallback = join(base, "hook-fallback.cjs"); write(fallback, "// fixture fallback\n");
  const binary = join(base, "native"); write(binary, "fixture native v1");
  const claude = join(user, ".claude", "settings.json");
  const codex = join(user, ".codex", "hooks.json");
  const options: InstallOptions = { home, userHome: user, cwd: repo, entry, fallbackFile: fallback,
    nativeBinary: binary, selfTest: () => ({ ok: true }), available: agent => agent === "claude-code" || agent === "codex", env: {} };
  const copilot = join(user, ".copilot", "hooks.json");
  return { base, user, home, repo, entry, fallback, binary, claude, codex, copilot, options };
}
/** The record's size on disk, write-ahead log included. */
function recordBytes(home: string): number {
  return ["record.db", "record.db-wal"].reduce((sum, name) => sum + (existsSync(join(home, name)) ? statSync(join(home, name)).size : 0), 0);
}
function git(root: string, ...args: string[]) { return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }

describe("machine-wide hook installation", () => {
  it.each([undefined, "true"])("removes legacy local always-on text during upgrade (setting %s)", async setting => {
    const f = fixture();
    git(f.repo, "init", "-q");
    const writer = openRecord({ home: f.home, projectPath: f.repo });
    const registered = writer.checkout(f.repo)!;
    try {
      const dir = join(writer.location.home, "projects", registered.project_id);
      const rule = knowledgeEntry("mx_deep0001", { source: { type: "docs", ref: "README.md", producer: "learn-deeper" } },
        "Release through the stable lane.");
      if (setting) writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(registered.project_id, "learning.alwaysOn", setting);
      writeNative(planNative(registered.path, ["claude-code"], [{ level: "personal", entry: rule, repoWide: true }]),
        { root: registered.path, projectDirectory: dir, writer });
    } finally { writer.close(); }
    const file = join(f.repo, ".claude", "rules", "mex-local.md");
    expect(readFileSync(file, "utf8")).toContain("Release through the stable lane.");
    await installAgents({ ...f.options, dryRun: true });
    expect(readFileSync(file, "utf8")).toContain("Release through the stable lane.");
    await installAgents(f.options);
    expect(existsSync(file)).toBe(false);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  });

  it("installs just Claude Code and Codex when other agents are on PATH", async () => {
    const f = fixture();
    const bin = join(f.base, "bin");
    for (const name of ["claude", "codex", "copilot", "opencode", "cursor-agent"]) {
      const file = join(bin, process.platform === "win32" ? `${name}.exe` : name);
      write(file, "");
      chmodSync(file, 0o755);
    }
    const result = await installAgents({ ...f.options, available: undefined, env: { PATH: bin } });
    expect(result.agents).toEqual(["claude-code", "codex"]);
    expect(result.notices.filter(line => line.includes("full support"))).toEqual([
      "Cursor found · full support comes in MEX 0.9.0",
      "Copilot CLI found · full support comes in MEX 0.9.0",
      "OpenCode found · full support comes in MEX 0.9.0",
    ]);
    expect(existsSync(f.copilot)).toBe(false);
    expect(existsSync(join(f.user, ".config"))).toBe(false);
  });

  it("retires old hooks even with no supported agent found and keeps unrelated hooks", async () => {
    const f = fixture();
    const plugin = join(f.user, ".config", "opencode", "plugin", "mex.js");
    const other = { type: "command", bash: "./local-check.sh" };
    write(f.copilot, JSON.stringify({ version: 1, hooks: { preToolUse: [other] } }));
    const early = await installAgents({ ...f.options, available: () => true, env: { MEX_EARLY_AGENTS: "1" } });
    expect(early.agents).toEqual(["claude-code", "codex", "copilot", "opencode"]);
    const cleanup = { ...f.options, available: () => false };
    expect((await installAgents({ ...cleanup, dryRun: true })).changes.map(change => change.path)).toEqual([f.copilot, plugin]);
    expect(existsSync(plugin)).toBe(true);
    await installAgents(cleanup);
    expect(existsSync(plugin)).toBe(false);
    expect(JSON.parse(readFileSync(f.copilot, "utf8")).hooks).toEqual({ preToolUse: [other] });
    expect((await installAgents(cleanup)).changes).toEqual([]);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(JSON.parse(readFileSync(f.copilot, "utf8")).hooks).toEqual({ preToolUse: [other] });
  });

  it("previews without creating a home, record, runtime or settings", async () => {
    const f = fixture();
    const result = await installAgents({ ...f.options, dryRun: true });
    expect(result.changes.filter(change => change.kind === "settings")).toHaveLength(2);
    expect(existsSync(f.home)).toBe(false);
    expect(existsSync(f.claude)).toBe(false);
    expect(existsSync(f.codex)).toBe(false);
  });

  it("installs all supported events only in user settings and preserves other hooks", async () => {
    const f = fixture();
    const other = { type: "command", command: "someone-elses-check", timeout: 20 };
    write(f.claude, JSON.stringify({ env: { FIXTURE: "kept" }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [other] }] } }));
    const result = await installAgents(f.options);
    const settings = JSON.parse(readFileSync(f.claude, "utf8"));
    expect(settings.env).toEqual({ FIXTURE: "kept" });
    expect(settings.hooks.PreToolUse[0]).toEqual({ matcher: "Bash", hooks: [other] });
    expect(Object.keys(settings.hooks)).toEqual(expect.arrayContaining([...EVENTS["claude-code"]]));
    const handler = settings.hooks.SessionStart[0].hooks[0];
    expect(handler).toMatchObject({ command: join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook"), args: ["claude-code", "SessionStart"], onFailure: "continue" });
    expect(result.notices.filter(line => line.includes("/hooks"))).toHaveLength(1);
    expect(existsSync(join(f.repo, ".claude"))).toBe(false);
    expect(existsSync(join(f.repo, ".codex"))).toBe(false);
    expect(installationChanges({ home: f.home })).toHaveLength(5);
  });

  it("keeps the default install across detected agents, runtime, and legacy project hooks", async () => {
    const f = fixture();
    git(f.repo, "init", "-q");
    const legacy = join(f.repo, ".claude", "settings.json");
    write(legacy, '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"mex --mex-managed"}]}]}}');
    const preview = await installAgents({ ...f.options, dryRun: true });
    expect(preview.agents).toEqual(["claude-code", "codex"]);
    expect(preview.repair).toBeUndefined();
    expect(preview.changes.map(({ path }) => path)).toEqual(expect.arrayContaining([
      f.claude, f.codex, legacy, join(f.home, "bin", "launcher.json"), join(f.home, "bin", "mex-hook.cjs"),
    ]));
    const installed = await installAgents(f.options);
    expect(installed.changes.map(({ path }) => path)).toEqual(preview.changes.map(({ path }) => path));
    expect(parseSettings(readFileSync(legacy)).hooks).toBeUndefined();
  });

  it("repairs an original installation without breaking its uninstall", async () => {
    const f = fixture();
    const original = '{"env":{"ORIGINAL":"kept"}}';
    write(f.claude, original);
    await installAgents(f.options);
    const installed = readFileSync(f.claude);
    const broken = JSON.parse(installed.toString("utf8"));
    delete broken.hooks.PreToolUse;
    const brokenBytes = JSON.stringify(broken);
    write(f.claude, brokenBytes);
    const target = { agent: "claude-code" as const };
    const reviewed = await installAgents({ ...f.options, dryRun: true, repair: target });
    const history = installationChanges({ home: f.home });
    expect(reviewed.changes.map(({ path }) => path)).toEqual([f.claude]);
    await installAgents({ ...f.options, repair: { ...target, expected: reviewed.repair! } });
    expect(readFileSync(f.claude)).toEqual(installed);
    expect(installationChanges({ home: f.home })).toEqual(history);
    const backup = JSON.parse(readFileSync(hookSettingsBackupPath(f.home, f.claude), "utf8"));
    expect(Buffer.from(backup.data, "base64").toString("utf8")).toBe(brokenBytes);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(readFileSync(f.claude, "utf8")).toBe(original);
  });

  it("restores exact original settings and runtime bytes after an upgrade", async () => {
    const f = fixture();
    const originalClaude = Buffer.from('\uFEFF{\r\n  "env": {"FIXTURE": "keep"}, "hooks": {}\r\n}');
    const originalCodex = Buffer.from('{ "hooks": {}, "description": "keep" }   \n');
    write(f.claude, originalClaude); write(f.codex, originalCodex); chmodSync(f.claude, 0o640);
    const originalMode = lstatSync(f.claude).mode & 0o777;
    const runtime = join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook");
    write(runtime, "older existing runtime");
    write(join(f.home, "bin", "launcher.json"), "original launcher bytes\n");
    await installAgents(f.options);
    const firstCommands = readFileSync(f.codex, "utf8");
    const secondEntry = join(f.base, "package-v2", "cli.js"); write(secondEntry, "// fixture v2\n");
    write(f.binary, "fixture native v2"); write(f.fallback, "// fallback v2\n");
    await installAgents({ ...f.options, entry: secondEntry });
    expect(readFileSync(f.codex, "utf8")).toBe(firstCommands);
    const result = await uninstallAgents({ home: f.home });
    expect(result.conflicts).toEqual([]);
    expect(readFileSync(f.claude)).toEqual(originalClaude);
    expect(readFileSync(f.codex)).toEqual(originalCodex);
    expect(lstatSync(f.claude).mode & 0o777).toBe(originalMode);
    expect(readFileSync(runtime, "utf8")).toBe("older existing runtime");
    expect(readFileSync(join(f.home, "bin", "launcher.json"), "utf8")).toBe("original launcher bytes\n");
    expect(installationChanges({ home: f.home })).toEqual([]);
    expect(existsSync(join(f.home, "record.db"))).toBe(true);
  });

  it("keeps the record flat across install and uninstall cycles instead of copying the hook binary into it", async () => {
    const f = fixture();
    write(f.binary, Buffer.alloc(3 << 20, 7));
    const runtime = join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook");
    const sizes: number[] = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      await installAgents(f.options);
      expect(readFileSync(runtime).equals(readFileSync(f.binary))).toBe(true);
      expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
      expect(existsSync(runtime)).toBe(false);
      sizes.push(recordBytes(f.home));
    }
    expect(sizes[2] - sizes[0]).toBeLessThan(64 << 10);
    expect(sizes[2]).toBeLessThan(1 << 20);
  });

  it("uninstalls a record that still holds full binary copies, then gives that space back", async () => {
    const f = fixture();
    write(f.binary, Buffer.alloc(3 << 20, 1));
    await installAgents(f.options);
    write(f.binary, Buffer.alloc(3 << 20, 2));
    await installAgents(f.options);
    const runtime = join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook");
    // Rewrite the journal the way older versions stored it: base64 of every version, plus a finished cycle.
    const writer = openRecord({ home: f.home });
    try {
      const full = (bytes: Buffer | null) => JSON.stringify({ data: bytes ? bytes.toString("base64") : null, mode: bytes ? 0o700 : 0o600 });
      const rows = writer.db.prepare("SELECT id FROM installs WHERE key='file-v1:runtime' AND path=? ORDER BY id").all(runtime) as Array<{ id: number }>;
      expect(rows).toHaveLength(2);
      const update = writer.db.prepare("UPDATE installs SET old_value=?,new_value=? WHERE id=?");
      update.run(full(null), full(Buffer.alloc(3 << 20, 1)), rows[0].id);
      update.run(full(Buffer.alloc(3 << 20, 1)), full(Buffer.alloc(3 << 20, 2)), rows[1].id);
      writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES('mex',?,'restored:file-v1:runtime',?,?,?)")
        .run(runtime, full(null), full(Buffer.alloc(3 << 20, 3)), new Date(0).toISOString());
    } finally { writer.close(); }
    expect(recordBytes(f.home)).toBeGreaterThan(12 << 20);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(existsSync(runtime)).toBe(false);
    expect(existsSync(f.claude)).toBe(false);
    expect(recordBytes(f.home)).toBeLessThan(1 << 20);
  });

  it("removes learn-deeper observations on uninstall while keeping the local record", async () => {
    const f = fixture();
    await installAgents(f.options);
    const writer = openRecord({ home: f.home, projectPath: f.repo, isNetwork: () => false });
    const project = writer.checkout(f.repo)!.project_id;
    try {
      saveObservations(writer.db, project, [observation(1)], fixtureAt);
      expect(readObservations(writer.db, project, fixtureAt)).toHaveLength(1);
    } finally { writer.close(); }
    expect(await uninstallAgents({ home: f.home })).toMatchObject({ conflicts: [], purged: false });
    const restored = openRecord({ home: f.home, isNetwork: () => false });
    try { expect(readObservations(restored.db, project, fixtureAt)).toEqual([]); }
    finally { restored.close(); }
  });

  it("is idempotent and retains original bytes rather than a serialized equivalent", async () => {
    const f = fixture();
    await installAgents(f.options);
    const rows = installationChanges({ home: f.home });
    const snapshot = readSnapshot(f.claude);
    expect((await installAgents(f.options)).changes).toEqual([]);
    expect(installationChanges({ home: f.home })).toEqual(rows);
    expect(readSnapshot(f.claude)).toEqual(snapshot);
    await uninstallAgents({ home: f.home });
    expect(existsSync(f.claude)).toBe(false);
    expect(existsSync(f.codex)).toBe(false);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  });

  it("keeps later user changes while undoing only the installed hook delta", async () => {
    const f = fixture();
    write(f.claude, '{"env":{"OLD":"kept"}}');
    await installAgents(f.options);
    const settings = JSON.parse(readFileSync(f.claude, "utf8"));
    settings.env.NEW = "user-added";
    settings.hooks.SessionStart.push({ hooks: [{ type: "command", command: "user-added-hook" }] });
    write(f.claude, JSON.stringify(settings));
    const result = await uninstallAgents({ home: f.home });
    expect(result.conflicts).toEqual([]);
    expect(JSON.parse(readFileSync(f.claude, "utf8"))).toEqual({ env: { OLD: "kept", NEW: "user-added" }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: "user-added-hook" }] }] } });
  });

  it("removes hooks and the runtime when a compaction setting in the same file was edited", async () => {
    const f = fixture();
    await installAgents(f.options);
    vi.stubEnv("CLAUDE_CONFIG_DIR", dirname(f.claude));
    const selected: CompactSelection = { agent: "claude-code", model: "claude-opus-4-6", scope: "user",
      choice: "window", checkout: f.repo, value: 240_000 };
    const writer = openRecord({ home: f.home });
    try { await acceptCompact(writer, selected, prepareCompact(selected).offer); }
    finally { writer.close(); }
    const settings = JSON.parse(readFileSync(f.claude, "utf8"));
    settings.modelSettings[selected.model].autoCompactWindow = 260_000;
    write(f.claude, JSON.stringify(settings));

    const result = await uninstallAgents({ home: f.home, purge: true });
    expect(result.conflicts).toEqual([f.claude]);
    expect(result.purged).toBe(false);
    expect(JSON.parse(readFileSync(f.claude, "utf8"))).toEqual({
      modelSettings: { [selected.model]: { autoCompactWindow: 260_000 } },
    });
    expect(existsSync(f.codex)).toBe(false);
    expect(existsSync(join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook"))).toBe(false);
    expect(installationChanges({ home: f.home })).toEqual([]);
    const record = openRecord({ home: f.home });
    try { expect(record.db.prepare("SELECT 1 FROM settings WHERE scope='compaction'").get()).toBeDefined(); }
    finally { record.close(); }
  });

  it("retains runtime and data when a hook was changed and needs manual recovery", async () => {
    const f = fixture();
    await installAgents(f.options);
    const settings = JSON.parse(readFileSync(f.claude, "utf8"));
    settings.hooks.SessionStart[0].hooks[0].args.push("--user-change");
    write(f.claude, JSON.stringify(settings));
    const result = await uninstallAgents({ home: f.home, purge: true });
    expect(result.conflicts).toContain(f.claude);
    expect(result.purged).toBe(false);
    expect(existsSync(join(f.home, "bin", "mex-hook.cjs"))).toBe(true);
    expect(existsSync(join(f.home, "record.db"))).toBe(true);
  });

  it("records the intent before writing and can undo an interrupted install", async () => {
    const f = fixture();
    const original = '{ "env": {"SAFE": "old"} }\r\n'; write(f.claude, original);
    await expect(installAgents({ ...f.options, beforeWrite: change => { if (change.kind === "settings") throw new Error("simulated crash"); } })).rejects.toThrow("simulated crash");
    expect(readFileSync(f.claude, "utf8")).toBe(original);
    expect(installationChanges({ home: f.home }).some(row => row.path === f.claude)).toBe(true);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(readFileSync(f.claude, "utf8")).toBe(original);
    expect(existsSync(join(f.home, "bin", "mex-hook.cjs"))).toBe(false);
  });

  it("refuses to overwrite a user edit made after the settings JSON was prepared", async () => {
    const f = fixture();
    write(f.claude, '{"env":{"ORIGINAL":"kept"}}');
    const original = settingsModule.installSettings;
    const concurrent = '{"env":{"ORIGINAL":"kept","CONCURRENT":"user edit"}}\r\n';
    vi.spyOn(settingsModule, "installSettings").mockImplementation((...args) => {
      const result = original(...args);
      write(f.claude, concurrent);
      return result;
    });
    await expect(installAgents(f.options)).rejects.toThrow("File changed before installation");
    expect(readFileSync(f.claude, "utf8")).toBe(concurrent);
    expect(installationChanges({ home: f.home }).some(row => row.path === f.claude)).toBe(false);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(readFileSync(f.claude, "utf8")).toBe(concurrent);
  });

  it("does not say to reinstall when a new binary only times out", async () => {
    const f = fixture();
    const slow = await installAgents({ ...f.options, selfTest: () => ({ ok: false, error: "timed out", timedOut: true }) });
    expect(slow.runner).toBe("node");
    expect(slow.runnerProblem).toBe("timeout");
    expect(slow.notices.join("\n")).toContain("still starting");
    expect(slow.notices.join("\n")).not.toContain("Reinstall");
  });

  it("uses the Node fallback when a binary is missing or fails self-test, and leaves it once a binary works", async () => {
    for (const missing of [true, false]) {
      const f = fixture();
      const broken = { ...f.options, nativeBinary: missing ? null : f.binary, selfTest: () => ({ ok: false }) };
      const fallback = await installAgents(broken);
      expect(fallback.notices.join("\n")).toContain("your agents get no MEX knowledge yet");
      expect(fallback.notices.join("\n")).toContain("npm install -g --include=optional mex-agent, then mex install");
      const handler = JSON.parse(readFileSync(f.claude, "utf8")).hooks.SessionStart[0].hooks[0];
      expect(handler.command).toBe("node");
      expect(handler.args).toEqual([join(f.home, "bin", "mex-hook.cjs"), "claude-code", "SessionStart"]);
      const first = readFileSync(f.claude);
      await installAgents(broken);
      expect(readFileSync(f.claude)).toEqual(first);
      // The fallback delivers nothing, so a working binary replaces it. A dry run only says it would.
      const preview = await installAgents({ ...f.options, dryRun: true });
      expect(preview.notices.join("\n")).toContain("the hooks would switch to it from the fail-open Node fallback");
      expect(preview.notices.join("\n")).not.toContain("the hooks switched");
      expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.SessionStart[0].hooks[0].command).toBe("node");
      const upgraded = await installAgents(f.options);
      expect(upgraded.notices.join("\n")).toContain("switched to it from the fail-open Node fallback");
      const events = JSON.parse(readFileSync(f.claude, "utf8")).hooks.SessionStart;
      expect(events).toHaveLength(1);
      expect(events[0].hooks[0].command).toBe(join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook"));
      expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    }
  });

  it("preserves other Node-based hooks when using the Node fallback", async () => {
    const f = fixture();
    const otherClaude = { type: "command", command: "node", args: ["/user/own-hook.cjs"] };
    const otherCodex = { type: "command", command: "'node' '/user/own-hook.cjs'" };
    write(f.claude, JSON.stringify({ hooks: { SessionStart: [{ hooks: [otherClaude] }] } }));
    write(f.codex, JSON.stringify({ hooks: { SessionStart: [{ hooks: [otherCodex] }] } }));
    await installAgents({ ...f.options, nativeBinary: null });
    expect(JSON.parse(readFileSync(f.claude, "utf8")).hooks.SessionStart[0].hooks).toEqual([otherClaude]);
    expect(JSON.parse(readFileSync(f.codex, "utf8")).hooks.SessionStart[0].hooks).toEqual([otherCodex]);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  });

  it("keeps a pre-existing native command stable on upgrades", async () => {
    const f = fixture();
    const target = join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook");
    write(target, readFileSync(f.binary)); chmodSync(target, 0o700);
    await installAgents(f.options);
    const first = readFileSync(f.claude);
    await installAgents(f.options);
    expect(readFileSync(f.claude)).toEqual(first);
    expect(JSON.parse(first.toString()).hooks.SessionStart[0].hooks[0].command).toBe(target);
  });

  it("replaces the old native handlers if every native binary fails self-test", async () => {
    const f = fixture();
    await installAgents(f.options);
    await installAgents({ ...f.options, selfTest: () => ({ ok: false }) });
    const settings = JSON.parse(readFileSync(f.claude, "utf8"));
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe("node");
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(existsSync(f.claude)).toBe(false);
  });

  it("honors config overrides and only shows Codex trust when Codex is detected", async () => {
    const f = fixture();
    const override = join(f.base, "claude-profile");
    const result = await installAgents({ ...f.options, env: { CLAUDE_CONFIG_DIR: override }, available: agent => agent === "claude-code" });
    expect(existsSync(join(override, "settings.json"))).toBe(true);
    expect(existsSync(f.claude)).toBe(false);
    expect(result.notices.some(line => line.includes("Codex"))).toBe(false);
  });

  it("finds an agent used only through its desktop app or editor: its settings folder, no command on PATH", async () => {
    const f = fixture();
    const { available: _available, ...options } = f.options;
    const bare = { ...options, env: { PATH: join(f.base, "empty-path") } };
    expect((await installAgents({ ...bare, dryRun: true })).agents).toEqual([]);
    mkdirSync(join(f.user, ".claude"), { recursive: true });
    expect((await installAgents({ ...bare, dryRun: true })).agents).toEqual(["claude-code"]);
    mkdirSync(join(f.user, ".codex"));
    expect((await installAgents({ ...bare, dryRun: true })).agents).toEqual(["claude-code", "codex"]);
  });

  it("does not create storage when neither agent is installed", async () => {
    const f = fixture();
    expect((await installAgents({ ...f.options, available: () => false })).changes).toEqual([]);
    expect(existsSync(f.home)).toBe(false);
  });

  it("refuses invalid, redirected, oversized and tracked user settings before installation", async () => {
    for (const kind of ["invalid", "link", "oversized", "tracked"] as const) {
      const f = fixture();
      write(f.claude, kind === "invalid" ? "{" : kind === "oversized" ? " ".repeat((1 << 20) + 1) : "{}");
      if (kind === "link") { rmSync(f.claude); symlinkSync(f.entry, f.claude); }
      if (kind === "tracked") { git(f.user, "init", "-q"); git(f.user, "add", ".claude/settings.json"); }
      await expect(installAgents(f.options)).rejects.toThrow();
      expect(existsSync(join(f.home, "record.db"))).toBe(false);
      expect(existsSync(f.codex)).toBe(false);
    }
  });

  it("does not overwrite tracked runtime files in a dotfiles repository", async () => {
    const f = fixture();
    const target = join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook");
    write(target, "tracked runtime original");
    git(f.user, "init", "-q"); git(f.user, "add", ".mex/bin");
    await expect(installAgents(f.options)).rejects.toThrow("MEX will not edit a tracked file");
    expect(readFileSync(target, "utf8")).toBe("tracked runtime original");
    expect(existsSync(f.claude)).toBe(false);
    expect(existsSync(f.codex)).toBe(false);
  });

  it("cleans only owned untracked project hooks and previews tracked ones for Git removal", async () => {
    for (const tracked of [true, false]) {
      const f = fixture(); git(f.repo, "init", "-q");
      const path = join(f.repo, ".claude", "settings.json");
      const user = { type: "command", command: "user-hook" };
      const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "/old/dist/hook.js" --mex-managed', }, user] }] } });
      write(path, original);
      if (tracked) git(f.repo, "add", ".claude/settings.json");
      const result = await installAgents(f.options);
      if (tracked) { expect(readFileSync(path, "utf8")).toBe(original); expect(result.legacyTracked).toEqual([path]); }
      else { expect(JSON.parse(readFileSync(path, "utf8")).hooks.Stop[0].hooks).toEqual([user]); }
      expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(original);
    }
  });

  it("keeps notes by default and deletes them only with purge", async () => {
    const f = fixture();
    await installAgents(f.options);
    write(join(f.home, "projects", "fixture", "notes.json"), "private fixture notes");
    await uninstallAgents({ home: f.home });
    expect(existsSync(join(f.home, "projects", "fixture", "notes.json"))).toBe(true);
    expect((await uninstallAgents({ home: f.home, purge: true })).purged).toBe(true);
    expect(existsSync(f.home)).toBe(false);
  });

  it("refuses to purge a tree containing a link or junction", async () => {
    const f = fixture();
    await installAgents(f.options);
    symlinkSync(f.repo, join(f.home, "linked-repo"), process.platform === "win32" ? "junction" : "dir");
    await expect(uninstallAgents({ home: f.home, purge: true })).rejects.toThrow("link or junction");
    expect(existsSync(f.home)).toBe(true);
    expect(existsSync(f.repo)).toBe(true);
  });
  it("keeps the record while model work owns it, then permits purge after it finishes", async () => {
    const f = fixture(); await installAgents(f.options);
    const writer = openRecord({ home: f.home });
    try {
      const batch = enqueueModelBatch(writer, { agent: "claude", model: "opus", projectPath: f.repo });
      expect(claimModelBatch(writer, batch)).toBeUndefined();
      const held = await uninstallAgents({ home: f.home, purge: true });
      expect(held.purged).toBe(false); expect(held.conflicts).toContain("Model work is active; retry --purge after it finishes.");
      expect(existsSync(writer.location.record)).toBe(true);
      settleModelBatch(writer, batch, { input: 1, cache_read: 0, cache_write: 0, output: 1, model: "unknown", estimated: false });
    } finally { writer.close(); }
    expect((await uninstallAgents({ home: f.home, purge: true })).purged).toBe(true);
  });

  it("provides standalone settings recovery after the CLI has been removed", async () => {
    const f = fixture();
    const original = '{ "env": {"SAFE": "old"} }\r\n'; write(f.claude, original);
    await installAgents(f.options);
    rmSync(f.entry);
    expect(existsSync(recoveryFile(f.home))).toBe(true);
    const record = readFileSync(join(f.home, "record.db"));
    expect(await applyOrphanRecovery(f.home)).toBe(true);
    expect(readFileSync(f.claude, "utf8")).toBe(original);
    expect(existsSync(f.codex)).toBe(false);
    expect(readFileSync(join(f.home, "record.db"))).toEqual(record);
    // The CLI can finish/reconcile cleanup later without a Go database write.
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  });

  it("does not recover settings while an installer holds the shared lock", async () => {
    const f = fixture();
    await installAgents(f.options);
    const installed = readFileSync(f.claude);
    rmSync(f.entry);
    await withContainedArtifactLock(f.home, "install", ".install.lock", async () => {
      expect(await applyOrphanRecovery(f.home)).toBe(false);
      expect(readFileSync(f.claude)).toEqual(installed);
    });
    expect(await applyOrphanRecovery(f.home)).toBe(true);
    expect(existsSync(f.claude)).toBe(false);
  });

  it("rechecks that the CLI is absent before applying orphan recovery", async () => {
    const f = fixture();
    await installAgents(f.options);
    const installed = readFileSync(f.claude);
    expect(await applyOrphanRecovery(f.home)).toBe(false);
    expect(readFileSync(f.claude)).toEqual(installed);
  });
});

describe("agent settings format", () => {
  it("quotes Windows commands without expanding dollars, backticks or apostrophes", () => {
    const path = "C:\\Users\\O'Brien $fixture`\\.mex\\bin\\mex-hook.exe";
    const result = parseSettings(installSettings(null, "codex", { path, args: [] }, "win32"));
    const handler = (result.hooks as any).SessionStart[0].hooks[0];
    expect(handler.commandWindows).toBe("& 'C:\\Users\\O''Brien $fixture`\\.mex\\bin\\mex-hook.exe' 'codex' 'SessionStart'");
    expect(Object.keys(result.hooks as object)).toHaveLength(9);
    expect((result.hooks as any).SessionEnd[0].hooks[0].timeout).toBe(3);
  });

  it("installs Claude and Codex timeouts the hook can finish inside", () => {
    // The hook gives up 400 ms before these. A change here has to change the hook too.
    const command = { path: "mex-hook", args: [] as string[] };
    for (const agent of ["claude-code", "codex"] as const) {
      const hooks = parseSettings(installSettings(null, agent, command, "linux")).hooks as Record<string, Array<{ hooks: Array<{ timeout: number }> }>>;
      for (const [event, group] of Object.entries(hooks)) {
        const want = event === "SessionEnd" ? agent === "claude-code" ? 1 : 3 : 10;
        expect(group[0]?.hooks[0]?.timeout, `${agent} ${event}`).toBe(want);
      }
    }
  });

  it("leaves a settings file alone on reinstall, and keeps the person's order when something does change", () => {
    const command = { path: "C:\\home\\.mex\\bin\\mex-hook.exe", args: [] };
    const mine = { hooks: [{ type: "command", command: "my-hook.exe" }] };
    // MEX's hooks in the middle of the file, the person's own hook after MEX's for one event.
    const installed = parseSettings(installSettings(null, "claude-code", command, "win32"));
    (installed.hooks as any).SessionStart.push(mine);
    const file = Buffer.from(JSON.stringify({ permissions: { allow: [] }, hooks: installed.hooks, model: "sonnet", theme: "dark" }, null, 4));
    expect(installSettings(file, "claude-code", command, "win32")).toBe(file);
    // A real change (the hook moved) keeps the top-level and event order and the person's hook.
    const moved = parseSettings(installSettings(file, "claude-code", { path: "D:\\mex\\mex-hook.exe", args: [] }, "win32", [command]));
    expect(Object.keys(moved)).toEqual(["permissions", "hooks", "model", "theme"]);
    expect(Object.keys(moved.hooks as object)).toEqual(Object.keys(installed.hooks as object));
    expect((moved.hooks as any).SessionStart).toContainEqual(mine);
    expect(JSON.stringify(moved)).not.toContain("C:\\\\home");
  });
});

describe("installing from npx", () => {
  it("refuses to point hooks into npm's temporary npx cache, with the one-line fix", async () => {
    expect(fromNpxCache("/home/a/.npm/_npx/1f2e/node_modules/mex-agent/dist/cli.js")).toBe(true);
    expect(fromNpxCache(String.raw`C:\Users\a\AppData\Local\npm-cache\_npx\1f2e\node_modules\mex-agent\dist\cli.js`)).toBe(true);
    expect(fromNpxCache("/usr/lib/node_modules/mex-agent/dist/cli.js")).toBe(false);
    const saved = process.argv[1];
    process.argv[1] = join(tmpdir(), "_npx", "1f2e", "node_modules", "mex-agent", "dist", "cli.js");
    try {
      await expect(installAgents({ dryRun: true })).rejects.toThrow("npm i -g mex-agent`, then");
    } finally { process.argv[1] = saved; }
  });
});

describe("Copilot CLI: registered only after the hook command proves it runs", () => {
  const withCopilot = (f: ReturnType<typeof fixture>, extra: Partial<InstallOptions> = {}): InstallOptions =>
    ({ ...f.options, env: { MEX_EARLY_AGENTS: "1" }, available: () => true, commandTest: () => ({ ok: true }), ...extra });

  it("registers every Copilot event with bash and powershell commands and a short timeout", async () => {
    const f = fixture();
    const result = await installAgents(withCopilot(f));
    expect(result.agents).toContain("copilot");
    const settings = JSON.parse(readFileSync(f.copilot, "utf8"));
    expect(settings.version).toBe(1);
    expect(Object.keys(settings.hooks)).toEqual([...EVENTS.copilot]);
    const handler = settings.hooks.preToolUse[0];
    expect(handler.type).toBe("command");
    expect(handler.bash).toMatch(/'copilot' 'preToolUse'$/);
    expect(handler.powershell).toMatch(/^& .*'copilot' 'preToolUse'$/);
    expect(handler.timeoutSec).toBeLessThanOrEqual(10);
    // A repeated install leaves the file's bytes alone.
    const bytes = readFileSync(f.copilot);
    expect((await installAgents(withCopilot(f))).changes).toEqual([]);
    expect(readFileSync(f.copilot)).toEqual(bytes);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(existsSync(dirname(f.copilot))).toBe(false);
  });

  it("leaves Copilot without MEX hooks when the hook command can't run, so the agent keeps working", async () => {
    const f = fixture();
    const other = { type: "command", bash: "./someone-elses-check.sh", timeoutSec: 30 };
    write(f.copilot, JSON.stringify({ version: 1, hooks: { preToolUse: [other] } }));
    const result = await installAgents(withCopilot(f, { nativeBinary: null, commandTest: () => ({ ok: false, error: "node: not found" }) }));
    expect(result.agents).not.toContain("copilot");
    expect(result.agents).toEqual(["claude-code", "codex", "opencode"]);
    expect(result.notices.some(line => line.includes("Copilot CLI") && line.includes("node: not found") && line.includes("mex doctor"))).toBe(true);
    expect(JSON.parse(readFileSync(f.copilot, "utf8"))).toEqual({ version: 1, hooks: { preToolUse: [other] } });
  });

  it("removes earlier MEX Copilot hooks when a later self-test fails, and keeps other hooks", async () => {
    const f = fixture();
    const other = { type: "command", bash: "./someone-elses-check.sh", timeoutSec: 30 };
    write(f.copilot, JSON.stringify({ version: 1, hooks: { preToolUse: [other] } }));
    await installAgents(withCopilot(f));
    expect(JSON.parse(readFileSync(f.copilot, "utf8")).hooks.preToolUse).toHaveLength(2);
    await installAgents(withCopilot(f, { commandTest: () => ({ ok: false, error: "blocked by policy" }) }));
    const settings = JSON.parse(readFileSync(f.copilot, "utf8"));
    expect(settings.hooks).toEqual({ preToolUse: [other] });
  });

  it("restores the original Copilot file on uninstall", async () => {
    const f = fixture();
    await installAgents(withCopilot(f));
    expect(existsSync(f.copilot)).toBe(true);
    const result = await uninstallAgents({ home: f.home });
    expect(result.conflicts).toEqual([]);
    expect(existsSync(f.copilot)).toBe(false);
  });

  it("proves the Node fallback starts from PATH before trusting it", async () => {
    const { testCommand } = await import("../index.js");
    const f = fixture();
    const script = Buffer.from("process.stdout.write('{}\\n')\n");
    expect(testCommand({ path: process.execPath, args: [join(f.base, "not-yet-written.cjs")] }, process.env, script)).toEqual({ ok: true });
    const broken = testCommand({ path: process.execPath, args: [join(f.base, "x.cjs")] }, process.env, Buffer.from("process.exit(3)\n"));
    expect(broken.ok).toBe(false);
    const missing = testCommand({ path: join(f.base, "no-such-node"), args: [join(f.base, "x.cjs")] }, process.env, script);
    expect(missing.ok).toBe(false);
  });
});

describe("OpenCode: one plugin file, removed on uninstall", () => {
  it("writes the plugin with the hook command and removes it again", async () => {
    const f = fixture();
    const xdg = join(f.user, "xdg");
    const plugin = join(xdg, "opencode", "plugin", "mex.js");
    const options: InstallOptions = { ...f.options, env: { XDG_CONFIG_HOME: xdg, MEX_EARLY_AGENTS: "1" }, available: agent => agent === "opencode" };
    const result = await installAgents(options);
    expect(result.agents).toEqual(["opencode"]);
    const text = readFileSync(plugin, "utf8");
    expect(text).toContain("MEX hook plugin for OpenCode");
    expect(text).toContain(JSON.stringify(join(f.home, "bin", process.platform === "win32" ? "mex-hook.exe" : "mex-hook")));
    expect((await installAgents(options)).changes).toEqual([]);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(existsSync(plugin)).toBe(false);
    expect(existsSync(dirname(plugin))).toBe(false);
  });

  it("keeps an existing empty plugin folder and a new Copilot folder with user files", async () => {
    const f = fixture();
    const xdg = join(f.user, "xdg"), plugins = join(xdg, "opencode", "plugin");
    mkdirSync(plugins, { recursive: true });
    await installAgents({ ...f.options, env: { MEX_EARLY_AGENTS: "1", XDG_CONFIG_HOME: xdg },
      available: agent => agent === "copilot" || agent === "opencode", commandTest: () => ({ ok: true }) });
    const own = join(dirname(f.copilot), "user-data");
    const bytes = Buffer.from([0xff, 0, 0x0d, 0x0a]);
    writeFileSync(own, bytes);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(existsSync(plugins)).toBe(true);
    expect(existsSync(join(plugins, "mex.js"))).toBe(false);
    expect(existsSync(f.copilot)).toBe(false);
    expect(readFileSync(own)).toEqual(bytes);
    unlinkSync(own);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(existsSync(dirname(f.copilot))).toBe(false);
    expect(existsSync(plugins)).toBe(true);
  });

  it("keeps an empty folder that replaced the one MEX created", async () => {
    const f = fixture();
    const xdg = join(f.user, "xdg"), plugins = join(xdg, "opencode", "plugin");
    await installAgents({ ...f.options, env: { MEX_EARLY_AGENTS: "1", XDG_CONFIG_HOME: xdg }, available: agent => agent === "opencode" });
    const moved = join(xdg, "user-moved");
    renameSync(plugins, moved);
    mkdirSync(plugins);
    expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
    expect(existsSync(plugins)).toBe(true);
    expect(existsSync(join(moved, "mex.js"))).toBe(true);
  });
});
