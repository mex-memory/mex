import { describe, expect, it } from "vitest";
import { SourceError, Stopped } from "../forge.js";
import { emptyHarvestEvidence } from "../harvest/estimate.js";
import { practiceClient } from "../harvest/index.js";
import { fetchPracticeSample, PRACTICE_COMMIT_CAP, PRACTICE_FILE_CAP } from "../practice-sample.js";

const until = "2026-06-01T00:00:00.000Z";
const repo = { host: "github.com", slug: "acme/app" };

function row(number: number, mergedAt: string, bot = false, commitsTruncated = false) {
  return {
    number, mergedAt, title: "fix: thing", body: "Notes", baseRefName: "main", headRefName: "feat/thing",
    author: { __typename: bot ? "Bot" : "User" },
    files: { totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [
      { path: "src/a.ts", changeType: "MODIFIED" }, { path: ".changelog/12.fixed", changeType: "ADDED" },
    ] },
    commits: { totalCount: commitsTruncated ? 5 : 1, pageInfo: { hasNextPage: commitsTruncated }, nodes: [{ commit: { messageHeadline: "fix: thing" } }] },
  };
}

const world = [row(1, "2026-05-01T00:00:00.000Z"), row(2, "2026-05-20T00:00:00.000Z", true, true), row(3, until)];

function inWindow(query: string): typeof world {
  const match = /merged:(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/u.exec(query);
  if (!match) return [];
  return world.filter(item => item.mergedAt.slice(0, 10) >= match[1]! && item.mergedAt.slice(0, 10) <= match[2]!);
}

function graphql(queries: string[]) {
  return async (query: string, variables: Record<string, unknown>) => {
    queries.push(query);
    expect(query.startsWith("query Practice")).toBe(true);
    if (query.includes("PracticeCount")) {
      const q = String(variables.q);
      expect(q).not.toMatch(/bot|author:/iu);
      return { search: { issueCount: inWindow(q).length } };
    }
    if (query.includes("PracticePage")) {
      const nodes = inWindow(String(variables.q)).map(item => ({ number: item.number, mergedAt: item.mergedAt }));
      return { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } };
    }
    const numbers = [...query.matchAll(/pullRequest\(number: (\d+)\)/gu)].map(match => Number(match[1]));
    expect(query).toContain(`commits(first: ${PRACTICE_COMMIT_CAP})`);
    expect(query).toContain(`files(first: ${PRACTICE_FILE_CAP})`);
    expect(query).toContain("nodes { path changeType }");
    const repository: Record<string, unknown> = {};
    for (const number of numbers) repository[`n${number}`] = world.find(item => item.number === number);
    return { repository };
  };
}

describe("practice sample", () => {
  it("checks recent merges only within the harvest request budget and active run", async () => {
    const source = { ...repo, host: "github.com" as const };
    const plan = { id: "current", source, requestBudget: 3 };
    const cursor = { sources: {}, run: { id: plan.id, requests: 2, evidence: emptyHarvestEvidence } };
    let opens = 0;
    const open = async () => {
      opens++;
      return { repo: source, anonymous: false, get: async () => undefined, graphql: async () => ({ ok: true }) };
    };
    await expect(practiceClient({ ...plan, id: "other" }, cursor, open)).resolves.toBeUndefined();
    await expect(practiceClient(plan, cursor, open, AbortSignal.abort())).rejects.toBeInstanceOf(Stopped);
    const client = await practiceClient(plan, cursor, open);
    await expect(client!.graphql("query", {})).resolves.toEqual({ ok: true });
    await expect(client!.graphql("query", {})).rejects.toBeInstanceOf(SourceError);
    await expect(practiceClient(plan, cursor, open)).resolves.toBeUndefined();
    expect(opens).toBe(1);
    expect(cursor.run.requests).toBe(plan.requestBudget);
    cursor.run.requests = 10_001;
    const continued = await practiceClient({ ...plan, requestBudget: "unlimited" }, cursor, open);
    await expect(continued!.graphql("query", {})).resolves.toEqual({ ok: true });
    expect(cursor.run.requests).toBe(10_002);
  });

  it("keeps a bot, drops a merge at the window end, and does not call a model", async () => {
    const queries: string[] = [];
    const sample = await fetchPracticeSample(graphql(queries), repo, until);
    expect(sample?.map(item => item.number)).toEqual([2, 1]);
    expect(sample?.find(item => item.number === 2)?.bot).toBe(true);
    expect(sample?.find(item => item.number === 2)?.commitsTruncated).toBe(true);
    expect(sample?.find(item => item.number === 2)?.addedFiles).toEqual([".changelog/12.fixed"]);
    expect(sample?.some(item => item.number === 3)).toBe(false);
    expect(queries.some(query => query.includes("PracticeDetail"))).toBe(true);
  });

  it("reads past four search pages, 48 calls and the first pages of merge files and commits", async () => {
    let calls = 0;
    const mergedAt = "2026-05-31T10:00:00Z";
    const sample = await fetchPracticeSample(async (query, variables) => {
      calls++;
      if (query.includes("PracticeCount")) return { search: { issueCount: 500 } };
      if (query.includes("PracticePage")) {
        const page = Number(variables.cursor);
        return { search: { pageInfo: { hasNextPage: page < 4, endCursor: String(page + 1) },
          nodes: Array.from({ length: 100 }, (_, index) => ({ number: page * 100 + index + 1, mergedAt })) } };
      }
      if (query.includes("PracticeConnection")) {
        const files = query.includes("files(first:");
        expect(variables.after).toBe(files ? "filepage" : "commitpage");
        const page = { totalCount: files ? 3 : 2, pageInfo: { hasNextPage: false },
          nodes: files ? [{ path: "extra.md", changeType: "ADDED" }] : [{ commit: { messageHeadline: "fix: later" } }] };
        return { repository: { pullRequest: { [files ? "files" : "commits"]: page } } };
      }
      const repository: Record<string, unknown> = {};
      for (const [_, id] of query.matchAll(/pullRequest\(number: (\d+)\)/gu)) {
        const first = row(Number(id), mergedAt);
        repository["n" + id] = { ...first,
          files: { ...first.files, totalCount: 3, pageInfo: { hasNextPage: true, endCursor: "filepage" } },
          commits: { ...first.commits, totalCount: 2, pageInfo: { hasNextPage: true, endCursor: "commitpage" } } };
      }
      return { repository };
    }, repo, until);
    expect(calls).toBeGreaterThan(48);
    expect(sample).toHaveLength(100);
    expect(sample?.[0]).toMatchObject({ number: 500, filesTruncated: false, commitsTruncated: false,
      addedFiles: [".changelog/12.fixed", "extra.md"], commits: ["fix: thing", "fix: later"] });
  });

  it("returns nothing when the window is still paging or the host is not GitHub", async () => {
    let calls = 0;
    const paging = async (query: string) => {
      calls += 1;
      if (query.includes("PracticeCount")) return { search: { issueCount: 3 } };
      return { search: { pageInfo: { hasNextPage: true, endCursor: "next" }, nodes: [{ number: 1, mergedAt: "2026-05-01T00:00:00.000Z" }] } };
    };
    expect(await fetchPracticeSample(paging, repo, until)).toBeUndefined();
    expect(calls).toBeGreaterThan(0);
    let used = false;
    expect(await fetchPracticeSample(async () => { used = true; return {}; }, { host: "gitlab.com", slug: "acme/app" }, until)).toBeUndefined();
    expect(used).toBe(false);
  });

  it("rejects an incomplete response and halves a query the host refuses", async () => {
    const huge: string[] = [];
    expect(await fetchPracticeSample(async query => {
      huge.push(query);
      return { search: { issueCount: 500 } };
    }, repo, until)).toBeUndefined();
    expect(huge.some(query => query.includes("PracticeDetail"))).toBe(false);

    const batches: number[] = [];
    const sample = await fetchPracticeSample(async query => {
      if (query.includes("PracticeCount")) return { search: { issueCount: world.length } };
      if (query.includes("PracticePage")) {
        return { search: { pageInfo: { hasNextPage: false }, nodes: world.map(item => ({ number: item.number, mergedAt: item.mergedAt })) } };
      }
      const numbers = [...query.matchAll(/pullRequest\(number: (\d+)\)/gu)].map(match => Number(match[1]));
      batches.push(numbers.length);
      if (numbers.length > 1) throw new SourceError("limit");
      return { repository: { [`n${numbers[0]}`]: world.find(item => item.number === numbers[0]) } };
    }, repo, until);
    expect(batches).toContain(2);
    expect(batches).toContain(1);
    expect(sample?.map(item => item.number).sort()).toEqual([1, 2]);
  });
});
