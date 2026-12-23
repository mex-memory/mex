export const MODEL_AGENTS = ["claude", "codex", "gemini", "copilot"] as const;
export type ModelAgent = typeof MODEL_AGENTS[number];
/**
 * cheap/best follow the user's model setup. maintenance is the pinned model for
 * background knowledge maintenance (the judge and its check repair): it ignores
 * the setup and never falls back to the best model.
 */
export type ModelRole = "cheap" | "best" | "maintenance";
export type ModelSetup = "mixed" | "best-only";
type ModelEntry = Readonly<{ cheap: string | null; cheapEffort?: string; best: string | null; bestEffort?: string;
  maintenance?: string; maintenanceEffort?: string }>;
export type ModelTable = Readonly<Record<"claude" | "codex", ModelEntry> & Partial<Record<"gemini" | "copilot", ModelEntry>>>;

/** Model names and effort levels belong in this replaceable table. */
export const DEFAULT_MODELS = Object.freeze({
  claude: Object.freeze({ cheap: "haiku", cheapEffort: "medium", best: "opus", bestEffort: "medium",
    maintenance: "claude-haiku-5-5", maintenanceEffort: "high" }),
  codex: Object.freeze({ cheap: "gpt-6-luna", cheapEffort: "high", best: "gpt-6.2-sol", bestEffort: "medium",
    maintenance: "gpt-6-luna", maintenanceEffort: "high" }),
  gemini: Object.freeze({ cheap: "flash", best: "pro" }),
  copilot: Object.freeze({ cheap: null, best: null }),
}) satisfies ModelTable;

/**
 * A cheap and a best model for every agent MEX supports (plan sheet 16).
 * null means "the agent's own default": the agent has no model flag, or the
 * name is not confirmed yet. Names never live in runner logic.
 *
 * Read 15 Nov 2026 (OSS-49):
 * - Gemini CLI: `gemini -p --model <name>` accepts the aliases `flash` and `pro`.
 * - Cursor: `agent -p --model <slug>`; slugs depend on the account
 *   (`agent models`), so both stay null until release-03-T1 lists them.
 * - Antigravity: `agy -p` documents no model flag; the app's choice is used.
 * Copilot, OpenCode, Devin and Kiro are added by OSS-48.
 */
export type AgentModelTable = Readonly<Record<string, ModelEntry>>;
export const AGENT_MODELS: AgentModelTable = Object.freeze({
  "claude-code": DEFAULT_MODELS.claude,
  codex: DEFAULT_MODELS.codex,
  cursor: Object.freeze({ cheap: null, best: null }),
  antigravity: Object.freeze({ cheap: null, best: null }),
  gemini: DEFAULT_MODELS.gemini,
  copilot: DEFAULT_MODELS.copilot,
});

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
export interface ModelSelection { role?: ModelRole; setup?: ModelSetup; models?: ModelTable; }
export function selectModelSettings(agent: ModelAgent, selection: ModelSelection = {}): { model: string; effort?: string } {
  const { role = "best", setup = "mixed" } = selection;
  const models: ModelTable = selection.models ?? DEFAULT_MODELS;
  if (!MODEL_AGENTS.includes(agent) || (role !== "cheap" && role !== "best" && role !== "maintenance")
    || (setup !== "mixed" && setup !== "best-only")) throw new Error("Invalid model selection.");
  const entry = models[agent];
  if (role === "maintenance") {
    // Pinned: no setup promotion and no fallback. An agent without one cannot run maintenance.
    const model = entry?.maintenance;
    if (typeof model !== "string" || !MODEL_NAME.test(model) || entry?.maintenanceEffort !== "high") throw new Error("Invalid model table entry.");
    return { model, effort: entry.maintenanceEffort };
  }
  const selectedRole = setup === "mixed" && role === "cheap" && entry?.cheap != null ? "cheap" : "best";
  const model = entry?.[selectedRole];
  if (model === null && agent === "copilot") return { model: "default" };
  if (typeof model !== "string" || !MODEL_NAME.test(model)) throw new Error("Invalid model table entry.");
  return { model, effort: selectedRole === "cheap" ? entry?.cheapEffort : entry?.bestEffort };
}

export function selectModel(agent: ModelAgent, selection?: ModelSelection): string {
  return selectModelSettings(agent, selection).model;
}
