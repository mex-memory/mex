import { expect, it, vi } from "vitest";
import { Gaps } from "../harvest/evidence.js";
import type { Familiarity } from "../harvest/familiarity.js";
import { fillReviewGroup } from "../harvest/forge.js";
import { RegionReader } from "../harvest/regions.js";
import type { HarvestDeps, HarvestPlan } from "../harvest/types.js";

const original = "1".repeat(40), merge = "2".repeat(40), file = "lib/mail.ts";
const at = "2025-04-01T00:00:00.000Z", until = "2025-04-08T00:00:00.000Z";
const author = { login: "reviewer", __typename: "User" };
const hunk = "@@ -0,0 +1,5 @@\n+openMailbox();\n+fetchAll();";
const more = hunk + "\n+closeMailbox();\n+flush();\n+finish();";
const merged = ["openMailbox();", "fetchPage();", "closeMailbox();", "flush();", "finish();"];
const plan = { head: merge, until, inventory: { hotPaths: [] } } as unknown as HarvestPlan;

async function read(opts: { other?: Record<string, unknown>; comment?: Record<string, unknown>;
  original?: string[]; after?: string[]; extra?: string; text?: string; base?: string; last?: number; start?: number } = {}) {
  const thread = (id: string, diffHunk: string, originalLine: number, extra = {}, meta = {}) => ({
    path: file, id, diffSide: "RIGHT", ...meta, comments: { nodes: [{
      id: "root-" + id, author, createdAt: at, originalCommit: { oid: original }, originalLine,
      body: id === "first" ? opts.text ?? "Fetch one page" : "An unrelated opinion", diffHunk, ...extra,
    }] },
  });
  const first = thread("first", opts.base ?? hunk, opts.last ?? 2, { originalStartLine: opts.start });
  const nodes = [first, thread("second", more, 5, opts.comment, opts.other)];
  if (opts.extra) nodes.push(thread("third", opts.extra, 5));
  const row = { number: 18, mergedAt: at, mergeCommit: { oid: merge }, author: { ...author, login: "contributor" },
    files: { nodes: [{ path: file }] }, reviewThreads: { nodes } };
  const group = [{ point: { id: "18", at }, threads: [{ id: "first", comments: ["root-first"], locate: "kept" as const }] }];
  const reader = new RegionReader(".");
  const load = vi.spyOn(reader, "read").mockImplementation(async oid => oid === original ? opts.original :
    oid === merge ? opts.after ?? merged : undefined);
  const familiarity = { observe() {}, knows() { return false; } } as unknown as Familiarity;
  const result = await fillReviewGroup(plan, group, () => row, familiarity, reader, {} as HarvestDeps, new Gaps());
  expect(load.mock.calls).toEqual([[original, file], [merge, file]]);
  return result?.[0]?.[1];
}

it("uses a longer copy of the exact reviewed hunk without changing the source or reading another blob", async () => {
  const result = await read();
  expect(result?.actedOn).toBe(true);
  expect(result?.code?.before?.text).toBe("openMailbox();\nfetchAll();");
  expect(result?.code?.anchor).toBe("fetchAll();");
  expect(result?.code?.after?.text).toContain("fetchPage();");
  expect(result?.code?.head).toEqual(result?.code?.after);
  expect(JSON.stringify(result)).not.toContain("unrelated opinion");
  const same = await read({ after: ["openMailbox();", "fetchAll();", ...merged.slice(2)] });
  expect(same?.actedOn).toBe(false);
});

it.each([
  { other: { path: "lib/archive.ts" } },
  { other: { diffSide: "LEFT" } },
  { comment: { originalCommit: { oid: "3".repeat(40) } } },
  { comment: { originalCommit: null } },
  { comment: { author: { ...author, __typename: "Bot" } } },
  { comment: { createdAt: until } },
  { comment: { isMinimized: true } },
  { comment: { state: "PENDING" } },
  { comment: { diffHunk: more.replace("fetchAll", "fetchOld") } },
  { comment: { diffHunk: more.replace("+1,5", "+1,6") } },
  { comment: { diffHunk: more + "\n+" + "x".repeat(65536) } },
  { comment: { diffHunk: more + "\n+\u200bhidden" } },
  { extra: hunk + "\n+differentLine();" },
  { after: [...merged, ...merged] },
  { text: "\x60\x60\x60suggestion\nreadAnotherPage();\n\x60\x60\x60" },
])("does not infer a fix from unusable or ambiguous context %#", async opts => {
  const result = await read(opts);
  expect(result?.code?.before).toBeDefined();
  expect(result?.code?.after).toBeUndefined();
  expect(result?.actedOn).toBe(false);
});

it("does not treat an insertion between unchanged reviewed lines as a fix", async () => {
  const first = "@@ -0,0 +1,6 @@\n+openMailbox();\n+setTimeout(3);\n+fetchAll();";
  const rest = "\n+closeMailbox();\n+flush();\n+finish();";
  const result = await read({ base: first, last: 3, start: 2, comment: { diffHunk: first + rest, originalLine: 6 },
    after: ["openMailbox();", "setTimeout(3);", "logRequest();", "fetchAll();", ...merged.slice(2)] });
  expect(result?.code?.anchor).toBe("setTimeout(3);\nfetchAll();");
  expect(result?.code?.after).toBeDefined();
  expect(result?.actedOn).toBe(false);
});

it("uses a matching full file in preference to a contradictory continuation", async () => {
  const result = await read({ original: ["openMailbox();", "fetchAll();", "endMailbox();"],
    after: ["openMailbox();", "fetchAll();", "endMailbox();"] });
  expect(result?.actedOn).toBe(false);
  expect(result?.code?.after?.text).toContain("endMailbox");
});
