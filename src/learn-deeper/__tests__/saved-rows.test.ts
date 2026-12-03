import { expect, it } from "vitest";
import { Gaps } from "../harvest/evidence.js";
import { changes } from "../harvest/forge.js";

it("reads a saved review from the record without keeping it in the walk cache", async () => {
  const at = "2026-06-01T00:00:00.000Z";
  const row = {
    number: 7, mergedAt: at, title: "Use the adapter", body: "Use the stable call.",
    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false }, totalCount: 0 },
    comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
    reviews: { nodes: [], pageInfo: { hasPreviousPage: false } },
    files: { nodes: [], pageInfo: { hasNextPage: false } },
  };
  const cache = { rows: new Map<string, Record<string, unknown> | null>(), flights: new Map<string, Promise<void>>() };
  let reads = 0;
  const client = {
    repo: { host: "github.com" as const, slug: "example/repo" },
    anonymous: false,
    changeRows: cache,
    savedChange: (key: string) => { reads += 1; return key === "merged:7" ? row : undefined; },
    get: async () => { throw new Error("no network"); },
    graphql: async () => { throw new Error("no network"); },
  };
  const item = { source: "merged" as const, point: { id: "7", at } };
  const gaps = new Gaps();
  const first = await changes(client, [item], gaps, () => false);
  const second = await changes(client, [item], gaps, () => false);
  expect(first.map(change => change.row.number)).toEqual([7]);
  expect(second.map(change => change.row.number)).toEqual([7]);
  expect(reads).toBe(2);
  expect(cache.rows.size).toBe(0);
  expect(gaps.list()).toEqual([]);
});
