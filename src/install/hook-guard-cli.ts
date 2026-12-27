import { mexHomeDir } from "../global-config.js";
import { cliEntryPath } from "../hooks/shim/launcher.js";
import { GUARD_NAMES, GUARDED_AGENTS, type HookDiagnosisOptions } from "./hook-diagnosis.js";
import { currentGuardRecords, readHookGuardRecords, resolveHookRestore, type HookGuardNeed } from "./hook-guard.js";
import type { GuardAgent } from "./hook-policy.js";

export interface HookGuardCliOptions {
  putBack?: string;
  leaveOff?: string;
  json?: boolean;
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  entry?: string;
  /** Test seam: where the agents' settings live (defaults to this user's real folders). */
  diagnosis?: Partial<Omit<HookDiagnosisOptions, "home" | "env">>;
  write?: (line: string) => void;
}

const AGENT_WORDS: Record<string, GuardAgent> = { "claude-code": "claude-code", claude: "claude-code", codex: "codex" };

function agentOf(value: string): GuardAgent {
  const agent = AGENT_WORDS[value.trim().toLowerCase()];
  if (!agent) throw new Error(`Unknown agent "${value}". Use claude-code or codex.`);
  return agent;
}

function fixLine(need: HookGuardNeed): string {
  const where = need.path ? ` (${need.path}${need.line ? `, line ${need.line}` : ""})` : "";
  const next = need.code === "removed-again"
    ? `Run mex doctor hooks --put-back ${need.agent} or --leave-off ${need.agent}.`
    : need.actions.includes("repair") ? "Run mex install to repair them." : "";
  return `! ${GUARD_NAMES[need.agent]}: ${need.message}${where}${next ? " " + next : ""}`;
}

/**
 * The terminal path for the dashboard's hook cards (D6): list what needs you, and answer
 * "MEX's hooks were removed again" with Put back or Leave off. Repair is `mex install`.
 */
export async function runHookGuardCli(options: HookGuardCliOptions = {}): Promise<void> {
  const write = options.write ?? ((line: string) => console.log(line));
  const home = options.home ?? mexHomeDir();
  const env = options.env ?? process.env;
  if (options.putBack && options.leaveOff) throw new Error("Choose either --put-back or --leave-off.");
  const answer = options.putBack ? { agent: agentOf(options.putBack), action: "put-back" as const }
    : options.leaveOff ? { agent: agentOf(options.leaveOff), action: "leave-off" as const } : undefined;
  if (answer) {
    const question = readHookGuardRecords({ ...options.diagnosis, home, env }).needsYou.find(need => need.agent === answer.agent && need.code === "removed-again");
    if (!question) {
      const message = `${GUARD_NAMES[answer.agent]} has no open question about its hooks.`;
      if (options.json) write(JSON.stringify({ resolved: false, message }));
      else write(message);
      return;
    }
    const resolved = await resolveHookRestore(answer.agent, question.id, answer.action, {
      ...options.diagnosis, home, env, entry: options.entry ?? cliEntryPath(), now: options.now, trigger: "command",
    });
    const message = !resolved ? "MEX couldn't apply that. Run mex doctor hooks to see what needs you now."
      : answer.action === "put-back" ? `Put back ${GUARD_NAMES[answer.agent]}'s MEX hooks.`
        : `Left ${GUARD_NAMES[answer.agent]}'s MEX hooks off. MEX won't put them back until you run mex install.`;
    if (options.json) write(JSON.stringify({ resolved, message }));
    else write(message);
    if (!resolved) process.exitCode = 1;
    return;
  }
  const records = currentGuardRecords({ ...options.diagnosis, home, env, entry: options.entry });
  if (options.json) {
    write(JSON.stringify({ needsYou: records.needsYou, activity: records.activity.slice(0, 10) }, null, 2));
    return;
  }
  if (!records.needsYou.length) write(`Hooks: nothing needs you (${GUARDED_AGENTS.map(agent => GUARD_NAMES[agent]).join(", ")} checked).`);
  for (const need of records.needsYou) write(fixLine(need));
  for (const item of records.activity.slice(0, 3)) write(`  ${item.at.slice(0, 16).replace("T", " ")} UTC · ${item.message}`);
}
