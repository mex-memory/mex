import { dashboardPath } from "./routes";
import type { MachineDeepRun } from "@mex/hub-contracts/machine";

export function deepOfferHref(repoId: string, search = "") {
  const params = new URLSearchParams(search);
  params.set("repo", repoId);
  return dashboardPath("deepOffer") + "?" + params;
}

export function proposalSearch(search: string) {
  const params = new URLSearchParams(search);
  params.set("status", "proposed");
  return "?" + params;
}

export function analysisResultTitle(run: MachineDeepRun) {
  if (run.recovery) return "Deep analysis stopped early";
  return run.outcome?.learned === 0 ? "Deep analysis found no new rules" : "Deep analysis finished";
}

export function analysisResultDetail(run: MachineDeepRun) {
  if (!run.outcome) return "";
  const { sources, trials } = run.outcome;
  return [
    trials && `${trials.toLocaleString()} ${trials === 1 ? "rule" : "rules"} added automatically`,
    sources && `${sources.toLocaleString()} ${sources === 1 ? "source" : "sources"} read`,
  ].filter(Boolean).join(" · ");
}

// Examples can reference a suggestion that was declined or never published.
export function liveExamples(run: MachineDeepRun) {
  const live = new Map(run.rules.filter(rule => rule.status === "trial" && rule.entryId).map(rule => [rule.entryId, rule.text]));
  return (run.wouldFire ?? []).flatMap(example => {
    const text = live.get(example.entryId);
    return text ? [{ ...example, text }] : [];
  });
}
