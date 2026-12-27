/**
 * The newest merged pull requests, including bots. The harvest cannot supply
 * this: it skips bots and does not read the base, the head, or commit subjects.
 * Search is not ordered by merge time, so the window is counted, fetched, and
 * then sorted. A pull request merged at or after `until` is dropped. An
 * incomplete window is not a sample: the caller keeps the last verdict.
 */
import { SourceError } from "./forge.js";
import type { MergedPull } from "./practice.js";

const SAMPLE = 100;
const PAGE_SIZE = 100;
const DETAIL_BATCH = 8;
const MAX_SPAN_DAYS = 4000;
const DAY = 86_400_000;
const slugPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export const PRACTICE_COMMIT_CAP = 20;
export const PRACTICE_FILE_CAP = 100;

type Graphql = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

const countQuery = `query PracticeCount($q: String!) { search(query: $q, type: ISSUE, first: 1) { issueCount } }`;
const pageQuery = `query PracticePage($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: ${PAGE_SIZE}, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { number mergedAt } }
  }
}`;

function detailQuery(numbers: readonly number[]): string {
  const fields = numbers.map(number => `n${number}: pullRequest(number: ${number}) {
    number title body mergedAt baseRefName headRefName
    author { __typename }
    files(first: ${PRACTICE_FILE_CAP}) { totalCount pageInfo { hasNextPage endCursor } nodes { path changeType } }
    commits(first: ${PRACTICE_COMMIT_CAP}) { totalCount pageInfo { hasNextPage endCursor } nodes { commit { messageHeadline } } }
  }`).join("\n");
  return `query PracticeDetail($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function search(slug: string, start: number, end: number): string {
  return `repo:${slug} is:pr is:merged merged:${day(start)}..${day(end)}`;
}

/** Newest merges strictly before `until`, or undefined when the window could not be read. */
export async function fetchPracticeSample(graphql: Graphql, repo: { host: string; slug: string }, until: string, signal?: AbortSignal): Promise<MergedPull[] | undefined> {
  const end = Date.parse(until);
  if (repo.host !== "github.com" || !slugPattern.test(repo.slug) || !Number.isFinite(end)) return undefined;
  const [owner, name] = repo.slug.split("/") as [string, string];
  const ask = async (query: string, variables: Record<string, unknown>): Promise<unknown> => {
    if (signal?.aborted) throw new Error("practice sample stopped");
    return graphql(query, variables);
  };
  const countOf = async (q: string): Promise<number | undefined> => {
    const data = asRecord(await ask(countQuery, { q }));
    const count = asRecord(data?.search)?.issueCount;
    return typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : undefined;
  };
  try {
    const endDay = Date.UTC(new Date(end).getUTCFullYear(), new Date(end).getUTCMonth(), new Date(end).getUTCDate());
    let span = 1;
    let start = endDay - DAY;
    let count = await countOf(search(repo.slug, start, endDay));
    if (count === undefined) return undefined;
    while (count < SAMPLE && span < MAX_SPAN_DAYS) {
      span = Math.min(span * 2, MAX_SPAN_DAYS);
      start = endDay - span * DAY;
      count = await countOf(search(repo.slug, start, endDay));
      if (count === undefined) return undefined;
    }
    if (count >= SAMPLE && span > 1) {
      let low = Math.floor(span / 2);
      let high = span;
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        const midCount = await countOf(search(repo.slug, endDay - mid * DAY, endDay));
        if (midCount === undefined) return undefined;
        if (midCount >= SAMPLE) { high = mid; count = midCount; start = endDay - high * DAY; }
        else low = mid;
      }
    }
    let rows = await lightRows(ask, search(repo.slug, start, endDay));
    // The date search includes the end day, so a merge after `until` can fill the count.
    while (rows && rows.filter(row => Date.parse(row.mergedAt) < end).length < Math.min(SAMPLE, count) && span < MAX_SPAN_DAYS) {
      span = Math.min(span * 2, MAX_SPAN_DAYS);
      start = endDay - span * DAY;
      count = await countOf(search(repo.slug, start, endDay)) ?? count;
      rows = await lightRows(ask, search(repo.slug, start, endDay));
    }
    if (!rows) return undefined;
    const wanted = rows.filter(row => Date.parse(row.mergedAt) < end)
      .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt) || b.number - a.number)
      .slice(0, SAMPLE);
    return details(ask, owner, name, wanted.map(row => row.number));
  } catch {
    return undefined;
  }
}

async function lightRows(ask: (query: string, variables: Record<string, unknown>) => Promise<unknown>, q: string): Promise<Array<{ number: number; mergedAt: string }> | undefined> {
  const rows: Array<{ number: number; mergedAt: string }> = [];
  let cursor: string | null = null;
  const visited = new Set<string>();
  for (;;) {
    const search = asRecord(asRecord(await ask(pageQuery, { q, cursor }))?.search);
    const info = asRecord(search?.pageInfo);
    const nodes = Array.isArray(search?.nodes) ? search.nodes : undefined;
    if (!search || !nodes || typeof info?.hasNextPage !== "boolean") return undefined;
    for (const node of nodes) {
      const row = asRecord(node);
      if (!row) continue;
      if (typeof row.number === "number" && Number.isInteger(row.number) && row.number > 0 && typeof row.mergedAt === "string") {
        rows.push({ number: row.number, mergedAt: row.mergedAt });
      }
    }
    if (info.hasNextPage !== true) return rows;
    if (!nodes.length || typeof info.endCursor !== "string" || !info.endCursor || visited.has(info.endCursor)) return undefined;
    visited.add(info.endCursor);
    cursor = info.endCursor;
  }
}

/** A large merge may need several reads. Missing or cyclic pages remain
 * explicitly incomplete so a negative match cannot be treated as evidence. */
async function mergePages(ask: Graphql, owner: string, name: string, number: number,
  field: "files" | "commits", first: unknown): Promise<unknown> {
  const initial = asRecord(first);
  let info = asRecord(initial?.pageInfo);
  if (!Array.isArray(initial?.nodes) || info?.hasNextPage !== true) return first;
  const nodes = [...initial.nodes];
  const seen = new Set<string>();
  const fields = field === "files" ? "path changeType" : "commit { messageHeadline }";
  const query = `query PracticeConnection($owner: String!, $name: String!, $number: Int!, $after: String!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      ${field}(first: ${PAGE_SIZE}, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { ${fields} } }
    } }
  }`;
  while (info?.hasNextPage === true) {
    const after = info.endCursor;
    if (typeof after !== "string" || !after || seen.has(after)) return first;
    seen.add(after);
    const data = asRecord(await ask(query, { owner, name, number, after }));
    const pull = asRecord(asRecord(data?.repository)?.pullRequest);
    const page = asRecord(pull?.[field]);
    if (!Array.isArray(page?.nodes) || !page.nodes.length || page.totalCount !== initial.totalCount) return first;
    for (const node of page.nodes) nodes.push(node);
    if (typeof initial.totalCount === "number" && nodes.length > initial.totalCount) return first;
    info = asRecord(page.pageInfo);
  }
  return info?.hasNextPage === false ? { ...initial, nodes, pageInfo: info } : first;
}

function texts(value: unknown, read: (node: Record<string, unknown>) => string | undefined): { values: string[]; truncated: boolean } | undefined {
  const row = asRecord(value);
  const nodes = Array.isArray(row?.nodes) ? row.nodes : undefined;
  const info = asRecord(row?.pageInfo);
  if (!row || !nodes || !info || typeof info.hasNextPage !== "boolean") return undefined;
  const values: string[] = [];
  for (const node of nodes) {
    const item = asRecord(node);
    const text = item ? read(item) : undefined;
    if (text !== undefined) values.push(text);
  }
  const total = row.totalCount;
  return { values, truncated: info.hasNextPage || (typeof total === "number" && total > values.length) };
}

function addedPaths(value: unknown): string[] | undefined {
  const nodes = asRecord(value)?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  const added: string[] = [];
  for (const node of nodes) {
    const file = asRecord(node);
    if (typeof file?.path !== "string" || typeof file.changeType !== "string") return undefined;
    if (file.changeType === "ADDED") added.push(file.path);
  }
  return added;
}

async function details(ask: (query: string, variables: Record<string, unknown>) => Promise<unknown>, owner: string, name: string, numbers: readonly number[]): Promise<MergedPull[] | undefined> {
  const pulls: MergedPull[] = [];
  let batch = DETAIL_BATCH;
  for (let index = 0; index < numbers.length;) {
    const slice = numbers.slice(index, index + batch);
    try {
      const data = asRecord(await ask(detailQuery(slice), { owner, name }));
      const repository = asRecord(data?.repository);
      if (!repository) return undefined;
      const completed: MergedPull[] = [];
      for (const number of slice) {
        const row = asRecord(repository[`n${number}`]);
        if (!row) return undefined;
        const fileRows = await mergePages(ask, owner, name, number, "files", row.files);
        const commitRows = await mergePages(ask, owner, name, number, "commits", row.commits);
        const files = texts(fileRows, node => typeof node.path === "string" ? node.path : undefined);
        const addedFiles = addedPaths(fileRows);
        const commits = texts(commitRows, node => {
          const subject = asRecord(node.commit)?.messageHeadline;
          return typeof subject === "string" ? subject : undefined;
        });
        if (!files || !commits || typeof row.mergedAt !== "string" || typeof row.number !== "number") return undefined;
        const body = typeof row.body === "string" ? row.body : "";
        completed.push({
          number: row.number,
          mergedAt: row.mergedAt,
          title: typeof row.title === "string" ? row.title : "",
          body: body.length > 100_000 ? body.slice(0, 100_000) : body,
          base: typeof row.baseRefName === "string" ? row.baseRefName : "",
          head: typeof row.headRefName === "string" ? row.headRefName : "",
          files: files.values, filesTruncated: files.truncated,
          ...(addedFiles ? { addedFiles } : {}),
          commits: commits.values, commitsTruncated: commits.truncated,
          bot: asRecord(row.author)?.__typename === "Bot",
          ...(body.length > 100_000 ? { bodyTruncated: true } : {}),
        });
      }
      pulls.push(...completed);
      index += slice.length;
    } catch (error) {
      if (error instanceof SourceError && error.problem === "limit" && slice.length > 1) {
        batch = Math.max(1, Math.floor(slice.length / 2));
        continue;
      }
      return undefined;
    }
  }
  return pulls.length === numbers.length ? pulls : undefined;
}
