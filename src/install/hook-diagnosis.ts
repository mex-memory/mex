import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { binaryFileName } from "../hooks/shim/binary.js";
import { launcherFile } from "../hooks/shim/launcher.js";
import { openRecordReadOnly, type RecordReader } from "../record/index.js";
import { recordLocation, type LocationOptions } from "../record/location.js";
import { installHome, installPath, MAX_SETTINGS_BYTES, readSnapshot, samePath, snapshotBytes, type Snapshot } from "./files.js";
import { blockedPowerShell, codexApproval, errorCode, hookPolicy, readPowerShellPolicy, type CodexRegistration, type GuardAgent, type PolicyCause } from "./hook-policy.js";
import { decodeSnapshot } from "./recovery.js";
import { SettingsSyntaxError } from "./settings-document.js";
import { agentSettings, EVENTS, hookGroup, object, ownedHandler, parseSettings, sameHookDefinition, type HookCommand } from "./settings.js";
import { assertSettingsWritable } from "./settings-write.js";

export const GUARDED_AGENTS = ["claude-code", "codex"] as const satisfies readonly GuardAgent[];
export const GUARD_NAMES: Record<GuardAgent, string> = { "claude-code": "Claude Code", codex: "Codex" };

export type HookCauseCode = PolicyCause | "not-installed" | "settings-rewritten" | "settings-syntax" | "settings-home-moved"
  | "command-unavailable" | "settings-permission" | "powershell-blocked" | "settings-protected" | "hooks-edited";
export interface HookCause { code: HookCauseCode; message: string; path?: string; line?: number; }
export interface HookDiagnosis {
  agent: GuardAgent;
  settingsPath: string;
  /** null means the file could not be inspected. */
  inPlace: boolean | null;
  missingEvents: string[] | null;
  /** Set only after checking all currently registered Codex handlers against this profile. */
  codexApproved?: true;
  cause: HookCause | null;
}
export interface HookDiagnosisOptions extends LocationOptions {
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** The checkout root whose agent settings should be diagnosed. */
  repoRoot?: string;
  /** Active CLI entry, if this call comes from a built mex command. */
  entry?: string;
  managedDir?: string;
  powershell?: typeof readPowerShellPolicy;
}
export interface HookInstallEvidence { id: number; path: string; new_value: string; ts: string; }
export const LAST_HOOK_INSTALL = `SELECT id,path,new_value,ts FROM installs
  WHERE agent=? AND key='file-v1:settings' ORDER BY id DESC LIMIT 1`;
type MissingGroup = { event: string; definition: ReturnType<typeof hookGroup> };
export interface HookInspection {
  diagnosis: HookDiagnosis;
  snapshot?: Snapshot;
  modifiedAt?: number;
  settings?: Record<string, unknown>;
  missingGroups: MissingGroup[];
}

function executable(path: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch { return false; }
}

function ownedExecutable(path: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = lstatSync(path);
    return samePath(installPath(path), path) && stat.isFile() && stat.nlink === 1
      && (platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch { return false; }
}

function onPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const windows = platform === "win32";
  const value = env.PATH ?? (windows ? env.Path : undefined) ?? "";
  const extensions = windows ? [".exe", ".cmd", ".bat"] : [""];
  for (const folder of value.split(windows ? ";" : delimiter, 128)) {
    const path = windows ? folder.replace(/^"|"$/gu, "") : folder;
    if (!isAbsolute(path)) continue;
    for (const extension of extensions) {
      const candidate = join(path, name + extension);
      if (executable(candidate, platform)) return candidate;
    }
  }
}

function launchProblem(command: HookCommand, home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform,
  entry?: string): HookCause | null {
  const fix = "Run mex install from the MEX installation you want to use.";
  const unavailable = (path: string, message: string): HookCause => ({ code: "command-unavailable", path, message: message + " " + fix });
  if (command.path === "node") {
    if (!onPath("node", env, platform)) return unavailable(command.path, "The Node command that starts the MEX hook is missing from PATH.");
    if (!ownedExecutable(command.args[0]!, "win32")) return unavailable(command.args[0]!, "The MEX hook command is missing.");
  } else if (!ownedExecutable(command.path, platform)) return unavailable(command.path, "The MEX hook command is missing or cannot run.");
  const path = launcherFile(home);
  try {
    const bytes = snapshotBytes(readSnapshot(path, 4096));
    const launcher: unknown = bytes && JSON.parse(bytes.toString("utf8"));
    if (!object(launcher) || launcher.version !== 1 || typeof launcher.entry !== "string" || !isAbsolute(launcher.entry)
      || typeof launcher.node !== "string" || !isAbsolute(launcher.node)) return unavailable(path, "MEX's launcher is missing or unreadable.");
    if (!executable(launcher.node, platform)) return unavailable(launcher.node, "The Node installation recorded by MEX no longer runs.");
    if (!executable(launcher.entry, "win32")) return unavailable(launcher.entry, "The MEX installation recorded by the hook is gone.");
    if (entry && !samePath(launcher.entry, entry)) return unavailable(launcher.entry, "The hook points to a different MEX installation.");
    const first = onPath("mex", env, platform);
    if (first) {
      const target = realpathSync.native(first);
      const npmEntry = join(dirname(first), "node_modules", "mex-agent", "dist", "cli.js");
      const found = target.endsWith(".js") ? target : platform === "win32" && executable(npmEntry, "win32") ? npmEntry : undefined;
      if (found && !samePath(found, launcher.entry)) return unavailable(found, "A different MEX installation comes first on PATH.");
    }
  } catch { return unavailable(path, "MEX's launcher could not be read."); }
  return null;
}

export function inspectionProblem(error: unknown, path: string): HookCause {
  const at = (error as { path?: string }).path ?? path;
  if (error instanceof SettingsSyntaxError) return {
    code: "settings-syntax", path: at, line: error.line,
    message: `Fix the settings error on line ${error.line}. MEX kept the file as it was.`,
  };
  if (["EACCES", "EPERM", "EROFS"].includes(errorCode(error) ?? "")) return {
    code: "settings-permission", path: at,
    message: "MEX can't write these settings. Check the file and folder permissions before trying again.",
  };
  return { code: "settings-protected", path: at, message: "MEX couldn't safely verify these settings. Review the file before trying again." };
}

export function configuredHookPath(agent: GuardAgent, options: HookDiagnosisOptions): string {
  const env = options.env ?? process.env;
  const relevant = agent === "claude-code" ? { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR } : { CODEX_HOME: env.CODEX_HOME };
  return agentSettings(options.userHome ?? homedir(), relevant)[agent];
}

/** Inspects live settings against exactly the definitions this installation owns. */
export function inspectAgentHooks(agent: GuardAgent, options: HookDiagnosisOptions, evidence?: HookInstallEvidence): HookInspection {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  // The install writes hook commands under the home's real spelling (see installAgents); the record
  // folds Windows paths to lower case. Use the install's spelling so the commands compare equal.
  const home = installHome(options.home ?? recordLocation({ ...options, create: false }).home);
  const diagnosis: HookDiagnosis = { agent, settingsPath: "", inPlace: null, missingEvents: null, cause: null };
  const result: HookInspection = { diagnosis, missingGroups: [] };
  const fail = (cause: HookCause): HookInspection => { diagnosis.cause = cause; return result; };
  try {
    diagnosis.settingsPath = configuredHookPath(agent, options);
    const path = diagnosis.settingsPath = installPath(diagnosis.settingsPath);
    const snapshot = result.snapshot = readSnapshot(path, MAX_SETTINGS_BYTES);
    if (snapshot.data !== null) result.modifiedAt = lstatSync(path).mtimeMs;
    const settings = result.settings = parseSettings(snapshotBytes(snapshot));
    const live = object(settings.hooks) ? settings.hooks : {};
    const moved = evidence && !samePath(evidence.path, path);
    const installedBytes = evidence && snapshotBytes(decodeSnapshot(evidence.new_value));
    if (installedBytes && installedBytes.length > MAX_SETTINGS_BYTES) throw new Error("Invalid installed hook snapshot.");
    const journalHooks = installedBytes && parseSettings(installedBytes).hooks;
    const commands = [{ path: join(home, "bin", binaryFileName(platform)), args: [] },
      { path: "node", args: [join(home, "bin", "mex-hook.cjs")] }];
    const isOwned = ownedHandler(commands);
    const missing: string[] = [];
    const codexRegistrations: CodexRegistration[] = [];
    const used = new Set<HookCommand>();
    let modified = false;
    for (const event of EVENTS[agent]) {
      const candidates = commands.map(command => ({ command, definition: hookGroup(agent, event, command, platform) }));
      const history = object(journalHooks) && Array.isArray(journalHooks[event]) ? journalHooks[event] : [];
      const expected = candidates.find(({ definition }) => history.some(group => sameHookDefinition(group, definition)));
      if (expected) used.add(expected.command);
      const groups = Array.isArray(live[event]) ? live[event] as unknown[] : [];
      const index = groups.findIndex(group => (expected ? [expected] : candidates)
        .some(({ definition }) => sameHookDefinition(group, definition)));
      if (index < 0) {
        missing.push(event);
        if (expected) {
          result.missingGroups.push({ event, definition: expected.definition });
          const registeredIndex = history.findIndex(group => sameHookDefinition(group, expected.definition));
          if (groups[registeredIndex] === undefined && expected.definition.hooks) codexRegistrations.push({
            event, group: registeredIndex, index: 0, handler: expected.definition.hooks[0], missing: true,
          });
        }
        if (groups.some(group => object(group) && Array.isArray(group.hooks) && group.hooks.some(isOwned))) modified = true;
      } else {
        const group = groups[index] as { hooks: Record<string, unknown>[] };
        used.add((expected ?? candidates.find(({ definition }) => sameHookDefinition(group, definition)))!.command);
        codexRegistrations.push({ event, group: index, index: 0, handler: group.hooks[0] });
      }
    }
    diagnosis.missingEvents = missing;
    diagnosis.inPlace = missing.length === 0;

    const policy = hookPolicy(agent, path, settings, platform, options.repoRoot, options.managedDir);
    if (policy.problem) return fail(policy.problem);
    assertSettingsWritable(path, snapshot);
    if (moved) return fail({ code: "settings-home-moved", path,
      message: `The current ${agent === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"} points to a different folder. Run mex install from that environment.` });
    if (modified) return fail({ code: "hooks-edited", path, message: "MEX's hook definitions were edited. Review the changes before repairing them." });
    if (agent === "codex" && platform === "win32" && [...used].some(command => command.path === "node")) {
      const message = blockedPowerShell((options.powershell ?? readPowerShellPolicy)("node", env));
      if (message) return fail({ code: "powershell-blocked", path, message });
    }
    for (const command of used) {
      const problem = launchProblem(command, home, env, platform, options.entry);
      if (problem) return fail(problem);
    }
    if (agent === "codex" && policy.codexConfig) {
      const problem = codexApproval(policy.codexConfig, path, codexRegistrations, platform, diagnosis.inPlace);
      if (problem) return fail(problem);
      if (diagnosis.inPlace && codexRegistrations.length === EVENTS.codex.length) diagnosis.codexApproved = true;
    }
    if (missing.length) {
      const rewrite = evidence && result.missingGroups.length === missing.length;
      return fail(rewrite
        ? { code: "settings-rewritten", path, message: `${GUARD_NAMES[agent]}'s settings changed and MEX hooks disappeared.` }
        : { code: "not-installed", path, message: "MEX hooks are missing. Run mex install to add them." });
    }
    return result;
  } catch (error) {
    return fail(inspectionProblem(error, diagnosis.settingsPath));
  }
}

/** Dashboard-safe read, with no database creation, repair or agent command execution. */
export function diagnoseAgentHooks(agent: GuardAgent, options: HookDiagnosisOptions = {}): HookDiagnosis {
  const reader: RecordReader | undefined = openRecordReadOnly(options);
  try {
    const evidence = !reader?.diagnostic ? reader?.get<HookInstallEvidence>(LAST_HOOK_INSTALL, agent) : undefined;
    return inspectAgentHooks(agent, { ...options, home: recordLocation({ ...options, create: false }).home }, evidence).diagnosis;
  } finally { reader?.close(); }
}
