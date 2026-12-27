import type { MachineUninstallResult } from "@mex/hub-contracts/machine";

const KEY = "mex-removed-outcome";
let current: MachineUninstallResult | undefined;

/** The uninstalling tab keeps what was removed, so its final page survives the stream closing and a reload. */
export function saveRemovedOutcome(outcome: MachineUninstallResult): void {
  current = outcome;
  try { window.sessionStorage.setItem(KEY, JSON.stringify(outcome)); } catch { /* This tab keeps it in memory. */ }
}

export function readRemovedOutcome(): MachineUninstallResult | undefined {
  if (current) return current;
  try {
    const saved = window.sessionStorage.getItem(KEY);
    const value = saved ? JSON.parse(saved) as Partial<MachineUninstallResult> : undefined;
    if (value?.removed === true && typeof value.dataPath === "string" && typeof value.programCommand === "string") {
      current = { removed: true, purged: value.purged === true, dataPath: value.dataPath, dataSize: Number(value.dataSize) || 0, programCommand: value.programCommand };
    }
  } catch { /* Nothing saved. */ }
  return current;
}

export function clearRemovedOutcome(): void {
  current = undefined;
  try { window.sessionStorage.removeItem(KEY); } catch { /* Nothing saved. */ }
}
