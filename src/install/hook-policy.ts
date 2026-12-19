import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { opendirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import { installPath, MAX_SETTINGS_BYTES, readSnapshot, snapshotBytes } from "./files.js";
import { settingsDocument, SettingsSyntaxError } from "./settings-document.js";
import { object } from "./settings.js";

export type SettingsObject = Record<string, unknown>;
export type GuardAgent = "claude-code" | "codex";
export type PolicyCause = "managed-hooks-only" | "repo-hooks-disabled" | "agent-hooks-disabled" | "codex-approval-required" | "codex-hook-disabled" | "codex-approval-unknown";
export interface PolicyProblem { code: PolicyCause; path: string; message: string; }

export function errorCode(error: unknown): string | undefined { return (error as NodeJS.ErrnoException).code; }
export function policyFile(path: string, format: "json" | "toml"): SettingsObject {
  try {
    const bytes = snapshotBytes(readSnapshot(installPath(path), MAX_SETTINGS_BYTES));
    if (!bytes) return {};
    const settings = format === "toml" ? parseToml(bytes.toString("utf8").replace(/^\uFEFF/u, "")) : settingsDocument(bytes).value;
    if (!object(settings)) throw new SettingsSyntaxError(1, "Expected a settings object.");
    return settings;
  } catch (error) {
    if (error instanceof TomlError) throw Object.assign(new SettingsSyntaxError(error.line, "Invalid TOML."), { path });
    throw Object.assign(error as Error, { path });
  }
}

function claudeManagedFiles(platform: NodeJS.Platform, dir?: string): string[] {
  const folder = dir ?? (platform === "win32" ? "C:\\Program Files\\ClaudeCode"
    : platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code");
  const dropIns = join(folder, "managed-settings.d");
  const extra: string[] = [];
  try {
    const reader = opendirSync(dropIns);
    try {
      for (let count = 0;; count++) {
        const entry = reader.readSync();
        if (!entry) break;
        if (count === 128) throw new Error("The managed settings directory exceeds the inspection limit.");
        if (entry.name.endsWith(".json") && !entry.name.startsWith(".")) extra.push(join(dropIns, entry.name));
      }
    } finally { reader.closeSync(); }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw Object.assign(error as Error, { path: dropIns });
  }
  return [join(folder, "managed-settings.json"), ...extra.sort()];
}

function featureOff(settings: SettingsObject): boolean {
  return object(settings.features) && (settings.features.hooks === false || settings.features.codex_hooks === false);
}

export function hookPolicy(agent: GuardAgent, path: string, settings: SettingsObject, platform: NodeJS.Platform,
  repoRoot?: string, managedDir?: string): { problem?: PolicyProblem; codexConfig?: SettingsObject } {
  const managed = (file: string): PolicyProblem => ({
    code: "managed-hooks-only", path: file, message: "Your organization's settings block MEX hooks. Only your administrator can change this.",
  });
  const repoOff = (file: string): PolicyProblem => ({
    code: "repo-hooks-disabled", path: file, message: "This repository turns hooks off. Review the hook setting in the repository configuration.",
  });
  if (agent === "claude-code") {
    for (const file of claudeManagedFiles(platform, managedDir)) {
      const policy = policyFile(file, "json");
      if (policy.allowManagedHooksOnly === true || policy.disableAllHooks === true) return { problem: managed(file) };
    }
    if (repoRoot) {
      for (const name of ["settings.local.json", "settings.json"]) {
        const file = join(repoRoot, ".claude", name);
        if (policyFile(file, "json").disableAllHooks === true) return { problem: repoOff(file) };
      }
    }
    return settings.disableAllHooks === true ? { problem: {
      code: "agent-hooks-disabled", path, message: "Claude Code's disableAllHooks setting is on. Turn it off in Claude Code to use MEX hooks.",
    } } : {};
  }
  const home = dirname(path);
  const system = managedDir ?? (platform === "win32" ? "C:\\ProgramData\\OpenAI\\Codex" : "/etc/codex");
  for (const file of new Set([join(system, "requirements.toml"), join(home, "requirements.toml")])) {
    const policy = policyFile(file, "toml");
    if (policy.allow_managed_hooks_only === true || featureOff(policy)) return { problem: managed(file) };
  }
  const file = join(home, "config.toml");
  const config = policyFile(file, "toml");
  if (repoRoot) {
    const repo = join(repoRoot, ".codex", "config.toml");
    if (featureOff(policyFile(repo, "toml"))) return { problem: repoOff(repo) };
  }
  return featureOff(config) ? { problem: {
    code: "agent-hooks-disabled", path: file, message: "Codex's hooks switch is off. Turn on hooks in Codex and review MEX's hooks with /hooks or Review hooks.",
  } } : { codexConfig: config };
}

export interface CodexRegistration { event: string; group: number; index: number; handler: SettingsObject; missing?: boolean; }
function codexEvent(event: string): string { return event.replace(/[A-Z]/gu, (letter, index) => (index ? "_" : "") + letter.toLowerCase()); }

/** Mirrors Codex 0.165's normalized hash for the command-only groups MEX installs. */
export function codexHookHash(event: string, handler: SettingsObject, platform: NodeJS.Platform): string {
  const command = platform === "win32" ? handler.commandWindows ?? handler.command : handler.command;
  const identity = {
    event_name: codexEvent(event),
    hooks: [{ async: false, command, timeout: handler.timeout, type: "command" }],
  };
  return "sha256:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function codexApproval(config: SettingsObject, path: string, registrations: readonly CodexRegistration[],
  platform: NodeJS.Platform, complete: boolean): PolicyProblem | undefined {
  const file = join(dirname(path), "config.toml");
  const unknown: PolicyProblem = { code: "codex-approval-unknown", path: file,
    message: "MEX couldn't read the hook approvals in this Codex profile. Check the hook settings in Codex." };
  if (config.hooks !== undefined && !object(config.hooks)) return unknown;
  const states = config.hooks?.state ?? {};
  if (!object(states)) return unknown;
  let pending = false;
  for (const { event, group, index, handler, missing } of registrations) {
    const tuple = `${path}:${codexEvent(event)}:${group}:${index}`;
    const state = states[tuple] ?? states["file:" + tuple];
    const hash = codexHookHash(event, handler, platform);
    const paused = object(state) && state.enabled === false && (!missing || state.trusted_hash === undefined || state.trusted_hash === hash);
    // A turned-off hook must not be restored, or folded into an approval prompt.
    if (paused) return { code: "codex-hook-disabled", path: file,
      message: "A MEX hook is turned off in this Codex profile. Review it with /hooks in the CLI or Review hooks in the app." };
    if (state !== undefined && (!object(state) || state.enabled !== undefined && typeof state.enabled !== "boolean"
      || state.trusted_hash !== undefined && typeof state.trusted_hash !== "string")) return unknown;
    if (complete && (!object(state) || state.trusted_hash !== hash)) pending = true;
  }
  return pending ? { code: "codex-approval-required", path: file,
    message: "Waiting for your approval in this Codex profile. Use /hooks in the CLI or Review hooks in the app. MEX can't approve hooks for you." } : undefined;
}

export interface PowerShellPolicy {
  script?: string;
  policy?: string;
  signature?: string;
  remote?: boolean;
  managed?: boolean;
}

export function readPowerShellPolicy(program: string, env: NodeJS.ProcessEnv): PowerShellPolicy | undefined {
  // Fixed probe. Never execute the configured hook or script, or change execution policy.
  const script = `
    $command = Get-Command -Name $env:MEX_HOOK_GUARD_PROGRAM -ErrorAction SilentlyContinue
    if ($command.CommandType -ne 'ExternalScript') { return }
    $path = $command.Path
    $zone = Get-Content -LiteralPath $path -Stream Zone.Identifier -ErrorAction SilentlyContinue
    @{ script = $path; policy = (Get-ExecutionPolicy).ToString();
       signature = (Get-AuthenticodeSignature -LiteralPath $path).Status.ToString();
       remote = ([bool]($zone -match 'ZoneId=[34]') -or $path.StartsWith('\\\\'));
       managed = ((Get-ExecutionPolicy -Scope MachinePolicy) -ne 'Undefined' -or
                  (Get-ExecutionPolicy -Scope UserPolicy) -ne 'Undefined') } | ConvertTo-Json -Compress
  `;
  const root = process.env.SystemRoot || "C:\\Windows";
  const powershell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...env, MEX_HOOK_GUARD_PROGRAM: program }, encoding: "utf8", windowsHide: true, timeout: 1200, maxBuffer: 4096,
  });
  if (result.status !== 0 || !result.stdout?.trim()) return undefined;
  try { return JSON.parse(result.stdout) as PowerShellPolicy; } catch { return undefined; }
}

export function blockedPowerShell(policy: PowerShellPolicy | undefined): string | undefined {
  if (!policy?.script?.toLowerCase().endsWith(".ps1")) return undefined;
  const fix = policy.policy === "Restricted"
    ? "use a signed executable or, if permitted, run Set-ExecutionPolicy -Scope CurrentUser RemoteSigned"
    : policy.signature !== "Valid" && policy.policy === "AllSigned" ? "use a script signed by a trusted publisher"
      : policy.signature !== "Valid" && policy.policy === "RemoteSigned" && policy.remote
        ? "use a signed script, or use Unblock-File -LiteralPath on the script after verifying its source" : undefined;
  if (!fix) return undefined;
  return policy.managed
    ? `PowerShell's ${policy.policy} policy blocks the Codex hook script. Ask your administrator for an approved hook runner.`
    : `PowerShell's ${policy.policy} policy blocks the Codex hook script. To fix it, ${fix}.`;
}
