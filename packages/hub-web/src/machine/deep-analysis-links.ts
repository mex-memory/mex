import { dashboardPath } from "./routes";
import type { MachineDeepRun } from "@mex/hub-contracts/machine";

export function deepOfferHref(repoId: string, search = "") {
  const params = new URLSearchParams(search);
  params.set("repo", repoId);
  return dashboardPath("deepOffer") + "?" + params;
}

export function minutesText(seconds: number) {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `About ${minutes.toLocaleString()} ${minutes === 1 ? "minute" : "minutes"}`;
}

export function analysisResultTitle(run: MachineDeepRun) {
  const count = run.outcome?.learned ?? 0;
  if (!count) return "Deep analysis found no new rules";
  return `Deep analysis finished: ${count.toLocaleString()} ${count === 1 ? "rule" : "rules"}`;
}

export function analysisResultDetail(run: MachineDeepRun) {
  const outcome = run.outcome;
  if (!outcome) return "";
  const { sources, dropped, trials } = outcome;
  const counts = [
    sources && `${sources.toLocaleString()} ${sources === 1 ? "source" : "sources"} read`,
    trials && `${trials.toLocaleString()} live as trials`,
    dropped && `${dropped.toLocaleString()} ${dropped === 1 ? "candidate" : "candidates"} dropped`,
  ].filter(Boolean).join(" · ");
  return run.state === "done with gaps" ? [counts, "Some checks couldn’t finish."].filter(Boolean).join(". ") : counts;
}
