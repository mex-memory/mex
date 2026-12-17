import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { agentSettings } from "../install/settings.js";
import { openHooksReadOnly } from "../record/index.js";
import type { LocationOptions } from "../record/location.js";
import { AGENT_MODELS, type ModelAgent } from "./models.js";

export type AgentId = "claude-code" | "codex" | "gemini" | "cursor" | "antigravity" | "copilot" | "opencode" | "kiro" | "devin";

export const AGENT_SUPPORT_LATER = "found · full support comes in MEX 0.9.0";

export function earlyAgentsEnabled(env = process.env): boolean {
  return env.MEX_EARLY_AGENTS === "1";
}

export function releaseAgent(id: AgentId, env = process.env): boolean {
  return id === "claude-code" || id === "codex" || earlyAgentsEnabled(env);
}

const modelRunners = {
  "claude-code": "claude", codex: "codex", gemini: "gemini", copilot: "copilot",
} as const satisfies Partial<Record<AgentId, ModelAgent>>;
type RunnableAgentId = keyof typeof modelRunners;

export function modelAgent(id: "claude" | "claude-code" | "codex"): "claude" | "codex";
export function modelAgent(id: RunnableAgentId | "claude"): ModelAgent;
export function modelAgent(id: RunnableAgentId | "claude"): ModelAgent {
  return id === "claude" ? id : modelRunners[id];
}

type Runner = { ok: true; best: string | null; cheap: string | null; usage: "reported" | "estimated"; models: string };

export interface AgentStatus {
  id: AgentId;
  name: string;
  installed: boolean;
  cli: string | null;
  hooks: "supported" | "none";
  runner:
    | Runner
    | { ok: false; reason: string };
  sessions7d: number;
}

const agents: ReadonlyArray<{
  id: AgentId; name: string; commands: readonly string[]; hooks?: true;
  runner: { usage: "reported" | "estimated"; models: string } | { reason: string };
}> = [
  { id: "claude-code", name: "Claude Code", commands: ["claude"], hooks: true,
    runner: { usage: "reported", models: "Opus writes the rules, Haiku checks them" } },
  { id: "codex", name: "Codex", commands: ["codex"], hooks: true,
    runner: { usage: "reported", models: "gpt-6.2-sol writes and checks the rules, gpt-6-luna sorts the sources" } },
  { id: "gemini", name: "Gemini CLI", commands: ["gemini"],
    runner: { usage: "reported", models: "Pro writes the rules, Flash checks them" } },
  { id: "cursor", name: "Cursor", commands: ["agent", "cursor-agent"],
    runner: { reason: "can't be limited to reading yet: its hooks can still run commands" } },
  { id: "antigravity", name: "Antigravity", commands: ["agy"],
    runner: { reason: "its print mode loses output when run in the background (an open Antigravity bug)" } },
  { id: "copilot", name: "Copilot CLI", commands: ["copilot"], hooks: true,
    runner: { usage: "estimated", models: "uses the account's default model" } },
  { id: "opencode", name: "OpenCode", commands: ["opencode"], hooks: true,
    runner: { reason: "can't be limited to reading yet: its plugins can still run" } },
  { id: "kiro", name: "Kiro", commands: ["kiro-cli"],
    runner: { reason: "can't be limited to reading yet: its hooks can still run commands" } },
  { id: "devin", name: "Devin", commands: ["devin"], runner: { reason: "MEX can't run Devin from the terminal yet" } },
];

interface DetectionOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  location?: LocationOptions;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name);
  return env[name] ?? (key === undefined ? undefined : env[key]);
}

export function copilotCli(env = process.env): string | null {
  return cliPaths(env, process.platform)(["copilot"]);
}

function isCopilotLauncher(path: string): boolean {
  // VS Code ships a forwarder on PATH even when GitHub Copilot CLI is absent.
  if (/[\\/]bin[\\/]copilot-shim[\\/]/iu.test(path) || /[\\/]bin[\\/]copilot-shim[\\/]/iu.test(realpathSync(path))) return true;
  const handle = openSync(path, "r");
  try {
    const header = Buffer.alloc(512);
    const length = readSync(handle, header, 0, header.length, 0);
    return header.toString("utf8", 0, length).includes("vscode-copilot-launcher");
  } finally { closeSync(handle); }
}

/**
 * One listing per PATH directory, kept briefly. `stat` of every name was a blank screen.
 * A name maps to its path and whether the listing already showed a regular file. Anything else
 * (a symlink, as the native Claude Code install and Homebrew use, or a Windows app alias) is
 * checked with `stat` when it is looked up, exactly as before.
 */
interface Command { path: string; regular: boolean; }
let commandCache: { key: string; at: number; directories: Array<Map<string, Command>> } | undefined;
/** A long-lived process (a background job) still sees an agent installed after it started. */
const COMMAND_CACHE_MS = 30_000;

function commandDirectories(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Array<Map<string, Command>> {
  const windows = platform === "win32";
  const key = `${platform}\0${process.cwd()}\0${envValue(env, "PATH") ?? ""}\0${envValue(env, "PATHEXT") ?? ""}`;
  if (commandCache?.key === key && Date.now() - commandCache.at < COMMAND_CACHE_MS) return commandCache.directories;
  const directories: Array<Map<string, Command>> = [];
  const seen = new Set<string>();
  const entries = (envValue(env, "PATH") ?? "").split(windows ? ";" : ":")
    .map(path => path.trim().replace(/^"(.*)"$/u, "$1")).filter(Boolean);
  for (const directory of entries) {
    const dirKey = windows ? resolve(directory).toLowerCase() : resolve(directory);
    if (seen.has(dirKey)) continue;
    seen.add(dirKey);
    let listing: Dirent[];
    try { listing = readdirSync(directory, { withFileTypes: true }); }
    catch { directories.push(new Map()); continue; }
    const names = new Map<string, Command>();
    for (const entry of listing) {
      if (entry.isDirectory()) continue;
      // Windows names ignore case; other systems match them exactly, as `stat` did.
      const name = windows ? entry.name.toLowerCase() : entry.name;
      // First file of this name in the directory wins; later directories are separate maps.
      if (!names.has(name)) names.set(name, { path: resolve(directory, entry.name), regular: entry.isFile() });
    }
    directories.push(names);
  }
  commandCache = { key, at: Date.now(), directories };
  return directories;
}

function cliPaths(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const windows = platform === "win32";
  const directories = commandDirectories(env, platform);
  const extensions = (windows ? ["", ...(envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""])
    .map(extension => extension.toLowerCase());
  return (commands: readonly string[]): string | null => {
    // Directory, then command, then extension: an earlier folder's later command beats a later folder's earlier one.
    for (const names of directories) for (const command of commands) for (const extension of extensions) {
      const found = names.get(windows ? command.toLowerCase() + extension : command + extension);
      if (!found) continue;
      const path = found.path;
      if (!windows || !found.regular) {
        // `stat` follows a link to what it points at, which must be a file (and executable off Windows).
        try {
          const stat = statSync(path);
          if (!stat.isFile() || (!windows && (stat.mode & 0o111) === 0)) continue;
        } catch { continue; }
      }
      try { if (command === "copilot" && isCopilotLauncher(path)) continue; }
      catch { continue; }
      return path;
    }
    return null;
  };
}

function sessionCounts(location?: LocationOptions): Map<string, number> {
  const hooks = openHooksReadOnly(location);
  try {
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    return new Map(hooks?.all<{ agent: string; count: number }>(
      "SELECT agent,count(*) AS count FROM sessions WHERE last_seen_at>=? AND session_id NOT LIKE 'mex:%' GROUP BY agent", since,
    ).map(row => [row.agent, row.count]));
  } catch { return new Map(); }
  finally { hooks?.close(); }
}

export const AGENT_NAMES = Object.fromEntries(agents.map(({ id, name }) => [id, name])) as Record<AgentId, string>;

export function agentName(id: AgentId | "claude"): string {
  return AGENT_NAMES[id === "claude" ? "claude-code" : id];
}

export const LEARNING_AGENTS = ["claude-code", "claude", "codex", "gemini", "copilot"] as const;

export function detectAgents(options: DetectionOptions & { userHome?: string; includeSessions?: boolean } = {}): AgentStatus[] {
  const env = options.env ?? process.env;
  const find = cliPaths(env, options.platform ?? process.platform);
  const counts = options.includeSessions === false ? new Map<string, number>() : sessionCounts(options.location);
  const user = options.userHome ?? homedir();
  return agents.map(({ id, name, commands, hooks, runner }) => {
    const cli = find(commands);
    let installed = cli !== null;
    if (!installed && (id === "claude-code" || id === "codex")) {
      // Other agents' invalid settings overrides should not hide PATH results.
      const settingsEnv = id === "claude-code" ? { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR } : { CODEX_HOME: env.CODEX_HOME };
      try { installed = statSync(dirname(agentSettings(user, settingsEnv)[id])).isDirectory(); }
      catch { /* The desktop application's settings directory is absent. */ }
    }
    return {
      id, name, cli, installed, hooks: hooks && releaseAgent(id, env) ? "supported" : "none", sessions7d: counts.get(id) ?? 0,
      runner: "reason" in runner ? { ok: false, reason: runner.reason }
        : !cli ? { ok: false, reason: `install the ${name} command-line tool to run deep analysis` }
          : { ok: true, best: AGENT_MODELS[id]?.best ?? null, cheap: AGENT_MODELS[id]?.cheap ?? null, ...runner },
    };
  });
}

export type RunnableAgent = AgentStatus & { id: RunnableAgentId; runner: Runner };

export function runnableAgents(statuses: AgentStatus[]): RunnableAgent[] {
  return statuses.filter((status): status is RunnableAgent =>
    status.installed && status.runner.ok && Object.hasOwn(modelRunners, status.id)).sort((a, b) => b.sessions7d - a.sessions7d);
}
