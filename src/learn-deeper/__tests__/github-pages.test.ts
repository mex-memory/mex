import { describe, expect, it, vi } from "vitest";
import { SourceError, Stopped } from "../forge.js";
import { Gaps, groupLeftOut } from "../harvest/evidence.js";
import { captureChanges, changes, observeAuthors, readSpokenText, revertDiscussion, ReviewRead, savedComments, type ForgeItem } from "../harvest/forge.js";
import { connection } from "../harvest/github-pages.js";
import type { HarvestDeps } from "../harvest/types.js";

type Row = Record<string, unknown>;
const repo = { host: "github.com", slug: "example/routes" } as const;
const at = "2026-11-11T00:00:00.000Z";
const merged: ForgeItem = { source: "merged", point: { id: "1", at } };
const closed: ForgeItem = { source: "closed", point: { id: "2", at } };
const issue: ForgeItem = { source: "issue", point: { id: "3", at } };
const author = { __typename: "User", login: "reviewer" };
const client = (graphql: NonNullable<HarvestDeps["client"]>["graphql"]) =>
  ({ repo, graphql, anonymous: false, get: async () => undefined });
const note = (id: string): Row => ({ id, author, createdAt: at, updatedAt: at, authorAssociation: "MEMBER" });
const list = (count: number, make: (index: number) => Row) => Array.from({ length: count }, (_, i) => make(i));

// Model GitHub's page boundaries. Discussion pages come from the end, and
// nested replies have their own node cursors independent of the PR's cursor.
function page(nodes: Row[], size: number, backward = false, cursor?: string) {
  const pos = cursor === undefined ? backward ? nodes.length : 0 : Number(cursor.slice(1));
  const start = backward ? Math.max(0, pos - size) : pos;
  const end = backward ? pos : Math.min(nodes.length, pos + size);
  return { nodes: nodes.slice(start, end), totalCount: nodes.length, pageInfo: backward
    ? { hasPreviousPage: start > 0, startCursor: "c" + start }
    : { hasNextPage: end < nodes.length, endCursor: "c" + end } };
}

function history(compact: boolean) {
  const bodies = new Map<string, Row>();
  const comment = (id: string) => {
    const row = { ...note(id), body: "Explain the decision for " + id };
    bodies.set(id, row);
    return compact ? note(id) : row;
  };
  const replies = list(126, i => comment("reply_" + i));
  const files = list(237, i => ({ path: "src/routes/" + i + ".ts" }));
  const comments = list(126, i => comment("issue_" + i));
  const reviews = list(121, i => ({ ...comment("review_" + i), authorCanPushToRepository: true }));
  const labels = list(46, i => ({ name: i === 45 ? "stale" : "label " + i }));
  const threads = list(127, i => ({
    id: "thread_" + i, path: "src/example.ts", comments: page(i === 126 ? replies : [comment("thread_note_" + i)], 4),
  }));
  const closedThreads = list(9, i => ({ id: "closed_" + i, comments: page([comment("closed_note_" + i)], 4) }));
  const source = (num: number): Record<string, Row[]> => num === 1 ? { files, comments, reviews, reviewThreads: threads }
    : num === 2 ? { labels, reviewThreads: closedThreads } : { comments: [comment("very_old"), ...comments], labels };
  const initial = (num: number) => ({
    number: num, author, ...(num === 1 ? { mergedAt: at, changedFiles: files.length } : { closedAt: at }),
    ...Object.fromEntries(Object.entries(source(num)).map(([field, rows]) => {
      const backward = field === "comments" || field === "reviews";
      const size = field === "labels" ? 30 : field === "files" ? 24 : field === "reviewThreads" && num === 2 ? 4 : 12;
      return [field, page(rows, size, backward)];
    })),
  });
  const graphql = vi.fn(async (query: string, variables: Row): Promise<Row> => {
    if (query.includes("HarvestCommentText")) {
      const ids = variables.ids as string[];
      expect(ids.length).toBeLessThanOrEqual(25);
      return { nodes: ids.map(id => bodies.get(id)) };
    }
    if (query.includes("HarvestChanges")) {
      expect(query).toContain("hasPreviousPage startCursor");
      expect(query).toContain("hasNextPage endCursor");
      return { repository: { p0: initial(1), p1: initial(2), p2: initial(3) } };
    }
    expect(query).toMatch(/Harvest(?:ConnectionPages|Replies|ThreadPages)/u);
    expect(query).not.toContain("thread_126");
    if (compact) expect(query).not.toContain(" body ");
    if (query.includes("HarvestReplies")) {
      expect(variables.id0).toBe("thread_126");
      const size = Number(/comments\(first:(\d+)/u.exec(query)?.[1]);
      if (size > 16) throw new SourceError("limit");
      return { p0: { comments: page(replies, size, false, String(variables.a0)) } };
    }
    const aliases = [...query.matchAll(/p(\d+):(?:issue|pullRequest)\(number:(\d+)\)\{(\w+)\((first|last):(\d+),(before|after):\$a(\d+)/gu)];
    expect(aliases.length).toBeGreaterThan(0);
    if (aliases.length > 1) throw new SourceError("limit");
    const [, index, number, field, direction, size, relative, variable] = aliases[0]!;
    expect(relative).toBe(direction === "first" ? "after" : "before");
    expect(index).toBe(variable);
    return { repository: { ["p" + index]: {
      [field!]: page(source(Number(number))[field!]!, Number(size), direction === "last", String(variables["a" + variable])),
    } } };
  });
  return { ...client(graphql), graphql };
}

describe("GitHub harvest pagination", () => {
  it.each([true, false])("reads the full history and preserves order and replies, compact=%s", async compact => {
    const read = history(compact);
    const items = [merged, closed, issue];
    const gaps = new Gaps();
    const snapshot = compact ? await captureChanges(read, items) : undefined;
    if (snapshot) {
      expect(snapshot.spoken.size).toBeGreaterThan(400);
      expect(snapshot.spoken.get("reply_125")).not.toHaveProperty("body");
      await readSpokenText(read, snapshot.spoken);
      expect(snapshot.textIds.get("merged:1")).toContain("reply_125");
      expect(savedComments(snapshot.rows.get("merged:1")!)).toContainEqual({ id: "reply_125", updatedAt: at });
    }
    const cached = { ...client(async () => { throw new Error("checkpoint was already complete"); }),
      savedChange: (key: string) => structuredClone(snapshot?.rows.get(key)) };
    const [pr, unmerged, ticket] = await changes(snapshot ? cached : read, items, gaps, () => true);
    expect(gaps.list()).toEqual([]);
    expect(connection(pr!.row.files).nodes).toHaveLength(237);
    expect(connection(pr!.row.comments).nodes.map(row => row.id)).toEqual(Array.from({ length: 126 }, (_, i) => "issue_" + i));
    expect(connection(pr!.row.reviews).nodes).toHaveLength(121);
    expect(pr!.threads).toHaveLength(127);
    const replies = connection(pr!.threads.at(-1)?.comments).nodes;
    expect(replies).toHaveLength(126);
    expect(replies.at(-1)).toMatchObject({ id: "reply_125", body: "Explain the decision for reply_125" });
    expect(unmerged!.threads).toHaveLength(9);
    expect(connection(unmerged!.row.labels).nodes.at(-1)?.name).toBe("stale");
    expect(connection(ticket!.row.comments).nodes[0]?.id).toBe("very_old");
    expect(connection(ticket!.row.labels).nodes).toHaveLength(46);
  });

  it("completes both connections for related reverts and observes the review grant", async () => {
    const read = client(async query => {
      if (query.includes("HarvestRevertDiscussion")) return { repository: { p1: {
        comments: page([note("a"), note("b")], 1, true), reviews: page([note("c"), note("d")], 1, true),
      } } };
      if (query.includes("reviews(")) return { repository: { p0: { reviews: page([{ ...note("c"), authorCanPushToRepository: true }], 1, true) } } };
      return { repository: { p0: { comments: page([note("a")], 1, true) } } };
    });
    const gaps = new Gaps(), reviewer = new ReviewRead(read, gaps);
    const related = await revertDiscussion(read, [1], gaps);
    observeAuthors(reviewer, [], related);
    expect(reviewer.knowsWriter(author.login)).toBe(true);
    expect(connection(related.get(1)?.comments).nodes.map(node => node.id)).toEqual(["a", "b"]);
    expect(gaps.list()).toEqual([]);
  });

  it.each(["cycle", "empty", "duplicates", "oversized", "unavailable"])("records a partial %s page through the compact checkpoint without looping", async mode => {
    let requests = 0;
    const read = client(async () => {
      if (++requests > 4) throw new Error("cursor did not advance");
      if (requests > 1 && mode === "unavailable") throw new SourceError("unavailable");
      const nodes = requests === 1 ? [{ path: "first" }] : mode === "empty" ? [] : mode === "duplicates" ? [{ path: "first" }]
        : mode === "oversized" ? list(101, i => ({ path: String(i) })) : [{ path: String(requests) }];
      return { repository: { p0: { number: 1, mergedAt: at, files: {
        nodes, totalCount: 120, pageInfo: { hasNextPage: true, endCursor: requests % 2 ? "first" : "second" },
      } } } };
    });
    const saved = await captureChanges(read, [merged]);
    const gaps = new Gaps();
    const [change] = await changes({ ...read, savedChange: key => saved.rows.get(key) }, [merged], gaps, () => true);
    expect(connection(change!.row.files).nodes[0]).toEqual({ path: "first" });
    expect(gaps.list()).toEqual(["GitHub returned an incomplete list of changed files."]);
    expect(groupLeftOut(gaps.list())).toEqual([{ label: "Couldn't check", text: "some changed files on GitHub" }]);
    expect(requests).toBe(mode === "cycle" ? 3 : 2);
  });

  it.each([new SourceError("rate-limit", 12345), new Stopped()])("propagates a provider pause or cancellation during continuation", async error => {
    const read = client(async query => {
      if (query.includes("HarvestChanges")) return { repository: { p0: { number: 1, mergedAt: at, comments: page([note("a"), note("b")], 1, true) } } };
      throw error;
    });
    await expect(captureChanges(read, [merged])).rejects.toBe(error);
  });

  it("checks all distinct authors, reuses verified permissions across batches, and never invents write access", async () => {
    const get = vi.fn(async (path: string) => {
      if (path.includes("unknown")) return undefined;
      if (path.includes("limited")) throw new SourceError("rate-limit", 12345);
      return { more: false, value: { permission: path.includes("readonly") ? "read" : "write" } };
    });
    const read = { ...client(async () => ({})), get };
    const access = {}, gaps = new Gaps(), first = new ReviewRead(read, gaps, access);
    const row = { authorAssociation: "MEMBER" };
    for (let i = 0; i < 27; i++) expect(await first.canWrite(row, "user-" + i)).toBe(true);
    const next = new ReviewRead(read, gaps, access);
    expect(await next.canWrite(row, "user-26")).toBe(true);
    expect(get).toHaveBeenCalledTimes(27);
    expect(gaps.list()).toEqual([]);
    expect(await next.canWrite(row, "readonly", true)).toBe(false);
    expect(await next.canWrite(row, "unknown")).toBe(false);
    expect(await next.canWrite(row, "unknown", true)).toBe(true);
    expect(next.knowsWriter("unknown")).toBe(false);
    expect(gaps.list()).toEqual(["Some authors' write access could not be verified."]);
    await expect(next.canWrite(row, "limited")).rejects.toMatchObject({ problem: "rate-limit" });
  });
});
