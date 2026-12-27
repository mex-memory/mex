import type { MachineAgentSchema, MachineAgentsSnapshotSchema } from "@mex/hub-contracts/machine";
import { lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { z } from "zod";
import { agentConfigPath, agentDetected, AGENT_NAMES, executablesOnPath, existingRepairCommand, installHookCommands } from "../../install/index.js";
import { installPath, MAX_SETTINGS_BYTES, readSnapshot, samePath, snapshotBytes } from "../../install/files.js";
import { inspectAgentHooks, LAST_HOOK_INSTALL, type HookDiagnosis, type HookInstallEvidence } from "../../install/hook-diagnosis.js";
import { policyFile } from "../../install/hook-policy.js";
import { AGENT_COMMANDS, EVENTS, object, ownedHookGroups, parseSettings, registeredHookEvents } from "../../install/settings.js";
import { detectAgents } from "../../model-runner/agents.js";
import { readBoundedTextFile } from "../../knowledge/files.js";
import { openHooksReadOnly, openRecordReadOnly, type RecordReader } from "../../record/index.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { compactSettingFiles } from "../../compaction/control.js";
import { journaledExcludeFiles } from "../../repo-start/exclude.js";
import { filesWithVisibility, nativeFiles, type ManagedFile } from "./machine-files.js";
import { machinePath, machineProjects, machineTime } from "./machine-projects.js";
import { readStore } from "./read.js";
import { fixableByMex, readHookGuardView, readHookProblems, problemsThisWeek } from "./hook-guard-view.js";

export type MachineAgent = z.infer<typeof MachineAgentSchema>;
export type AgentId = MachineAgent["id"];
type AgentSnapshot = z.infer<typeof MachineAgentsSnapshotSchema>;
type OtherAgent = NonNullable<AgentSnapshot["otherAgents"]>[number];
/** Full support. Every other agent is a placeholder card (OTHER_AGENTS). */
export const AGENT_IDS: AgentId[] = ["claude-code", "codex"];
/** Placeholder cards, in the order the dashboard shows them. */
export const OTHER_AGENTS: readonly { id: OtherAgent["id"]; name: string }[] = [
  { id: "cursor", name: "Cursor" }, { id: "gemini", name: "Gemini CLI" }, { id: "copilot", name: "GitHub Copilot" },
  { id: "devin", name: "Devin" }, { id: "antigravity", name: "Antigravity" }, { id: "kiro", name: "Kiro" }, { id: "opencode", name: "OpenCode" },
];
const PACKAGES: Record<AgentId, string> = { "claude-code": "@anthropic-ai/claude-code", codex: "@openai/codex" };
const SEMVER = /^v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?)$/u;
const MEX_LINES_LIMIT = 600;
const HOMES_LIMIT = 8;
const REPO_SWITCH_LIMIT = 16;
const REPO_CHECKOUT_LIMIT = 64;
const FILES_PARTIAL = "Some files couldn’t be listed within the reading limit.";
const HOOKS_UNREADABLE = "Last fired couldn’t be read from the local hooks store.";

export interface MachineAgentOptions extends LocationOptions {
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  entry?: string;
}

type HookRegistration = MachineAgent["hooks"] & {
  owned: boolean;
  policy?: string;
  nativeReady: boolean;
  terminal?: boolean;
  mexLines?: string[];
};
type AgentProblem = NonNullable<MachineAgent["problem"]>;

function jsonSwitch(file: string, key: string): boolean {
  const text = readBoundedTextFile(file, MAX_SETTINGS_BYTES);
  return text !== undefined && JSON.parse(text)[key] === true;
}

function claudePolicy(settings: ReturnType<typeof parseSettings>): string | undefined {
  if (settings.disableAllHooks === true) return "Claude Code has hooks turned off.";
  const root = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode"
    : process.platform === "win32" ? "C:\\Program Files\\ClaudeCode" : "/etc/claude-code";
  const files = [join(root, "managed-settings.json")];
  const directory = join(root, "managed-settings.d");
  if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    const dir = opendirSync(directory);
    try {
      let count = 0;
      for (let file; (file = dir.readSync());) {
        if (++count > 32) throw new Error("Too many managed settings files.");
        if (file.name.endsWith(".json")) files.push(join(directory, file.name));
      }
    } finally { dir.closeSync(); }
  }
  if (files.some(file => jsonSwitch(file, "disableAllHooks") || jsonSwitch(file, "allowManagedHooksOnly"))) {
    return "Claude Code’s managed settings restrict hooks.";
  }
}

function hostPolicy(agent: AgentId, path: string, settings: ReturnType<typeof parseSettings>) {
  if (agent === "claude-code") return claudePolicy(settings);
  const read = (name: string) => parseToml(readBoundedTextFile(join(dirname(path), name), MAX_SETTINGS_BYTES) ?? "");
  const config = read("config.toml");
  if (object(config.features) && (config.features.hooks === false || config.features.codex_hooks === false)) return "Codex has hooks turned off.";
  if (config.allow_managed_hooks_only === true || read("requirements.toml").allow_managed_hooks_only === true) {
    return "Codex allows only managed hooks.";
  }
}

/** "What MEX changed": MEX's own hook entries, exactly as they sit in the file, and nothing else from it. */
function ownedLines(settings: ReturnType<typeof parseSettings>, home: string): string[] | undefined {
  const groups = ownedHookGroups(settings, installHookCommands(home, process.platform));
  if (!Object.keys(groups).length) return;
  const lines = JSON.stringify({ hooks: groups }, null, 2).split("\n").map(line => line.slice(0, 2048));
  return lines.length > MEX_LINES_LIMIT ? [...lines.slice(0, MEX_LINES_LIMIT - 1), "… (shortened)"] : lines;
}

function inspectConfig(agent: AgentId, home: string, path: string | undefined): HookRegistration {
  const names = EVENTS[agent];
  const commands = installHookCommands(home, process.platform);
  const nativeReady = existingRepairCommand(home, process.platform) !== undefined;
  const unknown: HookRegistration = {
    owned: false, nativeReady, canVerify: false, terminal: true,
    events: names.map(name => ({ name, status: "unverified" })),
  };
  if (!path) return unknown;
  try {
    const bytes = snapshotBytes(readSnapshot(path, MAX_SETTINGS_BYTES));
    const settings = parseSettings(bytes);
    const [native, fallback] = commands.map(command => registeredHookEvents(settings, agent, command, process.platform));
    let policy: string | undefined;
    try { policy = hostPolicy(agent, path, settings); }
    catch { policy = "The agent’s hook policy couldn’t be read. Check your agent’s settings."; }
    return {
      owned: Object.keys(ownedHookGroups(settings, commands)).length > 0, canVerify: true, nativeReady, policy,
      mexLines: ownedLines(settings, home),
      events: names.map(name => ({ name, status: native.has(name) || fallback.has(name) ? "installed" : "missing" })),
      ...(fallback.size > 0 && native.size < names.length ? { nativeReady: false } : {}),
    };
  } catch { return unknown; }
}

/** The agent's own version, from its install folder. Never runs the agent. */
export function agentVersion(agent: AgentId, env: NodeJS.ProcessEnv, platform = process.platform): string | null {
  const wanted = PACKAGES[agent];
  const packageVersion = (file: string) => {
    try {
      const text = readBoundedTextFile(file, 64 << 10);
      const value: unknown = text === undefined ? undefined : JSON.parse(text);
      if (object(value) && value.name === wanted && typeof value.version === "string" && SEMVER.test(value.version)) return value.version;
    } catch { /* Not a readable package file. */ }
  };
  for (const command of executablesOnPath(AGENT_COMMANDS[agent], platform, env, 4)) {
    try {
      const real = realpathSync(command);
      // Claude Code's native installer keeps each release as versions/<semver>.
      const named = SEMVER.exec(basename(real).replace(/\.(?:exe|cmd|bat|ps1|js|mjs|cjs)$/iu, "")) ?? SEMVER.exec(basename(dirname(real)));
      if (named) return named[1]!;
      for (const start of new Set([dirname(real), dirname(command)])) {
        let folder = start;
        for (let depth = 0; depth < 6; depth++) {
          const found = packageVersion(join(folder, "package.json")) ?? packageVersion(join(folder, "node_modules", ...wanted.split("/"), "package.json"));
          if (found) return found;
          const parent = dirname(folder);
          if (parent === folder) break;
          folder = parent;
        }
      }
    } catch { /* Try the next match on PATH. */ }
  }
  return null;
}

interface AgentInstall { id: number; agent: string; path: string; ts: string }
interface AgentEvidence {
  installs: AgentInstall[];
  lastFiredAt: string | null;
  hooksUnavailable: boolean;
  files: MachineAgent["files"];
  tracked?: boolean | null;
  /** The hook guard's diagnosis of the live settings, when MEX installed hooks for this agent. */
  diagnosis?: HookDiagnosis;
  problemsThisWeek?: number;
  repoSwitches?: MachineAgent["repoSwitches"];
}

function configuredPath(agent: AgentId, user: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const path = installPath(agentConfigPath(agent, user, env));
    if (machinePath(path)) return path;
  } catch { /* An invalid override affects only this agent. */ }
}

/** Every settings folder MEX installed into for this agent (one per CLAUDE_CONFIG_DIR / CODEX_HOME), with its state. */
function agentHomes(agent: AgentId, home: string, current: string | undefined, installs: AgentInstall[]): MachineAgent["homes"] {
  const paths: string[] = current ? [current] : [];
  for (const row of installs) {
    if (paths.length >= HOMES_LIMIT) break;
    if (row.agent !== agent || !machinePath(row.path) || paths.some(path => samePath(path, row.path))) continue;
    paths.push(row.path);
  }
  if (paths.length < 2) return undefined;
  return paths.map(path => {
    const { events } = inspectConfig(agent, home, path);
    return { path, current: !!current && samePath(path, current), installed: events.filter(({ status }) => status === "installed").length, total: events.length };
  });
}

export function readAgent(agent: AgentId, options: MachineAgentOptions, evidence: AgentEvidence): MachineAgent {
  const env = options.env ?? process.env, user = options.userHome ?? homedir();
  const { home } = recordLocation({ ...options, create: false });
  const { installs, files, lastFiredAt, hooksUnavailable } = evidence;
  const path = configuredPath(agent, user, env);
  const detected = agentDetected(agent, process.platform, env, path);
  const recorded = path && installs.find(row => row.agent === agent && samePath(row.path, path));
  const hooks = inspectConfig(agent, home, path);
  const known = Boolean(recorded || hooks.owned);
  const complete = hooks.canVerify && hooks.events.every(({ status }) => status === "installed");
  const otherCodexHome = agent === "codex" && installs.some(row => row.agent === agent && (!path || !samePath(row.path, path)));
  // The hook store has no config-home key or current host trust record. Treat
  // observed firing after the recorded install as historical evidence only.
  const firedSinceInstall = !!lastFiredAt && !otherCodexHome && !!recorded && Date.parse(lastFiredAt) >= Date.parse(recorded.ts);
  let state: MachineAgent["state"] = detected || known ? "notSetUp" : "notFound";
  let trust: MachineAgent["trust"] = "unknown";
  let repair: MachineAgent["repair"] = "unavailable";
  let statusNote: string | undefined;
  // A restored profile may retain every MEX hook but no install journal. Only
  // inspect a journal-free profile after recognizing our complete registration.
  const diagnosis = evidence.diagnosis ?? (agent === "codex" && !recorded && hooks.owned && complete
    ? diagnose(agent, options, undefined, true) : undefined);
  const problem = known ? agentProblem(diagnosis) : undefined;
  if (known || detected && !hooks.canVerify && path) {
    if (problem?.code === "codex-approval-required") {
      state = "needsApproval";
      trust = "needsApproval";
    } else if (problem && !problem.fixable) {
      // Only the person, their agent or their administrator can change this. MEX never edits around it.
      state = "blocked";
    } else if (problem && ["command-unavailable", "settings-home-moved", "hooks-edited"].includes(problem.code)) {
      state = "needsRepair";
      repair = "terminal";
    } else if (hooks.policy) statusNote = hooks.policy;
    else if (!complete || !hooks.nativeReady) {
      if (evidence.tracked) statusNote = "Git tracks this configuration. Review the hook changes in your dotfiles or repo.";
      else {
        state = "needsRepair";
        const shimReady = Boolean(options.entry && existingRepairCommand(home, process.platform, options.entry));
        // Every event is registered but runs the fallback runner. Switching
        // runners changes more than the recorded hook entries, so it belongs
        // to the installer in the terminal.
        repair = hooks.terminal || complete || !shimReady ? "terminal" : "browser";
        if (complete) {
          statusNote = shimReady ? "These hooks use mex’s fallback runner, which delivers no knowledge. Run mex install to switch them to the native hook."
            : "The installed mex hook or launcher couldn’t be verified.";
        }
      }
    } else if (agent === "codex") {
      // Trust belongs to the current hooks and profile. A session can establish
      // activity only after the current install, never approval (or its absence).
      trust = diagnosis?.codexApproved ? "approved" : "unknown";
      state = trust === "approved" && firedSinceInstall && !hooksUnavailable ? "working" : "installed";
      if (trust === "unknown") statusNote = "mex couldn’t verify approval in this Codex profile.";
      else if (!recorded) statusNote = "mex has no installation record to verify recent hook activity.";
      else if (otherCodexHome) statusNote = "Hooks are approved here. mex can’t tell which profile sent the last hook.";
      else if (state === "installed" && !hooksUnavailable) statusNote = "mex hasn’t seen these hooks run since installation.";
    } else {
      state = "working";
    }
  }
  if (!hooks.canVerify && !path) statusNote ??= "Check the agent’s configuration directory in your terminal.";
  else if (state === "notSetUp" && !known) statusNote ??= "Run mex install from your terminal to set up hooks.";
  const homes = agentHomes(agent, home, path, installs);
  return { id: agent, name: AGENT_NAMES[agent], detected, state, trust, lastFiredAt, errors: [], files, repair,
    statusNote: statusNote ?? (hooksUnavailable ? HOOKS_UNREADABLE : undefined), hooks: { canVerify: hooks.canVerify, events: hooks.events },
    version: detected ? agentVersion(agent, env) : null,
    ...(path ? { settingsPath: path } : {}),
    ...(hooks.mexLines ? { mexLines: hooks.mexLines } : {}),
    ...(problem ? { problem } : {}),
    ...(homes ? { homes } : {}),
    ...(evidence.repoSwitches?.length ? { repoSwitches: evidence.repoSwitches } : {}),
    problemsThisWeek: evidence.problemsThisWeek ?? 0,
  };
}

function installEvidence(reader: RecordReader | undefined) {
  return reader?.all<AgentInstall>(`SELECT id,agent,path,ts FROM installs
    WHERE key IN ('file-v1:settings','file-v1:runtime') AND agent IN ('claude-code','codex','copilot','opencode','legacy')
    AND length(path)<=4096 ORDER BY id DESC LIMIT 513`) ?? [];
}

function lastFired(hooks: RecordReader | undefined, agent: AgentId) {
  return machineTime(hooks?.get<{ at: string }>("SELECT max(last_seen_at) at FROM sessions WHERE agent=?", agent)?.at);
}

/** The hook guard's own diagnosis (T3–T10), without running PowerShell: the background check owns that probe. */
function diagnose(agent: AgentId, options: MachineAgentOptions, reader: RecordReader | undefined, owned = false): HookDiagnosis | undefined {
  try {
    const evidence = reader?.get<HookInstallEvidence>(LAST_HOOK_INSTALL, agent);
    if (!evidence && !owned) return;
    const { home } = recordLocation({ ...options, create: false });
    return inspectAgentHooks(agent, {
      home, env: options.env, userHome: options.userHome, entry: options.entry, powershell: () => undefined,
    }, evidence).diagnosis;
  } catch { return undefined; }
}

function agentProblem(diagnosis?: HookDiagnosis): AgentProblem | undefined {
  const cause = diagnosis?.cause;
  if (!cause || cause.code === "not-installed" || cause.code === "settings-rewritten") return;
  return {
    code: cause.code, message: cause.message.slice(0, 512), fixable: fixableByMex(cause.code),
    ...(cause.path && machinePath(cause.path) ? { path: cause.path } : {}), ...(cause.line ? { line: cause.line } : {}),
  };
}

const REPO_SWITCHES: Record<AgentId, { files: string[]; off: (file: string) => boolean; message: (file: string) => string }> = {
  "claude-code": {
    files: [".claude/settings.local.json", ".claude/settings.json"],
    off: file => policyFile(file, "json").disableAllHooks === true,
    message: file => `This repo’s ${file} turns all hooks off, so Claude Code skips mex here. To undo it, remove "disableAllHooks": true from that file.`,
  },
  codex: {
    files: [".codex/config.toml"],
    off: file => {
      const features = policyFile(file, "toml").features;
      return object(features) && (features.hooks === false || features.codex_hooks === false);
    },
    message: file => `This repo’s ${file} turns Codex hooks off, so Codex skips mex here. To undo it, remove hooks = false under [features] in that file.`,
  },
};

/** T5: a repo's own settings turn hooks off. MEX reports it and never overrides the repo. */
export function repoHookSwitches(agent: AgentId, projects: { name: string; checkouts: { path: string }[] }[]): NonNullable<MachineAgent["repoSwitches"]> {
  const found: NonNullable<MachineAgent["repoSwitches"]> = [];
  let checked = 0;
  for (const project of projects) for (const { path: root } of project.checkouts) {
    if (found.length >= REPO_SWITCH_LIMIT || checked++ >= REPO_CHECKOUT_LIMIT) return found;
    for (const relative of REPO_SWITCHES[agent].files) {
      const file = join(root, ...relative.split("/"));
      try {
        if (REPO_SWITCHES[agent].off(file)) {
          found.push({ repo: project.name, path: file, message: REPO_SWITCHES[agent].message(relative) });
          break;
        }
      } catch { /* An unreadable repo file is not a switch. */ }
    }
  }
  return found;
}

export function refreshedAgent(agent: AgentId, options: MachineAgentOptions, files: MachineAgent["files"]): MachineAgent {
  const { installs, diagnosis, repos } = readStore(openRecordReadOnly, options, reader => ({
    installs: installEvidence(reader), diagnosis: diagnose(agent, options, reader), repos: machineProjects(reader).projects,
  }));
  let at: string | null = null, hooksUnavailable = false;
  try { at = readStore(openHooksReadOnly, options, hooks => lastFired(hooks, agent)); }
  catch { hooksUnavailable = true; }
  const problems = readHookProblems(options);
  return readAgent(agent, options, { installs, lastFiredAt: at, hooksUnavailable, files, diagnosis,
    problemsThisWeek: problemsThisWeek(problems, agent), repoSwitches: repoHookSwitches(agent, repos) });
}

/** Placeholder cards: found or not, and nothing to connect yet. */
export function otherAgents(options: MachineAgentOptions): NonNullable<AgentSnapshot["otherAgents"]> {
  let found = new Set<string>();
  try {
    found = new Set(detectAgents({ env: options.env ?? process.env, userHome: options.userHome, includeSessions: false })
      .filter(agent => agent.installed).map(agent => agent.id));
  } catch { /* Detection is best effort; the cards say "Not found". */ }
  return OTHER_AGENTS.map(({ id, name }) => ({ id, name, found: found.has(id) }));
}

export function pathWarning(entry: string | undefined, env: NodeJS.ProcessEnv): AgentSnapshot["pathWarning"] {
  if (!entry || !machinePath(entry)) return;
  try {
    if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) return;
    const candidates = executablesOnPath("mex", process.platform, env, 16).map(path => resolve(path)).filter(machinePath);
    const paths = [...new Set(candidates.filter(path => process.platform !== "win32" || /\.[a-z0-9]+$/iu.test(basename(path))))].slice(0, 8);
    const first = paths[0];
    if (!first) return;
    const target = realpathSync(first);
    if (samePath(target, entry)) return;
    if (process.platform === "win32" && /\.(?:bat|cmd)$/iu.test(first)) {
      const npmEntry = join(dirname(first), "node_modules", "mex-agent", "dist", "cli.js");
      const script = readBoundedTextFile(target, 16 << 10);
      if (samePath(npmEntry, entry) && script?.includes("mex-agent\\dist\\cli.js") && statSync(npmEntry).isFile()) return;
    }
    return { paths, hubEntry: entry };
  } catch { return undefined; }
}

export interface AgentsSnapshotOptions extends MachineAgentOptions {
  version?: string;
}

export async function takeAgentsSnapshot(options: AgentsSnapshotOptions, signal: AbortSignal): Promise<Pick<AgentSnapshot, "agents" | "otherAgents" | "hookGuard" | "issue" | "pathWarning">> {
  const { home } = recordLocation({ ...options, create: false });
  const { installs, repos, journal, diagnoses } = readStore(openRecordReadOnly, options, reader => ({
    installs: installEvidence(reader), repos: machineProjects(reader),
    journal: reader ? { compact: compactSettingFiles(reader), excludes: journaledExcludeFiles(reader) } : { compact: [], excludes: [] },
    diagnoses: new Map(AGENT_IDS.map(agent => [agent, diagnose(agent, options, reader)])),
  }));
  const native = await nativeFiles(home, repos.projects, signal, new Set(journal.excludes));
  const files: ManagedFile[] = [...installs.slice(0, 512).flatMap(({ agent, path }): ManagedFile[] => {
    if (!machinePath(path)) return [];
    if (agent === "legacy") return [{ agents: [basename(path) === "hooks.json" ? "codex" : "claude-code"], path, kind: "hookConfig" }];
    if (!AGENT_IDS.includes(agent as AgentId)) return [];
    return [{ agents: [agent as AgentId], path, kind: "hookConfig" }];
  }), ...native.files];
  for (const path of journal.compact.filter(machinePath)) {
    files.push({ agents: [path.endsWith(".toml") ? "codex" : "claude-code"], path, kind: "agentSettings" });
  }
  const env = options.env ?? process.env, user = options.userHome ?? homedir();
  const configs = new Map(AGENT_IDS.map(agent => [agent, configuredPath(agent, user, env)]));
  const visibility = await filesWithVisibility(files, signal, [...configs.values()].filter(path => path !== undefined));
  let activity: Map<AgentId, string | null> | undefined;
  let issue: string | undefined;
  try { activity = readStore(openHooksReadOnly, options, hooks => new Map(AGENT_IDS.map(agent => [agent, lastFired(hooks, agent)]))); }
  catch (error) { issue = error instanceof Error && error.message.startsWith("hooks.db schema version ") ? error.message : HOOKS_UNREADABLE; }
  const weekly = readHookProblems(options);
  const agents = AGENT_IDS.map(agent => readAgent(agent, options, {
    installs, files: visibility.byAgent.get(agent) ?? [], lastFiredAt: activity?.get(agent) ?? null, hooksUnavailable: !activity,
    tracked: visibility.visibility.get(configs.get(agent) ?? "")?.tracked, diagnosis: diagnoses.get(agent),
    problemsThisWeek: problemsThisWeek(weekly, agent), repoSwitches: repoHookSwitches(agent, repos.projects),
  }));
  issue ??= native.partial || repos.partial || visibility.partial || installs.length > 512 ? FILES_PARTIAL : undefined;
  const hookGuard = readHookGuardView({ ...options, platform: process.platform }, diagnoses.get("codex") ?? null);
  return { agents, otherAgents: otherAgents(options), hookGuard, issue, pathWarning: pathWarning(options.entry, options.env ?? process.env) };
}
