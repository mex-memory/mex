import { expect, it } from "vitest";
import { pendingReviews, savedCursor } from "../harvest/cursor.js";
import type { HarvestCursor } from "../harvest/types.js";

const window = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-30T00:00:00.000Z" };
const repository = { host: "github.com", slug: "example/transport" } as const;
const point = (id: string) => ({ id, at: "2026-11-16T00:00:00.000Z" });

it("retains unfinished groups and ordered ties when continuing a backfill", () => {
  const cursor: HarvestCursor = {
    sources: { merged: { newest: point("31"), oldest: point("23") } },
    backfill: { window, head: "a".repeat(40), next: 0, lanes: [
      { source: "merged", ready: [point("25")], remaining: [] },
    ], partial: [{ source: "merged", point: point("26"), emitted: ["thread:1"] }],
      boundary: {}, completed: {}, totals: {} },
  };
  const same = pendingReviews(cursor, window);
  expect(["21", "23", "25", "26", "31"].filter(id => same("merged", point(id)))).toEqual(["25", "26"]);
  const later = pendingReviews(cursor, { ...window, until: "2026-12-01T00:00:00.000Z" });
  expect(["21", "23", "25", "26", "31"].filter(id => later("merged", point(id)))).toEqual(["21", "25", "26"]);
  expect(later("closed", point("31"))).toBe(true);
  const shifted = pendingReviews(cursor, { since: "2026-11-02T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" });
  expect(["21", "23", "25", "26", "31"].filter(id => shifted("merged", point(id)))).toEqual(["21", "25", "26"]);
  expect(shifted("merged", { id: "26", at: window.since })).toBe(false);
});

it("does not apply a source cursor to another repository", () => {
  const cursor: HarvestCursor = { repository, sources: { merged: { newest: point("31"), oldest: point("23") } } };
  const reader = { setting: () => JSON.stringify(cursor) };
  expect(savedCursor(reader, "fixture", { ...repository, slug: "EXAMPLE/Transport" })).toEqual(cursor);
  expect(savedCursor(reader, "fixture", { ...repository, slug: "example/other" })).toBeUndefined();
});
