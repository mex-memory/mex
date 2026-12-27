import { expect, it } from "vitest";
import type { LearningPlan } from "../plan.js";
import type { RecentFinding } from "../recent-decisions.js";
import { recentProposal } from "../recent-publication.js";
import { citedRecentReason } from "../recent-reason.js";

function finding(why: string, text = "Existing invoices cannot lose their currency."): RecentFinding {
  const at = "2026-03-12T00:00:00.000Z";
  return { headline: "Billing guidance", why, for_agent: "Keep the currency of existing invoices.", kind: "decided",
    scope: "files", date: at, support: 1, evidence: [{ source: "s1", quote: text }],
    citations: [{ quote: text, source: { id: "s1", at, kind: "closed", pull: 9, where: "thread", text, cite: true,
      hash: "sha256:" + "1".repeat(64), node: "node1", writeVerified: true, link: "https://github.com/org/repo/pull/9",
      paths: ["billing.ts"], path: "billing.ts" } }] };
}

it("omits an unsupported historical reason without changing the advice, proof or old jobs", () => {
  const reason = "Existing invoices cannot lose their currency.";
  const item = finding(reason + " The pull request was later closed because of inactivity.");
  const proposal = (enabled = false) => recentProposal(item, { source: { host: "github.com", slug: "org/repo" } } as LearningPlan,
    { id: "test", version: "test" }, () => true, true, enabled)!;
  const old = proposal(), next = proposal(true);
  expect(old.proposal.text).toBe(item.for_agent + "\n\n" + item.why);
  expect(next.proposal).toEqual({ ...old.proposal, text: item.for_agent + "\n\n" + reason });
  expect(next.groups).toEqual(old.groups);
  expect(next.links).toEqual(old.links);
  expect(citedRecentReason(finding("PR #9 was closed as a duplicate.")).why).toBe("");
});

it("keeps a documented explanation, another pull, a bare status and an operational qualifier", () => {
  const direct = finding("PR #9 was closed as a duplicate.", "This is a duplicate of the earlier proposal.");
  expect(citedRecentReason(direct)).toBe(direct);
  for (const why of [
    "The PR was closed.", "PR #10 was closed for inactivity.", "This MR was closed because it should only target staging.",
    "The account was closed as inactive.", "The PR was closed due to inactivity. Check historical invoices first.",
  ]) {
    const item = finding(why);
    expect(citedRecentReason(item)).toBe(item);
  }
});
