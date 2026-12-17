import { expect, it } from "vitest";
import { entry } from "../../knowledge/__tests__/fixtures.js";
import type { KnowledgeEntry } from "../../knowledge/entry.js";
import { overlappingPrior } from "../prior-overlap.js";
import { candidate, fixtureNorm, observation } from "./fixtures/observations.js";

const id = (i: number) => "mx_deep" + i.toString(16).padStart(32, "0");
function prior(i: number, over: Partial<KnowledgeEntry["mex"]> = {}, refused = false) {
  const claim = `Follow fixture policy ${i}.`;
  return { id: id(i), claim, refused, entry: entry(id(i), {
    scope: [`fixtures/area${i}.ts`], source: { type: "docs", ref: `fixtures/guide${i}.md`, producer: "learn-deeper" }, ...over }, claim) };
}

// The pipeline lists refused rules first, then the newest. The matches here are the oldest.
function store() {
  const unrelated = Array.from({ length: 300 }, (_, i) => prior(i + 10));
  return [...unrelated,
    prior(1, { scope: ["src/queue.ts"] }),
    prior(2, { checks: [{ kind: "value", role: "supporting", target: { file: "other.ts", symbol: "queueTransport" }, saw: { value: 3 }, files: {} }] }),
    prior(3, { source: { type: "review", ref: "https://github.com/acme/transport/pull/7#issuecomment-7", producer: "learn-deeper" } }),
    prior(4, { scope: ["src/**"] }),
  ];
}

it("finds old rules that share a source, symbol, file or folder, ahead of every newer unrelated rule", () => {
  const candidates = [candidate(7)], observations = [observation(7)];
  const earlier = overlappingPrior(store(), candidates, observations);
  // Source beats symbol beats file beats folder.
  expect(earlier.slice(0, 4).map(row => row.id)).toEqual([id(3), id(2), id(1), id(4)]);
  // The rest is the old newest-first list, so the room stays the same.
  expect(earlier).toHaveLength(128);
  expect(earlier.slice(4).map(row => row.id)).toEqual(store().slice(0, 124).map(row => row.id));
  expect(earlier.map(row => row.id)).not.toContain(id(10 + 299));
  expect(overlappingPrior(store().reverse(), candidates, observations).slice(0, 4)).toEqual(earlier.slice(0, 4));
});

it("keeps every match past the old limit, within the byte budget", () => {
  const matches = Array.from({ length: 250 }, (_, i) => prior(i + 1000, { scope: ["src/queue.ts"] }));
  const earlier = overlappingPrior([prior(5), ...matches], [candidate(7)], [observation(7)]);
  expect(earlier).toHaveLength(200);
  expect(earlier.map(row => row.id)).toEqual(matches.slice(0, 200).map(row => row.id));
  const long = matches.map(row => ({ ...row, claim: row.claim + " ".repeat(400) + "x" }));
  const capped = overlappingPrior(long, [candidate(7)], [observation(7)]);
  expect(Buffer.byteLength(capped.map(row => JSON.stringify(row)).join("\n"))).toBeLessThanOrEqual(32 << 10);
  expect(capped.length).toBeLessThan(200);
});

it("does not let ordinary code words crowd out an older file match", () => {
  const noisy = Array.from({ length: 200 }, (_, i) => prior(i + 100, {
    checks: [{ kind: "symbol", role: "supporting", target: { file: `other${i}.ts`, symbol: "error" },
      saw: { fingerprint: "t1:function:" + "a".repeat(32) }, files: {} }],
  }));
  const anchor = "function send() { if (error) return error; }";
  const earlier = overlappingPrior([prior(1, { scope: ["src/queue.ts"] }), ...noisy],
    [candidate(7, fixtureNorm, { code: { anchor } })], [observation(7)]);
  expect(earlier.map(row => row.id)).toContain(id(1));
  expect(earlier.filter(row => row.id === id(1)).length).toBe(1);
});

it("ranks a refused match first among equals so a refusal is never crowded out", () => {
  const rows = [prior(1, { scope: ["src/queue.ts"] }), prior(2, { scope: ["src/queue.ts"] }, true)];
  expect(overlappingPrior(rows, [candidate(7)], [observation(7)]).map(row => [row.id, row.refused])).toEqual([[id(2), true], [id(1), false]]);
});
