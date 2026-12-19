import type { MachineRepoSetup, MachineSetupRun } from "@mex/hub-contracts/machine";

export function setupInProgress(run: MachineSetupRun) {
  return run.state === "queued" || run.state === "running" || run.state === "waiting";
}

export function setupNeedsHelp(run: MachineSetupRun) {
  return run.state === "failed" || run.state === "needsYou";
}

export function setupAdvancing(run: MachineSetupRun) {
  return run.state === "queued" || run.state === "running";
}

export function setupBlocked(run: MachineSetupRun) {
  return setupNeedsHelp(run) || run.state === "waiting";
}

/** A finished job alone doesn't tell us if its checkout is still usable. */
export function scanResult(run: MachineSetupRun, repo: MachineRepoSetup | undefined, checking: boolean, unread: boolean) {
  if (setupBlocked(run)) return "blocked";
  if (repo?.missingCheckout && repo.checkout === run.path && !checking && !unread) return "missing";
  if (setupAdvancing(run)) return "active";
  if (checking) return "checking";
  if (unread || !repo || repo.checkout !== run.path) return "unavailable";
  if (run.state === "doneWithGaps" || run.steps.some(step => step.state === "gaps" || step.state === "failed")) return "gaps";
  return "done";
}
