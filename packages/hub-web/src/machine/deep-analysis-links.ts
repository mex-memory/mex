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
  const count = run.outcome?.learned ?? 0;
  if (!count) return "Deep analysis found no new rules";
  return `Deep analysis finished: ${count.toLocaleString()} ${count === 1 ? "rule" : "rules"}`;
}

export function analysisResultDetail(run: MachineDeepRun) {
  const outcome = run.outcome;
  if (!outcome) return "";
  const { sources, dropped, trials } = outcome;
  const pending = run.rules.filter(rule => rule.status === "question" && rule.entryId).length;
  return [
    sources && `${sources.toLocaleString()} ${sources === 1 ? "source" : "sources"} read`,
    trials && `${trials.toLocaleString()} live`,
    pending && `${pending.toLocaleString()} ${pending === 1 ? "needs" : "need"} your input`,
    dropped && `${dropped.toLocaleString()} ${dropped === 1 ? "suggestion" : "suggestions"} not added`,
  ].filter(Boolean).join(" · ");
}
