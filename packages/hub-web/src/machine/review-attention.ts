import type { MachineHookGuard, MachineHookGuardNeed, MachineProject, MachineReviewRow } from "@mex/hub-contracts/machine";

import { hookCardText } from "./hook-cards";
import type { MachineAgent } from "./types";

type Attention = { key: string; category: string; claim: string; reason: string };
export type AttentionCard = Attention & (
  | { type: "codex" }
  | { type: "missing"; repo: MachineProject }
  | { type: "hook"; need: MachineHookGuardNeed }
);

/**
 * Cards only the person can answer. Review's count and Home's top three read this one list.
 * Each card comes from current state, so it clears itself when its cause is gone, and an answer
 * given in the terminal (`mex doctor hooks`) removes it on the next live update.
 */
export function reviewAttention(projects: readonly MachineProject[], agents?: readonly MachineAgent[], hookGuard?: MachineHookGuard): AttentionCard[] {
  const cards: AttentionCard[] = projects.flatMap(repo => {
    const missing = repo.checkouts.filter(checkout => !checkout.exists);
    return missing.length ? [{
      type: "missing", repo, key: "missing:" + repo.id, category: "Repo folder missing",
      claim: `MEX can’t find a folder for ${repo.name}.`,
      reason: `Folder not found at ${missing[0].path}. Reconnect the drive or open repo settings.`,
    }] : [];
  });
  const approval = agents?.some(agent => agent.id === "codex" && agent.state === "needsApproval")
    || hookGuard?.needsYou.some(need => need.agent === "codex" && need.code === "codex-approval-required");
  if (approval) {
    const text = hookCardText({ agent: "codex", code: "codex-approval-required", message: "", fixable: false });
    cards.push({ type: "codex", key: "codex-approval", ...text });
  }
  // The engine already merges a repeating problem into one question per cause. Merge again
  // across agents' reads, so the same cause never shows twice.
  const seen = new Set<string>();
  for (const need of hookGuard?.needsYou ?? []) {
    if (need.code === "codex-approval-required") continue;
    const key = "hook:" + need.agent + ":" + need.code + ":" + (need.errorCode ?? "");
    if (seen.has(key)) continue;
    seen.add(key);
    cards.push({ type: "hook", need, key, ...hookCardText(need) });
  }
  return cards;
}

export function combineReviewRows(rows: readonly MachineReviewRow[], attention: readonly AttentionCard[], scoped: boolean) {
  return scoped ? [...rows, ...attention] : [...rows.slice(0, 1), ...attention, ...rows.slice(1)];
}
