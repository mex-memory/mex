import { AI_TOOLS, type AiTool } from "./types.js";

export interface AgentCommand {
  readonly command: string;
  readonly args: string[];
  /** Extra environment for the child, on top of the parent's. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Providers recognized by the shared transcript parser. */
export type BackgroundAgentTool = "claude" | "codex" | "cursor" | "copilot" | "opencode";

export function buildAgentCommand(tool: AiTool, instruction: string): AgentCommand | null {
  const meta = AI_TOOLS[tool];
  if (meta.cli === null) return null;
  return { command: meta.cli, args: [...meta.promptFlag, instruction] };
}
