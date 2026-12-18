import type { MachineSetupRun } from "@mex/hub-contracts/machine";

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
