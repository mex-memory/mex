import { clearObservations } from "../learn-deeper/observations.js";
import { checkpointLearningRows, clearReviewRead, clearUnparsedReplies } from "../record/learning-rows.js";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { mexHomeDir } from "../global-config.js";
import { AGENT_SUPPORT_LATER, detectAgents, earlyAgentsEnabled, releaseAgent } from "../model-runner/agents.js";
import { openRecord, readRecordSnapshot, type RecordReader, type RecordWriter } from "../record/index.js";
import { recordLocation, type LocationOptions } from "../record/location.js";
import { waitForRecordWriter } from "../record/writer-wait.js";
import { withContainedArtifactLock } from "../team/artifacts/filesystem.js";
import { binaryFileName, findNativeBinary, selfTestBinary, type SelfTestResult } from "../hooks/shim/binary.js";
import { cliEntryPath, launcherFile } from "../hooks/shim/launcher.js";
import { assertUntracked, clearUntrackedCache, digest, equalSnapshot, installationTracking, installHome, installPath, isDigest, matchesRecorded, MAX_RUNTIME_BYTES, MAX_SETTINGS_BYTES, prepareUntracked, readSnapshot, replaceFile, samePath, snapshotBytes, type Recorded, type Snapshot } from "./files.js";
import { inspectAgentHooks } from "./hook-diagnosis.js";
import { assertCompatibleInstallStores, assertPurgeLocation, invalidateDeferredPurge, purgeKeepingInstallLock, purgeOnExit, removeEmptyPurgeDirectories, withInstallLock } from "./purge-home.js";
import { agentSettings, agentSettingsPath, AGENT_COMMANDS, CODEX_TRUST_NOTICE, FAILURE_BLOCKS, installSettings, withoutSettings, isLegacyHandler, object, ownedHookGroups, parseSettings, removeHandlers, undoSettings, type Agent, type HookCommand } from "./settings.js";
import { editSettingsDocument } from "./settings-document.js";
import { replaceHookSettings } from "./settings-write.js";
import { decodeRecorded, decodeSnapshot, incompatibleInstallData, INCOMPATIBLE_INSTALL_GUIDANCE, readRecoveryJournal, restoreSettings } from "./recovery.js";
import { opencodePlugin, OPENCODE_PLUGIN_MARKER } from "./opencode-plugin.js";
import { journaledExcludeFiles, readExcludeJournal, restoreExcludeBlocks } from "../repo-start/exclude.js";
import { nativeUninstallPaths, restoreNativeFiles } from "../knowledge/native-journal.js";
import { previewLegacyNativeFiles, restoreLegacyNativeFiles, restoreMovedNativeFiles } from "../knowledge/native-write.js";
import { journaledMarkers, restoreFolderMarkers } from "../repo-start/folder.js";
import { compactSettingFiles, undoManagedCompaction } from "../compaction/control.js";
import { stopBackground, type BackgroundProcess } from "../record/background-stop.js";
import { backgroundSettings } from "../record/background.js";
import { previewDirectories, recordCreatedParent, restoreCreatedParents } from "./directories.js";

const PREFIX = "file-v1:";
const SETTINGS_KEY = `${PREFIX}settings`;
const RUNTIME_KEY = `${PREFIX}runtime`;
const MAX_CHANGES = 512;
const MAX_RECOVERY_BYTES = 8 << 20;
const MAX_JOURNAL_KEYS = 256;
const MAX_JOURNAL_ROWS = 100_000;
const SETTINGS_AGENTS = new Set(["claude-code", "codex", "copilot", "legacy"]);
const RUNTIME_AGENTS = new Set(["mex", "opencode"]);
const EXCLUDE_NAME = /^[a-z][a-z0-9-]{0,31}$/u;
const SETTINGS_RECEIPT_KEYS = new Set([SETTINGS_KEY, `restored:${SETTINGS_KEY}`, `cancelled:${SETTINGS_KEY}`]);
export interface InstallRow { id: number; agent: string; path: string; key: string; old_value: string; new_value: string; ts: string; }
export interface InstallChange { path: string; agent: string; kind: "settings" | "runtime"; before: Snapshot; after: Snapshot; }
export interface InstallOptions {
  home?: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
  entry?: string;
  node?: string;
  nativeBinary?: string | null;
  fallbackFile?: string;
  dryRun?: boolean;
  /** Repair one existing agent integration, keeping the installed runtime and other configs untouched. */
  repair?: { agent: Agent | PluginAgent; expected?: RepairRevision; cache?: string; isNetwork?: LocationOptions["isNetwork"] };
  selfTest?: (path: string) => SelfTestResult;
  available?: (agent: Agent | PluginAgent) => boolean;
  /** Runs the exact registered command once, for agents where a failing hook blocks the agent. */
  commandTest?: (command: HookCommand) => SelfTestResult;
  /** Failure injection for crash/recovery tests, after the durable intent. */
  beforeWrite?: (change: InstallChange) => void;
}
/** Agents MEX reaches through a plugin file instead of hook settings. */
export type PluginAgent = "opencode";
export interface InstallResult {
  agents: (Agent | PluginAgent)[]; changes: InstallChange[]; notices: string[]; legacyTracked: string[];
  /** The hook command now in agent settings: the native hook, or the Node fallback that only fails open and delivers nothing. */
  runner?: "native" | "node";
  /** Why the native hook was not used. A timeout is a slow first start, not a broken install. */
  runnerProblem?: "timeout" | "failed";
  repair?: RepairRevision;
}

function bareJournalKey(key: string): string {
  return key.replace(/^(?:restored|cancelled):/u, "");
}

function knownJournalKey(key: string): boolean {
  const bare = bareJournalKey(key);
  return bare === SETTINGS_KEY || bare === RUNTIME_KEY
    || bare === "native-v1:file" || bare === "native-v1:exclude"
    || bare.startsWith("exclude-v1:")
    || bare === "marker-v1:folder"
    || bare === "directory-v1:created" || bare === "directory-v1:existed" || bare === "directory-v1:unidentified";
}

interface JournalShape { agent: unknown; path: unknown; key: unknown; old_value: unknown; new_value: unknown; }

function journalShapeFromRow(row: unknown): JournalShape {
  if (!object(row)) throw incompatibleInstallData("Unrecognized installation journal record.");
  return { agent: row.agent, path: row.path, key: row.key, old_value: row.old_value, new_value: row.new_value };
}

function journalRows(reader: RecordReader): JournalShape[] {
  return reader.all<unknown>("SELECT agent,path,key,old_value,new_value FROM installs LIMIT ?", MAX_JOURNAL_ROWS + 1).map(journalShapeFromRow);
}

function writerJournalRows(writer: RecordWriter): JournalShape[] {
  const rows: unknown = writer.db.prepare("SELECT agent,path,key,old_value,new_value FROM installs LIMIT ?").all(MAX_JOURNAL_ROWS + 1);
  if (!Array.isArray(rows)) throw incompatibleInstallData("Unrecognized installation journal record.");
  return rows.map(journalShapeFromRow);
}

function newerSchema(error: unknown): boolean {
  return error instanceof Error && /schema version \d+ is newer than supported version \d+/u.test(error.message);
}

function openInstallRecord(options: Parameters<typeof openRecord>[0]): RecordWriter {
  try { return openRecord(options); }
  catch (error) {
    if (newerSchema(error)) throw incompatibleInstallData((error as Error).message);
    throw error;
  }
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function decodeMarkerBefore(value: string): void {
  const result: unknown = JSON.parse(value);
  if (!object(result) || !exactKeys(result, ["createdDirectory"]) || typeof result.createdDirectory !== "boolean") {
    throw new Error("Invalid installation snapshot.");
  }
}

function assertJournalRow(row: JournalShape): void {
  if (typeof row.agent !== "string" || typeof row.path !== "string" || typeof row.key !== "string"
    || typeof row.old_value !== "string" || typeof row.new_value !== "string" || !isAbsolute(row.path)
    || !knownJournalKey(row.key)) {
    throw incompatibleInstallData("Unrecognized installation journal record.");
  }
  const bare = bareJournalKey(row.key);
  if (row.key !== bare && row.key !== `restored:${bare}` && row.key !== `cancelled:${bare}`) {
    throw incompatibleInstallData("Unrecognized installation journal record.");
  }
  try {
    if (bare === SETTINGS_KEY) {
      if (!SETTINGS_AGENTS.has(row.agent)) throw new Error("agent");
      decodeSnapshot(row.old_value);
      decodeSnapshot(row.new_value);
    } else if (bare === RUNTIME_KEY) {
      if (!RUNTIME_AGENTS.has(row.agent)) throw new Error("agent");
      decodeRecorded(row.old_value);
      decodeRecorded(row.new_value);
    } else if (bare === "native-v1:file" || bare === "native-v1:exclude") {
      if (row.agent !== "mex") throw new Error("agent");
      decodeSnapshot(row.old_value);
      decodeSnapshot(row.new_value);
    } else if (bare.startsWith("exclude-v1:")) {
      if (row.agent !== "mex" || !EXCLUDE_NAME.test(bare.slice("exclude-v1:".length))) throw new Error("agent");
      readExcludeJournal(bare.slice("exclude-v1:".length), row.old_value, row.new_value);
    } else if (bare === "marker-v1:folder") {
      if (row.agent !== "mex" || !row.new_value) throw new Error("agent");
      decodeMarkerBefore(row.old_value);
    } else if (bare === "directory-v1:created" || bare === "directory-v1:existed" || bare === "directory-v1:unidentified") {
      if (row.agent !== "mex" || row.old_value !== "null" || !row.new_value) throw new Error("agent");
    } else {
      throw new Error("kind");
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes(INCOMPATIBLE_INSTALL_GUIDANCE)) throw error;
    throw incompatibleInstallData("Unrecognized installation journal record.");
  }
}

function assertJournalRows(rows: JournalShape[]): void {
  if (rows.length > MAX_JOURNAL_ROWS) throw incompatibleInstallData("Installation journal records exceed their bound.");
  const keys = new Set(rows.map(row => row.key));
  if (keys.size > MAX_JOURNAL_KEYS) throw incompatibleInstallData("Installation journal keys exceed their bound.");
  for (const row of rows) assertJournalRow(row);
}

function assertRecoveryExplained(home: string, rows: JournalShape[] | undefined): void {
  const journal = readRecoveryJournal(home);
  if (!journal?.length) return;
  if (!rows) throw incompatibleInstallData("Installation recovery journal is not explained by the install record.");
  const explained = rows.filter(row => typeof row.key === "string" && typeof row.agent === "string" && row.agent !== "legacy"
    && SETTINGS_RECEIPT_KEYS.has(row.key) && typeof row.path === "string"
    && typeof row.old_value === "string" && typeof row.new_value === "string");
  for (const receipt of journal) {
    if (!explained.some(row => samePath(String(row.path), receipt.path) && row.old_value === receipt.old_value && row.new_value === receipt.new_value)) {
      throw incompatibleInstallData("Installation recovery journal is not explained by the install record.");
    }
  }
}

function assertRecoveryJournal(home: string): void {
  try { readRecoveryJournal(home); }
  catch (error) {
    if (error instanceof Error && error.message.includes(INCOMPATIBLE_INSTALL_GUIDANCE)) throw error;
    throw incompatibleInstallData("Unrecognized installation recovery journal.");
  }
}

function assertReaderInstallData(reader: RecordReader, home: string): void {
  if (reader.diagnostic) throw incompatibleInstallData(reader.diagnostic);
  let rows: JournalShape[];
  try { rows = journalRows(reader); assertJournalRows(rows); }
  catch (error) {
    if (error instanceof Error && error.message.includes(INCOMPATIBLE_INSTALL_GUIDANCE)) throw error;
    throw incompatibleInstallData("Unrecognized installation journal record.");
  }
  assertRecoveryJournal(home);
  assertRecoveryExplained(home, rows);
}

/** Refuse newer schemas, unknown journal file types, and unknown recovery journals before any mutation. */
export function assertCompatibleInstallData(options: LocationOptions = {}): void {
  const location = recordLocation({ ...options, create: false });
  assertCompatibleInstallStores({ ...options, home: location.home, create: false });
  readRecordSnapshot({ ...options, home: location.home, create: false }, "record", reader => {
    if (reader) assertReaderInstallData(reader, location.home);
    else {
      assertRecoveryJournal(location.home);
      assertRecoveryExplained(location.home, undefined);
    }
  });
}

function assertWriterInstallData(writer: RecordWriter): void {
  assertCompatibleInstallStores({ home: writer.location.home, create: false });
  let rows: JournalShape[];
  try { rows = writerJournalRows(writer); assertJournalRows(rows); }
  catch (error) {
    if (error instanceof Error && error.message.includes(INCOMPATIBLE_INSTALL_GUIDANCE)) throw error;
    throw incompatibleInstallData("Unrecognized installation journal record.");
  }
  assertRecoveryJournal(writer.location.home);
  assertRecoveryExplained(writer.location.home, rows);
}

export function activeRows(writer: RecordWriter): InstallRow[] {
  assertWriterInstallData(writer);
  const rows = writer.db.prepare("SELECT * FROM installs WHERE key IN (?,?) ORDER BY id DESC LIMIT ?").all(SETTINGS_KEY, RUNTIME_KEY, MAX_CHANGES + 1) as unknown as InstallRow[];
  if (rows.length > MAX_CHANGES) throw new Error("Too many installation changes; review the install record before continuing.");
  return rows;
}

export function recoveryFile(home: string): string { return join(home, "install-recovery.json"); }

function writeRecovery(writer: RecordWriter, trackingChecked = false): void {
  // The shim's surviving Node fallback can undo settings if npm has removed
  // the CLI. It never opens or writes either database.
  assertRecoveryExplained(writer.location.home, writerJournalRows(writer));
  const rows = trackingChecked
    ? writer.db.prepare("SELECT * FROM installs WHERE key=? AND agent!='legacy' ORDER BY id DESC").all(PREFIX + "settings") as unknown as InstallRow[]
    : activeRows(writer).filter(row => row.key === SETTINGS_KEY && row.agent !== "legacy");
  const data = Buffer.from(`${JSON.stringify({ version: 1, home: writer.location.home, rows })}\n`);
  if (data.length > MAX_RECOVERY_BYTES) throw new Error("Installation recovery data exceeds its bound.");
  const path = recoveryFile(writer.location.home);
  if (!trackingChecked) assertUntracked(path);
  const before = readSnapshot(path, trackingChecked ? MAX_RECOVERY_BYTES : MAX_RUNTIME_BYTES);
  replaceFile(path, before, { data: data.toString("base64"), mode: 0o600 });
}

function recordChange(writer: RecordWriter, change: InstallChange, options: InstallOptions, trackingChecked = false): void {
  if (equalSnapshot(change.before, change.after)) return;
  const count = trackingChecked ? Number(writer.db.prepare("SELECT count(*) n FROM installs WHERE key LIKE 'file-v1:%'").get()?.n)
    : activeRows(writer).length;
  if (count >= MAX_CHANGES) throw new Error("Installation history is full; uninstall before reinstalling.");
  const runtime = change.kind === "runtime";
  // Settings belong to the person and keep their bytes. A runtime file MEX
  // created, or one MEX wrote earlier, is recorded by hash only.
  const before = runtime && change.before.data !== null && writtenByMex(writer, change.path, change.before) ? digest(change.before) : change.before;
  const intent = writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
    .run(change.agent, change.path, `${PREFIX}${change.kind}`, JSON.stringify(before), JSON.stringify(runtime ? digest(change.after) : change.after), new Date().toISOString());
  // Commit the record and its recovery mirror before touching settings.
  writeRecovery(writer, trackingChecked);
  options.beforeWrite?.(change);
  try {
    if (change.after.data !== null) recordCreatedParent(writer, change.path);
    if (runtime) replaceFile(change.path, change.before, change.after);
    else replaceHookSettings(writer.location.home, change.path, change.before, change.after);
  } catch (error) {
    // A checked replacement that failed did not apply this delta. Retain its
    // audit bytes, but don't let a later undo treat a concurrent user edit as
    // an installation we actually published.
    writer.db.prepare("UPDATE installs SET key=? WHERE id=?").run(`cancelled:${PREFIX}${change.kind}`, intent.lastInsertRowid);
    try { writeRecovery(writer, trackingChecked); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

/** Whether the file's current bytes are what MEX's last active install of this path wrote. */
function writtenByMex(writer: RecordWriter, path: string, current: Snapshot): boolean {
  const row = writer.db.prepare("SELECT new_value FROM installs WHERE key=? AND path=? ORDER BY id DESC LIMIT 1")
    .get(`${PREFIX}runtime`, path) as { new_value?: string } | undefined;
  try { return typeof row?.new_value === "string" && matchesRecorded(current, decodeRecorded(row.new_value)); }
  catch { return false; }
}

/** Runtime rows larger than this still carry file bytes from before journaling by hash. */
const COMPACT_ROW_BYTES = 64 << 10;
/** Rebuild the record file only when compaction freed at least this much. */
const VACUUM_FREED_BYTES = 8 << 20;

/**
 * Records written before runtime files were journaled by hash keep a full copy
 * of every installed hook binary. Replace those copies with hashes wherever
 * uninstall can still do its job: always for finished rows, and for an active
 * row's earlier contents only when an older active row shows MEX wrote them.
 * Returns the number of rows rewritten.
 */
export function compactInstallJournal(writer: RecordWriter): number {
  const rows = writer.db.prepare(`SELECT id,path,key,old_value,new_value FROM installs
    WHERE key IN (?,?,?) ORDER BY id`).all(`${PREFIX}runtime`, `restored:${PREFIX}runtime`, `cancelled:${PREFIX}runtime`) as unknown as InstallRow[];
  const update = writer.db.prepare("UPDATE installs SET old_value=?,new_value=? WHERE id=?");
  const lastWritten = new Map<string, Recorded>();
  let changed = 0;
  writer.db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      let before: Recorded, after: Recorded;
      try { before = decodeRecorded(row.old_value); after = decodeRecorded(row.new_value); }
      catch { continue; }
      const active = row.key === `${PREFIX}runtime`;
      const big = row.old_value.length + row.new_value.length > COMPACT_ROW_BYTES;
      if (big) {
        const previous = lastWritten.get(foldPath(row.path));
        const mexBefore = !active || (!isDigest(before) && previous !== undefined && matchesRecorded(before, previous));
        const oldValue = JSON.stringify(mexBefore && !isDigest(before) ? digest(before) : before);
        const newValue = JSON.stringify(isDigest(after) ? after : digest(after));
        if (oldValue !== row.old_value || newValue !== row.new_value) { update.run(oldValue, newValue, row.id); changed++; }
      }
      if (active) lastWritten.set(foldPath(row.path), after);
    }
    writer.db.exec("COMMIT");
  } catch (error) { try { writer.db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
  if (changed) reclaimSpace(writer);
  return changed;
}

/** Give freed pages back to the disk. Never waits on another process: a busy record keeps its size until next time. */
function reclaimSpace(writer: RecordWriter): void {
  try {
    const free = writer.db.prepare("SELECT (SELECT freelist_count FROM pragma_freelist_count) * (SELECT page_size FROM pragma_page_size) AS bytes").get() as { bytes: number };
    if (Number(free.bytes) < VACUUM_FREED_BYTES) return;
    const timeout = (writer.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
    writer.db.exec("PRAGMA busy_timeout=0");
    try { writer.db.exec("VACUUM"); writer.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); }
    finally { writer.db.exec(`PRAGMA busy_timeout=${Number(timeout) || 0}`); }
  } catch { /* Freed pages are still reused by later writes. */ }
}

function foldPath(path: string): string { return process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path); }

/** OpenCode loads every file in its global plugin folder. */
export function opencodePluginPath(user: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg && !isAbsolute(xdg)) throw new Error("XDG_CONFIG_HOME must name an absolute directory.");
  return join(xdg || join(user, ".config"), "opencode", "plugin", "mex.js");
}

/**
 * Whether the agent's command is on PATH. Read from the PATH directories
 * directly: a `where.exe` child under a 1.5 s timeout missed Claude Code on
 * a busy Windows machine, so its hooks were silently not installed.
 */
export function executablesOnPath(name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, limit: number): string[] {
  const found: string[] = [];
  const key = Object.keys(env).find(k => k.toUpperCase() === "PATH");
  const dirs = (key ? env[key] ?? "" : "").split(platform === "win32" ? ";" : ":").map(d => d.trim().replace(/^"(.*)"$/u, "$1")).filter(Boolean);
  const extKey = Object.keys(env).find(k => k.toUpperCase() === "PATHEXT");
  const exts = platform === "win32" ? ["", ...((extKey ? env[extKey] : undefined) ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        const path = join(dir, name + ext);
        const stat = statSync(path);
        if (stat.isFile() && (platform === "win32" || (stat.mode & 0o111) !== 0)) {
          found.push(path);
          if (found.length >= limit) return found;
        }
      } catch { /* not in this folder */ }
    }
  }
  return found;
}

/** Agents with desktop apps and editor extensions that run the same hooks without a command on PATH. */
const APP_AGENTS: ReadonlySet<Agent> = new Set(["claude-code", "codex"]);

/** Whether the agent's user settings folder (~/.claude, ~/.codex or its override) exists. */
function configured(settingsFile: string): boolean {
  try { return statSync(dirname(settingsFile)).isDirectory(); } catch { return false; }
}

export function agentConfigPath(agent: Agent | PluginAgent, user: string, env: NodeJS.ProcessEnv): string {
  return agent === "opencode" ? opencodePluginPath(user, env) : agentSettingsPath(agent, user, env);
}

export function agentDetected(agent: Agent | PluginAgent, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, settingsFile?: string): boolean {
  const name = agent === "opencode" ? "opencode" : AGENT_COMMANDS[agent];
  return executablesOnPath(name, platform, env, 1).length > 0
    || (agent !== "opencode" && APP_AGENTS.has(agent) && settingsFile !== undefined && configured(settingsFile));
}

/** npx runs a package from npm's temporary cache; hooks pointing there break when npm clears it. */
export function fromNpxCache(entry: string | undefined): boolean {
  return !!entry && /[\\/]_npx[\\/]/u.test(entry);
}

export const AGENT_NAMES: Record<Agent | PluginAgent, string> = { "claude-code": "Claude Code", codex: "Codex", copilot: "Copilot CLI", opencode: "OpenCode" };

/**
 * Runs the registered command the way the agent will, from PATH, with an empty
 * payload, and requires the empty reply. A Node fallback that isn't written yet
 * is tested from a temporary copy of its bytes.
 */
export function testCommand(command: HookCommand, env: NodeJS.ProcessEnv, fallbackBytes?: Buffer): SelfTestResult {
  let args = command.args;
  let temporary: string | undefined;
  try {
    if (fallbackBytes && args[0] && !existsSync(args[0])) {
      temporary = mkdtempSync(join(tmpdir(), "mex-hook-test-"));
      const copy = join(temporary, "mex-hook.cjs");
      writeFileSync(copy, fallbackBytes);
      args = [copy, ...args.slice(1)];
    }
    const run = spawnSync(command.path, [...args, "copilot", "preToolUse"], {
      input: "{}", encoding: "utf8", timeout: 5000, windowsHide: true, shell: false,
      env: { ...env, MEX_OFF: "1" },
    });
    if (run.error) return { ok: false, error: run.error.message };
    if (run.status !== 0) return { ok: false, error: `exit code ${run.status ?? run.signal}` };
    try { return JSON.stringify(JSON.parse(run.stdout)) === "{}" ? { ok: true } : { ok: false, error: "reply was not {}" }; }
    catch { return { ok: false, error: "reply is not JSON" }; }
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

/** Global installation only. Project registration and the first screen belong to setup. */
export async function installAgents(options: InstallOptions = {}): Promise<InstallResult> {
  if (options.repair) return repairAgent(options, options.repair);
  if (!options.entry && fromNpxCache(cliEntryPath())) {
    throw new Error("MEX is running through npx, from npm's temporary cache; hooks installed from there stop working when npm clears it. Install MEX once with `npm i -g mex-agent`, then run `mex install`.");
  }
  const env = options.env ?? process.env;
  const user = options.userHome ?? homedir();
  const location = recordLocation({ home: options.home ?? mexHomeDir(), create: false });
  assertCompatibleInstallData({ home: location.home });
  const platform = options.platform ?? process.platform;
  const copilotOverride = env.COPILOT_HOME?.trim();
  const paths = agentSettings(user, !earlyAgentsEnabled(env) && copilotOverride && !isAbsolute(copilotOverride)
    ? { ...env, COPILOT_HOME: undefined } : env);
  const detected = options.available ? [] : detectAgents({ env, platform, userHome: user, includeSessions: false });
  const available = (id: Agent | PluginAgent) => releaseAgent(id, env) && (options.available?.(id)
    ?? detected.some(agent => agent.id === id && agent.installed && agent.hooks === "supported"));
  const agents = (Object.keys(paths) as Agent[]).filter(available);
  const opencode = available("opencode");
  const pluginPath = opencode ? installPath(opencodePluginPath(user, env)) : null;
  const result: InstallResult = { agents: [...agents, ...(opencode ? ["opencode" as const] : [])], changes: [], notices: [], legacyTracked: [] };
  result.notices.push(...detected.filter(agent => agent.installed && !releaseAgent(agent.id, env))
    .map(agent => `${agent.name} ${AGENT_SUPPORT_LATER}`));
  const cleanup = !earlyAgentsEnabled(env);
  let oldPlugin: string | undefined;
  if (cleanup) {
    try { oldPlugin = opencodePluginPath(user, env); }
    catch { result.notices.push("Review the OpenCode configuration path to remove old MEX hooks."); }
  }
  if (!result.agents.length && (!cleanup || !existsSync(location.record)
    && !existsSync(paths.copilot) && !(oldPlugin && existsSync(oldPlugin)))) return result;
  // Validate every destination before changing any of them.
  for (const agent of agents) {
    const path = installPath(paths[agent]);
    assertUntracked(path);
    parseSettings(snapshotBytes(readSnapshot(path, MAX_SETTINGS_BYTES)));
    paths[agent] = path;
  }
  const planAndApply = (writer?: RecordWriter): InstallResult => {
      const mexHome = dirname(installPath(join(writer?.location.home ?? location.home, "placeholder")));
      if (cleanup) retireEarlyHooks(paths.copilot, oldPlugin, mexHome, platform, result, writer);
      if (!result.agents.length) return result;
      const bin = join(mexHome, "bin");
      const fallback = join(bin, "mex-hook.cjs");
      const source = options.fallbackFile ?? fileURLToPath(new URL("./hook-fallback.cjs", import.meta.url));
      const fallbackBytes = readFileSync(source);
      // A global npm install runs MEX through a `bin/mex` symlink: use the real file.
      const entry = resolve(options.entry ?? cliEntryPath() ?? "");
      if (!entry.endsWith(".js") || !existsSync(entry)) throw new Error("Build MEX before installing hooks; a valid CLI entry is required.");
      const node = options.node ?? process.execPath;
      const binary = options.nativeBinary === undefined ? findNativeBinary() : options.nativeBinary;
      const target = join(bin, binaryFileName(platform));
      const test = options.selfTest ?? selfTestBinary;
      const first = binary ? test(binary) : undefined;
      const second = !first?.ok && existsSync(target) ? test(target) : undefined;
      const native = first?.ok && binary ? binary : second?.ok ? target : null;
      const timedOut = first?.timedOut === true || second?.timedOut === true;
      // Native npm packages are optional: a missing or blocked binary must not prevent install.
      // The Node fallback only fails open; it delivers nothing. So the native command
      // replaces it as soon as a binary passes its self-test, instead of staying stuck on it.
      const previousMode = writer?.setting("global", "install.runner") ?? installationRunner(location);
      const nativeCommand: HookCommand = { path: target, args: [] };
      const nodeCommand: HookCommand = { path: "node", args: [fallback] };
      const command: HookCommand = native ? nativeCommand : nodeCommand;
      result.runner = native ? "native" : "node";
      if (native && previousMode === "node") result.notices.push(options.dryRun
        ? "MEX's native hook is now available; the hooks would switch to it from the fail-open Node fallback."
        : "MEX's native hook is now available; the hooks switched to it from the fail-open Node fallback.");
      if (writer) writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('global','install.runner',?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(command === nodeCommand ? "node" : "native");
      if (!native) {
        result.runnerProblem = timedOut ? "timeout" : "failed";
        result.notices.push(timedOut
          ? "MEX's hook is still starting. Run mex again in a moment."
          : "MEX's native hook is missing, so your agents get no MEX knowledge yet. Run npm install -g --include=optional mex-agent, then mex install.");
      }
      const put = (path: string, bytes: Buffer, agent = "mex", kind: InstallChange["kind"] = "runtime", mode?: number, expected?: Snapshot) => {
        path = resolve(path);
        if (bytes.length > (kind === "settings" ? MAX_SETTINGS_BYTES : MAX_RUNTIME_BYTES)) throw new Error(`Installed file would exceed its bound: ${path}`);
        assertUntracked(path);
        const before = expected ?? readSnapshot(path);
        const change: InstallChange = { path, agent, kind, before, after: { data: bytes.toString("base64"), mode: mode ?? (before.data === null ? 0o600 : before.mode) } };
        if (!equalSnapshot(before, change.after)) { if (writer) recordChange(writer, change, options); result.changes.push(change); }
      };
      // Runtime first, hooks last; uninstall reverses the order by kind.
      if (native && command.path === target) put(target, readFileSync(native), "mex", "runtime", 0o700);
      put(fallback, fallbackBytes);
      put(launcherFile(mexHome), Buffer.from(`${JSON.stringify({ version: 1, node, entry })}\n`));
      let commandWorks: SelfTestResult | undefined;
      for (const agent of [...agents]) {
        const before = readSnapshot(paths[agent], MAX_SETTINGS_BYTES);
        if (FAILURE_BLOCKS.has(agent)) {
          // In Copilot a hook that can't start denies every tool call. Register
          // only a command proven to run here; otherwise remove ours.
          // The native binary passed its self-test above; the Node command must
          // also prove that "node" on PATH starts the fallback.
          commandWorks ??= options.commandTest?.(command)
            ?? (command === nativeCommand ? { ok: true } : testCommand(command, env, fallbackBytes));
          if (!commandWorks.ok) {
            const without = withoutSettings(snapshotBytes(before), [nativeCommand, nodeCommand]);
            if (without) put(paths[agent], without, agent, "settings", undefined, before);
            result.agents.splice(result.agents.indexOf(agent), 1);
            result.notices.push(`${AGENT_NAMES[agent]} found, but MEX's hook failed its self-test here (${commandWorks.error ?? "unknown"}); MEX left ${AGENT_NAMES[agent]} hooks off so the agent keeps working. \`mex doctor\` retests.`);
            continue;
          }
        }
        put(paths[agent], installSettings(snapshotBytes(before), agent, command, platform, [nativeCommand, nodeCommand]), agent, "settings", undefined, before);
      }
      // The plugin is a runtime file: uninstall deletes it only while it is unchanged.
      if (pluginPath) put(pluginPath, Buffer.from(opencodePlugin(command)), "opencode", "runtime", 0o644);
      if (writer && agents.includes("codex")) {
        // Reinstalling or setting up another repo does not invalidate existing approvals.
        const { diagnosis } = inspectAgentHooks("codex", { home: mexHome, userHome: user, env, platform, entry, powershell: () => undefined });
        if (diagnosis.cause?.code === "codex-approval-required") result.notices.push(CODEX_TRUST_NOTICE);
      }
      cleanLegacyProjectSettings(options.cwd ?? process.cwd(), result, writer, options);
      return result;
  };
  if (options.dryRun) return planAndApply();
  try {
    const homeStat = lstatSync(location.home);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) throw new Error("Refusing to install into a redirected MEX home.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(location.home, { recursive: true, mode: 0o700 });
  }
  return await withInstallLock(location.home, async () => {
    const writer = openInstallRecord(location);
    try {
      assertWriterInstallData(writer);
      invalidateDeferredPurge(writer);
      try { compactInstallJournal(writer); } catch { /* Old copies only cost disk space. */ }
      const installed = planAndApply(writer);
      if (installed.agents.includes("claude-code") || installed.agents.includes("codex")) {
        // Older builds wrote learned rules into local rule files, which the
        // agent reads before any check. Learned rules now come from hooks:
        // rebuild those files once during upgrade, before another start.
        const pending = writer.db.prepare(`SELECT c.path FROM checkouts c
          WHERE NOT EXISTS (SELECT 1 FROM settings p WHERE p.scope='checkout:'||c.path AND p.key='native.hook-learned.v1')
          ORDER BY c.path`).all();
        if (pending.length) {
          const { rebuildNative } = await import("../knowledge/native.js");
          for (const row of pending) {
            const projectPath = String(row.path);
            if (!existsSync(projectPath)) continue;
            try {
              const rebuilt = rebuildNative({ projectPath, home: writer.location.home, env }, { force: true, localOnly: true });
              if (rebuilt.kept?.length) installed.notices.push(`Review old MEX rule files in ${projectPath}. MEX kept files it could not replace.`);
            } catch {
              installed.notices.push(`MEX could not update old local rule files in ${projectPath}. Run mex rules --write --now there.`);
            }
          }
        }
      }
      if (installed.agents.length) writer.db.prepare("DELETE FROM settings WHERE scope='background' AND key='uninstalled'").run();
      return installed;
    } finally { writer.close(); }
  });
}

function retireEarlyHooks(copilot: string, plugin: string | undefined, home: string, platform: NodeJS.Platform,
  result: InstallResult, writer?: RecordWriter): void {
  const rows = writer ? activeRows(writer) : installationChanges({ home });
  const commands: HookCommand[] = [
    { path: join(home, "bin", binaryFileName(platform)), args: [] },
    { path: "node", args: [join(home, "bin", "mex-hook.cjs")] },
  ];
  let retired = false;
  for (const agent of ["copilot", "opencode"] as const) {
    const kind = agent === "copilot" ? "settings" : "runtime";
    const owned = rows.filter(row => row.agent === agent && row.key === `${PREFIX}${kind}`);
    const paths = new Set(owned.map(row => row.path));
    const configured = agent === "copilot" ? copilot : plugin;
    if (configured) paths.add(configured);
    for (const path of paths) {
      try {
        const target = installPath(path);
        const before = readSnapshot(target, kind === "settings" ? MAX_SETTINGS_BYTES : MAX_RUNTIME_BYTES);
        const bytes = snapshotBytes(before);
        let after = before;
        if (agent === "copilot") {
          // Leave unrelated settings alone, even if they use a format we cannot parse.
          if (bytes?.includes("mex-hook") || bytes?.includes("--mex-managed")) {
            const remaining = withoutSettings(bytes, commands);
            if (remaining && remaining !== bytes) after = { ...before, data: remaining.toString("base64") };
          }
        } else if (bytes?.subarray(0, OPENCODE_PLUGIN_MARKER.length).toString() === OPENCODE_PLUGIN_MARKER) {
          after = { data: null, mode: 0 };
        }
        if (!equalSnapshot(before, after)) {
          assertUntracked(target);
          if (writer) {
            if (kind === "settings") replaceHookSettings(home, target, before, after);
            else replaceFile(target, before, after);
          }
          result.changes.push({ path: target, agent, kind, before, after });
        }
        // The retired settings must not be restored by a later uninstall.
        if (writer) for (const row of owned.filter(row => samePath(row.path, target))) {
          writer.db.prepare("UPDATE installs SET key=? WHERE id=?").run(`restored:${row.key}`, row.id);
          retired = true;
        }
      } catch {
        result.notices.push(`Review old MEX hooks in ${AGENT_NAMES[agent]} settings at ${path}.`);
      }
    }
  }
  if (writer && retired) writeRecovery(writer);
}

export interface RepairRevision { path: string; revision: string; planRevision: string }
export class InstallRevisionConflict extends Error {}

export function installHookCommands(home: string, platform: NodeJS.Platform): [HookCommand, HookCommand] {
  if (platform === process.platform) home = installHome(home);
  return [
    { path: join(home, "bin", binaryFileName(platform)), args: [] },
    { path: "node", args: [join(home, "bin", "mex-hook.cjs")] },
  ];
}

function executableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch { return false; }
}

/** A browser repair may use only an existing native shim with its intact launcher. */
export function existingRepairCommand(home: string, platform: NodeJS.Platform, entry?: string): HookCommand | undefined {
  if (entry !== undefined && !entry.endsWith(".js")) return undefined;
  try {
    const launcher = snapshotBytes(readSnapshot(launcherFile(home), 4096));
    const value = JSON.parse(launcher?.toString("utf8") ?? "null") as { version?: unknown; entry?: unknown; node?: unknown } | null;
    const [command] = installHookCommands(home, platform);
    const shim = lstatSync(command.path);
    if (!shim.isFile() || shim.isSymbolicLink() || shim.nlink !== 1 || !samePath(installPath(command.path), command.path)
      || !executableFile(command.path, platform) || !value || value.version !== 1
      || typeof value.entry !== "string" || !isAbsolute(value.entry) || !value.entry.endsWith(".js") || fromNpxCache(value.entry)
      || (entry !== undefined && !samePath(value.entry, entry)) || !statSync(value.entry).isFile()
      || typeof value.node !== "string" || !isAbsolute(value.node) || !executableFile(value.node, platform)) return undefined;
    return command;
  } catch { return undefined; }
}

const runFile = promisify(execFile);
async function repairSelfTest(path: string): Promise<boolean> {
  const { stdout } = await runFile(path, ["--self-test"], {
    timeout: 3_000, maxBuffer: 16 << 10, windowsHide: true, env: { ...process.env, MEX_BACKGROUND: "1" },
  });
  return JSON.parse(stdout)?.ok === true;
}

/** A repair of a recorded install must leave that original undo valid. */
function repairJournalSnapshot(writer: RecordWriter | undefined, location: LocationOptions, change: InstallChange, owned: readonly HookCommand[]): Snapshot | undefined {
  const sql = `SELECT CASE WHEN length(old_value)+length(new_value)<=? THEN old_value END old_value,
    CASE WHEN length(old_value)+length(new_value)<=? THEN new_value END new_value
    FROM installs WHERE path=? AND key=? ORDER BY id DESC LIMIT 1`;
  const params = [3 << 20, 3 << 20, change.path, PREFIX + change.kind] as const;
  const inspect = (reader: RecordReader | undefined): Snapshot | undefined => {
    if (reader?.diagnostic) throw incompatibleInstallData(reader.diagnostic);
    const row = writer ? writer.db.prepare(sql).get(...params) : reader?.get<{ old_value: string; new_value: string }>(sql, ...params);
    if (!row) return undefined;
    const journaled = decodeRecorded(String(row.new_value));
    if (change.kind === "runtime" && matchesRecorded(change.after, journaled)) return change.after;
    const original = decodeRecorded(String(row.old_value));
    const before = isDigest(original) ? null : snapshotBytes(original);
    const after = isDigest(journaled) ? null : snapshotBytes(journaled);
    const repaired = snapshotBytes(change.after)!;
    if (change.kind === "settings" && after) {
      const saved = parseSettings(after), planned = parseSettings(repaired);
      const normalize = (settings: ReturnType<typeof parseSettings>) => JSON.parse(JSON.stringify(ownedHookGroups(settings, owned)));
      if (isDeepStrictEqual(normalize(saved), normalize(planned))) {
        // Ensure the original install can still be reversed around user's other settings.
        undoSettings(repaired, before, after);
        // Reuse the installed bytes when only the recorded hook was lost so
        // uninstall can still restore the exact original bytes and order.
        return !isDigest(journaled) && journaled.mode === change.after.mode && isDeepStrictEqual(saved, planned) ? journaled : change.after;
      }
    }
    throw new Error("The original install record needs to be reviewed before changing this file.");
  };
  return writer ? inspect(undefined) : readRecordSnapshot(location, "record", inspect);
}

async function checkRepairRecovery(home: string, location: LocationOptions, change: InstallChange) {
  const path = recoveryFile(home);
  if (await installationTracking(path) === "tracked") throw new Error("Git tracks the installation recovery file.");
  readSnapshot(path, MAX_RECOVERY_BYTES);
  readRecordSnapshot(location, "record", reader => {
    if (reader?.diagnostic) throw incompatibleInstallData(reader.diagnostic);
    const existing = reader?.get<{ n: number; bytes: number }>(`SELECT count(*) n,
      coalesce(sum(CASE WHEN key='file-v1:settings' AND agent!='legacy' THEN
        length(CAST(old_value AS BLOB))+length(CAST(new_value AS BLOB)) + length(CAST(path AS BLOB)) + 256 ELSE 0 END),0) bytes
      FROM installs WHERE key LIKE 'file-v1:%'`);
    const extra = change.kind === "settings" ? (change.before.data?.length ?? 0) + (change.after.data?.length ?? 0) + Buffer.byteLength(change.path) + 256 : 0;
    if (existing && (existing.n >= MAX_CHANGES || existing.bytes + extra > MAX_RECOVERY_BYTES)) {
      throw new Error("The install record is too large to repair here.");
    }
  });
}

async function repairAgent(options: InstallOptions, repair: NonNullable<InstallOptions["repair"]>): Promise<InstallResult> {
  const { agent, expected } = repair;
  if (!releaseAgent(agent, options.env)) throw new Error(AGENT_SUPPORT_LATER);
  const platform = options.platform ?? process.platform;
  const location = { home: options.home, cache: repair.cache, isNetwork: repair.isNetwork };
  const { home } = recordLocation({ ...location, create: false });
  assertCompatibleInstallData({ ...location, home });
  const path = installPath(agentConfigPath(agent, options.userHome ?? homedir(), options.env ?? process.env));
  if (!options.dryRun && !expected) throw new Error("Repair requires a reviewed configuration.");
  if (expected && !samePath(path, expected.path)) throw new InstallRevisionConflict("The configuration path changed.");
  const plan = async (writer?: RecordWriter): Promise<InstallResult> => {
    if (await installationTracking(path) === "tracked") throw new Error("This configuration is tracked by Git.");
    const command = options.entry && existingRepairCommand(home, platform, options.entry);
    if (!command || !(options.selfTest ? options.selfTest(command.path).ok : await repairSelfTest(command.path))) {
      throw new Error("The installed MEX hook or launcher could not be verified.");
    }
    const before = readSnapshot(path, MAX_SETTINGS_BYTES);
    const bytes = snapshotBytes(before);
    const revision = createHash("sha256").update(bytes ?? Buffer.alloc(0)).digest("hex");
    if (expected && revision !== expected.revision) throw new InstallRevisionConflict("The configuration changed.");
    const owned = installHookCommands(home, platform);
    let next: Buffer;
    if (agent === "opencode") {
      if (bytes && !owned.some(candidate => bytes.equals(Buffer.from(opencodePlugin(candidate))))) {
        throw new Error("The existing plugin needs to be reviewed in the terminal.");
      }
      next = Buffer.from(opencodePlugin(command));
    } else {
      if (agent === "copilot" && bytes && parseSettings(bytes).version !== 1) {
        throw new Error("The Copilot hook file needs its format checked.");
      }
      next = installSettings(bytes, agent, command, platform, owned);
    }
    if (next.length > MAX_SETTINGS_BYTES) throw new Error("The repaired configuration would exceed its bound.");
    const change: InstallChange = { path, agent, kind: agent === "opencode" ? "runtime" : "settings", before,
      after: { data: next.toString("base64"), mode: agent === "opencode" && !bytes ? 0o644 : before.mode } };
    const different = !equalSnapshot(before, change.after);
    const journaled = different ? repairJournalSnapshot(writer, location, change, owned) : undefined;
    if (journaled) change.after = journaled;
    const planRevision = createHash("sha256").update(JSON.stringify([path, before, change.after])).digest("hex");
    if (expected && planRevision !== expected.planRevision) throw new InstallRevisionConflict("The repair plan changed.");
    if (different) {
      if (!journaled) await checkRepairRecovery(home, location, change);
      try {
        if (writer && journaled) {
          if (change.kind === "settings") replaceHookSettings(home, path, before, change.after);
          else replaceFile(path, before, change.after);
        }
        else if (writer) recordChange(writer, change, options, true);
      }
      catch (error) {
        if (error instanceof Error && /^File changed (?:before|during) installation/u.test(error.message)) {
          throw new InstallRevisionConflict("The configuration changed.");
        }
        throw error;
      }
    }
    return { agents: [agent], changes: different ? [change] : [], notices: [], legacyTracked: [], runner: "native", repair: { path, revision, planRevision } };
  };
  if (options.dryRun) return plan();
  let writer: RecordWriter;
  try { writer = await waitForRecordWriter(location); }
  catch (error) {
    if (newerSchema(error)) throw incompatibleInstallData((error as Error).message);
    throw error;
  }
  try {
    return await withContainedArtifactLock(home, "install", ".install.lock", () => {
      assertWriterInstallData(writer);
      return plan(writer);
    });
  } finally { writer.close(); }
}

function cleanLegacyProjectSettings(cwd: string, result: InstallResult, writer: RecordWriter | undefined, options: InstallOptions): void {
  let root = resolve(cwd);
  while (dirname(root) !== root && !existsSync(join(root, ".git"))) root = dirname(root);
  if (!existsSync(join(root, ".git"))) return;
  for (const relative of [".claude/settings.json", ".claude/settings.local.json", ".codex/hooks.json"]) {
    const path = installPath(join(root, relative));
    const before = readSnapshot(path, MAX_SETTINGS_BYTES);
    if (before.data === null) continue;
    const settings = parseSettings(snapshotBytes(before));
    if (!removeHandlers(settings, isLegacyHandler)) continue;
    try { assertUntracked(path); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("MEX will not edit a tracked file:")) {
        result.legacyTracked.push(path);
        result.notices.push(`Old project hooks remain in tracked ${relative}; review their removal in Git. The shim ignores project registrations.`);
        continue;
      }
      throw error;
    }
    const change: InstallChange = { path, agent: "legacy", kind: "settings", before, after: { data: editSettingsDocument(snapshotBytes(before), settings).toString("base64"), mode: before.mode } };
    if (writer) recordChange(writer, change, options); result.changes.push(change);
  }
}

export function installationChanges(options: LocationOptions = {}): InstallRow[] {
  assertCompatibleInstallData(options);
  return readRecordSnapshot(options, "record", reader => {
    if (!reader) return [];
    const rows = reader.all<InstallRow>("SELECT * FROM installs WHERE key IN (?,?) ORDER BY id DESC LIMIT ?", SETTINGS_KEY, RUNTIME_KEY, MAX_CHANGES + 1);
    if (rows.length > MAX_CHANGES) throw new Error("Installation history exceeds its bound.");
    return rows;
  });
}

/** Empty folders a real uninstall would remove, and folders it has to leave because this filesystem recorded no id. */
export function previewRemovableDirectories(options: LocationOptions = {}): { directories: string[]; notes: string[] } {
  assertCompatibleInstallData(options);
  return readRecordSnapshot(options, "record", reader => {
    if (!reader) return { directories: [], notes: [] };
    assertReaderInstallData(reader, recordLocation({ ...options, create: false }).home);
    return previewDirectories({
      get: (sql, ...values) => reader.get(sql, ...values as never[]),
      all: (sql, ...values) => reader.all(sql, ...values as never[]),
    });
  });
}

/** Additional local changes that uninstall restores along with the installed hooks. */
export function additionalUninstallPaths(options: LocationOptions = {}): string[] {
  assertCompatibleInstallData(options);
  return readRecordSnapshot(options, "record", reader => {
    if (!reader) return [];
    assertReaderInstallData(reader, recordLocation({ ...options, create: false }).home);
    return [...new Set([...compactSettingFiles(reader), ...nativeUninstallPaths(reader), ...journaledExcludeFiles(reader), ...journaledMarkers(reader),
      ...previewLegacyNativeFiles(reader, recordLocation({ ...options, create: false }).home)])];
  });
}

/** Every file restore may check, gathered before the first edit so git is asked once. */
function restoreCheckPaths(writer: RecordWriter): string[] {
  const paths = new Set<string>();
  try { for (const row of activeRows(writer)) paths.add(row.path); }
  catch (error) {
    if (error instanceof Error && error.message.includes(INCOMPATIBLE_INSTALL_GUIDANCE)) throw error;
    /* that restore reports the same limit */
  }
  try {
    const native = writer.db.prepare("SELECT path FROM installs WHERE key=?").all("native-v1:file") as Array<{ path: string }>;
    for (const row of native) paths.add(row.path);
  } catch { /* the journal restore checks whatever is left */ }
  try { for (const path of compactSettingFiles(writer)) paths.add(path); } catch { /* compaction restore checks its own files */ }
  paths.add(recoveryFile(writer.location.home));
  return [...paths];
}

function installationRunner(options: LocationOptions): string | undefined {
  return readRecordSnapshot(options, "record", reader => reader?.setting("global", "install.runner"));
}

export interface UninstallResult { restored: string[]; conflicts: string[]; notes: string[]; purged: boolean; }

export function restoreChange(row: InstallRow, home: string): void {
  if (row.key === SETTINGS_KEY) { assertUntracked(row.path); restoreSettings(home, row); return; }
  if (row.key !== RUNTIME_KEY) throw incompatibleInstallData("Unrecognized installation journal record.");
  restoreRuntime([row]);
}

/** Whether two journal values name the same file, each stored as full bytes or as a hash. */
function recordedEquals(left: Recorded, right: Recorded): boolean {
  if (!isDigest(left)) return matchesRecorded(left, right);
  if (!isDigest(right)) return matchesRecorded(right, left);
  return left.sha256 === right.sha256 && left.size === right.size
    && (process.platform === "win32" ? (left.mode & 0o200) === (right.mode & 0o200) : left.mode === right.mode);
}

function recordedAbsent(value: Recorded): boolean {
  return !isDigest(value) && value.data === null;
}

/**
 * Undo every active install of one runtime path at once, newest row first.
 * Only the oldest row's earlier contents matter: that is the file as it was
 * before MEX first wrote it, either absent or the person's own bytes. Any
 * version MEX wrote in between is recognised by its hash and replaced.
 */
function restoreRuntime(rows: InstallRow[]): void {
  const path = rows[0].path;
  assertUntracked(path);
  const steps = rows.map(row => ({ before: decodeRecorded(row.old_value), after: decodeRecorded(row.new_value) }));
  const original = steps[steps.length - 1].before;
  const current = readSnapshot(path);
  const gaps = steps.filter((step, index) => index + 1 < steps.length && !recordedEquals(step.before, steps[index + 1].after));
  // A runner MEX created may be rewritten after deletion, whether the earlier
  // version was recorded in full or by hash. Any saved edit stays a conflict.
  if (gaps.length && (!recordedAbsent(original) || gaps.some(gap => !recordedAbsent(gap.before)))) {
    throw new Error(`Changed file kept: ${path}`);
  }
  if (matchesRecorded(current, original)) return; // Interrupted install or already-restored uninstall.
  // After a repair, trust only the newest write or, if that write was
  // interrupted, the verified version it started from.
  const trusted = gaps.length ? steps.slice(0, 1) : steps;
  if (isDigest(original) || !trusted.some(step => matchesRecorded(current, step.after) || matchesRecorded(current, step.before))) {
    throw new Error(`Changed file kept: ${path}`);
  }
  replaceFile(path, current, original);
}

export async function uninstallAgents(options: LocationOptions & { purge?: boolean; purgeOnExit?: boolean; backgroundProcess?: BackgroundProcess } = {}): Promise<UninstallResult> {
  if (options.purge) assertPurgeLocation(options);
  const location = recordLocation({ ...options, create: false });
  const result: UninstallResult = { restored: [], conflicts: [], notes: [], purged: false };
  assertCompatibleInstallData({ ...options, home: location.home });
  if (!existsSync(location.record)) {
    return result;
  }
  let purgeNow = false;
  await withInstallLock(location.home, async () => {
    const writer = openInstallRecord({ ...options, home: location.home });
    try {
      assertWriterInstallData(writer);
      invalidateDeferredPurge(writer);
      const stopConflict = await stopBackground(writer, backgroundSettings(writer).leaseMs, options.backgroundProcess);
      if (stopConflict) { result.conflicts.push(stopConflict); return; }
      try {
      prepareUntracked(restoreCheckPaths(writer));
      const compaction = undoManagedCompaction(writer);
      result.restored.push(...compaction.restored);
      result.conflicts.push(...compaction.conflicts);
      // Repository exclude-file blocks don't depend on the hooks; undo them first.
      for (const undone of [restoreMovedNativeFiles(writer), restoreNativeFiles(writer), restoreLegacyNativeFiles(writer), restoreExcludeBlocks(writer), restoreFolderMarkers(writer)]) {
        result.restored.push(...undone.restored);
        result.conflicts.push(...undone.conflicts);
        const notes = "notes" in undone ? undone.notes : undefined;
        if (Array.isArray(notes)) result.notes.push(...notes);
      }
      const rows = activeRows(writer);
      const settings = rows.filter(row => row.key === SETTINGS_KEY);
      const runtime = rows.filter(row => row.key === RUNTIME_KEY);
      const blockedPaths = new Set<string>();
      for (const row of settings) {
        if (blockedPaths.has(row.path)) continue;
        try {
          restoreChange(row, location.home);
          writer.db.prepare("UPDATE installs SET key=? WHERE id=?").run(`restored:${row.key}`, row.id);
          result.restored.push(row.path);
        } catch (error) {
          if (error instanceof Error && error.message.includes(INCOMPATIBLE_INSTALL_GUIDANCE)) throw error;
          blockedPaths.add(row.path); result.conflicts.push(row.path);
        }
      }
      if (blockedPaths.size) return; // Keep every runner until hooks are safely removed.
      const byPath = new Map<string, InstallRow[]>();
      for (const row of runtime) byPath.set(foldPath(row.path), [...byPath.get(foldPath(row.path)) ?? [], row]);
      for (const group of byPath.values()) {
        try {
          restoreRuntime(group);
          for (const row of group) writer.db.prepare("UPDATE installs SET key=? WHERE id=?").run(`restored:${row.key}`, row.id);
          result.restored.push(group[0].path);
        } catch { result.conflicts.push(group[0].path); }
      }
      const directories = restoreCreatedParents(writer);
      result.conflicts.push(...directories.conflicts);
      result.notes.push(...directories.notes);
      try { compactInstallJournal(writer); } catch { /* The record keeps old copies; uninstall itself succeeded. */ }
      if (!result.conflicts.length) {
        clearObservations(writer.db);
        clearReviewRead(writer.db);
        clearUnparsedReplies(writer.db);
        checkpointLearningRows(writer.db);
      }
      writeRecovery(writer);
      if (options.purge && !result.conflicts.length) {
        const models = writer.db.prepare("SELECT DISTINCT pid FROM model_batches WHERE state IN ('queued','running')").all();
        for (const model of models) {
          try { process.kill(Number(model.pid), 0); result.conflicts.push("Model work is active; retry --purge after it finishes."); break; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") { result.conflicts.push("Cannot confirm model work has stopped."); break; } }
        }
      }
      } finally { clearUntrackedCache(); }
      // Bind deferred deletion while the install lock and record writer are still held.
      if (options.purge && options.purgeOnExit && !result.conflicts.length) purgeOnExit(location, writer);
      // Immediate purge stays inside the lock through deletion so a concurrent reinstall cannot be removed.
      if (options.purge && !options.purgeOnExit && !result.conflicts.length) {
        writer.close();
        purgeKeepingInstallLock(location);
        purgeNow = true;
      }
    } finally { if (writer.db.isOpen) writer.close(); }
  });
  if (purgeNow) removeEmptyPurgeDirectories(location);
  if (options.purge && !result.conflicts.length) {
    // The background process serving this page still has the record open: it deletes the data as it exits.
    result.purged = true;
  }
  return result;
}
