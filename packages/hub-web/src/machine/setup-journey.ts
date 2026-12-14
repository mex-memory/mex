import type { MachineSetupRun } from "@mex/hub-contracts/machine";
import { dashboardPath } from "./routes";

export const setupStages = ["Choose repos", "Quick setup", "Questions", "Deep analysis", "Done"] as const;
export type SetupStage = typeof setupStages[number];
export type SetupJourney = ReadonlyArray<{ stage: SetupStage; href: string; detail?: string }>;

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

export function setupJourney(
  runs: readonly MachineSetupRun[] = [], questions: readonly { name: string; count: number }[] = [], search = "",
): SetupJourney {
  const active = runs.filter(setupAdvancing);
  const failed = runs.filter(setupBlocked);
  const count = questions.reduce((total, repo) => total + repo.count, 0);
  const asking = questions.filter(repo => repo.count > 0);
  const details = [
    runs.length ? `${runs.length} ${runs.length === 1 ? "repo" : "repos"}` : undefined,
    active.length === 1 ? active[0]!.name + " still running" : active.length > 1 ? `${active.length} repos still running`
      : failed.length ? `${failed.length} ${failed.length === 1 ? "repo needs" : "repos need"} your attention` : undefined,
    asking.length === 1 ? `${count} for ${asking[0]!.name}`
      : count ? `${count} questions across ${asking.length} repos` : undefined,
  ];
  const paths = ["/setup/choose", dashboardPath("quick"), dashboardPath("questions"), dashboardPath("deepOffer"), dashboardPath("ready")];
  return setupStages.map((stage, index) => ({ stage, href: paths[index] + search, detail: details[index] }));
}
