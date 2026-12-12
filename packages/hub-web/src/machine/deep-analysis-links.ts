import { dashboardPath } from "./routes";

export function deepOfferHref(repoId: string, search = "") {
  const params = new URLSearchParams(search);
  params.set("repo", repoId);
  return dashboardPath("deepOffer") + "?" + params;
}

export function minutesText(seconds: number) {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `About ${minutes.toLocaleString()} ${minutes === 1 ? "minute" : "minutes"}`;
}
