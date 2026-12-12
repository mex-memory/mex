import type { MachineReviewRow } from "@mex/hub-contracts/machine";
import { repoPrefix } from "./routes";
import type { HomeOverview } from "./types";

export type ReviewRow = MachineReviewRow;

const categories = {
  share: "Ready to share with your team",
  changed: "The code changed",
  doubtful: "Deep analysis wasn’t sure",
  noise: "A rule was getting in the way",
  age: "This rule hasn’t been checked recently",
  report: "A rule needs a look",
  question: "Skipped setup question",
  dataConflict: "Two MEX data folders",
  rulePreview: "A rule file change needs your approval",
};

export function reviewCategory(row: Partial<Pick<ReviewRow, "category" | "checkedByModel" | "contradiction">>) {
  return row.contradiction && row.category !== "doubtful" ? "Two notes disagree"
    : categories[row.category ?? (row.checkedByModel ? "changed" : "share")];
}

export function reviewChoices(row: Pick<ReviewRow, "claim" | "contradiction">) {
  const current = row.contradiction?.current;
  const port = /^(.*\bport )`?([0-9]{1,5})`?([.!]?)$/iu;
  const fresh = port.exec(row.claim);
  const old = current?.length === 1 ? port.exec(current[0].claim) : null;
  if (fresh && old && fresh[1].toLowerCase() === old[1].toLowerCase()
    && fresh[2] !== old[2] && [fresh, old].every(match => Number(match[2]) > 0 && Number(match[2]) <= 65535)) {
    return { use: "Use " + fresh[2], keepCurrent: "Keep " + old[2] };
  }
  return { use: "Use the new one", keepCurrent: "Keep the old one" };
}

export { repoPrefix } from "./routes";

export function reviewHref(repoId?: string, cardKey?: string, search = "") {
  return repoPrefix(repoId) + "/knowledge/review" + (cardKey ? "/" + encodeURIComponent(cardKey) : "") + search;
}

export function orderReviewRows(rows: readonly ReviewRow[]) {
  return [...rows].sort((a, b) => Number(Boolean(b.contradiction)) - Number(Boolean(a.contradiction))
    || Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.key.localeCompare(b.key));
}

export function reviewCount(overview?: HomeOverview, repoId?: string) {
  const counts = overview?.needsCount;
  return repoId ? counts?.[repoId]?.count ?? 0 : Object.values(counts ?? {}).reduce((total, { count }) => total + count, 0);
}
