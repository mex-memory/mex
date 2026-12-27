import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PinnedTree } from "../git.js";
import { evidenceDigest, Gaps } from "../harvest/evidence.js";
import { ReviewRead } from "../harvest/forge.js";
import { localInventory, readRevert, revertedPulls, revertReasonDiscussion, type RevertEvidence } from "../harvest/local.js";
import type { HarvestOptions, HarvestPlan } from "../harvest/types.js";

let root = "";
const ids: Record<string, string> = {};
function git(args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, ".none"), GIT_TERMINAL_PROMPT: "0" } }).trim();
}
function commit(name: string, day: number, subject: string, content: string) {
  writeFileSync(join(root, "context.ts"), content + "\n");
  git(["add", "context.ts"]);
  const date = `2026-0${Math.floor(day / 28) + 6}-${String(day % 28 + 1).padStart(2, "0")}T10:00:00Z`;
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=f@example.invalid", "commit", "-qm", subject],
    { cwd: root, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_NOSYSTEM: "1" } });
  ids[name] = git(["rev-parse", "HEAD"]);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "mex-revert-links-"));
  git(["init", "-q", "--initial-branch=main"]);
  commit("base", 1, "Add the context", "export const json = (o) => send(JSON.stringify(o));");
  // Hono's shape (OSS-92): a conventional subject names the PR it undoes, with no body.
  commit("fast", 2, "perf(context): add fast path to c.json() (#4707)", "export const json = (o) => Response.json(o);");
  commit("undo", 3, "fix(context): revert PR #4707 (#4757)", "export const json = (o) => send(JSON.stringify(o));");
  commit("tune", 4, "Tune the router (#4800)", "export const json = (o) => send(JSON.stringify(o)); // tuned");
  commit("untune", 5, 'Revert "Tune the router (#4800)" (#4801)', "export const json = (o) => send(JSON.stringify(o));");
  commit("reland", 6, "Re-land: Tune the router (#4802)", "export const json = (o) => send(JSON.stringify(o)); // tuned again");
  commit("lru", 7, "perf(cache): add the LRU (#4890)", "export const json = (o) => send(JSON.stringify(o)); // lru");
  commit("unlru", 8, "revert: perf(cache): add the LRU (#4891)", "export const json = (o) => send(JSON.stringify(o)); // tuned again");
});

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

const reasonWindow = "2026-07-30T00:00:00.000Z";
function discussion(revertBody: string, comments: Record<string, unknown>[] = [], original = false) {
  const gaps = new Gaps();
  const read = new ReviewRead({
    repo: { host: "github.com", slug: "fixture/review" }, anonymous: false,
    graphql: async () => { throw new Error("Unexpected network lookup"); },
    get: async () => ({ value: { permission: "write" }, more: false }),
  }, gaps);
  const revert: RevertEvidence = {
    record: { id: ids.undo!, at: "2026-06-04T10:00:00.000Z", body: "", subject: "", paths: [] },
    original: { id: ids.fast!, at: "2026-06-03T10:00:00.000Z", body: "", subject: "", paths: [] },
    reason: "", pulls: [4757, 4707], reasonPulls: [4757, 4707],
  };
  const row = {
    id: "PR_revert", body: revertBody, author: { __typename: "User", login: "maintainer" },
    createdAt: "2026-06-04T08:00:00Z", mergeCommit: { oid: original ? ids.fast : ids.undo },
    comments: { nodes: comments }, reviews: { nodes: [] },
  };
  const related = new Map([[original ? 4707 : 4757, row]]);
  return revertReasonDiscussion(revert, related, read, reasonWindow);
}

const reply = {
  id: "IC_1", author: { __typename: "User", login: "reviewer" }, authorCanPushToRepository: true,
  createdAt: "2026-06-04T09:00:00Z", body: "The fast path skips headers for empty responses.",
};

it("reads a verified revert PR's description and earlier discussion with each source hash", async () => {
  const reason = "Reverts #4707 because it changes how headers are sent.";
  const found = await discussion(reason, [reply]);
  expect(found?.nodeIds).toEqual(["PR_revert", "IC_1"]);
  expect(found?.commentHashes).toEqual({ PR_revert: evidenceDigest([reason]), IC_1: evidenceDigest([reply.body]) });
});

it("keeps unrelated, boilerplate, unverified, future, and private text out of revert evidence", async () => {
  expect(await discussion("Reverts fixture/review#4707", [
    { ...reply, body: "Thanks!" }, { ...reply, body: "I will revert this." }, { ...reply, body: "<private>Internal notes</private>" },
    { ...reply, authorCanPushToRepository: false }, { ...reply, isMinimized: true },
    { ...reply, lastEditedAt: "2026-08-01T00:00:00Z" },
  ])).toBeUndefined();
  expect(await discussion("An unrelated description", [reply], true)).toBeUndefined();
  const cause = "We need to revert this because it skips headers.";
  expect((await discussion("", [{ ...reply, body: cause }], true))?.raw).toBe(cause);
});

it("keeps a same-line explanation following a Git revert reference", async () => {
  commit("explained", 9, "Revert a change\n\nThis reverts commit " + ids.lru + ". It breaks invalidation.", "export const reset = true;");
  const point = { id: ids.explained!, at: "2026-06-10T10:00:00.000Z" };
  const plan = { checkout: root, inventory: { revertLinks: {} } } as unknown as HarvestPlan;
  const evidence = await readRevert(plan, point);
  expect(evidence?.reason).toBe("It breaks invalidation.");
  expect(evidence?.original?.id).toBe(ids.lru);
});

it("links a conventional revert to the pull request it undid, unless it was re-landed", async () => {
  const head = ids.unlru!;
  const tree = (await PinnedTree.open(root, head))!;
  const options = { checkout: root, head, since: "2026-06-01T00:00:00Z", until: "2026-07-30T00:00:00Z" } as unknown as HarvestOptions;
  const inventory = await localInventory(options, head, tree, new Gaps());
  expect(inventory.local.revert.map(point => point.id).sort()).toEqual([ids.undo, ids.untune, ids.unlru].sort());
  expect(inventory.revertLinks[ids.undo!]).toEqual({ original: ids.fast, pull: 4707 });
  expect(inventory.revertLinks[ids.unlru!]).toEqual({ original: ids.lru, pull: 4890 });
  expect(inventory.revertLinks[ids.untune!]).toMatchObject({ original: ids.tune, pull: 4800, reland: ids.reland });
  expect([...revertedPulls(inventory)].sort()).toEqual([4707, 4890]);
  const plan = { checkout: root, inventory } as unknown as HarvestPlan;
  const evidence = await readRevert(plan, { id: ids.undo!, at: "2026-06-04T10:00:00.000Z" });
  expect(evidence?.original?.id).toBe(ids.fast);
  expect(evidence?.reasonPulls).toEqual([4757, 4707]);
});
