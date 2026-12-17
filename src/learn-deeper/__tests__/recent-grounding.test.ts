import { expect, it, vi } from "vitest";
import { groundedRecent } from "../recent-grounding.js";
import { recentInput, type RecentFinding, type RecentPull, type RecentSource } from "../recent-decisions.js";

function file(text?: string) {
  return { has: () => true, readMany: vi.fn(async (paths: readonly string[]) => paths.map(() => text)) };
}

function decision(text: string, claim: string, source: Partial<RecentSource> = {}): RecentFinding {
  const at = "2026-03-12T00:00:00.000Z";
  return { headline: "Billing guidance", why: "Preserve existing invoices.", for_agent: claim, kind: "decided", scope: "files",
    date: at, support: 1, evidence: [{ source: "s1", quote: text }],
    citations: [{ quote: text, source: { id: "s1", at, kind: "merged", pull: 9, where: "thread", text, cite: true,
      node: "node1", link: "https://example.com/pull/9", paths: ["billing.ts"], path: "billing.ts", ...source } }] };
}

it("checks a named field in the cited file without guessing a replacement from another layer", async () => {
  const item = decision("Use a direct invoiceId field here.", "Keep the invoiceId field on the payment.");
  const tree = file("  _invoiceId: { type: ObjectId },");
  expect(await groundedRecent([item], tree)).toEqual([]);
  expect(tree.readMany).toHaveBeenCalledWith(["billing.ts"]);
  expect(await groundedRecent([item], file("  _invoiceId: number\n  invoiceId?: string"))).toEqual([item]);
  expect(await groundedRecent([item], file("  invoiceId: String"))).toEqual([item]);
  expect(await groundedRecent([item], file())).toEqual([]);
  expect(await groundedRecent([item], file("  invoiceId2: String"))).toEqual([item]);
  const independent = { ...item, for_agent: "Write a flat invoice reference." };
  expect(await groundedRecent([independent], tree)).toEqual([independent]);
  expect(tree.readMany).toHaveBeenCalledTimes(1);
});

it("keeps a concern separate from an adopted decision", async () => {
  const tree = file();
  const claim = "Stop carrying billing settings across accounts.";
  const risk = decision("Changing accounts might break the billing view.", claim);
  const concern = decision("The preferences are copied, but shouldn't be.", claim, { node: "reply" });
  const combined = { ...risk, citations: [...risk.citations, ...concern.citations] };
  expect(await groundedRecent([combined], tree)).toEqual([]);
  const agreed = decision("We agreed to keep these settings separate.", claim, { node: "agreement" });
  const confirmed = { ...combined, citations: [...combined.citations, ...agreed.citations] };
  expect(await groundedRecent([confirmed], tree)).toEqual([confirmed]);
  expect(tree.readMany).not.toHaveBeenCalled();
});

it("two excerpts of a single corrected example do not mandate a general implementation", async () => {
  const example = decision("This example is wrong.\n```ts\ntax: 0\n```", "Use a tax of zero on all invoices.");
  const repeated = { ...example, citations: [...example.citations, ...example.citations] };
  expect(await groundedRecent([repeated], file())).toEqual([]);
  const focused = { ...example, for_agent: "Use zero in the tax-exempt invoice example." };
  expect(await groundedRecent([focused], file())).toEqual([focused]);
});

it("keeps an actionable request without asserting that a rollback happened", async () => {
  const claim = "Keep the existing rounding mode.";
  const request = { ...decision("Please revert the rounding change.", claim), why: "The rounding change was reverted." };
  const done = { ...decision("We reverted the rounding change.", claim), why: request.why };
  expect(await groundedRecent([request, done], file())).toEqual([{ ...request, why: "" }, done]);
  expect(request.why).toBeTruthy();
});

it("identifies a preference while preserving the original evidence", async () => {
  const draft = decision("I think invoiceKey is better than invoice.", "Name the option invoiceKey.");
  expect(await groundedRecent([draft], file())).toEqual([{ ...draft, headline: "Review preference" }]);
});

it("keeps the forge merge identity local and out of the writer prompt", () => {
  const at = "2026-03-12T00:00:00.000Z", until = "2026-03-15T00:00:00.000Z";
  const pull: RecentPull = { source: "merged", point: { at, id: "9" }, paths: ["billing.ts"], title: "Adjust rounding",
    texts: [{ at, cite: true, where: "thread", text: "Keep the current rounding policy.", path: "billing.ts" }] };
  const merge = "a".repeat(40);
  const next = recentInput([{ ...pull, merge }], [], until, true, true, true);
  expect(next.prompt).toBe(recentInput([pull], [], until, true, true, true).prompt);
  expect([...next.sources.values()].find(x => x.cite)?.merge).toBe(merge);
});
