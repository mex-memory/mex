import type { MachineProject, MachineReviewRow } from "@mex/hub-contracts/machine";

import type { MachineAgent } from "./types";

type Attention = { key: string; category: string; claim: string; reason: string };
export type AttentionCard = Attention & ({ type: "codex" } | { type: "missing"; repo: MachineProject });

export function reviewAttention(projects: readonly MachineProject[], agents?: readonly MachineAgent[]): AttentionCard[] {
  const cards: AttentionCard[] = projects.flatMap(repo => {
    const missing = repo.checkouts.filter(checkout => !checkout.exists);
    return missing.length ? [{
      type: "missing", repo, key: "missing:" + repo.id, category: "Repo folder missing",
      claim: `MEX can’t find a folder for ${repo.name}.`,
      reason: `Folder not found at ${missing[0].path}. Reconnect the drive or open repo settings.`,
    }] : [];
  });
  if (agents?.some(agent => agent.id === "codex" && agent.state === "needsApproval")) cards.push({
    type: "codex", key: "codex-approval", category: "Codex needs your approval",
    claim: "Codex hasn’t approved MEX’s hooks yet, so it skips them.",
    reason: "Type `/hooks` in Codex, or use Review hooks beside the message box in the Codex app. MEX can’t approve for you.",
  });
  return cards;
}

export function combineReviewRows(rows: readonly MachineReviewRow[], attention: readonly AttentionCard[], scoped: boolean) {
  return scoped ? [...rows, ...attention] : [...rows.slice(0, 1), ...attention, ...rows.slice(1)];
}
