import { z } from "zod";
import { agentName } from "../model-runner/agents.js";

export const USAGE_LIMIT_WAIT = "The selected agent reached its usage limit.";
export const BACKGROUND_RESUME = " It also resumes on its own while the background process is running.";
export const usageLimitPause = z.object({
  agent: z.enum(["claude", "claude-code", "codex"]).optional(),
  kind: z.enum(["session", "weekly"]).optional(),
  resetsAt: z.number().finite().optional(),
  reportedTime: z.string().regex(/^\d{1,2}(?::\d{2})?(?:\s?[ap]m)?(?:\s*\([A-Za-z_+/-]{1,64}\))?$/iu).optional(),
});
export type UsageLimitPause = z.infer<typeof usageLimitPause>;

export function readUsageLimit(row: { kind: string; state: string; reason: string | null; checkpoint: string | null }): UsageLimitPause | undefined {
  if (row.kind !== "learn-deeper" || row.state !== "waiting" || row.reason !== USAGE_LIMIT_WAIT || !row.checkpoint) return undefined;
  try { return usageLimitPause.safeParse(JSON.parse(row.checkpoint).usageLimit).data; }
  catch { return undefined; }
}

export function usageLimitMessage(pause: UsageLimitPause, background = false): string {
  const agent = pause.agent ? agentName(pause.agent) : "The selected agent";
  const limit = pause.kind ? `${pause.kind} limit` : "usage limit";
  const date = pause.resetsAt === undefined ? undefined : new Date(pause.resetsAt);
  const reset = date && Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })
    : pause.reportedTime;
  return `${agent} reached its ${limit}.${reset ? ` Resets ${reset}.` : ""} Your work is saved.`
    + " Run `mex` again after it resets and deep analysis continues where it paused."
    + (background ? BACKGROUND_RESUME : "");
}
