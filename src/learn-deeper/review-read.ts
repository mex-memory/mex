import { displayDeepTitle, type Subject } from "./activity.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { appendBackgroundLog } from "../record/background.js";
import { openRecord, recordLocation, type RecordWriter } from "../record/index.js";
import { processAlive } from "../record/jobs.js";
import { reviewReadPrefix as PREFIX } from "../record/learning-rows.js";
import { ForgeClient, hostToken, object, SourceError, Stopped, type RepositoryAccess } from "./forge.js";
import { readRemote, type RemoteRead } from "./git.js";
import { captureChanges, changedComments, peoplePulls, readSpokenText, savedComments, type ForgeItem } from "./harvest/forge.js";
import { pendingReviews, savedCursor } from "./harvest/cursor.js";
import { listedPull, listingPage, listingPath, PAGE_CAP, secondBefore, time, type ListedPull } from "./harvest/github-listing.js";
import { newestRecentPulls, type RecentPull } from "./recent-decisions.js";
import type { HarvestDeps } from "./harvest/types.js";
import { requestPace } from "./pace.js";
import { reviewWindow } from "./plan.js";
import { repository, type Repository, type SourceWindow } from "./source.js";

type Raw = Record<string, unknown>;
// Earlier snapshots kept only the first page of files, reviews and thread messages.
const VERSION = 4;
/** A finished read younger than this is used as it is; an older one is topped up with what changed since. */
export const FRESH_MS = 15 * 60_000;
// A reset this close is waited out on screen. A later one saves the read and stops until then.
const WAIT_MS = 30_000;
// GitHub asks clients to keep concurrent requests low. Six list pages and six queries stayed clear of its
// secondary limits in every measured read (novu, Hono), at under 300 GraphQL points a minute.
const LIST_IN_FLIGHT = 6;
const QUERIES_IN_FLIGHT = 6;
const PROBE_WIDTH = 50;
// The probe decides what the detail read gets, so it must not be the long pole: novu measured 2 workers at 100 wide as the tail.
const PROBES_IN_FLIGHT = 3;
const DETAILS_PER_QUERY = 16;
const TEXT_PER_QUERY = 100;
const LEASE_MS = 120_000;
// A fork with this few closed pull requests of its own is not where its team reviews.
const FORK_FEW = 5;

export interface ReviewProgress {
  current?: Subject;
  access?: RepositoryAccess;
  /** True when this fork's immediate parent is the review source. */
  parent?: boolean;
  /** Merged or closed pull requests in the window, once listed. */
  listed?: number;
  /** Pull requests with something from people, once every one is checked. Never shrinks after that. */
  total?: number;
  /** Pull requests whose reads have been saved. */
  done?: number;
  /** Pull requests whose people check has been saved. */
  checked?: number;
  /** GitHub asked to wait until then. */
  waitingUntil?: number;
  /** Another MEX process holds the read. */
  shared?: boolean;
}

export interface ReviewSnapshot {
  access: RepositoryAccess;
  /** True when this fork's immediate parent is the review source. */
  parent?: boolean;
  items: NonNullable<HarvestDeps["reviewItems"]>;
  recentHeaders?: RecentPull[];
  /** One pull request at a time, from the record. The whole history is not kept in the process. */
  rows: { get(key: string): Raw | null | undefined };
  listed: number;
  checkedAt: number;
}

type RunState = {
  version: typeof VERSION;
  origin: string;
  coveredSince: string;
  window: SourceWindow;
  floor: string;
  access?: RepositoryAccess;
  parent?: Repository;
  forkChecked?: boolean;
  completeAt?: number;
  refresh?: boolean;
  retryAt?: number;
};
type SavedPage = { more: boolean; last?: number; boundary?: string };
type SavedChange = { updated: string; row: Raw | null };
type Probe = { updated: string; spoken: boolean };
type ReadClient = NonNullable<HarvestDeps["client"]>;

export type ReviewResult =
  | { kind: "ready"; snapshot: ReviewSnapshot }
  | { kind: "shared" | "login" | "private" | "offline" | "slow" | "failed" | "stopped" | "none" | "unread" | "off" | "blocked" | "changed";
    saved?: Pick<ReviewProgress, "checked" | "done"> }
  | { kind: "later"; retryAt: number };

export interface ReviewRun {
  progress: ReviewProgress;
  window: SourceWindow;
  result: Promise<ReviewResult>;
  signal: AbortSignal;
  client?: ForgeClient;
  /** Settles when the record held for the lock has been closed. */
  closed?: Promise<void>;
  stop(): void;
}

function transaction<T>(db: DatabaseSync, task: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = task();
    db.exec("COMMIT");
    return result;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

function decode<T>(value: unknown): T | undefined {
  try { return typeof value === "string" ? JSON.parse(value) as T : undefined; }
  catch { return undefined; }
}

const pullKey = (pull: { source: string; id: string }) => `${pull.source}:${pull.id}`;

/** Long enough for `{"updated":"<iso>"}`. The review body starts after that. */
const STAMP_CHARS = 80;

/** The stamp is the first field. Reading it does not build the review body. */
function changeUpdated(value: string): string | undefined {
  const match = /^\{"updated":"([^"\\]+)"/u.exec(value);
  if (match && Number.isFinite(Date.parse(match[1]!))) return match[1];
  // A truncated prefix is not a document. Callers pass the whole value only as a fallback.
  if (value.length >= STAMP_CHARS && !value.endsWith("}")) return undefined;
  return decode<SavedChange>(value)?.updated;
}

function reviewRowReader(db: DatabaseSync, project: string): ReviewSnapshot["rows"] {
  const read = db.prepare("SELECT value FROM settings WHERE scope=? AND key=?");
  return {
    get(key) {
      const value = read.get(project, PREFIX + "change." + key)?.value;
      return decode<SavedChange>(value)?.row;
    },
  };
}

/** The saved full read of one pull request, for the harvest. Undefined when it was never read. */
export function savedReviewChange(db: DatabaseSync, project: string, key: string): Raw | null | undefined {
  return decode<SavedChange>(db.prepare("SELECT value FROM settings WHERE scope=? AND key=?")
    .get(project, PREFIX + "change." + key)?.value)?.row;
}

/** A top-up clears this stamp before it can replace any of the saved review rows. */
export function savedReviewCheckedAt(db: DatabaseSync, project: string): number | undefined {
  const state = decode<RunState>(db.prepare("SELECT value FROM settings WHERE scope=? AND key=?").get(project, PREFIX + "state")?.value);
  return state?.version === VERSION ? state.completeAt : undefined;
}

/** The source a saved review read actually used, when that read finished its fork check. */
export function savedReviewAccess(db: DatabaseSync, project: string): RepositoryAccess | undefined {
  return savedAccess(db, project);
}

/** Rows are settings under one prefix, so the existing record cleanup and backups cover them. */
class Checkpoint {
  private readonly owner = { pid: process.pid, id: randomUUID(), touchedAt: Date.now() };
  constructor(private readonly db: DatabaseSync, private readonly project: string) {}

  get<T>(key: string): T | undefined {
    return decode(this.db.prepare("SELECT value FROM settings WHERE scope=? AND key=?").get(this.project, PREFIX + key)?.value);
  }

  all<T>(key: string): Array<[string, T]> {
    return this.db.prepare("SELECT key,value FROM settings WHERE scope=? AND key GLOB ?").all(this.project, PREFIX + key + "*").flatMap(row => {
      const value = decode<T>(row.value);
      return value === undefined ? [] : [[String(row.key).slice(PREFIX.length + key.length), value]];
    });
  }

  /** One pull request at a time. The whole history stays in the record. */
  rowReader(): ReviewSnapshot["rows"] {
    return reviewRowReader(this.db, this.project);
  }

  /**
   * Updated time of each saved change. Bodies stay in the record: a long history
   * loaded all at once is what pushed the worker past its memory cap.
   * The scan stays synchronous so a heartbeat cannot use this connection mid-read.
   */
  changeUpdates(): Map<string, string> {
    const updates = new Map<string, string>();
    const prefix = PREFIX + "change.";
    const heads = this.db.prepare("SELECT key, substr(value, 1, ?) AS head FROM settings WHERE scope=? AND key GLOB ?")
      .all(STAMP_CHARS, this.project, prefix + "*") as Array<{ key: string; head: string | null }>;
    const full = this.db.prepare("SELECT value FROM settings WHERE scope=? AND key=?");
    for (const row of heads) {
      const head = String(row.head ?? "");
      // Only a stamp that is not in the prefix reads the body, and only that one row.
      const updated = changeUpdated(head) ?? (head.length >= STAMP_CHARS
        ? changeUpdated(String(full.get(this.project, row.key)?.value ?? "")) : undefined);
      if (updated) updates.set(String(row.key).slice(prefix.length), updated);
    }
    this.releaseCache();
    return updates;
  }

  /** Drop pages the scan just filled. The next read loads the one row it needs. */
  releaseCache(): void {
    try { this.db.exec("PRAGMA shrink_memory"); } catch { /* the next query refills what it uses */ }
  }

  set(key: string, value: unknown): void {
    this.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
      .run(this.project, PREFIX + key, JSON.stringify(value));
  }

  clear(key: string): void {
    this.db.prepare("DELETE FROM settings WHERE scope=? AND key GLOB ?").run(this.project, PREFIX + key + "*");
  }

  remove(key: string): void {
    this.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(this.project, PREFIX + key);
  }

  /** One reader per repository. A holder that died, or stopped renewing its lease, gives it up. */
  claim(): boolean {
    return transaction(this.db, () => {
      const lock = this.get<typeof this.owner>("lock");
      if (lock && lock.id !== this.owner.id && Date.now() - lock.touchedAt < LEASE_MS && processAlive(lock.pid)) return false;
      this.owner.touchedAt = Date.now();
      this.set("lock", this.owner);
      return true;
    });
  }

  /** Every write checks the lease first, so a reader that lost it never overwrites the new holder. */
  write<T>(task: () => T): T {
    return transaction(this.db, () => {
      if (this.get<typeof this.owner>("lock")?.id !== this.owner.id) throw new Stopped();
      if (Date.now() - this.owner.touchedAt >= 10_000) {
        this.owner.touchedAt = Date.now();
        this.set("lock", this.owner);
      }
      return task();
    });
  }

  release(): void {
    this.db.prepare("DELETE FROM settings WHERE scope=? AND key=? AND value=?").run(this.project, PREFIX + "lock", JSON.stringify(this.owner));
  }

  /**
   * Keep this process the only reader until the signal aborts. The beat is unreferenced: setup has to be
   * able to exit when its screen is done, and the abort still drops the lock.
   */
  holdUntil(signal: AbortSignal): void {
    const beat = setInterval(() => {
      const previous = JSON.stringify(this.owner);
      this.owner.touchedAt = Date.now();
      try {
        this.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=? AND value=?").run(
          JSON.stringify(this.owner), this.project, PREFIX + "lock", previous);
      } catch { /* the record is already closed */ }
    }, 10_000);
    beat.unref?.();
    signal.addEventListener("abort", () => {
      clearInterval(beat);
      try { this.release(); } catch { /* the record is already closed */ }
    }, { once: true });
  }
}

/** Wake when the read moves on, or when it is stopped. A bare wait would ignore the stop and leave the read running. */
async function waitToContinue(signal: AbortSignal, changed: Promise<void>): Promise<void> {
  if (signal.aborted) throw new Stopped();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(new Stopped()); });
  signal.addEventListener("abort", onAbort, { once: true });
  try { await Promise.race([changed, aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

/** Join every worker, even after one failed, so none writes after the lease is dropped. The first failure stops the rest. */
async function together<T>(tasks: Promise<T>[], stop: AbortController): Promise<T[]> {
  let failed: unknown;
  const settled = await Promise.allSettled(tasks.map(task => task.catch(error => {
    // A worker that stopped because another failed must not hide the failure that stopped it.
    if (failed === undefined || failed instanceof Stopped && !(error instanceof Stopped)) failed = error;
    stop.abort();
    throw error;
  })));
  if (failed !== undefined) throw failed;
  return settled.map(result => (result as PromiseFulfilledResult<T>).value);
}

function clientFor(forge: ForgeClient, repo: Repository, signal: AbortSignal, progress: ReviewProgress,
  now: () => number, report?: () => void): ReadClient {
  const pace = requestPace(LIST_IN_FLIGHT + QUERIES_IN_FLIGHT, undefined, now, QUERIES_IN_FLIGHT, until => {
    progress.waitingUntil = until;
    report?.();
    return until - now() <= WAIT_MS;
  }, true);
  const run = <T>(task: () => Promise<T>, query = false) => pace.run(async () => {
    if (progress.waitingUntil !== undefined) {
      delete progress.waitingUntil;
      report?.();
    }
    return task();
  }, signal, query);
  return { repo, anonymous: false, get: (path, optional) => run(() => forge.get(path, optional)),
    graphql: (query, vars) => run(() => forge.graphql(query, vars), true) };
}

/** A newer row replaces an older one. A pull request reopened, or closed outside the window, leaves the read. */
function keepPull(checkpoint: Checkpoint, window: SourceWindow, row: Raw): void {
  if (!object(row.pull_request) || typeof row.number !== "number") return;
  const prior = checkpoint.get<ListedPull>("pull." + row.number);
  if (prior && prior.updated > (time(row.updated_at) ?? "")) return;
  const pull = listedPull(row, window);
  if (pull) checkpoint.set("pull." + pull.id, pull);
  else if (prior) checkpoint.remove("pull." + row.number);
}

/** One segment of the list, pages in parallel. Returns where the next segment starts when the page cap was reached. */
async function listSegment(client: ReadClient, checkpoint: Checkpoint, state: RunState, floor: string,
  stop: AbortController): Promise<string | undefined> {
  const read = async (number: number): Promise<SavedPage> => {
    const key = `page.${floor}.${number}`;
    const saved = checkpoint.get<SavedPage>(key);
    if (saved) return saved;
    const response = await client.get(listingPath(client.repo.slug, floor, number, state.refresh));
    const page = listingPage(response?.value, response?.more === true, floor, number);
    const marker: SavedPage = { more: !page.done, ...(response?.last ? { last: response.last } : {}),
      ...(page.boundary ? { boundary: page.boundary } : {}) };
    return checkpoint.write(() => {
      for (const row of page.rows) keepPull(checkpoint, state.window, row);
      checkpoint.set(key, marker);
      return marker;
    });
  };
  const first = await read(1);
  if (!first.more) return undefined;
  // GitHub leaves the last page out of a list filtered by update time, so pages are read ahead of the last one
  // known to have more. At most a few empty pages are asked for at the end.
  const ahead = (page: number) => Math.min(PAGE_CAP, page + LIST_IN_FLIGHT);
  let last = first.last ? Math.min(PAGE_CAP, first.last) : ahead(1), next = 2, end: number | undefined, boundary: string | undefined;
  await together(Array.from({ length: LIST_IN_FLIGHT }, async () => {
    for (;;) {
      if (stop.signal.aborted) throw new Stopped();
      if (next > last || end !== undefined && next > end) return;
      const number = next++;
      const page = await read(number);
      if (page.boundary) { boundary = page.boundary; end = Math.min(end ?? number, number); }
      else if (!page.more) end = Math.min(end ?? number, number);
      // Rows updated while the list is read land on new pages at its end.
      else last = Math.max(last, first.last ? Math.min(PAGE_CAP, number + 1) : ahead(number));
    }
  }), stop);
  return boundary;
}

async function list(client: ReadClient, checkpoint: Checkpoint, state: RunState, stop: AbortController): Promise<void> {
  for (let floor: string | undefined = state.floor; floor; ) floor = await listSegment(client, checkpoint, state, floor, stop);
}

function inWindow(checkpoint: Checkpoint, window: SourceWindow): ListedPull[] {
  return checkpoint.all<ListedPull>("pull.").map(([, pull]) => pull).filter(pull => pull.at >= window.since && pull.at <= window.until);
}

const closedDate = (at: string) => at.replace(/\.\d{3}Z$/u, "Z");

/** Closed pull requests in the window. Search counts, not review bodies. */
export async function closedPullCount(client: Pick<ReadClient, "graphql">, slug: string, window: SourceWindow): Promise<number | undefined> {
  const data = await client.graphql(`query HarvestForkParent($q:String!){search(type:ISSUE,query:$q,first:1){issueCount}}`,
    { q: `repo:${slug} is:pr is:closed closed:${closedDate(window.since)}..${closedDate(window.until)}` });
  const count = object(data.search)?.issueCount;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

type ReviewLookup = Pick<ReadClient, "get" | "graphql">;
type ChosenReviewAccess = { access: RepositoryAccess; parent: boolean; parentRepo?: Repository };

const sameSlug = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const consentVisibility = (localPrivate: boolean, sourcePrivate: boolean): RepositoryAccess["visibility"] =>
  localPrivate || sourcePrivate ? "private" : "public";

/**
 * Missing or malformed full_name is unavailable. A valid name for another slug is a moved source.
 * Case-only differences keep the same identity. Do not follow the new slug.
 */
function confirmedRepository(metadata: Raw | undefined, expected: Repository): { resolved: Repository; private: boolean } {
  const resolved = typeof metadata?.full_name === "string" ? repository("github.com", metadata.full_name) || undefined : undefined;
  if (!metadata || !resolved) throw new SourceError("unavailable");
  if (!sameSlug(resolved.slug, expected.slug)) throw new SourceError("moved");
  if (typeof metadata.private !== "boolean") throw new SourceError("unavailable");
  return { resolved, private: metadata.private };
}

/** True when the parent of this fork, not the fork, holds the team's review history in the window. */
async function parentReviews(client: ReviewLookup, parent: Repository, window: SourceWindow): Promise<RepositoryAccess | undefined> {
  const found = object((await client.get(`/repos/${parent.slug}`, true))?.value);
  // A redirect that lands on a different slug is a moved source. Do not follow it, and do not fall back to the fork.
  const confirmed = confirmedRepository(found, parent);
  const count = await closedPullCount(client, parent.slug, window);
  if (count === undefined) throw new SourceError("unavailable");
  return count > FORK_FEW ? { source: parent, visibility: confirmed.private ? "private" : "public" } : undefined;
}

/**
 * Same fork rule as the review reader: a fork with at most five closed pull requests
 * uses its immediate parent when that parent has more than five. Nested forks do not
 * skip to the ultimate source. Counts come from search, so quoting does not list reviews.
 * A renamed slug is a moved source. A private local fork stays private when the parent is public.
 */
async function chooseReviewAccess(client: ReviewLookup, remote: Repository, metadata: Raw, window: SourceWindow): Promise<ChosenReviewAccess> {
  const confirmed = confirmedRepository(metadata, remote);
  const resolved = confirmed.resolved;
  const localPrivate = confirmed.private;
  const self: ChosenReviewAccess = {
    access: { source: resolved, visibility: consentVisibility(localPrivate, localPrivate) }, parent: false,
  };
  if (metadata.fork !== true) return self;
  const parentName = object(metadata.parent)?.full_name;
  const parentRepo = typeof parentName === "string" ? repository("github.com", parentName) || undefined : undefined;
  if (!parentRepo) return self;
  const own = await closedPullCount(client, resolved.slug, window);
  if (own === undefined) throw new SourceError("unavailable");
  if (own > FORK_FEW) return { ...self, parentRepo };
  const chosen = await parentReviews(client, parentRepo, window);
  if (!chosen) return { ...self, parentRepo };
  return {
    access: { source: chosen.source, visibility: consentVisibility(localPrivate, chosen.visibility === "private") },
    parent: true, parentRepo,
  };
}

export async function selectReviewAccess(client: ReadClient, window: SourceWindow): Promise<RepositoryAccess & { parent: boolean }> {
  const remote = client.repo;
  const metadata = object((await client.get(`/repos/${remote.slug}`))?.value);
  if (!metadata) throw new SourceError("unavailable");
  const chosen = await chooseReviewAccess(client, remote, metadata, window);
  return { ...chosen.access, parent: chosen.parent };
}

function sameAccess(left: RepositoryAccess | undefined, right: RepositoryAccess): boolean {
  return !!left && left.source.host === right.source.host && sameSlug(left.source.slug, right.source.slug)
    && left.visibility === right.visibility;
}

const RUN_ROWS = ["pull.", "page.", "probe.", "change.", "verified."];

/** Saving is part of reading a piece, so it finishes before the next half starts. */
function reviewBatch<T, R>(initialWidth: number, read: (items: T[]) => Promise<R>,
  save: (items: T[], result: R) => void | Promise<void>) {
  let width = initialWidth;
  const split = async (items: T[]) => {
    const first = width;
    await run(items.slice(0, first));
    await run(items.slice(first));
  };
  const run = async (items: T[]): Promise<void> => {
    if (items.length > width) return split(items);
    let result: R;
    try { result = await read(items); }
    catch (error) {
      if (!(error instanceof SourceError) || error.problem !== "limit" || items.length < 2) throw error;
      width = Math.min(width, Math.ceil(items.length / 2));
      return split(items);
    }
    await save(items, result);
  };
  return { run, width: () => width };
}

function reviewEnd(kind: "login" | "private" | "offline" | "slow" | "blocked" | "failed", progress: ReviewProgress): ReviewResult {
  const { checked, done } = progress;
  return checked || done ? { kind, saved: { checked, done } } : { kind };
}

async function snapshot(forge: ForgeClient, checkpoint: Checkpoint, state: RunState, progress: ReviewProgress,
  outer: AbortSignal, now: () => number, wanted: (source: Repository) => ReturnType<typeof pendingReviews>,
  showCounts = true, report?: () => void): Promise<ReviewSnapshot> {
  const stop = new AbortController();
  const signal = AbortSignal.any([outer, stop.signal]);
  forge.signal = signal;
  const client = clientFor(forge, state.access!.source, signal, progress, now, report);
  await list(client, checkpoint, state, stop);
  const listed = inWindow(checkpoint, state.window);
  const keep = wanted(state.access!.source);
  const pulls = listed.filter(pull => keep(pull.source, pull));
  progress.access = state.access;
  progress.parent = !!(state.parent && state.access
    && state.parent.slug.toLowerCase() === state.access.source.slug.toLowerCase());
  const counts: Pick<ReviewProgress, "listed" | "total" | "done"> = showCounts ? progress : {};
  counts.listed = pulls.length;

  const probes = new Map(checkpoint.all<Probe>("probe."));
  const updates = checkpoint.changeUpdates();
  const savedRow = (key: string) => checkpoint.get<SavedChange>("change." + key)?.row;
  const spoken = (pull: ListedPull) => pull.description || probes.get(pull.id)?.updated === pull.updated && probes.get(pull.id)!.spoken;
  const fresh = (pull: ListedPull) => updates.get(pullKey(pull)) === pull.updated;

  // A top-up sees changed pull requests through the list. Deleted, hidden or edited text does not always change a
  // pull request, so every saved text is checked once per top-up, and its pull request is read again if it changed.
  if (state.refresh) {
    const verified = new Set(checkpoint.all<boolean>("verified.").map(([key]) => key));
    const saved = pulls.filter(pull => spoken(pull) && fresh(pull) && !verified.has(pullKey(pull)));
    // Whole pull requests per check, filled up to one query's worth of saved texts.
    const groups: ListedPull[][] = [];
    let ids = 0;
    for (const pull of saved) {
      const row = savedRow(pullKey(pull)), size = row ? savedComments(row).length : 0;
      if (!groups.length || ids + size > TEXT_PER_QUERY) { groups.push([]); ids = 0; }
      groups.at(-1)!.push(pull);
      ids += size;
    }
    let index = 0;
    await together(Array.from({ length: Math.min(QUERIES_IN_FLIGHT, groups.length) }, async () => {
      while (index < groups.length) {
        if (signal.aborted) throw new Stopped();
        const group = groups[index++]!;
        const comments = group.flatMap(pull => { const row = savedRow(pullKey(pull)); return row ? savedComments(row) : []; });
        const changed = await changedComments(client, comments);
        checkpoint.write(() => {
          for (const pull of group) {
            const key = pullKey(pull), row = savedRow(key);
            if (row && savedComments(row).some(comment => changed.has(comment.id))) {
              // The old text goes now, not when the read is redone, so an interrupted top-up cannot bring it back.
              checkpoint.remove("change." + key);
              updates.delete(key);
            }
            checkpoint.set("verified." + key, true);
          }
        });
      }
    }), stop);
  }

  const pending = pulls.filter(pull => !pull.description && probes.get(pull.id)?.updated !== pull.updated);
  const queue = pulls.filter(pull => spoken(pull) && !fresh(pull));
  let probing = pending.length > 0;
  progress.checked = pulls.length - pending.length - pulls.filter(pull => pull.description).length;
  counts.done = pulls.filter(pull => spoken(pull) && fresh(pull)).length;
  counts.total = probing ? undefined : pulls.filter(spoken).length;
  if (showCounts) report?.();
  let notify!: () => void;
  let changed = new Promise<void>(resolve => { notify = resolve; });
  const poke = () => { const wake = notify; changed = new Promise<void>(resolve => { notify = resolve; }); wake(); };

  const probeBatch = reviewBatch(PROBE_WIDTH, (group: ListedPull[]) => {
    if (signal.aborted) throw new Stopped();
    return peoplePulls(client, group.map(pull => pull.id));
  }, (group, found) => {
    checkpoint.write(() => {
      for (const pull of group) {
        const result = { updated: pull.updated, spoken: found.has(pull.id) };
        probes.set(pull.id, result);
        checkpoint.set("probe." + pull.id, result);
        if (result.spoken && !fresh(pull)) queue.push(pull);
      }
    });
    progress.checked = (progress.checked ?? 0) + group.length;
    poke();
  });
  let probed = 0;
  const probe = async () => {
    while (probed < pending.length) {
      await probeBatch.run(pending.slice(probed, probed += probeBatch.width()));
    }
  };
  const detailBatch = reviewBatch(DETAILS_PER_QUERY, (group: ListedPull[]) => {
    if (signal.aborted) throw new Stopped();
    const first = group[0];
    if (first && showCounts) {
      progress.current = { subject: `PR #${first.id}`, title: displayDeepTitle(first.title) };
      report?.();
    }
    return captureChanges(client, group.map(({ source, id, at }) => ({ source, point: { id, at } }) satisfies ForgeItem));
  }, async (group, { rows, spoken, textIds }) => {
    const read = new Set<string>();
    const saveReady = () => {
      const ready = group.filter(pull => !fresh(pull) && !textIds.get(pullKey(pull))?.some(id => !read.has(id)));
      if (!ready.length) return;
      checkpoint.write(() => {
        for (const pull of ready) {
          const key = pullKey(pull), saved = { updated: pull.updated, row: rows.get(key) ?? null };
          updates.set(key, pull.updated);
          checkpoint.set("change." + key, saved);
        }
      });
      counts.done = (counts.done ?? 0) + ready.length;
      if (showCounts) report?.();
    };
    saveReady();
    await readSpokenText(client, spoken, ids => {
      for (const id of ids) read.add(id);
      saveReady();
    });
  });
  const detail = async () => {
    for (;;) {
      if (signal.aborted) throw new Stopped();
      if (queue.length >= detailBatch.width() || !probing && queue.length) {
        await detailBatch.run(queue.splice(0, detailBatch.width()));
        continue;
      }
      if (!probing) return;
      await waitToContinue(signal, changed);
    }
  };
  await together([
    together(Array.from({ length: PROBES_IN_FLIGHT }, probe), stop).then(() => {
      if (probing) {
        counts.total = pulls.filter(spoken).length;
        if (showCounts) report?.();
      }
    }).finally(() => {
      probing = false;
      poke();
    }),
    ...Array.from({ length: QUERIES_IN_FLIGHT }, detail),
  ], stop);

  delete progress.current;
  if (showCounts) report?.();
  const selected = pulls.filter(spoken).sort((a, b) => b.at.localeCompare(a.at) || Number(b.id) - Number(a.id));
  state.completeAt ??= now();
  delete state.refresh;
  delete state.retryAt;
  checkpoint.write(() => checkpoint.set("state", state));
  checkpoint.releaseCache();
  const reader = checkpoint.rowReader();
  // A pull request already judged, with no saved body, is empty. The harvest must not fetch it again.
  const known = new Set(selected.map(pull => pullKey(pull)));
  return { access: state.access!, parent: progress.parent === true,
    items: selected.map(({ source, id, at }) => ({ source, point: { id, at } })),
    recentHeaders: newestRecentPulls(pulls.flatMap(({ source, id, at, title }) => title
      ? [{ source, point: { id, at }, title, paths: [], texts: [] }] : []), state.window.until),
    rows: { get: key => { const row = reader.get(key); return row !== undefined ? row : known.has(key) ? null : undefined; } },
    listed: pulls.length, checkedAt: state.completeAt };
}

/** A top-up reads what changed since the last read: the list from its end, then only the pull requests that changed. */
function refresh(checkpoint: Checkpoint, state: RunState, window: SourceWindow): RunState {
  const next: RunState = { ...state, window, floor: secondBefore(state.window.until), refresh: true };
  delete next.completeAt;
  checkpoint.write(() => {
    checkpoint.clear("page.");
    checkpoint.clear("verified.");
    // Pull requests that left the window go with their saved text.
    for (const [id, pull] of checkpoint.all<ListedPull>("pull.")) {
      if (pull.at >= window.since) continue;
      for (const key of ["pull." + id, "probe." + id, "change." + pullKey(pull)]) checkpoint.remove(key);
    }
    checkpoint.set("state", next);
  });
  return next;
}

/**
 * Read the review history of the checkout's GitHub repository for the window, continuing any saved read.
 * Progress is saved page by page and pull request by pull request; only one process reads a repository at a time.
 */
export async function readReviews(writer: RecordWriter, project: string, remote: Repository, window: SourceWindow,
  forge: ForgeClient, progress: ReviewProgress, stop: AbortController, now = Date.now,
  options?: { keep?: boolean; onProgress?: (progress: ReviewProgress) => void; expected?: RepositoryAccess }): Promise<ReviewResult> {
  if (forge.anonymous) return { kind: "login" };
  const checkpoint = new Checkpoint(writer.db, project);
  if (!checkpoint.claim()) return { kind: "shared" };
  delete progress.shared;
  const onProgress = options?.onProgress;
  const report = onProgress && (() => onProgress(progress));
  let hold = false;
  const slug = remote.slug.toLowerCase();
  forge.signal = stop.signal;
  forge.watchRateLimits = true;
  let state: RunState | undefined;
  try {
    state = checkpoint.get<RunState>("state");
    // A different remote, a wider window or an older format starts over. Everything else continues.
    if (state?.version !== VERSION || state.origin !== slug || window.since < state.coveredSince) {
      const fresh: RunState = { version: VERSION, origin: slug, coveredSince: window.since, window, floor: secondBefore(window.since) };
      checkpoint.write(() => {
        for (const key of RUN_ROWS) checkpoint.clear(key);
        checkpoint.set("state", fresh);
      });
      state = fresh;
    }
    if (state.retryAt && state.retryAt > now()) return { kind: "later", retryAt: state.retryAt };
    // Use the same deadline as the other review requests. A slow reply is not evidence of being offline.
    let repo: Raw | undefined;
    try { repo = object((await forge.get(`/repos/${remote.slug}`))?.value); }
    catch (error) {
      // GitHub hides a repository the sign-in can't read behind 404. Later refusals mean the sign-in itself stopped working.
      if (error instanceof SourceError && error.problem === "login") return { kind: "private" };
      throw error;
    }
    if (!repo) throw new SourceError("unavailable");
    const chosen = await chooseReviewAccess(forge, remote, repo, window);
    // Paid work names the approved source. Recheck a cached or 5-to-6 switch before listing review text.
    if (options?.expected && !sameAccess(chosen.access, options.expected)) return { kind: "changed" };
    if (!sameAccess(state.access, chosen.access)) {
      // A parent↔fork or visibility switch must list the new source from the requested window.
      // Reusing a top-up floor would only fetch updates newer than the previous source's last read.
      const fresh: RunState = {
        version: VERSION, origin: slug, coveredSince: window.since, window, floor: secondBefore(window.since),
        access: chosen.access, parent: chosen.parentRepo, forkChecked: true,
      };
      checkpoint.write(() => {
        for (const key of RUN_ROWS) checkpoint.clear(key);
        checkpoint.set("state", fresh);
      });
      state = fresh;
    } else {
      state.access = chosen.access;
      state.parent = chosen.parentRepo;
      state.forkChecked = true;
      checkpoint.write(() => checkpoint.set("state", state));
    }
    if (state.completeAt && now() - state.completeAt >= FRESH_MS) {
      state = refresh(checkpoint, state, window.until >= state.window.until ? window : state.window);
    }
    progress.access = state.access;
    progress.parent = chosen.parent;
    const needsTopUp = Date.parse(window.until) - Date.parse(state.window.until) >= FRESH_MS;
    // A resumed read may still have work in the old window. Its pull requests can change during the top-up,
    // so publish counts for the current window once that work starts.
    const wanted = (source: Repository) => pendingReviews(savedCursor(writer, project, source), window);
    let read = await snapshot(forge, checkpoint, state, progress, stop.signal, now, wanted, !needsTopUp, report);
    if (needsTopUp) {
      state = refresh(checkpoint, state, window);
      read = await snapshot(forge, checkpoint, state, progress, stop.signal, now, wanted, true, report);
    }
    // The job asks for the window it was approved with. A newer read covers it and more.
    if (window.until < state.window.until) {
      read.items = read.items.filter(item => item.point.at >= window.since && item.point.at <= window.until);
    }
    hold = options?.keep === true;
    return { kind: "ready", snapshot: read };
  } catch (error) {
    if (stop.signal.aborted || error instanceof Stopped) return { kind: "stopped" };
    if (error instanceof SourceError) {
      if (error.problem === "login") return reviewEnd("login", progress);
      if (error.problem === "rate-limit") {
        const retryAt = error.retryAt ?? now() + 60_000;
        if (state) {
          state.retryAt = retryAt;
          const saved = state;
          try { checkpoint.write(() => checkpoint.set("state", saved)); } catch { /* the lease was lost; the holder saves its own */ }
        }
        return { kind: "later", retryAt };
      }
      if (error.problem === "offline") return reviewEnd("offline", progress);
      if (error.problem === "timeout") return reviewEnd("slow", progress);
      if (error.problem === "limit") return reviewEnd("blocked", progress);
    }
    throw error;
  } finally {
    forge.signal = stop.signal;
    // Setup keeps the lock until it stops, so a second window does not start its own read.
    // Every other ending gives the lock up now. A failed claim never took it.
    if (hold && !stop.signal.aborted) checkpoint.holdUntil(stop.signal);
    else checkpoint.release();
  }
}

function savedAccess(db: DatabaseSync, project: string): RepositoryAccess | undefined {
  const state = decode<RunState>(db.prepare("SELECT value FROM settings WHERE scope=? AND key=?").get(project, PREFIX + "state")?.value);
  return state?.version === VERSION && (state.forkChecked || !state.parent) ? state.access : undefined;
}

/**
 * Start the read in the background of this process. It never asks anything and never prints. With no GitHub
 * remote, MEX off here, or no sign-in it ends at once. A read another process holds is left to that process.
 * The lock stays until this run is stopped, so a second setup does not start a read of its own.
 * `remote`, when setup already resolved it, is reused so this does not start another git process under load.
 */
export function startReviewRead(root: string, project: string, window = reviewWindow(), env = process.env,
  remote?: RemoteRead | Promise<RemoteRead>): ReviewRun {
  const stop = new AbortController();
  const progress: ReviewProgress = {};
  let writer: RecordWriter | undefined;
  let holdWriter = false;
  let closedRecord = false;
  const closeWriter = () => {
    if (closedRecord) return;
    closedRecord = true;
    try { writer?.close(); } catch { /* already closed */ }
    writer = undefined;
  };
  let markClosed!: () => void;
  const whenClosed = new Promise<void>(resolve => { markClosed = resolve; });
  const finish = () => { closeWriter(); markClosed(); };
  const run: ReviewRun = {
    progress, window, signal: stop.signal, closed: whenClosed,
    stop: () => stop.abort(), result: Promise.resolve({ kind: "none" }),
  };
  run.stop = () => {
    stop.abort();
    void run.result.finally(finish);
  };
  run.result = (async (): Promise<ReviewResult> => {
    let phase = "finding the remote";
    try {
      if (stop.signal.aborted) return { kind: "stopped" };
      const found = await (remote ?? readRemote(root, stop.signal));
      if (stop.signal.aborted) return { kind: "stopped" };
      if (!found.ok) return { kind: "unread" };
      const repo = found.repo;
      if (!repo || repo.host !== "github.com") return { kind: "none" };
      phase = "checking GitHub sign-in";
      const token = await hostToken(root, repo, env, stop.signal);
      if (stop.signal.aborted) return { kind: "stopped" };
      if (!token) return { kind: "login" };
      phase = "opening the record";
      writer = openRecord();
      const { automaticWorkEnabled, checkoutOn } = await import("../controls/index.js");
      const checkout = writer.checkout(root);
      if (checkout?.project_id !== project || !checkoutOn(checkout) || !automaticWorkEnabled(writer, project)) return { kind: "off" };
      run.client = new ForgeClient(repo, token);
      if (stop.signal.aborted) return { kind: "stopped" };
      phase = "reading GitHub reviews";
      const result = await readReviews(writer, project, repo, window, run.client, progress, stop, Date.now, { keep: true });
      if (result.kind === "shared") {
        progress.shared = true;
        progress.access ??= savedAccess(writer.db, project);
      }
      // The record has to stay open so stopping setup can drop the lock. A finished read still holds it.
      if (result.kind === "ready") holdWriter = true;
      return result;
    } catch (error) {
      if (stop.signal.aborted) return { kind: "stopped" };
      // Error messages and full stack paths can contain repository data or credentials.
      const detail = error instanceof SourceError ? error.problem : error instanceof TypeError ? "TypeError" : "unexpected error";
      try {
        const stack = error instanceof Error ? error.stack : undefined;
        const frame = typeof stack === "string" ? stack.split("\n").slice(1)
          .map(line => /(?:[/\\])(review-read\.[jt]s|forge\.[jt]s|cli\.js):(\d+:\d+)\)?$/u.exec(line))
          .find(match => match) : undefined;
        appendBackgroundLog(writer?.location.home ?? recordLocation({ create: false }).home,
          `Review read failed while ${phase} (${detail})${frame ? ` at ${frame[1]}:${frame[2]}` : ""}.`);
      } catch { /* the record or log may be unwritable */ }
      return reviewEnd("failed", progress);
    } finally { if (!holdWriter) finish(); }
  })();
  return run;
}

/** One plain line for every way the read can end short. Undefined when there is nothing to say. */
export function reviewReadNotice(result: ReviewResult): string | undefined {
  if (result.kind === "ready") return result.snapshot.listed ? undefined
    : "Deep analysis: no merged or closed pull requests in the last 18 months, so there is no review history yet.";
  const saved = "saved" in result && result.saved
    ? ` MEX saved ${result.saved.checked ?? 0} pull request checks and ${result.saved.done ?? 0} full review reads.` : "";
  if (result.kind === "login") return "Deep analysis needs a GitHub sign-in to read your reviews. Run `gh auth login`, then `mex` again." + saved;
  if (result.kind === "private") return "Deep analysis: your GitHub sign-in can't read this repository, so its reviews can't be read. Run `mex learn` once you can open it on GitHub." + saved;
  if (result.kind === "offline") return "Deep analysis: MEX couldn't reach GitHub. The next `mex` tries again." + saved;
  if (result.kind === "slow") return "Deep analysis: MEX ran out of time reading reviews. The next `mex` tries again." + saved;
  if (result.kind === "blocked") return "Deep analysis: GitHub couldn't finish the smallest review request." + saved + " Run `mex learn` to continue.";
  if (result.kind === "failed") return "Deep analysis: MEX couldn't read the reviews. Run `mex learn` to try again." + saved;
  if (result.kind === "later") {
    const at = new Date(result.retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return `Deep analysis: GitHub asked MEX to slow down. The next \`mex\` after ${at} continues the read.`;
  }
  if (result.kind === "changed") return "Deep analysis: the review source changed. Run `mex learn` to review a new quote.";
  if (result.kind === "shared") return "Deep analysis: another MEX window is reading this repo's reviews. The next `mex` uses that read.";
  if (result.kind === "stopped") return "Deep analysis stopped before the reviews were read. Run `mex learn` to try again.";
  if (result.kind === "unread") return "Deep analysis couldn't read the Git remote. Run `mex learn` to try again.";
  if (result.kind === "off") return "Deep analysis later: MEX is off here. Run `mex on` to turn it back on.";
  return "Deep analysis needs a GitHub remote. Run `mex learn` once this repo is on GitHub.";
}
