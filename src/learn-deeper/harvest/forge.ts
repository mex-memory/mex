import { createHash } from "node:crypto";
import { associatedWriter, object, positive, rows, SourceError } from "../forge.js";
import { Reviewers } from "../reviewers.js";
import { repository, validAt, type SourceWindow } from "../source.js";
import { trivialDiscussion } from "../chatter.js";
import { beforeRecentCutoff, type RecentPull, type RecentText } from "../recent-decisions.js";
import { authored, decides, decisionsFirst, hasDecisionsSection } from "./description.js";
import { human, privateText } from "./github-listing.js";
import { cleanText, contrastive, evidenceDigest, excerpt, Gaps, newCandidate, PR_BYTES, PROPOSAL_BYTES, reviewerKey, safePath, safeRaw } from "./evidence.js";
import type { Familiarity } from "./familiarity.js";
import { MAX_BLOB, oid, reviewRegions, reviewSuggestion, type ReadReviewedFile, type RegionReader } from "./regions.js";
import type { Candidate, DiscussionLine, ForgeSource, HarvestDeps, HarvestPlan, HarvestPoint, ReviewFillEvidence, ReviewFillGroup, SearchPage } from "./types.js";

const THREAD_PAGE = 12;
/**
 * Preview HarvestChanges width. On Hono, with two GraphQL reads in flight, pages of 8–12 pull
 * requests returned in 0.6–2.7s and none were gateway timeouts. A cap of 16 was no faster, and
 * the gather step then asked for 18. Start at 8, halve when a query is too big, grow by one up to 12.
 */
export const PREVIEW_WIDTH_START = 8;
export const PREVIEW_WIDTH_CAP = 12;
// Beyond this a change is mostly a bot's remarks.
const THREAD_PAGES = 5;
const COMMENT_PAGE = 12;
const REPLIES = 4;
const FILE_PAGE = 24;
const SEARCH_PAGE = 32;
const MAX_PERMISSION_READS = 12;
const CLOSE_REASON_BYTES = 800;
const CLOSE_REASONS = 2;
// Share these reads across all threads in a batch. Allow a few missing fork
// objects without turning a busy review into a long chain of requests.
const MAX_REVIEWED_FILE_REQUESTS = 8;
// A four-change batch can recover two merged files per change without consuming
// the allowance for the original review versions.
const MAX_HISTORICAL_FILE_REQUESTS = 8;
const actor = "author{__typename login ... on User{name}}";
const common = `id fullDatabaseId body createdAt updatedAt lastEditedAt isMinimized authorAssociation ${actor}`;
// Compact rows leave every text out: bots write most of it. People's text is read by node id afterwards.
const compactCommon = `id fullDatabaseId updatedAt createdAt isMinimized authorAssociation ${actor}`;
const discussionFields = (compact: boolean) => `comments(last:${COMMENT_PAGE}){pageInfo{hasPreviousPage} nodes{${compact ? compactCommon : common}}}
reviews(last:${COMMENT_PAGE},states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]){
  pageInfo{hasPreviousPage} nodes{${compact ? compactCommon : common} state submittedAt authorCanPushToRepository isCopilotCodeReview}
}`;
const threadFields = (compact: boolean) => `id path isOutdated line originalLine startLine originalStartLine diffSide startDiffSide isResolved
comments(first:${REPLIES}){totalCount pageInfo{hasNextPage} nodes{
  ${compact ? compactCommon : `${common} diffHunk`} originalLine originalStartLine originalCommit{oid} commit{oid} isCopilotCodeReview
  pullRequestReview{authorCanPushToRepository author{login}}
}}`;
// The "who spoke" probe: enough rows that a long bot thread rarely hides a person.
const PROBE_REVIEWS = 50;
const PROBE_COMMENTS = 100;
const closureFields = `labels(first:30){pageInfo{hasNextPage} nodes{name}}
timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{actor{__typename login ... on User{name}}}}}`;
const inactivity = /\b(?:stale|inactiv(?:e|ity)|no (?:recent )?activity)\b/iu;
const rootCause = /\b(?:root cause|regression (?:from|in|since)|caused by|broken by)\b/iu;
const notPlanned = /\b(?:not[ -]planned|won['’]?t[ -]fix|will not fix)\b/iu;
const loginPattern = /^(?:[A-Za-z0-9_-]{1,100}|[A-Za-z0-9_-]{1,100}\[bot\])$/u;
const nodePattern = /^[A-Za-z0-9_+=/-]{1,200}$/u;
type Client = NonNullable<HarvestDeps["client"]> & {
  /** Set for a preview. A large query stores rows here so the next groups do not ask again. */
  changeRows?: NonNullable<HarvestDeps["changeRows"]>;
  /** Set by the review read: rows without text, which is then read only for people's comments. */
  compact?: boolean;
  savedChange?: HarvestDeps["savedChange"];
};
type Raw = Record<string, unknown>;
export type ForgeItem = { source: ForgeSource; point: HarvestPoint };

function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function timestamp(value: unknown): string | undefined {
  const text = string(value);
  if (!text || !/^\d{4}-\d{2}-\d{2}T/u.test(text) || !Number.isFinite(Date.parse(text))) return undefined;
  return new Date(text).toISOString();
}

function commentAfter(row: Raw, at: string, end: string): boolean {
  return at > end || (timestamp(row.updatedAt) ?? "") > end || (timestamp(row.lastEditedAt) ?? "") > end;
}
const nodeId = (value: unknown) => typeof value === "string" && nodePattern.test(value) ? value : undefined;
const gitId = (value: unknown) => typeof value === "string" && oid.test(value) ? value : undefined;
const databaseId = (value: unknown) => positive(value) ? String(value)
  : typeof value === "string" && /^[1-9]\d{0,21}$/u.test(value) ? value : undefined;

/** An app account, or a login GitHub gives to one. */
function bot(value: unknown): boolean {
  const user = object(value), login = string(user?.login);
  return user?.__typename === "Bot" || !!login && /\[bot\]$|^copilot(?:-code-review)?$/iu.test(login);
}

interface Person { login: string; human: boolean; }
function person(value: unknown, reviewers?: Reviewers): Person | undefined {
  const user = object(value), login = string(user?.login);
  if (!login || !loginPattern.test(login)) return undefined;
  reviewers?.add(login, user?.name);
  return { login: login.toLowerCase(), human: user?.__typename === "User" && !bot(user) };
}

interface Connection { nodes: Raw[]; more: boolean; end?: string; total?: number; }
function connection(value: unknown): Connection {
  const body = object(value), page = object(body?.pageInfo), count = body?.totalCount;
  return { nodes: body?.nodes == null ? [] : rows(body.nodes), more: page?.hasNextPage === true || page?.hasPreviousPage === true,
    end: string(page?.endCursor), total: typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined };
}

function queryTooLarge(error: unknown): boolean {
  return error instanceof SourceError && error.problem === "limit";
}

/** Reassemble the same logical page without moving past any unread nodes. */
async function smallerPages(read: (first: number, after: string | undefined) => Promise<Connection>,
  total: number, after?: string): Promise<Connection> {
  let width = total;
  let accumulated: Connection = { nodes: [], more: true, end: after };
  while (accumulated.more && accumulated.nodes.length < total) {
    const first = Math.min(width, total - accumulated.nodes.length);
    let page: Connection;
    try { page = await read(first, accumulated.end); }
    catch (error) {
      if (!queryTooLarge(error) || first === 1) throw error;
      width = Math.ceil(first / 2);
      continue;
    }
    if (page.more && (!page.end || page.end === accumulated.end || !page.nodes.length)) throw new SourceError("unavailable");
    accumulated = { ...page, nodes: [...accumulated.nodes, ...page.nodes], total: page.total ?? accumulated.total };
  }
  return accumulated;
}

function contentsText(value: unknown, path: string, blob?: string): string | undefined {
  const file = object(value);
  const size = file?.size;
  if (!file || (!blob && (file.type !== "file" || file.path !== path)) || file.encoding !== "base64"
    || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > MAX_BLOB
    || typeof file.content !== "string") return undefined;
  const encoded = file.content.replace(/[\r\n]/gu, "");
  if (encoded.length !== Math.ceil(size / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length !== size || bytes.includes(0)) return undefined;
  if (blob && createHash(blob.length === 64 ? "sha256" : "sha1").update(`blob ${size}\0`).update(bytes).digest("hex") !== blob) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return undefined; }
}

export function reviewedFiles(client: Pick<Client, "repo" | "get">, canRequest: () => boolean, gaps: Gaps): ReadReviewedFile {
  const cache = new Map<string, Promise<string | undefined>>();
  const remaining = { reviewed: MAX_REVIEWED_FILE_REQUESTS, historical: MAX_HISTORICAL_FILE_REQUESTS };
  let unavailable = false;

  async function read(commit: string, path: string, budget: keyof typeof remaining, headRepo?: string, blob?: string): Promise<string | undefined> {
    if (unavailable) return undefined;
    const github = client.repo.host === "github.com";
    // A GitLab history read comes from its pinned local tree. GitHub review
    // commits can also live only on a fork and need the contents endpoint.
    if (!github && !blob) return undefined;
    const fork = github && headRepo && repository("github.com", headRepo);
    const repos = [client.repo.slug];
    if (fork && fork.slug.toLowerCase() !== client.repo.slug.toLowerCase() && safeRaw(fork.slug) === fork.slug) repos.unshift(fork.slug);
    for (const repo of repos) {
      if (!canRequest() || !remaining[budget]) {
        gaps.messages.add("Some reviewed files exceeded the forge request budget.");
        return undefined;
      }
      remaining[budget]--;
      const endpoint = !github ? `/projects/${encodeURIComponent(repo)}/repository/blobs/${blob}`
        : blob ? `/repos/${repo}/git/blobs/${blob}`
        : `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`;
      try {
        const reply = await client.get(endpoint, true, true);
        const text = contentsText(reply?.value, path, blob);
        if (text !== undefined) return text;
      } catch (error) {
        if (!(error instanceof SourceError)) throw error;
        unavailable = error.problem === "offline" || error.problem === "rate-limit";
        if (unavailable) break;
      }
    }
    gaps.messages.add(github ? "Some reviewed files could not be read from GitHub." : "Some reviewed files could not be read from GitLab.");
    return undefined;
  }

  return (commit, path, headRepo, blob, historical) => {
    if (!oid.test(commit) || !safePath(path) || (blob !== undefined && !oid.test(blob))) return Promise.resolve(undefined);
    const key = blob ?? `${commit}:${path}`;
    let reply = cache.get(key);
    if (!reply) {
      reply = read(commit, path, historical ? "historical" : "reviewed", headRepo, blob);
      cache.set(key, reply);
    }
    return reply;
  };
}

const OUTSIDERS = ["NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN"];
const total = (value: unknown) => connection(value).total;

/**
 * Why a change is skipped before its full read, known from its search row. "bot": a bot opened it and nobody
 * reviewed its lines; an agent's change that people reviewed is still read, a dependency update is not.
 * "silent": nobody said anything, or only an outsider described it.
 */
function skipped(source: ForgeSource, row: Raw, describe: boolean): "bot" | "silent" | undefined {
  if (source === "issue") return undefined;
  if (bot(row.author) && total(row.reviewThreads) === 0) return "bot";
  if (source === "closed") return total(row.comments) === 0 && total(row.reviews) === 0 ? "silent" : undefined;
  return total(row.reviewThreads) === 0 && total(row.comments) === 0 && total(row.reviews) === 0
    && (!describe || OUTSIDERS.includes(string(row.authorAssociation) ?? "")) ? "silent" : undefined;
}

/** `describe`: whether a merged change's own description can still be evidence. */
export async function search(client: Client, requests: Array<{ source: ForgeSource; page: SearchPage }>, countsOnly = false, describe = true):
Promise<Array<{ count: number; points: Array<HarvestPoint & { silent: boolean; bot: boolean; title?: string }>; next?: string }>> {
  if (!requests.length) return [];
  const variables: Record<string, unknown> = {};
  const params: string[] = [], fields: string[] = [];
  for (const [i, { source, page }] of requests.entries()) {
    const date = source === "merged" ? "merged" : "closed";
    const kind = source === "issue" ? "is:issue is:closed" : source === "merged" ? "is:pr is:merged" : "is:pr is:closed is:unmerged";
    const boundary = (date: string) => date.replace(/\.\d{3}Z$/u, "Z");
    variables[`q${i}`] = `repo:${client.repo.slug} ${kind} ${date}:${boundary(page.window.since)}..${boundary(page.window.until)}`;
    variables[`a${i}`] = page.after ?? null;
    params.push(`$q${i}:String!,$a${i}:String`);
    const nodes = source === "issue" ? "nodes{... on Issue{number closedAt}}"
      : `nodes{... on PullRequest{number title ${source === "merged" ? "mergedAt authorAssociation" : "closedAt"}
        author{__typename login} reviewThreads{totalCount} comments{totalCount} reviews{totalCount}}}`;
    fields.push(`s${i}:search(type:ISSUE,query:$q${i},first:${countsOnly ? 1 : SEARCH_PAGE},after:$a${i}){
      issueCount pageInfo{hasNextPage endCursor} ${countsOnly ? "" : nodes}}`);
  }
  const data = await client.graphql(`query HarvestSearch(${params.join(",")}){${fields.join("\n")}}`, variables);
  return requests.map(({ source, page }, i) => {
    const result = object(data[`s${i}`]), count = result?.issueCount;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new SourceError("unavailable");
    const links = connection(result);
    if (links.more && (!links.end || links.end === page.after)) throw new SourceError("unavailable");
    const points = links.nodes.flatMap(row => {
      const at = timestamp(source === "merged" ? row.mergedAt : row.closedAt);
      const skip = skipped(source, row, describe);
      return positive(row.number) && at && validAt(at, page.window.since, page.window.until)
        ? [{ id: String(row.number), at, silent: skip !== undefined, bot: skip === "bot",
          ...(source !== "issue" && typeof row.title === "string" ? { title: row.title } : {}) }] : [];
    });
    return { count, points, next: links.more ? links.end : undefined };
  });
}

interface Comment { id: string; databaseId?: string; at: string; raw: string; login: string; writeVerified?: true; }
export interface Discussion { raw: string; bodies: string[]; reviewers: string[]; nodeIds: string[]; commentHashes: Record<string, string>; }

export { trivialDiscussion } from "../chatter.js";

function closureStatus(text: string): boolean {
  const body = text.trim().replace(/\s+/gu, " ").replace(/^(?:@\S+|\[reviewer\])[,\s:]+/u, "")
    .replace(/[.!]\s*(?:thanks|thank you)[.!]*$/iu, "").replace(/[.!]+$/u, "");
  if (trivialDiscussion(body) || /^(?:thanks[!.]\s+)?please rebase$/iu.test(body)) return true;
  if (/^(?:i(?:['’]ll| will) )?clos(?:e|ed|ing)(?: (?:this(?: pr)?|out))?(?: (?:for now|as not planned))?$/iu.test(body)) return true;
  const replacement = /^(?:this (?:pr|change) (?:is|was|has been) )?(?:superseded by|duplicate of|(?:fixed|merged) (?:in|as)|clos(?:ed|ing)(?: this(?: pr)?)? in favou?r of) (.+)$/iu.exec(body)?.[1];
  return !!replacement && /^(?:(?:pr )?(?:[\w.-]+\/[\w.-]+)?#\d+|https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:pull|issues)\/\d+|the other (?:pr|change))$/iu.test(replacement);
}

function directPermission(row: Raw, login: string): boolean | undefined {
  if (typeof row.authorCanPushToRepository === "boolean") return row.authorCanPushToRepository;
  const review = object(row.pullRequestReview);
  if (string(object(review?.author)?.login)?.toLowerCase() === login && typeof review?.authorCanPushToRepository === "boolean") {
    return review.authorCanPushToRepository;
  }
}

export class ReviewRead {
  readonly reviewers = new Reviewers();
  private readonly observed = new Map<string, boolean>();
  private permissionReads = 0;

  /** `access`: what the run has learned so far, by hashed login. A review row outranks an earlier refused lookup. */
  constructor(private readonly client: Client, private readonly gaps: Gaps, private readonly access: Record<string, boolean | null> = {}) {}

  observe(row: Raw): void {
    const author = person(row.author, this.reviewers);
    const permission = author?.human ? directPermission(row, author.login) : undefined;
    if (!author || permission === undefined || this.observed.get(author.login) === false) return;
    this.observed.set(author.login, permission);
    this.access[this.key(author.login)] = permission;
  }

  private key(login: string): string { return reviewerKey(this.client.repo.slug, login); }

  knowsWriter(login: string): boolean { return this.access[this.key(login)] === true; }

  private async writer(row: Raw, login: string): Promise<boolean | null> {
    const known = directPermission(row, login) ?? this.access[this.key(login)];
    if (known !== undefined) return known;
    if (this.permissionReads >= MAX_PERMISSION_READS) {
      this.gaps.messages.add("Some author permissions exceeded the lookup limit.");
      return false;
    }
    this.permissionReads++;
    const reply = await this.client.get(`/repos/${this.client.repo.slug}/collaborators/${encodeURIComponent(login)}/permission`, true);
    const permission = string(object(reply?.value)?.permission);
    if (!permission) this.gaps.messages.add("Some authors' write access could not be verified.");
    const writer = permission ? ["write", "maintain", "admin"].includes(permission) : null;
    this.access[this.key(login)] = writer;
    return writer;
  }

  /** Whether the author of a comment or a change may push. One the forge calls an outsider is known without asking. */
  async canWrite(row: Raw, login: string, allowAssociation = false): Promise<boolean> {
    if ((directPermission(row, login) ?? this.access[this.key(login)]) === undefined && OUTSIDERS.includes(string(row.authorAssociation) ?? "")) return false;
    const writer = await this.writer(row, login);
    return writer === true || writer === null && allowAssociation && associatedWriter(row.authorAssociation) === true;
  }

  private comment(row: Raw, start?: string, end?: string): Comment | undefined {
    const author = person(row.author), id = nodeId(row.id), raw = string(row.body);
    const at = timestamp(row.submittedAt ?? row.createdAt);
    if (!author?.human || !id || !raw?.trim() || !at || start && at <= start || end && commentAfter(row, at, end)
      || row.isMinimized === true || row.isCopilotCodeReview === true || row.state === "PENDING") return;
    if (safeRaw(raw) === undefined) { this.gaps.withheld(false); return; }
    return { id, at, raw, login: author.login, databaseId: databaseId(row.fullDatabaseId) };
  }

  async comments(rows: Raw[], start?: string, end?: string, allowAssociation?: (comment: Comment) => boolean): Promise<Comment[]> {
    const result: Comment[] = [];
    for (const row of rows) {
      const comment = this.comment(row, start, end);
      if (!comment || !await this.canWrite(row, comment.login, allowAssociation?.(comment))) continue;
      // A verified closer may let us read an associate's explanation. Only the
      // comment author's own grant can establish a decision for future work.
      if (directPermission(row, comment.login) ?? this.knowsWriter(comment.login)) comment.writeVerified = true;
      result.push(comment);
    }
    return result;
  }

  async line(row: Raw, author: Person | undefined, until: string, path?: string, hunk?: string):
  Promise<{ line: DiscussionLine; comment: Comment; writer: boolean } | undefined> {
    const comment = this.comment(row, undefined, until);
    if (!comment) return;
    const text = cleanText(comment.raw, this.gaps, this.reviewers);
    if (!text) return;
    const writer = await this.canWrite(row, comment.login);
    const owns = comment.login === author?.login;
    const role = writer ? owns ? "maintainer (PR author)" : "maintainer" : owns ? "PR author" : "other user";
    return { comment, writer, line: { id: comment.id, at: comment.at, role, text, path,
      ...(writer ? { hash: evidenceDigest([comment.raw]), hunk,
        reviewer: owns ? undefined : reviewerKey(this.client.repo.slug, comment.login) } : {}) } };
  }

  discussion(comments: Comment[]): Discussion {
    const used = [...new Map(comments.map(comment => [comment.id, comment])).values()];
    const bodies = used.map(comment => comment.raw);
    return { raw: bodies.join("\n\n"), bodies, reviewers: [...new Set(used.map(comment => reviewerKey(this.client.repo.slug, comment.login)))],
      nodeIds: used.map(comment => comment.id), commentHashes: Object.fromEntries(used.map(comment => [comment.id, evidenceDigest([comment.raw])])) };
  }
}

export interface Change { item: ForgeItem; row: Raw; threads: Raw[]; }

function addDiscussionGaps(row: Raw, gaps: Gaps): void {
  if (connection(row.comments).more || connection(row.reviews).more) gaps.messages.add("Some discussion comments or reviews exceeded the page limit.");
  if (connection(row.files).more) gaps.messages.add("Some changed paths exceeded the file page limit.");
}

const changeKey = (item: ForgeItem) => `${item.source}:${item.point.id}`;

function shrinkPreviewWidth(client: Client): void {
  const cache = client.changeRows;
  if (cache?.width === undefined) return;
  cache.width = Math.max(1, Math.floor(cache.width / 2));
}

function growPreviewWidth(client: Client, items: number): void {
  const cache = client.changeRows;
  if (cache?.width === undefined || items < cache.width) return;
  cache.width = Math.min(PREVIEW_WIDTH_CAP, cache.width + 1);
}

function closedThreadFields(compact: boolean): string {
  return `id path isOutdated isResolved
    comments(first:${REPLIES}){pageInfo{hasNextPage} nodes{${compact ? compactCommon : `${common} diffHunk`} isCopilotCodeReview}}`;
}

function changeFields(items: ForgeItem[], compact: boolean, threadWidth?: number): string {
  return items.map(({ source, point }, i) => {
    const number = Number(point.id);
    if (!positive(number) || String(number) !== point.id) throw new SourceError("unavailable");
    if (source === "issue") return `p${i}:issue(number:${number}){id number title body lastEditedAt stateReason closedAt ${actor}
      ${closureFields} comments(last:${COMMENT_PAGE}){pageInfo{hasPreviousPage} nodes{${common}}}}`;
    // A merged change needs its merge and head commits for code anchors; a closed one its state for the closure check.
    const state = source === "closed" ? "closedAt state" : "mergeCommit{oid} headRefOid";
    const threads = source === "closed"
      ? `reviewThreads(first:${threadWidth ?? 4}){pageInfo{hasNextPage ${threadWidth ? "endCursor" : ""}} nodes{${closedThreadFields(compact)}}}`
      : `reviewThreads(first:${threadWidth ?? THREAD_PAGE}){totalCount pageInfo{hasNextPage endCursor} nodes{${threadFields(compact)}}}`;
    return `p${i}:pullRequest(number:${number}){id number title body lastEditedAt mergedAt ${state}
      changedFiles authorAssociation ${actor} files(first:${FILE_PAGE}){pageInfo{hasNextPage} nodes{path}}
      ${discussionFields(compact)} ${source === "closed" ? closureFields : "headRepository{nameWithOwner}"}
      ${threads}}`;
  }).join("\n");
}

async function queryRows(client: Client, items: ForgeItem[], threadWidth?: number): Promise<Map<string, Raw | null>> {
  const [owner, name] = client.repo.slug.split("/");
  const data = object((await client.graphql(`query HarvestChanges($owner:String!,$name:String!){repository(owner:$owner,name:$name){
    ${changeFields(items, !!client.compact, threadWidth)}
  }}`, { owner, name })).repository);
  if (!data) throw new SourceError("unavailable");
  return new Map(items.map((item, index) => [changeKey(item), object(data[`p${index}`]) ?? null]));
}

/** One query for these rows. A timeout or resource limit splits the query and tries each half. The client has already repeated that query once. */
async function storeRows(client: Client, store: Map<string, Raw | null>, items: ForgeItem[]): Promise<void> {
  try {
    const fetched = await queryRows(client, items);
    for (const item of items) store.set(changeKey(item), fetched.get(changeKey(item)) ?? null);
    growPreviewWidth(client, items.length);
  } catch (error) {
    if (!(error instanceof SourceError) || error.problem !== "limit" || items.length < 2) {
      // A gateway drop on one row was already retried. The host is unreachable, not a query we can shrink.
      if (error instanceof SourceError && error.dropped && items.length < 2) throw new SourceError("offline");
      throw error;
    }
    shrinkPreviewWidth(client);
    const mid = Math.ceil(items.length / 2);
    await storeRows(client, store, items.slice(0, mid));
    await storeRows(client, store, items.slice(mid));
  }
}

async function loadRows(client: Client, items: ForgeItem[]): Promise<Map<string, Raw | null>> {
  const persistent = client.changeRows?.rows;
  const store = persistent ?? new Map<string, Raw | null>();
  const flights = client.changeRows?.flights ?? new Map();
  const waiting: Promise<void>[] = [];
  const missing: ForgeItem[] = [];
  // Bodies the review read already saved. They are not copied into the preview's
  // cache: that cache lives for the whole walk and was holding every pull request.
  const fromRecord = new Map<string, Raw | null>();
  for (const item of items) {
    const key = changeKey(item);
    if (store.has(key)) continue;
    const saved = client.savedChange?.(key);
    if (saved !== undefined) { fromRecord.set(key, saved); continue; }
    const flight = flights.get(key);
    if (flight) waiting.push(flight);
    else missing.push(item);
  }
  if (missing.length) {
    const flight = storeRows(client, store, missing).finally(() => {
      for (const item of missing) flights.delete(changeKey(item));
    });
    for (const item of missing) flights.set(changeKey(item), flight);
    waiting.push(flight);
  }
  if (waiting.length) await Promise.all(waiting);
  if (!fromRecord.size && !persistent) return store;
  const merged = new Map<string, Raw | null>();
  for (const item of items) {
    const key = changeKey(item);
    if (fromRecord.has(key)) merged.set(key, fromRecord.get(key) ?? null);
    else if (store.has(key)) merged.set(key, store.get(key) ?? null);
  }
  return merged;
}

/** Fetch pull-request rows ahead of the group that will read them. Processing stays with {@link changes}. */
export async function warmChanges(client: Client, items: ForgeItem[]): Promise<void> {
  if (items.length) await loadRows(client, items);
}

type ThreadRequest = { index: number; number: number; after: string };

async function threadPages(client: Client, requests: ThreadRequest[], first: number, closed = false): Promise<Map<number, Connection>> {
  const [owner, name] = client.repo.slug.split("/");
  const selection = closed ? closedThreadFields(!!client.compact) : threadFields(!!client.compact);
  const query = requests.map(({ index, number }) => `p${index}:pullRequest(number:${number}){
    reviewThreads(first:${first},after:$a${index}){${closed ? "" : "totalCount"} pageInfo{hasNextPage endCursor} nodes{${selection}}}
  }`).join("\n");
  const args = requests.map(({ index }) => `$a${index}:String!`).join(",");
  const vars = Object.fromEntries(requests.map(({ index, after }) => [`a${index}`, after]));
  const data = object((await client.graphql(`query HarvestThreadPages($owner:String!,$name:String!,${args}){
    repository(owner:$owner,name:$name){${query}}
  }`, { owner, name, ...vars })).repository);
  return new Map(requests.map(({ index }) => {
    const row = object(data?.[`p${index}`]);
    if (!row?.reviewThreads) throw new SourceError("unavailable");
    return [index, connection(row.reviewThreads)];
  }));
}

async function reviewThreadPages(client: Client, requests: ThreadRequest[]): Promise<Map<number, Connection>> {
  if (requests.length === 1) {
    const request = requests[0]!;
    return new Map([[request.index, await smallerPages(async (first, after) =>
      (await threadPages(client, [{ ...request, after: after! }], first)).get(request.index)!, THREAD_PAGE, request.after)]]);
  }
  try { return await threadPages(client, requests, THREAD_PAGE); }
  catch (error) {
    if (!queryTooLarge(error)) throw error;
    const mid = Math.ceil(requests.length / 2);
    return new Map([...await reviewThreadPages(client, requests.slice(0, mid)), ...await reviewThreadPages(client, requests.slice(mid))]);
  }
}

export async function changes(client: Client, items: ForgeItem[], gaps: Gaps, pageMore: () => boolean,
  capturedRows?: Map<string, Raw | null>): Promise<Change[]> {
  if (!items.length) return [];
  const rows = capturedRows ?? await loadRows(client, items);
  let extra: ThreadRequest[] = [];
  const result = items.flatMap((item, index) => {
    const row = rows.get(changeKey(item)) ?? undefined;
    const at = timestamp(item.source === "merged" ? row?.mergedAt : row?.closedAt);
    if (!row || !positive(row.number) || String(row.number) !== item.point.id || at !== item.point.at) {
      gaps.messages.add("Some changes were no longer readable at the inventoried time.");
      return [];
    }
    addDiscussionGaps(row, gaps);
    const page = connection(row.reviewThreads);
    if (item.source === "merged" && page.more && page.end) extra.push({ index, number: row.number, after: page.end });
    return [{ item, row, threads: page.nodes }];
  });
  for (let pages = 1; extra.length && pages < THREAD_PAGES && pageMore(); pages++) {
    const more = capturedRows ? await reviewThreadPages(client, extra) : await threadPages(client, extra, THREAD_PAGE);
    const read = extra;
    extra = [];
    for (const { index, number, after } of read) {
      const change = result.find(({ item }) => item.point.id === String(number) && item.source === "merged");
      if (!change) throw new SourceError("unavailable");
      const page = more.get(index)!;
      change.threads.push(...page.nodes);
      if (page.more && page.end && page.end !== after) extra.push({ index, number, after: page.end });
    }
  }
  let cut = 0;
  for (const change of result) {
    const page = connection(change.row.reviewThreads);
    if (change.item.source === "merged" && page.more) cut += Math.max(0, (page.total ?? change.threads.length + 1) - change.threads.length);
    if (positive(change.row.harvestThreadsCut)) cut += change.row.harvestThreadsCut;
    if (change.item.source === "merged" && change.threads.some(thread => connection(thread.comments).more)) gaps.messages.add("Some thread replies exceeded the reply limit.");
  }
  if (cut) gaps.messages.add(`The thread page limit left ${cut} review threads unread.`);
  return result;
}

/** Project team prose out of the rows already read. No permission or file lookups. */
export function recentPull(change: Change, plan: Pick<HarvestPlan, "source" | "until">, template: ReadonlySet<string>,
  reviewers: Reviewers, gaps: Gaps, read?: Pick<ReviewRead, "knowsWriter">): RecentPull | undefined {
  const { item: { source, point }, row, threads } = change;
  if (source === "issue" || !beforeRecentCutoff(point.at, plan.until)
    || source === "closed" && (row.state !== "CLOSED" || row.mergedAt != null)) return;
  const author = person(row.author);
  if (!author?.human) return;
  for (const thread of threads) for (const comment of connection(thread.comments).nodes) person(comment.author, reviewers);
  const link = `https://github.com/${plan.source.slug}/pull/${point.id}`;
  const clean = (value: string, limit = 800) => cleanText(value, gaps, reviewers, limit);
  const title = clean(string(row.title) ?? "", 180) ?? "";
  const paths = changedFiles(row).slice(0, 8);
  const texts: RecentText[] = [];
  const add = (fact: Raw, where: NonNullable<RecentText["where"]>, fragment: string, path?: string, actedOn?: boolean) => {
    const who = person(fact.author), node = nodeId(fact.id), raw = string(fact.body);
    const at = timestamp(fact.submittedAt ?? fact.createdAt);
    const updated = timestamp(fact.updatedAt);
    const edited = timestamp(fact.lastEditedAt);
    // An author can explain why they dropped their proposal without independently confirming a team decision.
    const own = who?.login === author.login;
    if (!who?.human || (own && (source !== "closed" || where === "review")) || associatedWriter(fact.authorAssociation) !== true
      || !node || !raw || !at || !beforeRecentCutoff(at, plan.until) || updated && !beforeRecentCutoff(updated, plan.until)
      || edited && !beforeRecentCutoff(edited, plan.until)
      || fact.state === "PENDING" || fact.isMinimized === true || fact.isCopilotCodeReview === true) return;
    const text = clean(raw);
    if (!text || trivialDiscussion(text)) return;
    const id = databaseId(fact.fullDatabaseId);
    const hunk = where === "thread" ? string(fact.diffHunk) : undefined;
    const code = hunk && safeRaw(hunk) !== undefined
      ? clean(hunk.split("\n").filter(line => !line.startsWith("@@")).slice(-8).join("\n"), 500) : undefined;
    const verified = !own && source === "closed" && (directPermission(fact, who.login) ?? read?.knowsWriter(who.login));
    texts.push({ text, at, cite: !own, node, hash: evidenceDigest([raw]), link: id ? link + "#" + fragment + id : link,
      path, actedOn, where, code, ...(verified ? { writeVerified: true } : {}) });
  };
  for (const rowComment of connection(row.comments).nodes) add(rowComment, "comment", "issuecomment-");
  for (const review of connection(row.reviews).nodes) add(review, "review", "pullrequestreview-");
  for (const thread of threads) if (safePath(thread.path)) {
    for (const comment of connection(thread.comments).nodes) add(comment, "thread", "discussion_r", thread.path, thread.isResolved === true || thread.isOutdated === true);
  }
  texts.sort((a, b) => b.at.localeCompare(a.at) || (a.node ?? "").localeCompare(b.node ?? ""));
  const raw = string(row.body) ?? "";
  const edited = timestamp(row.lastEditedAt);
  const description = (!edited || beforeRecentCutoff(edited, plan.until)) && safeRaw(raw) !== undefined
    ? clean(authored(raw, template), 1200) : "";
  const node = nodeId(row.id);
  if (description) texts.unshift({ text: description, at: point.at, cite: !!node && source === "merged"
    && associatedWriter(row.authorAssociation) === true, link, node, hash: evidenceDigest([raw]), where: "description" });
  // Keep this local. A writer reply must never be able to supply a Git revision.
  const merge = source === "merged" ? gitId(object(row.mergeCommit)?.oid) : undefined;
  return { source, point, title, paths, ...(merge ? { merge } : {}), texts: [...new Map(texts.map(item => [item.node, item])).values()].slice(0, 24) };
}

/**
 * Which of these pull requests have something from a person to read: a conversation comment, or a review with
 * text or line comments. Authors only, plus review text to tell an empty approval from a review that says something.
 * An unusually long list that shows no person in the first page counts as spoken, so nothing is dropped unread.
 */
export async function peoplePulls(client: Client, numbers: readonly string[]): Promise<Set<string>> {
  const [owner, name] = client.repo.slug.split("/");
  const reviewPeople = "author{__typename login} body comments{totalCount} isCopilotCodeReview";
  const commentPeople = "author{__typename login}";
  const fields = numbers.map((id, i) => {
    if (!positive(Number(id)) || String(Number(id)) !== id) throw new SourceError("unavailable");
    return `p${i}:pullRequest(number:${id}){author{__typename login} reviews(first:${PROBE_REVIEWS}){totalCount nodes{${reviewPeople}}}
      comments(first:${PROBE_COMMENTS}){totalCount nodes{${commentPeople}}}}`;
  }).join("\n");
  let data: Raw | undefined;
  try {
    data = object((await client.graphql(`query HarvestPeople($owner:String!,$name:String!){repository(owner:$owner,name:$name){
      ${fields}
    }}`, { owner, name })).repository);
  } catch (error) {
    if (!queryTooLarge(error) || numbers.length !== 1) throw error;
    const id = numbers[0]!;
    const read = async (field: string, selection: string, first: number, after?: string) => {
      const result = object((await client.graphql(`query HarvestPeople($owner:String!,$name:String!,$after:String){
        repository(owner:$owner,name:$name){p0:pullRequest(number:${id}){author{__typename login}
          ${field}(first:${first},after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{${selection}}}}}
      }`, { owner, name, after: after ?? null })).repository);
      if (!result) throw new SourceError("unavailable");
      return object(result.p0);
    };
    let row: Raw | undefined;
    const page = (field: string, selection: string, max: number) => smallerPages(async (first, after) => {
      row = await read(field, selection, first, after);
      return connection(row?.[field]);
    }, max);
    const reviews = await page("reviews", reviewPeople, PROBE_REVIEWS);
    if (!row || probeSpoken(row, reviews, { nodes: [], more: false })) return new Set([id]);
    if (bot(row.author)) return new Set();
    const comments = await page("comments", commentPeople, PROBE_COMMENTS);
    return !row || probeSpoken(row, reviews, comments) ? new Set([id]) : new Set();
  }
  if (!data) throw new SourceError("unavailable");
  const spoken = new Set<string>();
  for (const [i, id] of numbers.entries()) {
    const row = object(data[`p${i}`]);
    // A pull request that no longer reads is left to the full read, which reports it.
    if (!row) { spoken.add(id); continue; }
    if (probeSpoken(row, connection(row.reviews), connection(row.comments))) spoken.add(id);
  }
  return spoken;
}

function probeSpoken(row: Raw, reviews: Connection, comments: Connection): boolean {
  const botOpened = bot(row.author);
  // On a bot's change, only a person's line comments count.
  return (reviews.total ?? 0) > reviews.nodes.length
    || reviews.nodes.some(review => human(review.author) && review.isCopilotCodeReview !== true
      && ((connection(review.comments).total ?? 0) > 0 || !botOpened && !!string(review.body)?.trim()))
    || !botOpened && ((comments.total ?? 0) > comments.nodes.length || comments.nodes.some(comment => human(comment.author)));
}

const textFields = `... on IssueComment { body updatedAt lastEditedAt isMinimized }
  ... on PullRequestReview { body updatedAt lastEditedAt isMinimized }
  ... on PullRequestReviewComment { body diffHunk updatedAt lastEditedAt isMinimized }`;
const statusFields = `... on IssueComment { updatedAt isMinimized }
  ... on PullRequestReview { updatedAt isMinimized }
  ... on PullRequestReviewComment { updatedAt isMinimized }`;
const NODES_PER_QUERY = 100;
const TEXT_NODES_PER_QUERY = 25;

async function readCommentNodes(client: Client, ids: string[], text: boolean,
  receive: (ids: string[], found: Map<string, Raw>) => void): Promise<void> {
  const width = text ? TEXT_NODES_PER_QUERY : NODES_PER_QUERY;
  const read = async (chunk: string[]): Promise<void> => {
    let nodes: unknown;
    try {
      ({ nodes } = await client.graphql(`query ${text ? "HarvestCommentText" : "HarvestCommentStatus"}($ids:[ID!]!){
        nodes(ids:$ids){id ${text ? textFields : statusFields}}
      }`, { ids: chunk }));
    } catch (error) {
      if (!queryTooLarge(error) || chunk.length < 2) throw error;
      const mid = Math.ceil(chunk.length / 2);
      await read(chunk.slice(0, mid));
      await read(chunk.slice(mid));
      return;
    }
    if (!Array.isArray(nodes) || nodes.length !== chunk.length) throw new SourceError("unavailable");
    const found = new Map<string, Raw>();
    for (const node of nodes) {
      const row = object(node);
      if (row && typeof row.id === "string") found.set(row.id, row);
    }
    receive(chunk, found);
  };
  for (let i = 0; i < ids.length; i += width) await read(ids.slice(i, i + width));
}

/** What a person wrote here and can still be evidence. Bots' and hidden text is never read. */
function spokenNodes(row: Raw, threads: Raw[]): Raw[] {
  return [...discussions(row), ...threads.flatMap(thread => connection(thread.comments).nodes)].filter(item =>
    human(item.author) && item.isMinimized !== true && item.isCopilotCodeReview !== true && typeof item.id === "string");
}

/**
 * The full read of these pull requests as rows the harvest reads later without asking again: compact rows with every
 * review-thread page. `spoken` holds each node a person wrote, for {@link readSpokenText}.
 */
export async function captureChanges(client: Client, items: ForgeItem[]): Promise<{
  rows: Map<string, Raw | null>; spoken: Map<string, Raw>; textIds: Map<string, string[]>;
}> {
  const compact = { ...client, compact: true };
  let initial: Map<string, Raw | null>;
  try { initial = await queryRows(compact, items); }
  catch (error) {
    if (!queryTooLarge(error) || items.length !== 1 || items[0]!.source === "issue") throw error;
    const item = items[0]!, key = changeKey(item), closed = item.source === "closed";
    const max = closed ? 4 : THREAD_PAGE;
    for (let width = Math.ceil(max / 2); ; width = Math.ceil(width / 2)) {
      try { initial = await queryRows(compact, items, width); break; }
      catch (failure) { if (!queryTooLarge(failure) || width === 1) throw failure; }
    }
    const row = initial.get(key), page = connection(row?.reviewThreads);
    if (row && page.more && page.nodes.length < max) {
      if (!page.end) throw new SourceError("unavailable");
      const rest = await smallerPages(async (first, after) =>
        (await threadPages(compact, [{ index: 0, number: Number(item.point.id), after: after! }], first, closed)).get(0)!,
        max - page.nodes.length, page.end);
      row.reviewThreads = { nodes: [...page.nodes, ...rest.nodes], totalCount: page.total,
        pageInfo: { hasNextPage: rest.more, endCursor: rest.end } };
    }
  }
  const rows = new Map<string, Raw | null>(items.map(item => [changeKey(item), null]));
  const captured = await changes(compact, items, new Gaps(), () => true, initial);
  const spoken = new Map<string, Raw>();
  const textIds = new Map<string, string[]>();
  for (const { row, threads, item } of captured) {
    const page = connection(row.reviewThreads);
    if (page.more) row.harvestThreadsCut = Math.max(0, (page.total ?? threads.length + 1) - threads.length);
    // Only a person's words can be evidence or context, so bots' threads and remarks are not kept. On novu they
    // were most of the saved size.
    const people = threads.filter(thread => connection(thread.comments).nodes.some(node => human(node.author)));
    if (row.reviewThreads) row.reviewThreads = { nodes: people, totalCount: page.total };
    for (const list of [row.comments, row.reviews]) {
      const nodes = object(list)?.nodes;
      if (Array.isArray(nodes)) object(list)!.nodes = nodes.filter(node => human(object(node)?.author));
    }
    row.body = human(row.author) ? privateText(row.body) : undefined;
    const key = changeKey(item), ids = new Set<string>();
    for (const node of spokenNodes(row, people)) {
      spoken.set(node.id as string, node);
      ids.add(node.id as string);
    }
    textIds.set(key, [...ids]);
    rows.set(key, row);
  }
  return { rows, spoken, textIds };
}

/** Fill people's text into captured rows, by node id. Text the privacy check holds back is kept as a marker, never as the text. */
export async function readSpokenText(client: Client, spoken: ReadonlyMap<string, Raw>, receive?: (ids: string[]) => void): Promise<void> {
  await readCommentNodes(client, [...spoken.keys()], true, (ids, text) => {
    for (const [id, source] of text) {
      const node = spoken.get(id);
      if (!node || source.isMinimized === true) continue;
      node.body = privateText(source.body);
      if (source.diffHunk !== undefined) node.diffHunk = privateText(source.diffHunk);
      node.updatedAt = timestamp(source.updatedAt) ?? node.updatedAt;
      node.lastEditedAt = timestamp(source.lastEditedAt);
    }
    receive?.(ids);
  });
}

export function savedComments(row: Raw): Array<{ id: string; updatedAt: string | undefined }> {
  return [...discussions(row), ...connection(row.reviewThreads).nodes.flatMap(thread => connection(thread.comments).nodes)]
    .flatMap(item => typeof item.id === "string" && typeof item.body === "string" && human(item.author)
      ? [{ id: item.id, updatedAt: timestamp(item.updatedAt) }] : []);
}

/** Saved text that was deleted, hidden or edited on the forge since it was read. */
export async function changedComments(client: Client, comments: ReturnType<typeof savedComments>): Promise<Set<string>> {
  const found = new Map<string, Raw>();
  await readCommentNodes(client, [...new Set(comments.map(comment => comment.id))], false, (_ids, rows) => {
    for (const [id, row] of rows) found.set(id, row);
  });
  return new Set(comments.flatMap(({ id, updatedAt }) => {
    const current = found.get(id);
    return !current || current.isMinimized === true || updatedAt !== timestamp(current.updatedAt) ? [id] : [];
  }));
}

export async function revertDiscussion(client: Client, pulls: number[], gaps: Gaps):
Promise<Map<number, Raw>> {
  if (!pulls.length) return new Map();
  const [owner, name] = client.repo.slug.split("/");
  const fields = pulls.map(pull => `p${pull}:pullRequest(number:${pull}){${discussionFields(false)}}`).join("\n");
  const data = object((await client.graphql(`query HarvestRevertDiscussion($owner:String!,$name:String!){repository(owner:$owner,name:$name){
    ${fields}
  }}`, { owner, name })).repository);
  if (!data) throw new SourceError("unavailable");
  return new Map(pulls.flatMap(pull => {
    const row = object(data[`p${pull}`]);
    if (!row) return [];
    addDiscussionGaps(row, gaps);
    return [[pull, row] as const];
  }));
}

export function discussions(row: Raw): Raw[] {
  return [...connection(row.comments).nodes, ...connection(row.reviews).nodes];
}

export function observeAuthors(read: ReviewRead, items: Change[], related: ReadonlyMap<number, Raw>): void {
  for (const { item, row, threads } of items) {
    read.observe(row);
    for (const comment of [...discussions(row), ...(item.source === "merged" ? threads.flatMap(thread => connection(thread.comments).nodes) : [])]) read.observe(comment);
    // Register closed-thread identities for redaction before cleaning any PR text.
    if (item.source === "closed") for (const thread of threads) {
      for (const comment of connection(thread.comments).nodes) person(comment.author, read.reviewers);
    }
    for (const event of connection(row.timelineItems).nodes) person(event.actor, read.reviewers);
  }
  for (const row of related.values()) for (const comment of discussions(row)) read.observe(comment);
}

interface ReadyThread { row: Raw; root: Raw; path: string; id: string; comments: Comment[]; }
function reviewThread(row: Raw): Omit<ReadyThread, "comments"> | undefined {
  const id = nodeId(row.id), path = row.path;
  if (!id || !safePath(path)) return;
  const root = connection(row.comments).nodes[0];
  // A human reply cannot make a bot's or a minimized root eligible.
  if (root && person(root.author)?.human && root.isMinimized !== true && root.isCopilotCodeReview !== true) {
    return { row, root, path, id };
  }
}

export async function readyThreads(change: Change, read: ReviewRead, familiarity: Familiarity | undefined, until?: string): Promise<ReadyThread[]> {
  const ready: ReadyThread[] = [];
  for (const row of change.threads) {
    const thread = reviewThread(row);
    if (!thread) continue;
    const comments = await read.comments(connection(row.comments).nodes, undefined, until);
    if (!comments.length) continue;
    for (const comment of comments) familiarity?.observe(comment.login, thread.path, Number(change.item.point.id), change.item.point.at);
    ready.push({ ...thread, comments });
  }
  return ready;
}

const changedFiles = (row: Raw): string[] => [...new Set(connection(row.files).nodes.map(file => file.path).filter(safePath))];
type ReviewedThread = Omit<ReadyThread, "comments"> & { comments: Pick<Comment, "id" | "login">[] };

// The forge can truncate each inline diff at its comment. A later comment
// in the same change sometimes supplies the rest of that very hunk. Only
// use the forge's recorded code, never the other reviewer's words or vote.
function* continuations(row: Raw, path: string, original: string, until: string): Iterable<string> {
  for (const neighbor of connection(row.reviewThreads).nodes) {
    if (neighbor.path !== path || neighbor.diffSide !== "RIGHT") continue;
    const root = reviewThread(neighbor)?.root;
    if (!root || gitId(object(root.originalCommit)?.oid) !== original) continue;
    const at = timestamp(root.createdAt);
    if (!at || !beforeRecentCutoff(at, until) || root.state === "PENDING") continue;
    const diff = string(root.diffHunk);
    if (diff) yield diff;
  }
}

async function threadEvidence(plan: HarvestPlan, row: Raw, point: HarvestPoint, thread: ReviewedThread, changedPaths: string[],
  familiarity: Familiarity | undefined, reader: RegionReader, deps: HarvestDeps, gaps: Gaps): Promise<ReviewFillEvidence | undefined> {
  const { row: position, root, path, comments } = thread;
  const hunk = string(root.diffHunk);
  const orig = gitId(object(root.originalCommit)?.oid);
  const original = orig ?? (position.isOutdated !== true ? gitId(object(root.commit)?.oid) ?? gitId(row.headRefOid) : undefined);
  const last = orig ? root.originalLine ?? position.originalLine ?? position.line : position.line;
  const first = orig ? root.originalStartLine ?? position.originalStartLine ?? last : position.startLine ?? last;
  const side = string(position.diffSide);
  const location = comments[0]?.id === root.id && hunk && original && side && positive(first) && positive(last)
    && (position.startDiffSide == null || position.startDiffSide === side)
    ? await reviewRegions({ path, side, first, last, original, hunk, merge: gitId(object(row.mergeCommit)?.oid),
      head: plan.head, changedPaths, headRepo: string(object(row.headRepository)?.nameWithOwner),
      suggestion: reviewSuggestion(string(root.body) ?? ""),
      continuations: orig ? () => continuations(row, path, orig, plan.until) : undefined }, reader, gaps) : { actedOn: false };
  if (location.withheld) return;
  const afterPath = location.code?.after?.path, author = person(row.author);
  const reviewers = comments.filter(comment => comment.login !== author?.login);
  const familiar = !!familiarity && reviewers.some(comment =>
    familiarity.knows(comment.login, path, Number(point.id), point.at)
    || afterPath !== undefined && afterPath !== path && familiarity.knows(comment.login, afterPath, Number(point.id), point.at));
  return { code: location.code, actedOn: reviewers.length > 0 && location.actedOn, familiar,
    hotUnknown: plan.inventory.hotPaths.includes(afterPath ?? path) && !deps.knownPaths?.has(afterPath ?? path) };
}

/** Fill the exact threads the census saw, using its permission decisions and bounded groups. */
export async function fillReviewGroup(plan: HarvestPlan, group: ReviewFillGroup,
  savedChange: NonNullable<HarvestDeps["savedChange"]>, familiarity: Familiarity, reader: RegionReader, deps: HarvestDeps, gaps: Gaps,
): Promise<Array<[string, ReviewFillEvidence | null]> | undefined> {
  const work = [];
  for (const { point, threads } of group) {
    const row = savedChange("merged:" + point.id);
    if (!row || String(row.number) !== point.id || timestamp(row.mergedAt) !== point.at) return;
    const byId = new Map(connection(row.reviewThreads).nodes.map(thread => [thread.id, thread]));
    const changedPaths = changedFiles(row);
    for (const { id, comments: selected, locate } of threads) {
      const raw = byId.get(id);
      const thread = raw && reviewThread(raw);
      if (!raw || !thread) return;
      const authors = new Map(connection(raw.comments).nodes.map(node => [nodeId(node.id), person(node.author)]));
      const comments = [];
      for (const id of selected) {
        const author = authors.get(id);
        if (!author?.human) return;
        familiarity.observe(author.login, thread.path, Number(point.id), point.at);
        comments.push({ id, login: author.login });
      }
      if (locate) work.push({ row, point, thread: { ...thread, comments }, changedPaths, locate });
    }
  }
  const result: Array<[string, ReviewFillEvidence | null]> = [];
  for (const { row, point, thread, changedPaths, locate } of work) {
    const evidence = await threadEvidence(plan, row, point, thread, changedPaths, familiarity, reader, deps, gaps);
    if (locate === "kept") result.push(["gh:thread:" + thread.id, evidence ?? null]);
  }
  return result;
}

export async function changeCandidates(plan: HarvestPlan, change: Change, threads: ReadyThread[], read: ReviewRead,
  familiarity: Familiarity | undefined, reader: RegionReader, deps: HarvestDeps, gaps: Gaps,
  template: ReadonlySet<string>, descriptions?: { decisions: number; plain: number }): Promise<Candidate[]> {
  const { row, item: { source, point } } = change;
  const pull = Number(point.id);
  const link = `https://github.com/${plan.source.slug}/${source === "issue" ? "issues" : "pull"}/${pull}`;
  const title = cleanText(string(row.title) ?? "", gaps, read.reviewers, 256);
  const rawDescription = (timestamp(row.lastEditedAt) ?? "") > plan.until ? "" : string(row.body) ?? "";
  if (safeRaw(rawDescription) === undefined) gaps.withheld(false);
  // A "Decisions" section is read first, so the excerpt keeps it however long the description is.
  const prText = safeRaw(rawDescription) === undefined ? undefined
    : cleanText(decisionsFirst(authored(rawDescription, template)), gaps, read.reviewers, PR_BYTES);
  // For the Decisions trial, which counts the descriptions read.
  const readDescription = () => { if (prText && descriptions) descriptions[hasDecisionsSection(prText) ? "decisions" : "plain"]++; };
  const changedPaths = changedFiles(row);
  const changedFileCount = typeof row.changedFiles === "number" && Number.isSafeInteger(row.changedFiles) && row.changedFiles >= 0
    ? row.changedFiles : undefined;
  const smallPr = changedFileCount !== undefined && changedFileCount < 20;
  const prState = source === "issue" ? undefined : source;
  const base = { at: point.at, title, changedPaths, prState, ...(source === "issue" ? {} : { pull, changedFileCount }) };
  const author = person(row.author);
  const context: DiscussionLine[] = [];
  const candidates: Candidate[] = [];
  const attachContext = () => {
    if (candidates[0] && context.length) candidates[0].context = context;
    return candidates;
  };
  const discussionCandidates = async (kind: "conversation" | "review-summary", connectionValue: unknown) => {
    for (const item of connection(connectionValue).nodes) {
      const rendered = await read.line(item, author, plan.until);
      if (!rendered) continue;
      const { line, writer, comment } = rendered;
      if (source === "closed" && (comment.login === author?.login || closureStatus(line.text))) continue;
      if (!writer) { context.push(line); continue; }
      if (trivialDiscussion(line.text)) continue;
      const fragment = kind === "conversation" ? "issuecomment-" : "pullrequestreview-";
      candidates.push(newCandidate({ ...base, ...followedFields(read.discussion([comment])),
        id: `gh:${kind}:${comment.id}`, kind,
        link: comment.databaseId ? `${link}#${fragment}${comment.databaseId}` : link,
        at: line.at, text: line.text, prText, hash: line.hash!, lines: [line],
        reviewers: comment.login === author?.login ? [] : [reviewerKey(plan.source.slug, comment.login)],
      }, { smallPr }));
    }
  };
  if (source !== "merged") {
    const closed = source === "closed";
    if (closed && (row.state !== "CLOSED" || row.mergedAt != null)) return [];
    const events = connection(row.timelineItems).nodes;
    const closure = events.at(-1), closer = person(closure?.actor);
    if (closed && !closer) {
      gaps.messages.add("Some closed changes had no verifiable closing actor.");
      return [];
    }
    if (closer && !closer.human) return [];
    const labels = connection(row.labels);
    if (labels.more) {
      gaps.messages.add("Some closed changes exceeded the label page limit.");
      return [];
    }
    const facts = discussions(row).filter(fact => !commentAfter(fact, timestamp(fact.submittedAt ?? fact.createdAt) ?? "", plan.until))
      .sort((a, b) => (timestamp(b.submittedAt ?? b.createdAt) ?? "")
      .localeCompare(timestamp(a.submittedAt ?? a.createdAt) ?? ""));
    const distance = (value: unknown) => Date.parse(timestamp(value) ?? "") - Date.parse(point.at);
    const nearClose = (value: unknown) => {
      const delta = distance(value);
      return delta >= -24 * 60 * 60 * 1000 && delta <= 60_000;
    };
    const closing = facts.filter(fact => person(fact.author)?.login === closer?.login && nearClose(fact.submittedAt ?? fact.createdAt))
      .sort((a, b) => Math.abs(distance(a.submittedAt ?? a.createdAt)) - Math.abs(distance(b.submittedAt ?? b.createdAt)))[0];
    if (labels.nodes.some(label => inactivity.test(string(label.name) ?? "")) || inactivity.test(string(closing?.body) ?? "")) return [];
    // A write-verified closer and a nearby discussion provide stronger evidence together than association alone.
    const comments = await read.comments(closing ? [closing, ...facts.filter(fact => fact !== closing)] : facts, undefined, plan.until,
      closed && closer && closer.login !== author?.login ? comment => nearClose(comment.at) && read.knowsWriter(closer.login) : undefined);
    const proposal = closed && prText ? excerpt(prText, PROPOSAL_BYTES) : prText;
    const reviewIds = new Set(closed ? connection(row.reviews).nodes.map(item => item.id) : []);
    const notes = comments.flatMap(comment => {
      if (closed && (comment.login === author?.login || reviewIds.has(comment.id))) return [];
      const text = cleanText(comment.raw, gaps, read.reviewers);
      if (!text || (closed ? closureStatus(text) : trivialDiscussion(text))) return [];
      const own = comment.login === author?.login;
      const line: DiscussionLine = { id: comment.id, at: comment.at, text, role: own ? "maintainer (PR author)" : "maintainer",
        writeVerified: comment.writeVerified,
        hash: evidenceDigest([comment.raw]), reviewer: own ? undefined : reviewerKey(plan.source.slug, comment.login) };
      return [{ comment, line }];
    });
    const makeCandidate = (followed: Discussion, lines: DiscussionLine[], compact = false) => {
      const description = proposal && followed.bodies.length ? "\n\n" + proposal : proposal ?? "";
      const text = compact ? lines.map(line => line.text).join("\n\n") + description : cleanText(followed.raw + description, gaps, read.reviewers);
      if (!text) return;
      const nodeIds = prText ? [...followed.nodeIds, nodeId(row.id) ?? ""] : followed.nodeIds;
      return newCandidate({ ...base, ...followedFields(followed), nodeIds, id: `gh:${source}:${pull}`, kind: closed ? "closed-pr" : "issue",
        link, hash: evidenceDigest(prText ? [...followed.bodies, rawDescription] : followed.bodies), text, prText: proposal, lines }, { smallPr }, followed.raw);
    };
    if (!closed) {
      const followed = read.discussion(comments);
      if (!(comments.length && (row.stateReason === "NOT_PLANNED" || notPlanned.test(followed.raw))
        || rootCause.test((prText ? rawDescription : "") + "\n" + followed.raw))) return [];
      const candidate = makeCandidate(followed, notes.map(note => note.line));
      return candidate ? [candidate] : [];
    }
    readDescription();
    const followed = read.discussion(notes.map(note => note.comment));
    const candidate = notes.length ? makeCandidate(followed, notes.map(note => note.line)) : undefined;
    const established = candidate && (candidate.signal === "strong" || contrastive(followed.raw));
    // A recent explanation can carry the team's decision in plain language. Keep only a short sample in this case.
    const near = established ? [] : notes.filter(note => nearClose(note.line.at)).slice(0, CLOSE_REASONS);
    if (near.length) {
      const compact = makeCandidate(read.discussion(near.map(note => note.comment)),
        near.map(({ line }) => ({ ...line, text: excerpt(line.text, CLOSE_REASON_BYTES) })), true);
      if (compact) candidates.push(compact);
    } else if (established) {
      candidates.push(candidate);
    }
    await discussionCandidates("review-summary", row.reviews);
    if (near.length) return candidates;
    for (const item of connection(row.comments).nodes) {
      const rendered = await read.line(item, author, plan.until);
      if (!rendered || notes.some(note => note.line.id === rendered.line.id) || closureStatus(rendered.line.text)) continue;
      if (rendered.comment.login === author?.login) {
        const { id, at, text } = rendered.line;
        context.push({ id, at, text, role: "PR author" });
      } else if (!rendered.writer) context.push(rendered.line);
    }
    return attachContext();
  }

  if (author?.human) readDescription();
  await discussionCandidates("conversation", row.comments);
  await discussionCandidates("review-summary", row.reviews);
  // It travels with the change's review threads as context. Alone it is evidence only when someone with write access
  // says what was chosen or ruled out, and strong only under a Decisions heading: nobody reviewed it.
  if (prText && author?.human && decides(prText) && await read.canWrite(row, author.login)) {
    candidates.push({ ...newCandidate({ ...base, id: `gh:pr:${pull}`, kind: "pr-text", link,
      text: prText, prText, hash: evidenceDigest([rawDescription]), nodeIds: [nodeId(row.id) ?? ""], reviewers: [],
      lines: [{ id: nodeId(row.id) ?? `pr-${pull}`, at: point.at, role: "maintainer (PR author)", text: prText }] }, { smallPr, guidelineLink: false }),
      signal: hasDecisionsSection(prText) ? "strong" : "weak" });
  }
  const eligible = new Map(threads.map(thread => [thread.id, thread]));
  for (const row of change.threads) {
    const thread = eligible.get(String(row.id));
    if (!thread && safePath(row.path)) for (const item of connection(row.comments).nodes) {
      const rendered = await read.line(item, author, plan.until, row.path);
      if (rendered && !rendered.writer) context.push(rendered.line);
    }
  }
  for (const thread of threads) {
    const { row: position, root, path, id, comments } = thread;
    const followed = read.discussion(comments);
    const text = cleanText(followed.raw, gaps, read.reviewers);
    if (!text) continue;
    // The change's own author replying is context, not a second reviewer, and their note on their own lines is no
    // objection: it is evidence like their description, when it says what was chosen.
    const others = read.discussion(comments.filter(comment => comment.login !== author?.login));
    const hunk = string(root.diffHunk);
    if (hunk && safeRaw(hunk) !== hunk) { gaps.withheld(true); continue; }
    const lines: DiscussionLine[] = [];
    for (const item of connection(position.comments).nodes) {
      const rendered = await read.line(item, author, plan.until, path,
        item === root && hunk ? excerpt(read.reviewers.redact(hunk, "all"), 500) : undefined);
      if (!rendered) continue;
      if (rendered.writer && !trivialDiscussion(rendered.line.text)) {
        const fragment = rendered.comment.databaseId;
        lines.push({ ...rendered.line, link: fragment ? link + "#discussion_r" + fragment : link });
      }
      else if (!rendered.writer) context.push(rendered.line);
    }
    if (!lines.length) continue;
    const evidence = deps.censusOnly ? { code: undefined, actedOn: false, familiar: false,
      hotUnknown: plan.inventory.hotPaths.includes(path) && !deps.knownPaths?.has(path) }
      : await threadEvidence(plan, row, point, thread, changedPaths, familiarity, reader, deps, gaps);
    if (!evidence) continue;
    const { code, ...weights } = evidence;
    const number = comments[0]?.databaseId;
    candidates.push(newCandidate({ ...base, ...followedFields(followed), id: `gh:thread:${id}`, kind: "review-thread",
      link: number ? `${link}#discussion_r${number}` : link, path, text, prText, hash: evidenceDigest(followed.bodies), code, reviewers: others.reviewers, lines },
    { ...weights, smallPr }, others.raw));
  }
  return attachContext();
}

function followedFields({ reviewers, nodeIds, commentHashes }: Discussion): Pick<Candidate, "reviewers" | "nodeIds" | "commentHashes"> {
  return { reviewers, nodeIds, commentHashes };
}
