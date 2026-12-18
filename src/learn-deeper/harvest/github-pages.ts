import { object, positive, rows, SourceError } from "../forge.js";
import type { Gaps } from "./evidence.js";
import type { ForgeSource, HarvestDeps } from "./types.js";

type Raw = Record<string, unknown>;
type Client = Pick<NonNullable<HarvestDeps["client"]>, "repo" | "graphql"> & { compact?: boolean };
const fields = ["files", "comments", "reviews", "labels", "reviewThreads", "replies"] as const;
export type PageField = typeof fields[number];
type Selection = (field: PageField, compact: boolean, closed: boolean, width: number, cursor: string, nestedWidth: number) => string;
export interface Connection { nodes: Raw[]; more: boolean; end?: string; total?: number; }

/** The wire limit applies to one GitHub page. A joined connection in the
 * local checkpoint may have any number of validated pages, including >100 rows. */
export function connection(value: unknown, forward?: boolean): Connection {
  const body = object(value), page = object(body?.pageInfo), count = body?.totalCount;
  const nodes = body?.nodes;
  const joined = body?.harvestJoined === true && Array.isArray(nodes);
  const backward = forward === false || forward === undefined && page?.hasPreviousPage === true && !page.hasNextPage;
  const cursor = backward ? page?.startCursor : page?.endCursor;
  return {
    nodes: nodes == null ? [] : joined && nodes.every(item => object(item)) ? nodes as Raw[] : rows(nodes),
    more: (backward ? page?.hasPreviousPage : page?.hasNextPage) === true,
    end: typeof cursor === "string" ? cursor : undefined,
    total: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined,
  };
}

type Pull = { source: ForgeSource; number: number; row: Raw };
type Target = Pull & { owner: Raw; field: PageField };
type Walk = Target & {
  width: number; forward: boolean; cursor: string; seen: Set<string>; keys: Set<string>;
  pages: Raw[][]; total?: number; count: number;
};
const member = (field: PageField) => field === "replies" ? "comments" : field;

function markIncomplete(row: Raw, field: PageField, gaps: Gaps): void {
  switch (field) {
    case "files": gaps.messages.add("GitHub returned an incomplete list of changed files."); break;
    case "comments": gaps.messages.add("GitHub returned an incomplete list of comments."); break;
    case "reviews": gaps.messages.add("GitHub returned an incomplete list of reviews."); break;
    case "labels": gaps.messages.add("GitHub returned an incomplete list of labels."); break;
    case "reviewThreads": gaps.messages.add("GitHub returned an incomplete list of review threads."); break;
    case "replies": gaps.messages.add("GitHub returned an incomplete list of thread replies."); break;
  }
  const missing: unknown[] = Array.isArray(row.harvestIncomplete) ? row.harvestIncomplete : [];
  if (!missing.includes(field)) missing.push(field);
  row.harvestIncomplete = missing;
}

function identity(field: PageField, node: Raw): string | undefined {
  const value = field === "files" ? node.path : field === "labels" ? node.name : node.id;
  return typeof value === "string" && value ? value : undefined;
}

function begin(target: Target, compact: boolean, gaps: Gaps): Walk | undefined {
  const { field, owner, row } = target;
  const value = owner[member(field)];
  if (value === undefined || object(value)?.harvestJoined === true) return;
  const forward = field !== "comments" && field !== "reviews";
  const page = connection(value, forward);
  const total = page.total;
  if (!page.more) {
    if (value === null || total !== undefined && total > page.nodes.length ||
      field === "files" && total !== undefined && positive(row.changedFiles) && row.changedFiles > page.nodes.length) {
      markIncomplete(row, field, gaps);
    }
    return;
  }
  const thread = field === "replies" ? owner.id : undefined;
  if (!page.end || !page.nodes.length || field === "replies" && (typeof thread !== "string" || !/^[A-Za-z0-9_+=/-]{1,200}$/u.test(thread))) {
    markIncomplete(row, field, gaps);
    return;
  }
  const keys = new Set(page.nodes.map(node => identity(field, node)).filter((id): id is string => !!id));
  return { ...target, cursor: page.end, forward, pages: [page.nodes], total, count: page.nodes.length, keys,
    seen: new Set([page.end]), width: field === "reviewThreads" ? 12 : compact || field === "files" || field === "labels" ? 100 : 25 };
}

function finish(walk: Walk, gaps: Gaps, incomplete = false): void {
  const { row, owner, field, pages, total, count } = walk;
  if (incomplete || total !== undefined && count < total || field === "files" && positive(row.changedFiles) && count < row.changedFiles) {
    markIncomplete(row, field, gaps);
  }
  owner[member(field)] = {
    nodes: (walk.forward ? pages : pages.reverse()).flat(), totalCount: total, harvestJoined: true,
  };
}

/** All user-controlled cursors and node IDs travel as variables. Replies are
 * paged on the thread node, not by re-reading its pull request's first page. */
async function fetchBatch(client: Client, batch: Walk[], select: Selection): Promise<Array<Connection | undefined>> {
  const replies = batch[0]!.field === "replies";
  const [owner, name] = client.repo.slug.split("/");
  const vars: Raw = replies ? {} : { owner, name };
  const params = replies ? [] : ["$owner:String!", "$name:String!"];
  const query = batch.map(({ source, number, width, cursor, field, owner }, index) => {
    params.push(`$a${index}:String!`);
    vars[`a${index}`] = cursor;
    const selection = select(field, !!client.compact, source === "closed", width, `$a${index}`, Math.min(width, 4));
    if (!replies) return `p${index}:${source === "issue" ? "issue" : "pullRequest"}(number:${number}){${selection}}`;
    params.push(`$id${index}:ID!`);
    vars[`id${index}`] = owner.id;
    return `p${index}:node(id:$id${index}){... on PullRequestReviewThread{${selection}}}`;
  }).join("\n");
  const operation = replies ? "HarvestReplies" : batch[0]!.field === "reviewThreads" ? "HarvestThreadPages" : "HarvestConnectionPages";
  const body = replies ? query : `repository(owner:$owner,name:$name){${query}}`;
  const data = await client.graphql(`query ${operation}(${params.join(",")}){${body}}`, vars);
  const result = replies ? data : object(data.repository);
  return batch.map(({ field, forward, width }, index) => {
    const value = object(object(result?.[`p${index}`])?.[member(field)]);
    if (!value || !Array.isArray(value.nodes) || value.nodes.length > width || value.harvestJoined) return;
    const info = object(value.pageInfo);
    if (typeof (forward ? info?.hasNextPage : info?.hasPreviousPage) !== "boolean") return;
    try { return connection(value, forward); }
    catch (error) { if (!(error instanceof SourceError)) throw error; }
  });
}

async function advance(client: Client, batch: Walk[], select: Selection, available: () => boolean, gaps: Gaps): Promise<Walk[]> {
  if (!available()) {
    for (const walk of batch) finish(walk, gaps, true);
    return [];
  }
  let pages: Array<Connection | undefined>;
  try { pages = await fetchBatch(client, batch, select); }
  catch (error) {
    // Cancellation, throttling and transient transport failures must still
    // reach the job so it can pause or retry rather than save a partial read.
    if (!(error instanceof SourceError) || error.problem !== "limit" && error.problem !== "unavailable") throw error;
    if (batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      const left = await advance(client, batch.slice(0, mid), select, available, gaps);
      return left.concat(await advance(client, batch.slice(mid), select, available, gaps));
    }
    const walk = batch[0]!;
    if (error.problem === "limit" && walk.width > 1) {
      walk.width = Math.ceil(walk.width / 2);
      return advance(client, batch, select, available, gaps);
    }
    finish(walk, gaps, true);
    return [];
  }
  const next: Walk[] = [];
  for (const [index, walk] of batch.entries()) {
    const page = pages[index];
    if (!page) { finish(walk, gaps, true); continue; }
    const fresh = page.nodes.filter(node => {
      const key = identity(walk.field, node);
      if (!key || walk.keys.has(key)) return false;
      walk.keys.add(key);
      return true;
    });
    walk.pages.push(fresh);
    walk.count += fresh.length;
    walk.total ??= page.total;
    if (!page.more) { finish(walk, gaps, fresh.length !== page.nodes.length); continue; }
    if (!fresh.length || !page.end || walk.seen.has(page.end) || walk.total !== undefined && walk.count >= walk.total) {
      finish(walk, gaps, true);
      continue;
    }
    walk.seen.add(page.end);
    walk.cursor = page.end;
    next.push(walk);
  }
  return next;
}

/** Complete all connections before the compact privacy filter or the live
 * harvest sees a row. Keep each GraphQL request small, regardless of depth. */
export async function completeChangePages(client: Client, pulls: Pull[], gaps: Gaps, available: () => boolean, select: Selection) {
  async function run(targets: Iterable<Target>) {
    let active: Walk[] = [];
    for (const target of targets) {
      const walk = begin(target, !!client.compact, gaps);
      if (walk) active.push(walk);
    }
    while (active.length) {
      const next: Walk[] = [];
      for (let i = 0; i < active.length; i += 8) {
        next.push(...await advance(client, active.slice(i, i + 8), select, available, gaps));
      }
      active = next;
    }
  }
  for (const { row } of pulls) {
    if (Array.isArray(row.harvestIncomplete)) for (const field of row.harvestIncomplete) {
      if (fields.includes(field)) markIncomplete(row, field, gaps);
    }
    if (positive(row.harvestThreadsCut)) markIncomplete(row, "reviewThreads", gaps);
  }
  for (const field of ["files", "comments", "reviews", "labels", "reviewThreads"] as const) {
    await run(pulls.map(pull => ({ ...pull, owner: pull.row, field })));
  }
  function* replies(): Iterable<Target> {
    for (const pull of pulls) {
      for (const owner of connection(pull.row.reviewThreads).nodes) yield { ...pull, owner, field: "replies" };
    }
  }
  await run(replies());
}
