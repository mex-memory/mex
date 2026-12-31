import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { reviewReadPrefix } from "../../record/learning-rows.js";
import { ForgeClient, SourceError } from "../forge.js";
import { human, listedPull, listingPage, PAGE_CAP } from "../harvest/github-listing.js";
import { readReviews, reviewReadNotice, startReviewRead, type ReviewProgress } from "../review-read.js";
import type { Repository } from "../source.js";
import { waitForReview } from "../offer.js";

const origin: Repository = { host: "github.com", slug: "example/repo" };
const start = "2025-01-01T00:00:00.000Z", end = "2025-02-01T00:00:00.000Z", at = "2025-01-15T00:00:00.000Z";
const person = { type: "User", login: "reviewer" };
const bot = { type: "Bot", login: "helper[bot]" };
const user = { __typename: "User", login: person.login };
const app = { __typename: "Bot", login: "helper" };
const project = "fixture";
const DECISION = "## Decisions\n\nUse explicit options.";
let writer: RecordWriter;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mex-review-read-"));
  writer = openRecord({ home, isNetwork: () => false });
});
afterEach(() => {
  writer.close();
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

type Talk = { id: string; author: typeof user | typeof app; body: string };
function pull(number: number, patch: Record<string, unknown> = {}) {
  return { number, pull_request: { merged_at: at }, closed_at: at, updated_at: at, author_association: "MEMBER", user: person, body: "", ...patch };
}
function list(rows: unknown[], page: number, last: number) {
  const link = page < last ? `<https://api.github.com/x?per_page=100&page=${page + 1}>; rel="next", <https://api.github.com/x?per_page=100&page=${last}>; rel="last"` : "";
  return Response.json(rows, { headers: link ? { link } : {} });
}

/**
 * A GitHub with `pulls` merged pull requests (or the rows given). `talk` is each pull request's conversation;
 * `reviews` the pull requests a person reviewed with text.
 */
function fake(options: {
  pulls?: number;
  rows?: (since: string) => Record<string, unknown>[];
  talk?: Record<number, Talk[]>;
  reviews?: number[];
  approvals?: number[];
  longThreads?: number[];
  botOpened?: number[];
  lineReviews?: number[];
  metadata?: (slug: string) => Response;
  nodes?: (ids: string[]) => unknown[];
  parentCount?: number;
  counts?: Record<string, number>;
  filter?: (url: URL, body?: string) => Response | undefined;
} = {}) {
  const seen = { lists: [] as string[], details: [] as number[], probes: [] as number[], texts: [] as string[], statuses: [] as string[], queries: 0 };
  const rows = options.rows ?? (() => Array.from({ length: options.pulls ?? 4 }, (_, i) => pull(i + 1)));
  const fetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const filtered = options.filter?.(url, init?.body as string | undefined);
    if (filtered) return filtered;
    if (url.pathname.endsWith("/issues")) {
      seen.lists.push(decodeURIComponent(url.pathname + url.search));
      const since = url.searchParams.get("since")!, number = Number(url.searchParams.get("page"));
      const found = rows(since).filter(row => String(row.updated_at) > since);
      const last = Math.max(1, Math.ceil(found.length / 100));
      return list(found.slice((number - 1) * 100, number * 100), number, last);
    }
    if (url.pathname.startsWith("/repos/")) {
      const slug = url.pathname.slice(7);
      return options.metadata?.(slug) ?? Response.json({ full_name: slug, private: false });
    }
    seen.queries++;
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { ids: string[]; q?: string } };
    const numbers = [...query.matchAll(/pullRequest\(number:(\d+)\)/gu)].map(match => Number(match[1]));
    const talk = (n: number) => options.talk?.[n] ?? [];
    if (query.includes("HarvestForkParent")) {
      const slug = /repo:([^\s]+)/u.exec(variables.q ?? "")?.[1] ?? "";
      const count = options.counts?.[slug] ?? (slug.endsWith("/fork") ? (options.pulls ?? 4) : (options.parentCount ?? 0));
      return Response.json({ data: { search: { issueCount: count } } });
    }
    if (query.includes("HarvestComment")) {
      const status = query.includes("HarvestCommentStatus");
      (status ? seen.statuses : seen.texts).push(...variables.ids);
      const bodies = new Map(Object.values(options.talk ?? {}).flat().map(item => [item.id, item.body]));
      return Response.json({ data: { nodes: options.nodes?.(variables.ids)
        ?? variables.ids.map(id => ({ id, updatedAt: at, ...(status ? {} : { body: bodies.get(id) }) })) } });
    }
    if (query.includes("HarvestPeople")) {
      seen.probes.push(...numbers);
      return Response.json({ data: { repository: Object.fromEntries(numbers.map((n, i) => [`p${i}`, {
        author: options.botOpened?.includes(n) ? app : user,
        reviews: { nodes: options.lineReviews?.includes(n) ? [{ author: user, body: "", comments: { totalCount: 2 } }] : options.reviews?.includes(n) ? [{ author: user, body: "Please rename this.", comments: { totalCount: 0 } }]
          : options.approvals?.includes(n) ? [{ author: user, body: "", comments: { totalCount: 0 } }] : [] },
        ...(options.longThreads?.includes(n) ? { reviews: { totalCount: 80, nodes: [] } } : {}),
        comments: { totalCount: talk(n).length, nodes: talk(n).map(item => ({ author: item.author })) },
      }])) } });
    }
    expect(query).toContain("HarvestChanges");
    expect(query).not.toMatch(/\bbody createdAt\b/u);
    seen.details.push(...numbers);
    return Response.json({ data: { repository: Object.fromEntries(numbers.map((number, i) => [`p${i}`, {
      number, mergedAt: at, author: user, body: number === 1 ? DECISION : "",
      comments: { nodes: talk(number).map(item => ({ id: item.id, author: item.author, updatedAt: at, createdAt: at })) },
    }])) } });
  });
  return { fetch, seen };
}

function run(fetch: typeof globalThis.fetch, options: {
  time?: number | "real"; progress?: ReviewProgress; stop?: AbortController; remote?: Repository; writer?: RecordWriter; token?: string;
} = {}) {
  const remote = options.remote ?? origin;
  return readReviews(options.writer ?? writer, project, remote, { since: start, until: end },
    new ForgeClient(remote, options.token ?? "fixture", fetch), options.progress ?? {}, options.stop ?? new AbortController(),
    () => options.time === "real" ? Date.now() : options.time ?? Date.parse(end));
}

const said = (id: string, body = "Use explicit options for stable behavior.", author: Talk["author"] = user): Talk => ({ id, author, body });

it("keeps window boundaries, people and pull requests, and ignores issues and bots", () => {
  const window = { since: start, until: end };
  expect(listedPull(pull(1, { pull_request: { merged_at: start } }), window)).toMatchObject({ at: start });
  expect(listedPull(pull(2, { pull_request: { merged_at: end } }), window)).toMatchObject({ at: end });
  expect(listedPull(pull(3, { pull_request: { merged_at: "2024-12-31T23:59:59.999Z" } }), window)).toBeUndefined();
  expect(listedPull(pull(4, { pull_request: undefined }), window)).toBeUndefined();
  expect(listedPull(pull(5, { state: "open" }), window)).toBeUndefined();
  expect(listedPull(pull(6, { body: DECISION }), window)?.description).toBe(true);
  for (const [author, association] of [[person, "CONTRIBUTOR"], [bot, "MEMBER"]] as const) {
    expect(listedPull(pull(7, { user: author, author_association: association, body: DECISION }), window)?.description).toBe(false);
  }
  expect(human(person)).toBe(true);
  expect(human(bot)).toBe(false);
  expect(human({ type: "User", login: "renovate[bot]" })).toBe(false);
});

it("continues a list in a new segment at GitHub's page cap, replaying the boundary second", () => {
  const rows = Array.from({ length: 100 }, (_, i) => pull(i + 1, { updated_at: "2025-01-20T10:00:05Z" }));
  expect(listingPage(rows, true, start, PAGE_CAP - 1)).toEqual({ rows, done: false });
  expect(listingPage(rows, true, start, PAGE_CAP)).toMatchObject({ done: false, boundary: "2025-01-20T10:00:04.000Z" });
  expect(listingPage(rows, false, start, PAGE_CAP)).toMatchObject({ done: true });
  expect(() => listingPage([], true, start, 1)).toThrow();
  expect(() => listingPage(rows, true, "2025-01-20T10:00:04.000Z", PAGE_CAP)).toThrow();
});

it("reads past the page cap without losing or repeating pull requests", async () => {
  const total = 100 * PAGE_CAP + 150;
  const rows = Array.from({ length: total }, (_, i) => pull(i + 1, { updated_at: new Date(Date.parse(at) + i * 2000).toISOString() }));
  const { fetch, seen } = fake({ rows: () => rows });
  const result = await run(fetch);
  expect(result).toMatchObject({ kind: "ready", snapshot: { listed: total } });
  const floors = new Set(seen.lists.map(path => /since=([^&]+)/u.exec(path)![1]));
  expect(floors.size).toBe(2);
  expect(seen.details).toEqual([]);
});

it("reads in full only pull requests with something from people, and nothing for bot-only ones", async () => {
  const { fetch, seen } = fake({
    pulls: 9, reviews: [3, 8], approvals: [5], longThreads: [7], botOpened: [8, 9], lineReviews: [9],
    talk: { 2: [said("IC_person")], 4: [said("IC_bot", "Deployed preview.", app)], 6: [said("IC_bot2", "Coverage 90%.", app)] },
    rows: () => Array.from({ length: 9 }, (_, i) => pull(i + 1, { body: i === 0 ? DECISION : "" })),
  });
  const progress: ReviewProgress = {};
  const result = await run(fetch, { progress });
  expect(result.kind).toBe("ready");
  // The description already qualifies pull request 1, so it needs no probe.
  expect(seen.probes.sort()).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  // Bot-only (4, 6) and an empty approval (5) get no full read; a review list too long to check (7) does. A bot's
  // change counts only with a person's line comments (9), not a review summary (8).
  expect(seen.details.sort()).toEqual([1, 2, 3, 7, 9]);
  expect(seen.texts).toEqual(["IC_person"]);
  expect(progress).toMatchObject({ listed: 9, done: 5, total: 5 });
  expect(result.kind === "ready" && result.snapshot.rows instanceof Map).toBe(false);
  expect(result.kind === "ready" && result.snapshot.rows.get("merged:2")?.comments).toMatchObject({
    nodes: [{ id: "IC_person", body: "Use explicit options for stable behavior." }],
  });
  if (result.kind === "ready") {
    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, reviewReadPrefix + "change.merged:2");
    // Already judged, and the body is gone: empty, not "go and fetch it".
    expect(result.snapshot.rows.get("merged:2")).toBeNull();
    expect(result.snapshot.rows.get("merged:missing")).toBeUndefined();
  }
});

it("reads a large repository without stopping at the old request budget", async () => {
  const { fetch, seen } = fake({ rows: () => Array.from({ length: 8320 }, (_, i) => pull(i + 1, { body: DECISION })) });
  expect(await run(fetch)).toMatchObject({ kind: "ready", snapshot: { listed: 8320 } });
  expect(new Set(seen.details).size).toBe(8320);
  expect(seen.queries).toBe(520);
});

const pullNumbers = (body?: string) => [...(body ?? "").matchAll(/pullRequest\(number:(\d+)\)/gu)].map(match => Number(match[1]));
const graphError = (message: string, type?: string) => Response.json({ errors: [{ message, type }] });

it.each([
  ["an oversized response", () => Response.json({ data: "x".repeat(2 << 20) })],
  ["a GitHub timeout", () => graphError("Execution timed out.", "TIMEOUT")],
  ["a resource limit", () => graphError("Resource limit reached.", "RESOURCE_LIMITS")],
  ["a GitHub error with HTTP 200", () => graphError("Something went wrong.")],
  ["HTTP 502", () => new Response(null, { status: 502 })],
  ["HTTP 504", () => new Response(null, { status: 504 })],
] as const)("splits both wide review queries after %s and keeps the same evidence", async (_name, fail) => {
  const options = { pulls: 6, reviews: [1, 2, 4], approvals: [3], talk: { 2: [said("IC_two")] } };
  const batches: number[][] = [];
  const { fetch, seen } = fake({ ...options, filter: (_url, body) => {
    const ids = pullNumbers(body);
    if (ids.length) batches.push(ids);
    return ids.length > 2 ? fail() : undefined;
  } });
  const result = await run(fetch);
  expect(result).toMatchObject({ kind: "ready", snapshot: { items: [4, 2, 1].map(id => ({ point: { id: String(id) } })) } });
  expect(batches.some(ids => ids.length === 6)).toBe(true);
  expect(seen.probes.sort()).toEqual([1, 2, 3, 4, 5, 6]);
  expect(seen.details.sort()).toEqual([1, 2, 4]);
  expect(seen.texts).toEqual(["IC_two"]);
  if (result.kind === "ready") expect(result.snapshot.rows.get("merged:2")?.comments).toMatchObject({ nodes: [{ body: options.talk[2][0]!.body }] });
});

it("saves the successful probe half before starting the other half, then resumes after a cut", async () => {
  const stop = new AbortController();
  const { fetch } = fake({ pulls: 4, filter: (_url, body) => {
    const ids = pullNumbers(body);
    if (ids.length > 2) return new Response(null, { status: 502 });
    if (ids[0] === 3) {
      stop.abort();
      throw new DOMException("aborted", "AbortError");
    }
  } });
  expect(await run(fetch, { stop })).toEqual({ kind: "stopped" });
  const retry = fake({ pulls: 4 });
  expect(await run(retry.fetch)).toMatchObject({ kind: "ready" });
  expect(retry.seen.probes).toEqual([3, 4]);
  expect(retry.seen.lists).toEqual([]);
});

it("saves the successful detail half before starting the other half", async () => {
  const stop = new AbortController();
  const rows = () => [1, 2, 3, 4].map(id => pull(id, { body: DECISION }));
  const { fetch } = fake({ rows, filter: (_url, body) => {
    const ids = pullNumbers(body);
    if (ids.length > 2) return new Response(null, { status: 502 });
    if (ids[0] === 3) {
      stop.abort();
      throw new DOMException("aborted", "AbortError");
    }
  } });
  expect(await run(fetch, { stop })).toEqual({ kind: "stopped" });
  const retry = fake({ rows });
  expect(await run(retry.fetch)).toMatchObject({ kind: "ready" });
  expect(retry.seen.details).toEqual([3, 4]);
  expect(retry.seen.lists).toEqual([]);
});

it("saves finished pull requests while splitting text reads and reports a repeated single-node failure", async () => {
  const options = { rows: () => [pull(1, { body: DECISION }), pull(2, { body: DECISION }), pull(3, { body: DECISION })],
    talk: { 1: [said("IC_one")], 2: [said("IC_two")] } };
  let singleFailures = 0;
  const { fetch } = fake({ ...options, filter: (_url, body) => {
    if (!body?.includes("HarvestCommentText")) return;
    const { variables: { ids } } = JSON.parse(body) as { variables: { ids: string[] } };
    if (!ids.includes("IC_two")) return;
    if (ids.length === 1) singleFailures++;
    return new Response(null, { status: 504 });
  } });
  const result = await run(fetch);
  expect(result).toMatchObject({ kind: "blocked", saved: { checked: 0, done: 2 } });
  expect(reviewReadNotice(result)).toContain("MEX saved 0 pull request checks and 2 full review reads.");
  expect(singleFailures).toBe(2);
  const retry = fake(options);
  expect(await run(retry.fetch)).toMatchObject({ kind: "ready" });
  expect(retry.seen.details).toEqual([2]);
  expect(retry.seen.texts).toEqual(["IC_two"]);
});

it("pages through the original people sample when even one pull request is too large", async () => {
  const visited: number[] = [];
  const { fetch, seen } = fake({ pulls: 2, filter: (_url, body) => {
    if (!body?.includes("HarvestPeople")) return;
    const ids = pullNumbers(body);
    if (ids.length > 1 || body.includes("reviews(first:50)")) return graphError("Resource limit.", "RESOURCE_LIMITS");
    const { query, variables: { after } } = JSON.parse(body) as { query: string; variables: { after: string | null } };
    const field = query.includes("reviews(first:") ? "reviews" : "comments";
    const first = Number(/first:(\d+)/u.exec(query)?.[1]);
    if (field === "reviews" && first > 25) return graphError("Resource limit.", "RESOURCE_LIMITS");
    const offset = Number(after), end = Math.min(50, offset + first);
    if (field === "reviews") visited.push(offset);
    const nodes = field === "comments" ? [] : Array.from({ length: end - offset }, (_, index) => ({
      author: offset + index === 49 && ids[0] === 1 ? user : app, body: "Please change this.",
    }));
    return Response.json({ data: { repository: { p0: { author: user, [field]: {
      nodes, totalCount: field === "reviews" ? 50 : 0, pageInfo: { hasNextPage: field === "reviews" && end < 50, endCursor: String(end) },
    } } } } });
  } });
  expect(await run(fetch)).toMatchObject({ kind: "ready" });
  expect(visited).toEqual([0, 25, 0, 25]);
  expect(seen.details).toEqual([1]);
});

it("reads all threads even when the first and subsequent pages have to shrink", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const offsets: number[] = [];
    const { fetch } = fake({ rows: () => [pull(1, { body: DECISION })], filter: (_url, body) => {
      if (!body?.includes("reviewThreads(first:")) return;
      const { query, variables } = JSON.parse(body) as { query: string; variables: { a0?: string } };
      const first = Number(/reviewThreads\(first:(\d+)/u.exec(query)?.[1]);
      if (first > 3) return new Response(null, { status: 504 });
      const offset = Number(variables.a0 ?? 0), end = offset + first;
      offsets.push(offset);
      const nodes = Array.from({ length: first }, (_, i) => ({
        id: `thread_${offset + i}`, comments: { nodes: [{ id: `note_${offset + i}`, author: user }] },
      }));
      return Response.json({ data: { repository: { p0: {
        number: 1, mergedAt: at, author: user,
        reviewThreads: { totalCount: 63, nodes, pageInfo: { hasNextPage: end < 63, endCursor: String(end) } },
      } } } });
    } });
    const result = run(fetch);
    const settled = result.catch(() => undefined);
    await vi.runAllTimersAsync();
    await settled;
    const read = await result;
    expect(read.kind).toBe("ready");
    if (read.kind === "ready") {
      const saved = read.snapshot.rows.get("merged:1");
      expect(saved?.reviewThreads).toMatchObject({ nodes: Array.from({ length: 63 }, (_, i) => ({ id: `thread_${i}` })), totalCount: 63 });
      expect(saved?.harvestIncomplete).toBeUndefined();
    }
    expect(offsets).toEqual(Array.from({ length: 21 }, (_, i) => i * 3));
  } finally { vi.useRealTimers(); }
});

it("splits a weekly verification request and keeps unchanged reviews", async () => {
  const options = { reviews: [1, 2], talk: { 1: [said("IC_one")], 2: [said("IC_two")] } };
  const initial = fake(options);
  expect(await run(initial.fetch)).toMatchObject({ kind: "ready" });
  const next = fake({ ...options, filter: (_url, body) => {
    if (!body?.includes("HarvestCommentStatus")) return;
    const { variables: { ids } } = JSON.parse(body) as { variables: { ids: string[] } };
    if (ids.length > 1) return new Response(null, { status: 502 });
  } });
  expect(await run(next.fetch, { time: Date.parse(end) + 7 * 24 * 60 * 60_000 })).toMatchObject({ kind: "ready" });
  expect(next.seen.statuses).toEqual(["IC_one", "IC_two"]);
  expect(next.seen.details).toEqual([]);
  expect(next.seen.texts).toEqual([]);
});

it("does not split or retry a review request after GitHub refuses access", async () => {
  const seen: number[][] = [];
  const { fetch } = fake({ filter: (_url, body) => {
    if (!body?.includes("HarvestPeople")) return;
    seen.push(pullNumbers(body));
    return new Response(null, { status: 404 });
  } });
  expect(await run(fetch)).toEqual({ kind: "login" });
  expect(seen).toEqual([[1, 2, 3, 4]]);
});

it("keeps finished pages and pull requests after an abort, fences a second reader, and resumes without asking again", async () => {
  const stop = new AbortController();
  let release!: () => void, entered!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const rows = () => Array.from({ length: 64 }, (_, i) => pull(i + 1, { body: DECISION }));
  let calls = 0;
  const { fetch, seen } = fake({ rows });
  const slow = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const index = String(init?.body ?? "").includes("HarvestChanges") ? ++calls : 0;
    const reply = await fetch(input, init);
    if (index === 3) entered();
    if (index >= 3) {
      // A real request ends when the read is stopped.
      await Promise.race([hold, new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))]);
    }
    return reply;
  });
  const first = run(slow, { stop });
  await paused;
  const second = openRecord({ home, isNetwork: () => false });
  try {
    const unused = fake();
    expect(await run(unused.fetch, { writer: second })).toEqual({ kind: "shared" });
    expect(unused.fetch).not.toHaveBeenCalled();
  } finally { second.close(); }
  const changes = () => (writer.db.prepare("SELECT count(*) AS n FROM settings WHERE scope=? AND key GLOB ?")
    .get(project, reviewReadPrefix + "change.*") as { n: number }).n;
  while (changes() < 32) await new Promise(resolve => setTimeout(resolve, 10));
  stop.abort();
  release();
  expect(await first).toEqual({ kind: "stopped" });
  const committed = writer.db.prepare("SELECT key FROM settings WHERE scope=? AND key GLOB ?")
    .all(project, reviewReadPrefix + "change.*").map(row => Number(String(row.key).split(":").at(-1)));
  expect(committed.length).toBeGreaterThan(0);
  expect(committed.length).toBeLessThan(64);
  expect(seen.lists.length).toBeGreaterThan(0);
  const resumed = fake({ rows });
  expect(await run(resumed.fetch)).toMatchObject({ kind: "ready", snapshot: { listed: 64 } });
  expect(resumed.seen.lists).toEqual([]);
  expect(resumed.seen.details.sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, i) => i + 1).filter(n => !committed.includes(n)));
  // A third run right after reads nothing again.
  const again = fake({ rows });
  expect(await run(again.fetch)).toMatchObject({ kind: "ready" });
  expect(again.seen.queries + again.seen.lists.length).toBe(0);
});

it("a lock left by a process that ended is taken over", async () => {
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(project, reviewReadPrefix + "lock",
    JSON.stringify({ pid: 2 ** 22 + 12345, id: "ended", touchedAt: Date.now() }));
  expect(await run(fake().fetch)).toMatchObject({ kind: "ready" });
});

it("rereads cached review rows that lack body edit timestamps", async () => {
  const talk = { 1: [said("IC_saved")] };
  await run(fake({ talk }).fetch);
  const key = reviewReadPrefix + "state";
  const state = JSON.parse(writer.setting(project, key)!);
  writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
    .run(JSON.stringify({ ...state, version: 2 }), project, key);
  const refresh = fake({ talk });
  expect(await run(refresh.fetch)).toMatchObject({ kind: "ready" });
  expect(refresh.seen.details).toEqual([1]);
});

it("tops up a read older than 15 minutes with only what changed, and deleted text does not come back", async () => {
  const talk = { 2: [said("IC_deleted", "Never store tokens in logs.")], 3: [said("IC_current")] };
  const initial = fake({ talk });
  await run(initial.fetch);
  const changedAt = "2025-02-01T00:10:00.000Z";
  const refreshed = fake({
    talk: { 3: [said("IC_current")], 4: [said("IC_new")] },
    rows: () => [pull(1), pull(2), pull(3), pull(4, { updated_at: changedAt })],
    nodes: ids => ids.map(id => id === "IC_deleted" ? null : { id, updatedAt: at, body: "Use explicit options for stable behavior." }),
  });
  const result = await run(refreshed.fetch, { time: Date.parse(end) + 20 * 60_000 });
  expect(result.kind).toBe("ready");
  expect(refreshed.seen.lists.every(path => path.includes("since=2025-01-31T23:59:59Z"))).toBe(true);
  expect(refreshed.seen.probes).toEqual([4]);
  expect(refreshed.seen.statuses.sort()).toEqual(["IC_current", "IC_deleted"]);
  expect(refreshed.seen.details.sort()).toEqual([2, 4]);
  const saved = JSON.stringify(writer.db.prepare("SELECT value FROM settings WHERE scope=? AND key GLOB ?").all(project, reviewReadPrefix + "*"));
  expect(saved).not.toContain("Never store tokens in logs.");
  expect(result.kind === "ready" && result.snapshot.rows.get("merged:2")?.comments).toEqual({ nodes: [] });
  const fresh = fake();
  await run(fresh.fetch, { time: Date.parse(end) + 25 * 60_000 });
  expect(fresh.seen.queries + fresh.seen.lists.length).toBe(0);
});

it("a changed remote starts fresh", async () => {
  await run(fake().fetch);
  const changed = fake();
  expect(await run(changed.fetch, { remote: { ...origin, slug: "example/other" } })).toMatchObject({ kind: "ready" });
  expect(changed.seen.lists.some(path => path.startsWith("/repos/example/other/issues?") && path.includes("since=2024-12-31T23:59:59Z"))).toBe(true);
  expect(changed.seen.probes.length).toBeGreaterThan(0);
});

it("only publishes counts for the current window when a resumed read needs a top-up", async () => {
  const rows = [pull(1, { body: DECISION }), pull(2, { body: DECISION })];
  expect(await run(fake({ rows: () => rows }).fetch)).toMatchObject({ kind: "ready" });
  // The pull requests were saved, but the reader was stopped before marking the run complete.
  writer.db.prepare("UPDATE settings SET value=json_remove(value, '$.completeAt') WHERE scope=? AND key=?")
    .run(project, reviewReadPrefix + "state");
  const until = "2025-02-01T00:20:00.000Z";
  const progress: ReviewProgress = {};
  const resumed = fake({
    rows: () => [pull(2, { state: "open", updated_at: until })],
    filter: url => {
      if (url.searchParams.get("state") === "all") expect(progress.total).toBeUndefined();
      return undefined;
    },
  });
  const result = await readReviews(writer, project, origin, { since: start, until },
    new ForgeClient(origin, "fixture", resumed.fetch), progress, new AbortController(), () => Date.parse(until));
  expect(result).toMatchObject({ kind: "ready", snapshot: { listed: 1 } });
  expect(progress).toMatchObject({ listed: 1, done: 1, total: 1 });
});

it("waits out a near reset on screen, and saves and stops at a distant one", async () => {
  let limited = true;
  const reset = Date.now() + 1500;
  const near = fake({ filter: url => url.pathname.endsWith("/issues") && limited ? (limited = false, new Response("limited", {
    status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(reset / 1000)) },
  })) : undefined });
  const began = Date.now();
  expect(await run(near.fetch, { time: "real" })).toMatchObject({ kind: "ready", snapshot: { listed: 4 } });
  expect(Date.now() - began).toBeGreaterThanOrEqual(reset - began - 1000);
  const retryAt = Date.now() + 7200_000;
  const far = fake({ filter: url => url.pathname.endsWith("/issues") ? new Response("limited", {
    status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(retryAt / 1000)) },
  }) : undefined });
  writer.db.prepare("DELETE FROM settings WHERE scope=?").run(project);
  const result = await run(far.fetch, { time: Date.now() });
  expect(result).toEqual({ kind: "later", retryAt: Math.floor(retryAt / 1000) * 1000 });
  expect(reviewReadNotice(result)).toContain("continues the read");
  const resumed = fake();
  expect(await run(resumed.fetch, { time: Date.now() })).toEqual(result);
  expect(resumed.fetch).not.toHaveBeenCalled();
  expect(await run(resumed.fetch, { time: retryAt + 1000 })).toMatchObject({ kind: "ready" });
});

it("a secondary limit without a reset time is a pause, not a refusal", async () => {
  const limited = fake({ filter: url => url.pathname.endsWith("/issues")
    ? new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), { status: 403 }) : undefined });
  expect(await run(limited.fetch, { time: Date.now() })).toMatchObject({ kind: "later" });
});

it("handles no sign-in, a repository the sign-in can't read, no pull requests, a 5xx and no network", async () => {
  const noToken = fake();
  expect(await run(noToken.fetch, { token: "" })).toEqual({ kind: "login" });
  expect(noToken.fetch).not.toHaveBeenCalled();
  const denied = fake({ metadata: () => new Response(null, { status: 404 }) });
  expect(await run(denied.fetch)).toEqual({ kind: "private" });
  expect(reviewReadNotice({ kind: "private" })).toContain("can't read this repository");
  writer.db.prepare("DELETE FROM settings WHERE scope=?").run(project);
  const empty = fake({ pulls: 0 });
  const none = await run(empty.fetch);
  expect(none).toMatchObject({ kind: "ready", snapshot: { listed: 0, items: [] } });
  expect(reviewReadNotice(none)).toContain("no review history yet");
  writer.db.prepare("DELETE FROM settings WHERE scope=?").run(project);
  let failed = false;
  const blip = fake({ filter: url => url.pathname.endsWith("/issues") && !failed ? (failed = true, new Response(null, { status: 502 })) : undefined });
  expect(await run(blip.fetch)).toMatchObject({ kind: "ready", snapshot: { listed: 4 } });
  const offline = vi.fn(async () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); });
  const began = Date.now();
  expect(await run(offline as unknown as typeof globalThis.fetch)).toEqual({ kind: "offline" });
  expect(Date.now() - began).toBeLessThan(6000);
  expect(reviewReadNotice({ kind: "offline" })).toContain("next `mex` tries again");
}, 20_000);

it("reads the parent of a fork that has no review history of its own", async () => {
  const fork = fake({
    metadata: slug => Response.json({ full_name: slug, private: false, fork: slug === "example/fork", parent: { full_name: "example/parent" } }),
    parentCount: 8,
    counts: { "example/fork": 1, "example/parent": 8 },
    rows: () => Array.from({ length: 8 }, (_, i) => pull(i + 1, { body: DECISION })),
    filter: url => url.pathname === "/repos/example/fork/issues" ? list([pull(1)], 1, 1) : undefined,
  });
  expect(await run(fork.fetch, { remote: { ...origin, slug: "example/fork" } })).toMatchObject({
    kind: "ready", snapshot: { listed: 8, access: { source: { slug: "example/parent" } }, parent: true },
  });
  writer.db.prepare("DELETE FROM settings WHERE scope=?").run(project);
  const own = fake({
    metadata: slug => Response.json({ full_name: slug, private: false, fork: true, parent: { full_name: "example/parent" } }),
    parentCount: 900, pulls: 12, counts: { "example/fork": 12, "example/parent": 900 },
  });
  expect(await run(own.fetch, { remote: { ...origin, slug: "example/fork" } })).toMatchObject({
    kind: "ready", snapshot: { listed: 12, access: { source: { slug: "example/fork" } } },
  });
});

it("selects the immediate parent before listing review content", async () => {
  const order: string[] = [];
  const fork = fake({
    metadata: slug => Response.json({ full_name: slug, private: false, fork: slug === "example/fork", parent: { full_name: "example/parent" } }),
    counts: { "example/fork": 5, "example/parent": 6 },
    rows: () => Array.from({ length: 6 }, (_, i) => pull(i + 1, { body: DECISION })),
    filter: (url, body) => {
      if (url.pathname.includes("/issues")) order.push("list:" + url.pathname);
      if (body?.includes("HarvestForkParent")) order.push("count");
      return undefined;
    },
  });
  expect(await run(fork.fetch, { remote: { ...origin, slug: "example/fork" } })).toMatchObject({
    kind: "ready", snapshot: { access: { source: { slug: "example/parent" } }, parent: true },
  });
  expect(order.findIndex(step => step === "count")).toBeGreaterThanOrEqual(0);
  expect(order.findIndex(step => step.startsWith("list:"))).toBeGreaterThan(order.findIndex(step => step === "count"));
  expect(order.some(step => step.includes("/repos/example/fork/issues"))).toBe(false);
});

it("rechecks a cached parent after the fork reaches six closed pull requests", async () => {
  const first = fake({
    metadata: slug => Response.json({ full_name: slug, private: false, fork: slug === "example/fork", parent: { full_name: "example/parent" } }),
    counts: { "example/fork": 5, "example/parent": 8 },
    rows: () => Array.from({ length: 8 }, (_, i) => pull(i + 1, { body: DECISION })),
  });
  expect(await run(first.fetch, { remote: { ...origin, slug: "example/fork" } })).toMatchObject({
    kind: "ready", snapshot: { access: { source: { slug: "example/parent" } }, parent: true },
  });
  const switched = fake({
    metadata: slug => Response.json({ full_name: slug, private: false, fork: slug === "example/fork", parent: { full_name: "example/parent" } }),
    counts: { "example/fork": 6, "example/parent": 8 }, pulls: 6,
    rows: () => Array.from({ length: 6 }, (_, i) => pull(i + 1, { body: DECISION })),
  });
  expect(await run(switched.fetch, { remote: { ...origin, slug: "example/fork" } })).toMatchObject({
    kind: "ready", snapshot: { listed: 6, access: { source: { slug: "example/fork" } }, parent: false },
  });
  expect(switched.seen.lists.some(path => path.startsWith("/repos/example/fork/issues?"))).toBe(true);
});

it("starts a fresh window after a parent top-up when the fork becomes the review source", async () => {
  const parentRows = Array.from({ length: 8 }, (_, i) => pull(i + 1, { body: DECISION }));
  const forkRows = Array.from({ length: 6 }, (_, i) => pull(i + 1, { body: DECISION }));
  const remote = { ...origin, slug: "example/fork" };
  const metadata = (slug: string) => Response.json({
    full_name: slug, private: false, fork: slug === "example/fork", parent: { full_name: "example/parent" },
  });
  const lists: string[] = [];
  const listed = (url: URL) => {
    if (!url.pathname.endsWith("/issues")) return undefined;
    lists.push(decodeURIComponent(url.pathname + url.search));
    const since = url.searchParams.get("since")!;
    const rows = (url.pathname.includes("/example/fork/") ? forkRows : parentRows)
      .filter(row => String(row.updated_at) > since);
    return list(rows, 1, 1);
  };
  const first = fake({
    metadata, counts: { "example/fork": 5, "example/parent": 8 }, filter: listed,
  });
  expect(await run(first.fetch, { remote })).toMatchObject({
    kind: "ready", snapshot: { listed: 8, access: { source: { slug: "example/parent" } }, parent: true },
  });
  lists.length = 0;
  const top = fake({
    metadata, counts: { "example/fork": 5, "example/parent": 8 }, filter: listed,
  });
  expect(await run(top.fetch, { remote, time: Date.parse(end) + 20 * 60_000 })).toMatchObject({ kind: "ready" });
  expect(lists.length).toBeGreaterThan(0);
  expect(lists.every(path => path.includes("since=2025-01-31T23:59:59Z"))).toBe(true);
  lists.length = 0;
  const switched = fake({
    metadata, counts: { "example/fork": 6, "example/parent": 8 }, pulls: 6, filter: listed,
  });
  expect(await run(switched.fetch, { remote, time: Date.parse(end) + 21 * 60_000 })).toMatchObject({
    kind: "ready", snapshot: { listed: 6, access: { source: { slug: "example/fork" } }, parent: false },
  });
  expect(lists.some(path => path.startsWith("/repos/example/fork/issues?") && path.includes("since=2024-12-31T23:59:59Z"))).toBe(true);
  expect(lists.every(path => !path.includes("since=2025-01-31T23:59:59Z"))).toBe(true);
});

it("starts a fresh window when a saved v2 read kept a top-up floor", async () => {
  await run(fake().fetch);
  const key = reviewReadPrefix + "state";
  const state = JSON.parse(writer.setting(project, key)!);
  writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
    .run(JSON.stringify({ ...state, version: 2, floor: "2025-01-31T23:59:59.000Z" }), project, key);
  const refresh = fake();
  expect(await run(refresh.fetch)).toMatchObject({ kind: "ready", snapshot: { listed: 4 } });
  expect(refresh.seen.lists.some(path => path.includes("since=2024-12-31T23:59:59Z"))).toBe(true);
  expect(refresh.seen.lists.every(path => !path.includes("since=2025-01-31T23:59:59Z"))).toBe(true);
});

it("does not list review content when the approved source no longer matches", async () => {
  const fork = fake({
    metadata: slug => Response.json({ full_name: slug, private: false, fork: slug === "example/fork", parent: { full_name: "example/parent" } }),
    counts: { "example/fork": 6, "example/parent": 8 }, pulls: 6,
  });
  const remote = { ...origin, slug: "example/fork" };
  const result = await readReviews(writer, project, remote, { since: start, until: end },
    new ForgeClient(remote, "fixture", fork.fetch), {}, new AbortController(), () => Date.parse(end),
    { expected: { source: { host: "github.com", slug: "example/parent" }, visibility: "public" } });
  expect(result).toEqual({ kind: "changed" });
  expect(fork.seen.lists).toEqual([]);
});

const requested = (fetch: ReturnType<typeof fake>["fetch"]) => fetch.mock.calls.map(([input]) => String(input));

it("does not follow a renamed repository slug", async () => {
  const renamed = fake({
    metadata: () => Response.json({ full_name: "example/renamed", private: false }),
  });
  const error = await run(renamed.fetch).catch(caught => caught);
  expect(error).toBeInstanceOf(SourceError);
  expect(error).toMatchObject({ problem: "moved" });
  expect(renamed.seen.lists).toEqual([]);
  expect(requested(renamed.fetch).some(url => url.includes("example/renamed"))).toBe(false);
});

it("does not follow a redirected parent onto a new slug", async () => {
  const fork = fake({
    metadata: slug => Response.json({
      full_name: slug === "example/parent" ? "example/moved" : slug, private: false,
      fork: slug === "example/fork", parent: { full_name: "example/parent" },
    }),
    counts: { "example/fork": 5, "example/parent": 6, "example/moved": 9 },
  });
  await expect(run(fork.fetch, { remote: { ...origin, slug: "example/fork" } })).rejects.toMatchObject({ problem: "moved" });
  expect(fork.seen.lists).toEqual([]);
  expect(requested(fork.fetch).some(url => url.includes("example/moved"))).toBe(false);
  expect(fork.seen.lists.some(path => path.includes("/repos/example/fork/issues"))).toBe(false);
});

it.each([
  ["missing full_name", () => Response.json({ private: false })],
  ["malformed full_name", () => Response.json({ full_name: "not a slug", private: false })],
  ["nested full_name", () => Response.json({ full_name: "example/repo/extra", private: false })],
  ["missing metadata", () => Response.json(null)],
] as const)("treats origin %s as unavailable, not moved", async (_name, metadata) => {
  const missing = fake({ metadata });
  await expect(run(missing.fetch)).rejects.toMatchObject({ problem: "unavailable" });
  expect(missing.seen.lists).toEqual([]);
  expect(requested(missing.fetch).some(url => url.includes("example/renamed") || url.includes("example/parent"))).toBe(false);
});

it.each([
  ["missing full_name", { private: false }],
  ["malformed full_name", { full_name: "not a slug", private: false }],
  ["missing metadata", null],
] as const)("treats parent %s as unavailable, not moved, and does not keep the fork", async (_name, parent) => {
  const fork = fake({
    metadata: slug => slug === "example/parent"
      ? Response.json(parent)
      : Response.json({ full_name: slug, private: false, fork: slug === "example/fork", parent: { full_name: "example/parent" } }),
    counts: { "example/fork": 5, "example/parent": 6 },
  });
  await expect(run(fork.fetch, { remote: { ...origin, slug: "example/fork" } })).rejects.toMatchObject({ problem: "unavailable" });
  expect(fork.seen.lists).toEqual([]);
  expect(requested(fork.fetch).some(url => url.includes("example/moved"))).toBe(false);
});

it("keeps a case-only origin identity", async () => {
  const remote = { ...origin, slug: "Example/Repo" };
  const cased = fake({
    metadata: () => Response.json({ full_name: "example/repo", private: false }),
  });
  const result = await run(cased.fetch, { remote });
  expect(result).toMatchObject({ kind: "ready" });
  expect(result.kind === "ready" && result.snapshot.access.source.slug.toLowerCase()).toBe("example/repo");
  expect(cased.seen.lists.some(path => path.toLowerCase().startsWith("/repos/example/repo/issues?"))).toBe(true);
  expect(requested(cased.fetch).some(url => url.includes("/repos/example/renamed"))).toBe(false);
});

it("keeps a case-only parent identity", async () => {
  const fork = fake({
    metadata: slug => Response.json({
      full_name: slug.toLowerCase() === "example/parent" ? "example/parent" : slug, private: false,
      fork: slug.toLowerCase() === "example/fork", parent: { full_name: "Example/Parent" },
    }),
    counts: { "Example/Parent": 6, "example/parent": 6, "Example/Fork": 5, "example/fork": 5 },
    rows: () => Array.from({ length: 6 }, (_, i) => pull(i + 1, { body: DECISION })),
  });
  const result = await run(fork.fetch, { remote: { ...origin, slug: "Example/Fork" } });
  expect(result).toMatchObject({ kind: "ready", snapshot: { parent: true } });
  expect(result.kind === "ready" && result.snapshot.access.source.slug.toLowerCase()).toBe("example/parent");
  expect(fork.seen.lists.some(path => path.toLowerCase().startsWith("/repos/example/parent/issues?"))).toBe(true);
  expect(fork.seen.lists.some(path => path.toLowerCase().includes("/repos/example/fork/issues"))).toBe(false);
});

it("does not treat a renamed origin as a parent fallback", async () => {
  const fork = fake({
    metadata: () => Response.json({
      full_name: "example/renamed", private: false, fork: true, parent: { full_name: "example/parent" },
    }),
    counts: { "example/fork": 5, "example/parent": 6, "example/renamed": 9 },
  });
  await expect(run(fork.fetch, { remote: { ...origin, slug: "example/fork" } })).rejects.toMatchObject({ problem: "moved" });
  expect(fork.seen.lists).toEqual([]);
  expect(requested(fork.fetch).some(url => url.includes("example/renamed") || url.includes("example/parent"))).toBe(false);
});

it("does not keep the fork when the parent count cannot be read", async () => {
  const fork = fake({
    metadata: slug => Response.json({ full_name: slug, private: false, fork: slug === "example/fork", parent: { full_name: "example/parent" } }),
    counts: { "example/fork": 5, "example/parent": 6 },
    filter: (_url, body) => {
      if (!body?.includes("HarvestForkParent")) return undefined;
      const query = JSON.parse(body) as { variables?: { q?: string } };
      return query.variables?.q?.includes("example/parent") ? Response.json({ data: { search: {} } }) : undefined;
    },
  });
  await expect(run(fork.fetch, { remote: { ...origin, slug: "example/fork" } })).rejects.toThrow();
  expect(fork.seen.lists).toEqual([]);
});

it("requires a new read when repository visibility changes", async () => {
  expect(await run(fake().fetch)).toMatchObject({ kind: "ready", snapshot: { access: { visibility: "public" } } });
  const switched = fake({
    metadata: slug => Response.json({ full_name: slug, private: true }),
  });
  const result = await readReviews(writer, project, origin, { since: start, until: end },
    new ForgeClient(origin, "fixture", switched.fetch), {}, new AbortController(), () => Date.parse(end),
    { expected: { source: origin, visibility: "public" } });
  expect(result).toEqual({ kind: "changed" });
  expect(switched.seen.lists).toEqual([]);
});

it("keeps a private fork private when the selected parent is public", async () => {
  const fork = fake({
    metadata: slug => Response.json({
      full_name: slug, private: slug === "example/fork", fork: slug === "example/fork",
      parent: { full_name: "example/parent" },
    }),
    counts: { "example/fork": 5, "example/parent": 6 },
    rows: () => Array.from({ length: 6 }, (_, i) => pull(i + 1, { body: DECISION })),
  });
  expect(await run(fork.fetch, { remote: { ...origin, slug: "example/fork" } })).toMatchObject({
    kind: "ready", snapshot: { access: { source: { slug: "example/parent" }, visibility: "private" }, parent: true },
  });
});

it("accepts a repository lookup that takes longer than four seconds", { timeout: 15_000 }, async () => {
  const { fetch } = fake({ pulls: 0 });
  const slow: typeof globalThis.fetch = async (input, init) => {
    if (String(input).endsWith(`/repos/${origin.slug}`)) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 4_200);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        }, { once: true });
      });
    }
    return fetch(input, init);
  };
  expect(await run(slow)).toMatchObject({ kind: "ready", snapshot: { listed: 0 } });
});

it.each(["ENOTFOUND", "ECONNREFUSED", "ENETUNREACH"])("reports %s without retrying", async code => {
  const offline = vi.fn<typeof globalThis.fetch>(async () => { throw new TypeError("fetch failed", { cause: { code } }); });
  expect(await run(offline)).toEqual({ kind: "offline" });
  expect(offline).toHaveBeenCalledOnce();
});

it("keeps unexpected review failures out of the offline message and records a local diagnostic", async () => {
  vi.stubEnv("MEX_HOME", home);
  const local = openRecord({ isNetwork: () => false });
  const location = local.location;
  local.close();
  try {
    const error = new TypeError("fixture error detail");
    await expect(run(async () => { throw error; })).rejects.toBe(error);
    const read = startReviewRead(home, project, { since: start, until: end }, {}, Promise.reject(error));
    const result = await read.result;
    await read.closed;
    expect(result).toEqual({ kind: "failed" });
    expect(reviewReadNotice(result)).toContain("couldn't read the reviews");
    const log = readFileSync(join(location.home, "background.log"), "utf8");
    expect(log).toContain("Review read failed while finding the remote (TypeError)");
    expect(log).not.toContain(error.message);
  } finally { vi.unstubAllEnvs(); }
});

it("goes straight on when the read is done, and hands a long read to the analysis", async () => {
  const stop = new AbortController(), draw = vi.fn();
  const ready = { kind: "none" } as const;
  const shared = { window: { since: start, until: end }, signal: stop.signal, stop: () => stop.abort() };
  expect(await waitForReview({ ...shared, progress: {}, result: Promise.resolve(ready) }, draw, true, stop.signal)).toBe(ready);
  expect(draw).not.toHaveBeenCalled();
  let clock = 0;
  const progress = { access: { source: origin, visibility: "public" } as const, total: 5000, done: 10 };
  const slow = waitForReview({ ...shared, progress, result: new Promise(() => {}) }, draw, true, stop.signal, () => clock);
  let ended = false;
  void slow.then(() => { ended = true; });
  for (let i = 0; i < 40 && !ended; i++) { clock += 1000; progress.done += 4; await new Promise(resolve => setTimeout(resolve, 100)); }
  expect(await slow).toBeUndefined();
  // At 4 a second, 5,000 pull requests are far more than a minute away: handed over within seconds, not a minute.
  expect(clock).toBeLessThan(15_000);
  expect(draw).toHaveBeenCalled();
  // A lookup without repository access has the same wait cap, with a different ending.
  expect(await waitForReview({ ...shared, progress: {}, result: new Promise(() => {}) }, draw, true, stop.signal,
    () => clock += 60_000)).toEqual({ kind: "slow" });
  // A dry run waits for the whole read.
  const done = { kind: "ready" } as never;
  let finish!: (value: never) => void;
  const dry = waitForReview({ ...shared, progress, result: new Promise(resolve => { finish = resolve; }) }, draw, false, stop.signal, () => clock += 60_000);
  setTimeout(() => finish(done), 600);
  expect(await dry).toBe(done);
}, 20_000);

it("counts completed pull requests once even when comment batches finish out of order", async () => {
  let releaseFirst!: () => void, releaseSecond!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const second = new Promise<void>(resolve => { releaseSecond = resolve; });
  const observed: number[] = [];
  const progress: ReviewProgress = {
    get done() { return observed.at(-1); },
    set done(value) { if (value !== undefined) observed.push(value); },
  };
  const numbers = Array.from({ length: 32 }, (_, i) => 100 + i);
  const talk = Object.fromEntries(numbers.map(number =>
    [number, Array.from({ length: 5 }, (_, j) => said(`IC_${number}_${j}`))]));
  const { fetch } = fake({
    talk,
    rows: () => numbers.map(number => pull(number, { body: DECISION })),
  });
  const batches = new Map<boolean, typeof first>();
  const slow = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    if (String(init?.body ?? "").includes("HarvestCommentText")) {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { ids: string[] } };
      const half = Number(variables.ids[0]!.split("_")[1]) < 116;
      if (!batches.has(half)) batches.set(half, batches.size === 0 ? first : second);
      await batches.get(half)!;
    }
    return fetch(input, init);
  });
  const pending = run(slow, { progress, time: "real" });
  try {
    await vi.waitFor(() => expect(batches.size).toBe(2));
    expect(progress).toMatchObject({ done: 0, total: 32 });
    releaseSecond();
    await vi.waitFor(() => expect(progress.done).toBe(16));
    expect(progress.total).toBe(32);
  } finally {
    releaseFirst();
    releaseSecond();
    await pending;
  }
  expect(await pending).toMatchObject({ kind: "ready" });
  expect(progress).toMatchObject({ done: 32, total: 32 });
  expect(observed).toEqual([0, 5, 10, 15, 16, 21, 26, 31, 32]);
});

it("keeps waiting for a small read when its first batch is slow", async () => {
  const stop = new AbortController();
  let finish!: (result: { kind: "none" }) => void;
  const result = new Promise<{ kind: "none" }>(resolve => { finish = resolve; });
  const progress: ReviewProgress = { access: { source: origin, visibility: "public" }, total: 16, done: 0 };
  const draw = vi.fn();
  let clock = 0;
  const pending = waitForReview({ window: { since: start, until: end }, signal: stop.signal, stop: () => stop.abort(),
    progress, result }, draw, true, stop.signal, () => clock);
  try {
    await vi.waitFor(() => expect(draw).toHaveBeenCalled());
    clock = 4000;
    await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(2));
  } finally { finish({ kind: "none" }); }
  expect(await pending).toEqual({ kind: "none" });
});

it("keeps the lock until the read is stopped, so a second reader does not start", async () => {
  const stop = new AbortController();
  const { fetch } = fake({ rows: () => [] });
  const first = await readReviews(writer, project, origin, { since: start, until: end },
    new ForgeClient(origin, "fixture", fetch), {}, stop, () => Date.parse(end), { keep: true });
  expect(first).toMatchObject({ kind: "ready", snapshot: { listed: 0 } });
  const again = vi.fn();
  const second = await readReviews(writer, project, origin, { since: start, until: end },
    new ForgeClient(origin, "fixture", again), {}, new AbortController(), () => Date.parse(end));
  expect(second).toEqual({ kind: "shared" });
  expect(again).not.toHaveBeenCalled();
  expect(reviewReadNotice(second)).toBe("Deep analysis: another MEX window is reading this repo's reviews. The next `mex` uses that read.");
  expect(reviewReadNotice(second)).not.toMatch(/\.lock|process \d/u);
  stop.abort();
  const third = fake({ rows: () => [] });
  expect(await run(third.fetch)).toMatchObject({ kind: "ready" });
});

it("reads nothing without a GitHub remote", async () => {
  const { execFileSync } = await import("node:child_process");
  const { startReviewRead } = await import("../review-read.js");
  const root = mkdtempSync(join(tmpdir(), "mex-review-remote-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  try {
    expect(await startReviewRead(root, project, { since: start, until: end }, { GH_TOKEN: "fixture" }).result).toEqual({ kind: "none" });
    execFileSync("git", ["remote", "add", "origin", "https://gitlab.com/example/repo.git"], { cwd: root });
    expect(await startReviewRead(root, project, { since: start, until: end }, { GH_TOKEN: "fixture" }).result).toEqual({ kind: "none" });
    expect(request).not.toHaveBeenCalled();
    expect(reviewReadNotice({ kind: "none" })).toContain("needs a GitHub remote");
  } finally {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

it("tells a failed remote lookup apart from no GitHub remote", async () => {
  const { startReviewRead } = await import("../review-read.js");
  const window = { since: start, until: end };
  const missed = await startReviewRead(home, project, window, {}, { ok: false }).result;
  expect(missed).toEqual({ kind: "unread" });
  expect(reviewReadNotice(missed)).toContain("couldn't read the Git remote");
  expect(reviewReadNotice(missed)).toContain("mex learn");
  const absent = await startReviewRead(home, project, window, {}, { ok: true }).result;
  expect(absent).toEqual({ kind: "none" });
  expect(reviewReadNotice(absent)).toContain("needs a GitHub remote");
  expect(reviewReadNotice({ kind: "off" })).toContain("mex on");
  expect(reviewReadNotice({ kind: "stopped" })).toContain("stopped before the reviews");
});

it("returns at once when another MEX holds the read, and does not start one", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, realpathSync } = await import("node:fs");
  const { startReviewRead } = await import("../review-read.js");
  const { setCheckoutEnabled } = await import("../../controls/index.js");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mex-shared-read-")));
  const root = join(base, "repo");
  mkdirSync(root);
  vi.stubEnv("MEX_HOME", base);
  vi.stubEnv("MEX_OFF", "");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Start"], { cwd: root });
  const record = openRecord({ isNetwork: () => false, projectPath: root });
  let holderStop: AbortController | undefined;
  let run: ReturnType<typeof startReviewRead> | undefined;
  let releaseGate: () => void = () => {};
  try {
    const checkout = setCheckoutEnabled(record, root, true);
    const remote = { host: "github.com" as const, slug: "example/memory" };
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    holderStop = new AbortController();
    const holderFetch = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0]) => {
      const url = String(input);
      if (String(url).includes("/repos/")) {
        await gate;
        return Response.json({ full_name: "example/memory", private: false });
      }
      return Response.json([]);
    });
    const holder = readReviews(record, checkout.project_id, remote, { since: start, until: end },
      new ForgeClient(remote, "fixture", holderFetch), {}, holderStop, () => Date.parse(end));
    await vi.waitFor(() => expect(holderFetch).toHaveBeenCalled());
    const seen = vi.fn();
    vi.stubGlobal("fetch", seen);
    run = startReviewRead(checkout.path, checkout.project_id, { since: start, until: end }, { GH_TOKEN: "fixture" }, { ok: true, repo: remote });
    const result = await Promise.race([
      run.result,
      new Promise<string>(resolve => setTimeout(() => resolve("waited"), 500)),
    ]);
    expect(result).toEqual({ kind: "shared" });
    expect(seen).not.toHaveBeenCalled();
    if (typeof result !== "string") {
      expect(reviewReadNotice(result)).toBe("Deep analysis: another MEX window is reading this repo's reviews. The next `mex` uses that read.");
      expect(reviewReadNotice(result)).not.toMatch(/\.lock|process \d/u);
    }
    holderStop.abort();
    releaseGate();
    await holder;
  } finally {
    releaseGate();
    holderStop?.abort();
    run?.stop();
    await run?.closed;
    record.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
