import { setTimeout as delay } from "node:timers/promises";
import { hasSecret, stripHidden } from "../knowledge/gates.js";
import { command, GIT_METADATA_MS, repoPath, type PinnedTree } from "./git.js";
import type { Reviewers } from "./reviewers.js";
import type { Repository, ReviewSource, SourceWindow } from "./source.js";

const MAX_RESPONSE = 2 << 20;
const MAX_TOKEN_LENGTH = 4096;
export const MAX_REVIEW_FILES = 8;

export type FetchProblem = "login" | "offline" | "rate-limit" | "timeout" | "temporary" | "unavailable" | "moved" | "limit";
export class SourceError extends Error {
  /** This attempt can be repeated. The error that leaves the client is not retryable. */
  readonly retryable: boolean;
  /** A GraphQL batch the host dropped. The harvest splits it; one row becomes offline. */
  readonly dropped: boolean;
  constructor(readonly problem: FetchProblem, readonly retryAt?: number, options?: { retryable?: boolean; dropped?: boolean }) {
    super({ login: "Sign in to the source host before learning can continue.", offline: "The source host could not be reached.",
      "rate-limit": "The source host's request limit needs to reset.", timeout: "The source host took too long to answer.",
      temporary: "The source host could not finish the request. MEX will try again.",
      unavailable: "The source host returned incomplete repository data.",
      moved: "The repository moved.", limit: "The source host could not finish that query." }[problem]);
    this.retryable = options?.retryable ?? false;
    this.dropped = options?.dropped ?? false;
  }
}

/** The person skipped or closed while review history was still being read. Not a source failure. */
export class Stopped extends Error {
  constructor() { super("Stopped."); this.name = "Stopped"; }
}

/** Wait, but stop at once when the person skips or closes. Shared with the read pace. */
export async function abortableDelay(ms: number, signal?: AbortSignal, sleep?: (ms: number) => Promise<void>): Promise<void> {
  if (!(ms > 0)) return;
  if (signal?.aborted) throw new Stopped();
  let rejectAbort: (error: Stopped) => void = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const onAbort = () => rejectAbort(new Stopped());
  // The default timer has to be cleared when the wait is abandoned. A rate-limit pause is long
  // enough to keep the process up after setup has already printed its last line.
  const pending = sleep ? sleep(ms) : new Promise<void>(resolve => { timer = setTimeout(resolve, ms); });
  signal?.addEventListener("abort", onAbort, { once: true });
  try { await Promise.race([pending, aborted]); }
  finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function jitter(ms: number): number {
  const spread = Math.floor(ms / 5);
  return ms - spread + Math.floor(Math.random() * (spread * 2 + 1));
}

export interface Pull { number: number; at: string; }
export interface Inventory { source: Repository; visibility: "public" | "private"; pulls: Pull[]; more: boolean; anonymous: boolean; }
export interface ReviewBatch { reviews: ReviewSource[]; reviewers: Reviewers; gaps: string[]; }
export type RepositoryAccess = Pick<Inventory, "source" | "visibility">;
export interface ReviewRequest extends SourceWindow {
  source: Repository; pulls: readonly Pull[]; tree: PinnedTree; preferred: readonly string[];
  preferDistinctPulls?: boolean;
}
export interface SourceHost {
  access(client: ForgeClient): Promise<RepositoryAccess>;
  inventory(client: ForgeClient, window: SourceWindow, limit: number): Promise<Inventory>;
  reviews(client: ForgeClient, request: ReviewRequest): Promise<ReviewBatch>;
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > 100 || value.some(row => !object(row))) throw new SourceError("unavailable");
  return value as Record<string, unknown>[];
}
export function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** GitHub's answer when one GraphQL query is too big or too slow to finish. A smaller query can still succeed. */
function queryLimit(error: unknown): boolean {
  const row = object(error);
  const type = typeof row?.type === "string" ? row.type : "";
  const message = typeof row?.message === "string" ? row.message : "";
  return type === "TIMEOUT" || type === "RESOURCE_LIMITS"
    || /\b(?:time[ -]?out|timed out|resource limits?|node limits?)\b/iu.test(message);
}

/** A 200 can report a server failure in its GraphQL errors. */
function serverGlitch(error: unknown): boolean {
  const message = object(error)?.message;
  return typeof message === "string" && /\bsomething went wrong\b/iu.test(message);
}

/**
 * HarvestChanges and HarvestSearch are the queries the harvest already halves.
 * A gateway timeout on one of those, when it asks for more than one row, is that split.
 * Anything else is a transport blip: retry it, then report the host as unreachable.
 */
function splittableGateway(body: string | undefined): boolean {
  if (body === undefined) return false;
  let query = "";
  try { query = String((JSON.parse(body) as { query?: unknown }).query ?? ""); } catch { return false; }
  if (!/\bquery Harvest(?:Changes|Search|People|ThreadPages|ConnectionPages|Replies)\b/u.test(query)) return false;
  const pulls = query.match(/pullRequest\(number:/gu)?.length ?? 0;
  const issues = query.match(/\bissue\(number:/gu)?.length ?? 0;
  const searches = query.match(/\bsearch\(type:/gu)?.length ?? 0;
  const nodes = query.match(/\bnode\(id:/gu)?.length ?? 0;
  return pulls + issues > 1 || searches > 1 || nodes > 1;
}

// GitHub's associations can include read-only access. Use them only when the permission check is unavailable.
export function associatedWriter(association: unknown): true | undefined {
  return association === "MEMBER" || association === "OWNER" || association === "COLLABORATOR" ? true : undefined;
}

export function pinnedChangedPaths(value: unknown, field: string, tree: Pick<PinnedTree, "has">): string[] {
  if (!Array.isArray(value)) return [];
  const paths = value.slice(0, MAX_REVIEW_FILES).flatMap(value => {
    const path = object(value)?.[field];
    return repoPath(path) && tree.has(path) && stripHidden(path) === path && !hasSecret(path) ? [path] : [];
  });
  return [...new Set(paths)];
}

/** Changed-file metadata is optional evidence. Keep existing sources if it is unavailable. */
export async function readChangedPaths(client: ForgeClient, route: string, field: string, tree: Pick<PinnedTree, "has">): Promise<string[]> {
  const page = await client.get(route + "?per_page=" + MAX_REVIEW_FILES, true).catch(error => {
    if (!(error instanceof SourceError)) throw error;
    return undefined;
  });
  return pinnedChangedPaths(page?.value, field, tree);
}

function validToken(value: string | undefined): string | undefined {
  const token = value?.trim();
  return token && token.length <= MAX_TOKEN_LENGTH && /^[\x21-\x7e]+$/u.test(token) ? token : undefined;
}

export async function hostToken(root: string, repo: Repository, env = process.env, signal?: AbortSignal): Promise<string | undefined> {
  const github = repo.host === "github.com";
  const explicit = github ? validToken(env.GH_TOKEN) ?? validToken(env.GITHUB_TOKEN)
    : validToken(env.GITLAB_TOKEN) ?? validToken(env.GL_TOKEN);
  if (explicit) return explicit;
  if (signal?.aborted) return undefined;
  const cli = github ? await command(root, "gh", ["auth", "token", "--hostname", repo.host], undefined, 64 << 10, GIT_METADATA_MS, false, signal)
    : await command(root, "glab", ["config", "get", "token", "--host", repo.host], undefined, 64 << 10, GIT_METADATA_MS, false, signal);
  const token = validToken(cli);
  if (token || signal?.aborted) return token;
  const credential = await command(root, "git", ["credential", "fill"], `protocol=https\nhost=${repo.host}\npath=${repo.slug}.git\n\n`, 64 << 10, GIT_METADATA_MS, false, signal);
  return validToken(/^password=(.+)$/mu.exec(credential ?? "")?.[1]);
}

/** `last`: the last page GitHub announced for a list, when it did. */
export interface Page { value: unknown; more: boolean; last?: number; }

type ConnectionPool = { close(): Promise<void> };
type PoolConstructor = new (options: { connections: number }) => ConnectionPool;

/**
 * The platform fetch keeps a connection pool on a global symbol. Setup closes the pool it opened
 * so a finished read does not leave that connection in this process. There is no public constructor.
 */
function poolConstructor(): PoolConstructor | undefined {
  const marker = Symbol.for("undici.globalDispatcher.1");
  const current = (globalThis as Record<symbol, { constructor?: PoolConstructor } | undefined>)[marker];
  return current?.constructor;
}

/** Captured before a test replaces fetch, so a stand-in request does not open a real pool by accident. */
const platformFetch = globalThis.fetch;

const MAX_API_REDIRECTS = 3;
// Hono's REST pages returned in under a second (29 Nov). Eight seconds still ends a hung socket.
const REST_TIMEOUT_MS = 8_000;
// A 20-pull page came back 504 after 11.7s; the slowest successful search was 4.7s. At 12 pull requests the
// slowest page was 2.7s. Twenty seconds lets GitHub's own cutoff arrive, so a wide query can be split,
// and still ends a socket that never replies.
const GRAPHQL_TIMEOUT_MS = 20_000;
// Three attempts. The waits sit between them: about 1s, then about 3s. A further try would wait about 8s,
// which only delays the same offline error once the host has already missed three times.
const TRANSIENT_BACKOFF_MS = [1_000, 3_000];
// A query GitHub will not finish is tried once more, then halved. Repeating the same size through the long waits does not help.
const LIMIT_BACKOFF_MS = [400];
const NO_CONNECTION = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]);
const CONNECTION_LOST = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);
const CONNECTION_TIMEOUT = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/** Only fixed HTTPS origins. A same-host API redirect is followed a few times. Anything else is a moved repository, with no location in the error. */
export class ForgeClient {
  private nextRequest = 0;
  private redirects = 0;
  /** Set when a same-host redirect resolved this name to a different repository slug. */
  renamed?: Repository;
  /** Aborts an in-flight read when the person skips or closes during preparation. */
  signal?: AbortSignal;
  /**
   * The review read: list pages may be large and slow, and an emptied allowance stops the next request instead of
   * spending a round trip on a refusal.
   */
  watchRateLimits = false;
  private readonly resetAt = new Map<boolean, number>();
  private pool?: ConnectionPool;
  readonly anonymous: boolean;
  constructor(public repo: Repository, private readonly token?: string, private readonly request = fetch,
    private readonly anonymousDelayMs = 1100) { this.anonymous = !token; }

  /** Drop the connections this client opened. Safe to call more than once, including when nothing was opened. */
  async close(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    if (!pool) return;
    await pool.close().catch(() => undefined);
  }

  private async ownedPool(): Promise<ConnectionPool | undefined> {
    if (this.pool) return this.pool;
    // The constructor appears when fetch is first used. A data read loads it without opening a socket.
    if (!poolConstructor() && this.request === platformFetch) {
      try { await platformFetch("data:,"); } catch { /* loads the platform client */ }
    }
    const Agent = poolConstructor();
    if (!Agent) return undefined;
    // A proxy set as the global dispatcher may need options this call cannot give. Then the
    // read uses the shared pool, as it did before, rather than failing.
    try { this.pool = new Agent({ connections: 8 }); } catch { return undefined; }
    return this.pool;
  }

  redirectCount(): number { return this.redirects; }

  async get(path: string, optional = false, singleAttempt = false): Promise<Page | undefined> {
    const read = () => this.once(path, optional);
    return singleAttempt ? read() : this.retry(read);
  }

  async graphql(query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.anonymous || this.repo.host !== "github.com") throw new SourceError("login");
    const body = JSON.stringify({ query, variables });
    return this.retry(async () => {
      const response = object((await this.once("/graphql", false, body))?.value);
      const data = object(response?.data);
      const errors = Array.isArray(response?.errors) ? response.errors : [];
      if (errors.some(queryLimit)) throw new SourceError("limit", undefined, { retryable: true });
      if (errors.some(serverGlitch)) throw this.gateway(this.watchRateLimits ? body : undefined);
      // A deleted node can be reported as both null and a path-specific NOT_FOUND.
      // Only the exact status query uses null as deletion evidence.
      const missingNodes = /^query HarvestComment(?:Status|Text)\(/u.test(query) && Array.isArray(data?.nodes)
        && errors.every(error => {
          const row = object(error), path = row?.path;
          return row?.type === "NOT_FOUND" && Array.isArray(path) && path.length === 2 && path[0] === "nodes"
            && typeof path[1] === "number" && (data.nodes as unknown[])[path[1]] === null;
        });
      if (!data || errors.length > 0 && !missingNodes) throw new SourceError("unavailable");
      return data;
    });
  }

  /**
   * Repeat a transport blip a few times. A query GitHub will not finish is repeated once, then
   * left as `limit` so the harvest can halve it. Retries stay inside this call: the harvest
   * counts one request, and a later success does not move a checkpoint twice.
   */
  private async retry<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await run(); }
      catch (error) {
        if (error instanceof Stopped || this.signal?.aborted) throw error instanceof Stopped ? error : new Stopped();
        if (!(error instanceof SourceError) || !error.retryable) throw error;
        const wait = (error.problem === "limit" ? LIMIT_BACKOFF_MS : TRANSIENT_BACKOFF_MS)[attempt];
        if (wait === undefined) throw new SourceError(error.problem, undefined, { dropped: error.dropped });
        await abortableDelay(jitter(wait), this.signal);
      }
    }
  }

  private gateway(body: string | undefined, timedOut = false): SourceError {
    // Review connections and node lists can shrink even when the query only reads one pull request.
    if (this.watchRateLimits && body !== undefined) return new SourceError("limit", undefined, { retryable: true });
    if (splittableGateway(body)) return new SourceError("limit", undefined, { retryable: true, dropped: true });
    const problem = !this.watchRateLimits ? "offline" : timedOut ? "timeout" : "temporary";
    return new SourceError(problem, undefined, { retryable: true });
  }

  private transportFailure(error: unknown, timed: AbortSignal, body: string | undefined): never {
    if (this.signal?.aborted) throw error instanceof Stopped ? error : new Stopped();
    const codes = (cause: unknown): string[] => {
      const value = object(cause);
      if (typeof value?.code === "string") return [value.code];
      return cause instanceof AggregateError ? cause.errors.flatMap(item => {
        const code = object(item)?.code;
        return typeof code === "string" ? [code] : [];
      }) : [];
    };
    const failures = codes(object(error)?.cause ?? error);
    if (timed.aborted || failures.some(code => CONNECTION_TIMEOUT.has(code))) throw this.gateway(body, true);
    if (failures.length && failures.every(code => NO_CONNECTION.has(code))) throw new SourceError("offline");
    const reviewQuery = this.watchRateLimits ? body : undefined;
    if (failures.some(code => CONNECTION_LOST.has(code))) throw this.gateway(reviewQuery);
    // Fetch reports other connection failures as TypeError, including errors without a system code.
    if (error instanceof TypeError && /^(?:fetch failed|terminated)$/u.test(error.message)) throw this.gateway(reviewQuery);
    throw error;
  }

  private async once(path: string, optional: boolean, body?: string): Promise<Page | undefined> {
    if (!path.startsWith("/") || path.startsWith("//")) throw new SourceError("unavailable");
    const resetAt = this.resetAt.get(body !== undefined);
    if (this.watchRateLimits && resetAt && resetAt > Date.now()) throw new SourceError("rate-limit", resetAt);
    const github = this.repo.host === "github.com";
    const base = github ? "https://api.github.com" : "https://gitlab.com/api/v4";
    if (!this.token) await delay(Math.max(0, this.nextRequest - Date.now()));
    this.nextRequest = Date.now() + this.anonymousDelayMs;
    const headers: Record<string, string> = github
      ? { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }
      : { Accept: "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const api = new URL(base);
    let url = base + path;
    let response!: Response;
    // A cold 100-row list page took 10 s on a large repository; it is not a stalled host.
    const listPage = this.watchRateLimits && body === undefined;
    const timed = AbortSignal.timeout(body !== undefined || listPage ? GRAPHQL_TIMEOUT_MS : REST_TIMEOUT_MS);
    const signal = this.signal ? AbortSignal.any([timed, this.signal]) : timed;
    const pool = await this.ownedPool();
    for (let followed = 0; ; ) {
      const init = { headers, ...(body === undefined ? {} : { method: "POST" as const, body }), redirect: "manual" as const, signal, ...(pool ? { dispatcher: pool } : {}) };
      try { response = await this.request(url, init); }
      catch (error) { this.transportFailure(error, timed, body); }
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      let next: URL;
      try { next = new URL(location ?? "", url); } catch { throw new SourceError("moved"); }
      if (body !== undefined || !location || next.protocol !== "https:" || next.host !== api.host || followed >= MAX_API_REDIRECTS) throw new SourceError("moved");
      followed++;
      this.redirects++;
      url = next.toString();
    }
    if (!response.ok) {
      // GitHub's secondary limit can be a bare 403 with only its message to tell it from a refusal.
      const refusal = response.status === 403 ? await response.text().catch(() => "") : "";
      if (response.status !== 403) await response.body?.cancel().catch(() => undefined);
      const after = response.headers.get("retry-after");
      const retry = after && /^\d+$/u.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after ?? "");
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      if (response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0"
        || response.status === 403 && (retry > 0 || /\brate limit/iu.test(refusal))) {
        // The later of GitHub's two hints: its retry-after, and the reset of the allowance it reported.
        const at = Math.max(retry || 0, reset > Date.now() ? reset : 0);
        throw new SourceError("rate-limit", at || Date.now() + 60_000);
      }
      if (optional && (response.status === 403 || response.status === 404 || this.anonymous && response.status === 401)) return undefined;
      if (response.status === 401 || response.status === 403 || response.status === 404) throw new SourceError("login");
      if (response.status >= 500) throw this.gateway(body);
      throw new SourceError(response.status >= 500 ? "offline" : "unavailable");
    }
    if (this.watchRateLimits && response.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      this.resetAt.set(body !== undefined, reset > Date.now() ? reset : Date.now() + 60_000);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new SourceError("unavailable");
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        // A page of 100 pull requests with long descriptions measured up to 2.3 MB.
        if (bytes > (listPage ? 8 * MAX_RESPONSE : MAX_RESPONSE)) {
          await reader.cancel();
          // The same response will still exceed the cap. Let the review reader ask for less.
          throw new SourceError(this.watchRateLimits && body !== undefined ? "limit" : "unavailable");
        }
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      if (error instanceof SourceError) throw error;
      this.transportFailure(error, timed, body);
    }
    finally {
      reader.releaseLock();
      // A finished body still belongs to the pool until the client is closed. Cancel so the socket can leave.
      await response.body?.cancel().catch(() => undefined);
    }
    let value: unknown;
    try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new SourceError("unavailable"); }
    const link = response.headers.get("link") ?? "";
    const last = Number(/[?&]page=(\d+)[^>]*>;\s*rel="last"/u.exec(link)?.[1]);
    return { value, more: /\brel="next"/u.test(link) || Number(response.headers.get("x-next-page")) > 0,
      ...(Number.isSafeInteger(last) && last > 0 ? { last } : {}) };
  }
}
