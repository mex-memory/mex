/** Who ran this command: a person at a terminal, an agent, or a script (CI included). */
export type Caller = "person" | "agent" | "script";

/**
 * Variables the agents MEX supports set in the shells they start. Any one of them makes the
 * caller an agent. Names follow what each host injects into its shell tool (Claude Code,
 * Codex, Gemini CLI, Cursor's agent, Copilot CLI and its cloud and editor agents, OpenCode,
 * Kiro CLI, Antigravity), plus the cross-tool `AI_AGENT` convention. Devin sets no variable;
 * it runs without a terminal, so it is a script here, which gets the same treatment.
 */
export const AGENT_VARIABLES = [
  "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION",
  "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "COPILOT_CLI", "COPILOT_AGENT", "COPILOT_AGENT_SESSION_ID",
  "OPENCODE", "OPENCODE_CLIENT", "OPENCODE_SESSION_ID",
  "KIRO_AGENT_PATH",
  "ANTIGRAVITY_AGENT",
  "AI_AGENT",
] as const;

export interface CallerInput {
  env?: NodeJS.ProcessEnv;
  stdinTTY?: boolean;
  stdoutTTY?: boolean;
}

/** Variables CI services set; any one of them makes the caller a script. */
export const CI_VARIABLES = ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "TF_BUILD", "BUILDKITE", "CIRCLECI", "JENKINS_URL"] as const;

export function isCI(env: NodeJS.ProcessEnv = process.env): boolean {
  return CI_VARIABLES.some((key) => {
    const value = env[key]?.trim();
    if (key === "JENKINS_URL") return !!value;
    return value !== undefined && value !== "" && !["0", "false", "no"].includes(value.toLowerCase());
  });
}

export function isAgentCaller(env: NodeJS.ProcessEnv = process.env): boolean {
  return AGENT_VARIABLES.some((key) => {
    const value = env[key]?.trim();
    return value !== undefined && value !== "" && !["0", "false", "no", "off"].includes(value.toLowerCase());
  });
}

/**
 * One check for every command that must behave differently for agents and scripts.
 * An agent wins over a script: agents run commands without a terminal too.
 */
export function detectCaller(input: CallerInput = {}): Caller {
  const env = input.env ?? process.env;
  if (isAgentCaller(env)) return "agent";
  const stdinTTY = input.stdinTTY ?? process.stdin.isTTY === true;
  const stdoutTTY = input.stdoutTTY ?? process.stdout.isTTY === true;
  // TERM=dumb still has a person at the keyboard when both streams are terminals. A pipe does not.
  if (!stdinTTY || !stdoutTTY || isCI(env)) return "script";
  return "person";
}
