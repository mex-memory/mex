import type { KnowledgeAudience, KnowledgeKind } from "./types";

export const kindLabels = {
  rule: "Rule",
  recipe: "Recipe",
  decision: "Decision",
  pitfall: "Pitfall",
  procedure: "Procedure",
  fact: "Fact",
  hint: "Hint",
} satisfies Record<KnowledgeKind, string>;

export const audienceLabels = {
  onlyYou: "Personal",
  team: "Team",
  hint: "Personal",
} satisfies Record<KnowledgeAudience, string>;

export const knowledgeSourceLabels = {
  notes: "Your notes",
  reviews: "From reviews",
  code: "From the code",
  ruleFiles: "Rule files",
  memory: "Agent memory",
} as const;

export const ruleAgentLabels = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  copilot: "Copilot",
  gemini: "Gemini",
  opencode: "OpenCode",
};

export function scopeLabel(scope: readonly string[]) {
  if (scope.length !== 1) return scope.join(", ");
  if (scope[0] === "**") return "Whole repo";
  return scope[0].match(/^([^*?\[\]{}!]+)\/\*\*$/u)?.[1] ?? scope[0];
}

export function scopePatterns(patterns: string[]) {
  const cleaned = [...new Set(patterns.map((pattern) => pattern.trim()).filter(Boolean))];
  return cleaned.length ? cleaned : ["**"];
}
