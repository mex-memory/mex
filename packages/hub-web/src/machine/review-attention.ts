import type { MachineHookGuard, MachineHookGuardNeed, MachineProject, MachineReviewRow } from "@mex/hub-contracts/machine";

import { hookCardText } from "./hook-cards";
import type { MachineAgent } from "./types";

type Attention = { key: string; category: string; claim: string; reason: string };
export type AttentionCard = Attention & (
  | { type: "codex" }
  | { type: "missing"; repo: MachineProject }
  | { type: "hook"; need: MachineHookGuardNeed; answered?: "put-back" | "leave-off" }
);

/** An answer given on this page; its card stays with a short note until the next hook check. */
export interface AnsweredHook { need: MachineHookGuardNeed; action: "put-back" | "leave-off" }

/**
 * Cards only the person can answer. Review's count and Home's top three read this one list.
 * Each card comes from current state, so it clears itself when its cause is gone, and an answer
 * given in the terminal (`mex doctor hooks`) removes it on the next live update.
 */
export function reviewAttention(projects: readonly MachineProject[], agents?: readonly MachineAgent[], hookGuard?: MachineHookGuard,
  answered: readonly AnsweredHook[] = []): AttentionCard[] {
  const cards: AttentionCard[] = projects.flatMap(repo => {
    const missing = repo.checkouts.filter(checkout => !checkout.exists);
    return missing.length ? [{
      type: "missing", repo, key: "missing:" + repo.id, category: "Repo folder missing",
      claim: `mex can’t find a folder for ${repo.name}.`,
      reason: `Folder not found at ${missing[0].path}. Reconnect the drive or open repo settings.`,
    }] : [];
  });
  const codex = agents?.find(agent => agent.id === "codex");
  const approval = codex ? codex.state === "needsApproval" && codex.trust === "needsApproval"
    : hookGuard?.needsYou.some(need => need.agent === "codex" && need.code === "codex-approval-required");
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
  for (const { need, action } of answered) {
    const key = "hook:" + need.agent + ":" + need.code + ":" + (need.errorCode ?? "");
    // A new question for the same agent replaces the note.
    if (seen.has(key) || hookGuard?.needsYou.some(open => open.agent === need.agent && open.code === need.code)) continue;
    seen.add(key);
    cards.push({ type: "hook", need, key, answered: action, ...hookCardText(need) });
  }
  return cards;
}

/** Cards still waiting for an answer; an answered card only shows its note. */
export function waitingAttention(cards: readonly AttentionCard[]): number {
  return cards.filter(card => card.type !== "hook" || !card.answered).length;
}

export function combineReviewRows(rows: readonly MachineReviewRow[], attention: readonly AttentionCard[], scoped: boolean) {
  return scoped ? [...rows, ...attention] : [...rows.slice(0, 1), ...attention, ...rows.slice(1)];
}
