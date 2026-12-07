import { describe, expect, it } from "vitest";
import { learningRunPrefix } from "../../record/learning-rows.js";
import type { Candidate, HarvestCursor } from "../harvest/types.js";
import {
  CHECKOUT_CHANGED, chunkCandidates, READ_TOO_OLD, READ_UNUSABLE, REMOTE_CHANGED, REUSED_READ, SCREEN_READ_MS, WINDOW_CHANGED,
  screenMetaKey, takeScreenRead, type StoredRead,
} from "../screen-read.js";

const head = "a".repeat(40);
const plan = {
  head, origin: { host: "github.com", slug: "fiction/transports" },
  since: "2026-01-01T00:00:00.000Z", until: "2026-11-01T00:00:00.000Z",
};
const at = "2026-11-29T12:00:00.000Z";
const cursor: HarvestCursor = { sources: {} };
const candidate = { id: "doc:guide", text: "Keep the in-process transport." } as Candidate;

function rowsFor(meta: unknown, chunks: unknown[] = [[candidate]]): Record<string, string> {
  const jobId = "job-1";
  const rows: Record<string, string> = { [screenMetaKey(jobId)]: JSON.stringify(meta) };
  chunks.forEach((chunk, index) => { rows[learningRunPrefix(jobId) + "screen.cand." + index] = JSON.stringify(chunk); });
  return rows;
}

function read(rows: Record<string, string>, now = Date.parse(at) + 1000, headNow: string | undefined = head, next = plan) {
  return takeScreenRead({ setting: (_scope, key) => rows[key] }, "project", "job-1", next, now, headNow);
}

describe("screen read freshness", () => {
  const meta: StoredRead & { chunks: number } = {
    version: 1, at, head, origin: plan.origin, since: plan.since, until: plan.until, done: true,
    gaps: ["One gap."], descriptions: { decisions: 1, plain: 2 }, cursor, chunks: 1,
  };

  it("keeps a read that still matches the approved quote", () => {
    const taken = read(rowsFor(meta));
    expect(taken.kind).toBe("reused");
    if (taken.kind !== "reused") return;
    expect(taken.candidates).toEqual([candidate]);
    expect(taken.descriptions).toEqual({ decisions: 1, plain: 2 });
    expect(taken.gaps).toEqual(["One gap."]);
    expect(REUSED_READ).toBe("Using the review history MEX just read");
    expect(CHECKOUT_CHANGED).toBe("The checkout changed after MEX read the review history, so it is read again.");
    expect(REMOTE_CHANGED).toBe("The repository remote changed after MEX read the review history, so it is read again.");
    expect(WINDOW_CHANGED).toBe("The review window changed after MEX read the review history, so it is read again.");
    expect(READ_TOO_OLD).toBe("The review history MEX read is more than 15 minutes old, so it is read again.");
    expect(READ_TOO_OLD).toContain(`${SCREEN_READ_MS / 60_000} minutes`);
    expect(READ_UNUSABLE).toBe("The review history MEX read could not be used, so it is read again.");
    for (const line of [REUSED_READ, CHECKOUT_CHANGED, REMOTE_CHANGED, WINDOW_CHANGED, READ_TOO_OLD, READ_UNUSABLE]) {
      expect(line).not.toMatch(/\bquote\b/iu);
      expect(line.length).toBeLessThanOrEqual(180);
    }
  });

  it("refuses a checkout, remote, window, or wait that no longer matches", () => {
    const rows = rowsFor(meta);
    expect(read(rows, Date.parse(at) + 1000, "b".repeat(40))).toMatchObject({ kind: "fresh", why: CHECKOUT_CHANGED });
    expect(takeScreenRead({ setting: (_scope, key) => rows[key] }, "project", "job-1", plan, Date.parse(at) + 1000, undefined)).toMatchObject({ kind: "fresh", why: CHECKOUT_CHANGED });
    expect(read(rows, Date.parse(at) + 1000, head, { ...plan, origin: { host: "github.com", slug: "fiction/other" } })).toMatchObject({ kind: "fresh", why: REMOTE_CHANGED });
    expect(read(rows, Date.parse(at) + 1000, head, { ...plan, until: "2026-12-01T00:00:00.000Z" })).toMatchObject({ kind: "fresh", why: WINDOW_CHANGED });
    expect(read(rows, Date.parse(at) + SCREEN_READ_MS + 1, head)).toMatchObject({ kind: "fresh", why: READ_TOO_OLD });
    expect(read(rows, Date.parse(at) - 1000, head).kind).toBe("reused");
    expect(read(rows, Date.parse(at) + SCREEN_READ_MS, head).kind).toBe("reused");
  });

  it("resumes a started fill only while the saved review rows still match", () => {
    const checkedAt = Date.parse(at);
    const rows = rowsFor({ ...meta, review: { checkedAt, groups: 1 } });
    const reader = { setting: (_scope: string, key: string) => rows[key] };
    const late = checkedAt + SCREEN_READ_MS + 1;
    expect(takeScreenRead(reader, "project", "job-1", plan, checkedAt, "b".repeat(40), { reviewCheckedAt: checkedAt }))
      .toMatchObject({ kind: "reused" });
    expect(takeScreenRead(reader, "project", "job-1", plan, late, head, { reviewCheckedAt: checkedAt }))
      .toMatchObject({ kind: "fresh", why: READ_TOO_OLD });
    expect(takeScreenRead(reader, "project", "job-1", plan, late, head, { reviewCheckedAt: checkedAt, resumingFill: true }))
      .toMatchObject({ kind: "reused", review: { checkedAt, groups: 1 } });
    expect(takeScreenRead(reader, "project", "job-1", plan, late, head, { reviewCheckedAt: late, resumingFill: true }))
      .toMatchObject({ kind: "fresh", why: READ_UNUSABLE });
  });

  it("keeps a short read in one row and splits a long one", () => {
    expect(chunkCandidates([candidate, { ...candidate, id: "doc:other" }])).toHaveLength(1);
    const text = "n".repeat(200_000);
    const large = [0, 1].map(id => ({ ...candidate, id: "doc:" + id, text }));
    const chunks = chunkCandidates(large);
    expect(chunks).toHaveLength(2);
    expect(chunks.map(chunk => chunk.map(item => item.id))).toEqual([["doc:0"], ["doc:1"]]);
  });

  it("does not use a broken row or a missing one", () => {
    expect(read({ [screenMetaKey("job-1")]: "{" })).toMatchObject({ kind: "fresh", why: READ_UNUSABLE });
    expect(read(rowsFor({ ...meta, chunks: 2 }, [[candidate]]))).toMatchObject({ kind: "fresh", why: READ_UNUSABLE });
    expect(read({}).kind).toBe("none");
    expect(read({ [screenMetaKey("job-1")]: "" })).toMatchObject({ kind: "fresh", why: READ_UNUSABLE });
  });
});
