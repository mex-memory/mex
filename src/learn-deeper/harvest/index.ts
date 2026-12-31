import { randomUUID } from "node:crypto";
import { SourceError, Stopped } from "../forge.js";
import { HEAVY_READS, readPace } from "../pace.js";
import { command, GIT_METADATA_MS, PinnedTree } from "../git.js";
import { quoteCeiling } from "../plan.js";
import { Reviewers } from "../reviewers.js";
import { repository, type SourceWindow } from "../source.js";
import { addHarvestEvidence, censusFor, censusQuote, DEFAULT_HARVEST_BUDGET, emptyHarvestEvidence, estimateCensus, estimateHarvest, forecastCounts, harvestRawCeiling, projectHarvestSpend } from "./estimate.js";
import { cleanText, Gaps, mergeGapLines, rankCandidates, safeRaw } from "./evidence.js";
import { templateLines } from "./description.js";
import { Familiarity } from "./familiarity.js";
import { byPoint, pendingReviews } from "./cursor.js";
import { changeCandidates, changes, fillReviewGroup, observeAuthors, PREVIEW_WIDTH_CAP, PREVIEW_WIDTH_START, readyThreads, recentPull, revertDiscussion, reviewedFiles, ReviewRead, search, warmChanges, type ForgeItem } from "./forge.js";
import { newestRecentPulls, recentInput, recentReservation } from "../recent-decisions.js";
import { localCandidates, localInventory, readRevert, revertedPulls, revertReasonDiscussion } from "./local.js";
import { oid, RegionReader } from "./regions.js";
import type { Candidate, ForgeSource, HarvestBatch, HarvestCursor, HarvestDeps, HarvestLane, HarvestOptions, HarvestPlan,
  HarvestPoint, HarvestScan, HarvestSource, ReviewFillGroup, SearchPage } from "./types.js";

export type { Candidate, CandidateKind, HarvestBatch, HarvestCursor, HarvestDeps, HarvestOptions, HarvestPlan, Region } from "./types.js";
export { DEFAULT_HARVEST_BUDGET, estimateHarvest, forecastCounts } from "./estimate.js";
export { corroborateReviewFamiliarity } from "./familiarity.js";
export { evidenceDigest } from "./evidence.js";

/** The walk the offer keeps for the job. Review text stays out of the returned plan. */
export interface HarvestCapture {
  at: string;
  done: boolean;
  candidates: Candidate[];
  cursor: HarvestCursor;
  gaps: string[];
  descriptions: { decisions: number; plain: number };
  reviewFill?: ReviewFillGroup[];
}

/**
 * Walk the same bounded sources as the job. Unset `censusOnly` still skips code locations and familiarity,
 * which is what the GitHub offer and weekly planning want.
 */
export async function previewHarvest(plan: HarvestPlan, deps: HarvestDeps, cursor?: HarvestCursor, capture?: HarvestCapture): Promise<HarvestPlan> {
  const tree = await openTree(plan, deps), candidates: Candidate[] = [];
  const gaps = new Set(plan.gaps);
  const descriptions = { decisions: 0, plain: 0 };
  let final = cursor;
  // Only a capped walk needs a running quote. Both get the final census below.
  const quote = plan.budget === "unlimited" ? undefined : deps.quote ?? censusQuote(plan.agent);
  // A token can keep a few independent pages in flight. Anonymous stays one
  // call at a time: the client already spaces those, and this walk does not change that.
  const paced = deps.client && !deps.client.anonymous
    ? { ...deps, pace: readPace(false), requestCache: new Map<string, Promise<Record<string, unknown>>>(),
      changeRows: deps.changeRows ?? { rows: new Map(), flights: new Map(), width: PREVIEW_WIDTH_START } }
    : deps;
  for (;;) {
    if (deps.signal?.aborted) throw new Stopped();
    const batch = await harvestBatch(plan, cursor, { ...paced, tree, censusOnly: deps.censusOnly !== false, included: candidates, quote,
      reviewFill: capture?.reviewFill });
    candidates.push(...batch.candidates);
    descriptions.decisions += batch.descriptions.decisions;
    descriptions.plain += batch.descriptions.plain;
    for (const gap of batch.gaps) gaps.add(gap);
    final = batch.cursor;
    if (batch.done) break;
    cursor = batch.cursor;
  }
  if (capture && final) {
    capture.at = new Date().toISOString();
    capture.done = true;
    capture.candidates = candidates;
    capture.cursor = final;
    capture.gaps = [...gaps];
    capture.descriptions = descriptions;
  }
  const census = censusFor(candidates, tree);
  const { total, ceiling } = estimateCensus(census, plan.agent);
  const prompt = plan.recentDecisions && recentInput(final?.recentPulls ?? [], candidates, plan.until, true, true, true).prompt;
  const reserve = plan.recentDecisions && (prompt || final?.recentRefs?.length || final?.recentLocal?.length)
    ? recentReservation(plan.agent, prompt || undefined) : { estimate: 0, ceiling: 0 };
  return { ...plan, census, estimate: total + reserve.estimate, ceiling: ceiling + reserve.ceiling, gaps: mergeGapLines([...gaps]) };
}

const priming = new WeakMap<object, Promise<void>>();
const FORGE_PER_BATCH = 4;
// Preview queries only. The job's checkpoint stays one `take` of FORGE_PER_BATCH, so a resumed
// run still continues at the same pull request. A timeout splits the larger query and shrinks `width`.
const LOCAL_PER_BATCH = 2;
const SEARCHES_PER_BATCH = 6;
const FORGE_BUDGET_GAP = "Learning reached its forge request budget.";
const GITLAB_REVIEWS_GAP = "GitLab merge requests are not read in this version.";
const GITHUB_SOURCE_GAP = "Review history requires an authenticated GitHub source.";
const SECOND = 1000;
const localSources = ["revert", "cause", "adr", "doc"] as const;
const forgeSource = (source: HarvestSource): source is ForgeSource => source === "merged" || source === "closed" || source === "issue";
const documentSource = (source: string) => source === "doc" || source === "adr";

function bands(window: SourceWindow): SourceWindow[] {
  const from = Math.ceil(Date.parse(window.since) / SECOND), to = Math.floor(Date.parse(window.until) / SECOND);
  const size = Math.min(6, to - from + 1);
  if (size < 1) return [];
  return Array.from({ length: size }, (_, i) => ({
    since: new Date((from + Math.floor((to - from + 1) * i / size)) * SECOND).toISOString(),
    until: new Date((from + Math.floor((to - from + 1) * (i + 1) / size) - 1) * SECOND).toISOString(),
  })).reverse();
}

function intersects(window: SourceWindow, newer: string | undefined): SourceWindow | undefined {
  const since = newer && newer >= window.since ? new Date(Date.parse(newer) + 1).toISOString() : window.since;
  const from = Math.ceil(Date.parse(since) / SECOND) * SECOND;
  return from <= Date.parse(window.until) ? { since: new Date(from).toISOString(), until: window.until } : undefined;
}

function blobClientFor(plan: Pick<HarvestOptions, "source">, deps: HarvestDeps): NonNullable<HarvestDeps["client"]> | undefined {
  const client = deps.client;
  if (!client || client.anonymous) return undefined;
  if (client.repo.host !== plan.source.host || client.repo.slug.toLowerCase() !== plan.source.slug.toLowerCase()) throw new SourceError("unavailable");
  return client;
}

function clientFor(plan: Pick<HarvestOptions, "source">, deps: HarvestDeps) {
  return plan.source.host === "github.com" ? blobClientFor(plan, deps) : undefined;
}

function cacheKey(query: string, variables: Record<string, unknown>): string {
  return query + "\0" + JSON.stringify(variables);
}

function requestAvailable(plan: Pick<HarvestPlan, "requestBudget">, used: number) {
  return plan.requestBudget === "unlimited" || used < plan.requestBudget;
}

function countedClient(client: NonNullable<HarvestDeps["client"]>, run: NonNullable<HarvestCursor["run"]>,
  available: () => boolean, gaps: Gaps, deps: HarvestDeps) {
  return {
    repo: client.repo,
    anonymous: client.anonymous,
    changeRows: deps.changeRows,
    savedChange: deps.savedChange,
    async get(path: string, optional?: boolean, singleAttempt?: boolean) {
      if (deps.signal?.aborted) throw new Stopped();
      if (!available()) {
        gaps.messages.add(FORGE_BUDGET_GAP);
        return undefined;
      }
      run.requests++;
      return client.get(path, optional, singleAttempt);
    },
    async graphql(query: string, variables: Record<string, unknown>) {
      if (deps.signal?.aborted) throw new Stopped();
      // A prefetched page is already counted. Reading it again must not spend a second request.
      const key = deps.requestCache ? cacheKey(query, variables) : undefined;
      const cached = key ? deps.requestCache!.get(key) : undefined;
      if (cached) return cached;
      if (!available()) throw new SourceError("unavailable");
      // A retry stays inside graphql, so a repeated attempt does not spend a second request.
      run.requests++;
      const pending = deps.pace ? deps.pace.run(() => client.graphql(query, variables), deps.signal, true) : client.graphql(query, variables);
      if (key) deps.requestCache!.set(key, pending);
      return pending;
    },
  };
}

/** Merge checks run after harvest, under the same source and request limit. */
export async function practiceClient(plan: Pick<HarvestPlan, "id" | "source" | "requestBudget">,
  cursor: HarvestCursor | undefined, open: () => Promise<HarvestDeps["client"]>, signal?: AbortSignal) {
  if (signal?.aborted) throw new Stopped();
  const run = cursor?.run;
  if (plan.source.host !== "github.com" || !run || run.id !== plan.id) return;
  const available = () => requestAvailable(plan, run.requests);
  if (!available()) return;
  const client = clientFor(plan, { client: await open() });
  if (client) return countedClient(client, run, available, new Gaps(), { signal });
}

async function openTree(options: HarvestOptions, deps: HarvestDeps): Promise<PinnedTree> {
  if (deps.tree?.root === options.checkout && deps.tree.head === options.head) return deps.tree;
  const tree = await PinnedTree.open(options.checkout, options.head);
  if (!tree) throw new Error("Learning could not read the pinned repository tree.");
  return tree;
}

/** Resume code reads without changing the census or asking the forge for review pages. */
export async function fillReviewBatch(plan: HarvestPlan, group: ReviewFillGroup, cursor: HarvestCursor, deps: HarvestDeps) {
  if (!deps.savedChange) return;
  const tree = await openTree(plan, deps);
  const run = cursor.run ??= { id: plan.id, evidence: emptyHarvestEvidence, requests: 0 };
  const gaps = new Gaps(), available = () => requestAvailable(plan, run.requests);
  const raw = clientFor(plan, deps), client = raw && countedClient(raw, run, available, gaps, deps);
  const reader = new RegionReader(tree.root, client && reviewedFiles(client, available, gaps), deps.signal);
  const familiarity = await Familiarity.open(plan.source.slug, tree, cursor.familiarity ??= {}, deps.teams);
  const evidence = await fillReviewGroup(plan, group, deps.savedChange, familiarity, reader, deps, gaps);
  if (!evidence) return;
  return { evidence, gaps: gaps.list() };
}

// Validate persisted plans as well as new requests. A missing or malformed
// allowance on a resumed job must never grant unlimited work.
function checkBudget(mode: HarvestPlan["mode"], budget: HarvestPlan["budget"], requestBudget: HarvestPlan["requestBudget"]) {
  if (mode !== "backfill" && mode !== "weekly") throw new Error("Invalid learning harvest mode.");
  if (budget === "unlimited" ? mode !== "backfill" : !Number.isSafeInteger(budget) || budget < 0) {
    throw new Error("Invalid learning token budget.");
  }
  if (requestBudget !== "unlimited" && (!Number.isSafeInteger(requestBudget) || requestBudget < 0)) {
    throw new Error("Invalid learning request budget.");
  }
}

/** A selected git remote name. Always the tracking HEAD, including names with slashes. */
function remoteHeadRef(value: string | undefined): string | undefined {
  if (value === undefined) return "refs/remotes/origin/HEAD";
  if (!value || value.length > 255) return undefined;
  if (/[\u0000-\u001f\u007f ~^:?*\[\\]|\.\.|@\{|^-|\/\/|^\/|\/$/u.test(value)) return undefined;
  if (value.split("/").some(part => !part || part === "." || part === ".." || part.startsWith(".") || part.endsWith(".lock"))) {
    return undefined;
  }
  return `refs/remotes/${value}/HEAD`;
}

/** Inventory is measured at the pinned tree and forge. The token quote is a forecast. */
export async function planHarvest(options: HarvestOptions, deps: HarvestDeps = {}, cursor?: HarvestCursor): Promise<HarvestPlan> {
  if (!Number.isFinite(Date.parse(options.since)) || !Number.isFinite(Date.parse(options.until)) || Date.parse(options.since) > Date.parse(options.until)
    || repository(options.source.host, options.source.slug)?.slug !== options.source.slug
    || safeRaw(options.source.slug) !== options.source.slug
    || options.defaultHead !== undefined && !oid.test(options.defaultHead)
    || options.remoteName !== undefined && remoteHeadRef(options.remoteName) === undefined) {
    throw new Error("Invalid learning harvest window or repository.");
  }
  const mode = options.mode === undefined ? "backfill" : options.mode;
  const budget = options.budget === undefined
    ? (mode === "weekly" ? DEFAULT_HARVEST_BUDGET : "unlimited") : options.budget;
  const requestBudget = options.requestBudget === undefined ? "unlimited" : options.requestBudget;
  checkBudget(mode, budget, requestBudget);
  const { remoteName, ...selected } = options;
  const normalized = { ...selected, since: new Date(options.since).toISOString(), until: new Date(options.until).toISOString() };
  const prior = cursor?.[mode];
  const sameWindow = prior && matchesWindow(prior, normalized);
  const gaps = new Gaps(), client = clientFor(options, deps);
  // The host check stays outside the call. The gap scanner treats every quoted string in the call as a message.
  if (!client && options.source.host === "gitlab.com") gaps.messages.add(GITLAB_REVIEWS_GAP);
  else if (!client) gaps.messages.add(GITHUB_SOURCE_GAP);
  else if (requestBudget === 0) gaps.messages.add(FORGE_BUDGET_GAP);
  const tree = await openTree(options, deps);
  // A supplied defaultHead is the approved local-history revision. Looking
  // the selected remote HEAD up again would follow a later remote move under a pinned tree.
  const supplied = options.defaultHead;
  const tracking = remoteHeadRef(remoteName);
  const remote = supplied === undefined && tracking
    && (await command(options.checkout, "git", ["rev-parse", "--verify", `${tracking}^{commit}`], undefined, 64 << 10, GIT_METADATA_MS))?.trim();
  const defaultHead = supplied ?? (remote && oid.test(remote) ? remote : options.head);
  const sources: ForgeSource[] = [...(deps.reviewItems ? [] : ["merged", "closed"] as const), ...(options.issues ? ["issue"] as const : [])];
  const requests = client && requestBudget !== 0 ? sources.flatMap(source => bands(normalized).flatMap(window => {
    const boundary = sameWindow ? prior.boundary[source] : cursor?.sources[source]?.[mode === "weekly" ? "newest" : "oldest"];
    const clipped = intersects(window, mode === "weekly" ? boundary?.at : undefined);
    if (clipped && mode === "backfill" && boundary && boundary.at < clipped.until) clipped.until = boundary.at;
    if (clipped && clipped.since > clipped.until) return [];
    return clipped ? [{ source, page: { window: clipped } }] : [];
  })) : [];
  // Use two independent reads. A large repo must not turn the inventory
  // into an unbounded sequence of provider or git calls.
  const [counts, local] = await Promise.all([
    client ? search(client, requests, true) : [],
    localInventory(normalized, defaultHead, tree, gaps, deps.signal),
  ]);
  const inventory: HarvestPlan["inventory"] = {
    ...local, bands: requests.map(({ source, page }, i) => ({ ...page.window, source, count: counts[i]!.count })),
    ...(deps.reviewItems ? { pulls: deps.reviewItems } : {}),
  };
  const count = (source: ForgeSource) => {
    const found = inventory.bands.filter(band => band.source === source).reduce((sum, band) => sum + band.count, 0)
      + (inventory.pulls?.filter(pull => pull.source === source).length ?? 0);
    if (sameWindow) return Math.max(0, found - (prior.completed[source] ?? 0));
    const carriesWork = prior && containsWindow(normalized, prior.window)
      && (prior.lanes.some(lane => lane.source === source && (lane.ready.length || lane.remaining.length))
        || prior.partial.some(item => item.source === source));
    return found + (carriesWork && prior ? Math.max(0, (prior.totals[source] ?? 0) - (prior.completed[source] ?? 0)) : 0);
  };
  const localCount = (source: keyof typeof local.local) => {
    if (sameWindow) return prior.lanes.filter(lane => lane.source === source).reduce((sum, lane) => sum + lane.ready.length, 0)
      + prior.partial.filter(item => item.source === source).length;
    return local.local[source].filter(point =>
      mode !== "weekly" || !cursor?.sources[source] || point.at > cursor.sources[source]!.newest.at).length;
  };
  const projected = estimateHarvest(forecastCounts({ merged: count("merged"), closed: count("closed"), issue: options.issues ? count("issue") : 0,
    revert: localCount("revert"), cause: localCount("cause"), adr: localCount("adr"), doc: localCount("doc") }), options.agent);
  const recentSources = count("merged") || count("closed") || localCount("revert") || localCount("adr")
    || cursor?.recentRefs?.length || cursor?.recentLocal?.length;
  const reserve = options.recentDecisions && recentSources ? recentReservation(options.agent) : { estimate: 0, ceiling: 0 };
  const estimate = (budget === "unlimited" ? projected.total : Math.min(projected.total, budget)) + reserve.estimate;
  const ceiling = (budget === "unlimited" ? projected.ceiling : Math.min(projected.ceiling, quoteCeiling(budget))) + reserve.ceiling;
  return { ...normalized, id: randomUUID(), mode, budget, requestBudget, defaultHead, inventory, gaps: gaps.list(), estimate, ceiling };
}

function scanFor(plan: HarvestPlan, cursor: HarvestCursor): HarvestScan {
  const old = cursor[plan.mode];
  const sameWindow = old && matchesWindow(old, plan);
  if (old && !sameWindow && containsWindow(plan, old.window) && scanHasWork(old, plan)) return old;
  if (sameWindow && (!plan.issues || old.lanes.some(lane => lane.source === "issue"))) return old;
  const boundary = Object.fromEntries(Object.entries(cursor.sources).map(([source, range]) => [
    source, range[plan.mode === "weekly" ? "newest" : "oldest"],
  ]));
  const forge: HarvestLane[] = [];
  const totals: HarvestScan["totals"] = {};
  const partial: HarvestScan["partial"] = [];
  if (plan.inventory.pulls && !sameWindow) {
    // Select the same reviews as the GitHub read. Carry only partial groups
    // still in this inventory, with their previously emitted evidence IDs.
    const pending = plan.mode === "backfill" ? pendingReviews(cursor, plan) : undefined;
    for (const source of ["merged", "closed"] as const) {
      const edge = cursor.sources[source];
      const ready: HarvestPoint[] = [];
      let count = 0;
      for (const item of plan.inventory.pulls) {
        if (item.source !== source) continue;
        const wanted = pending ? pending(source, item.point) : !edge || item.point.at > edge.newest.at;
        if (!wanted) continue;
        count++;
        const started = pending && old?.partial.find(prev => prev.source === source && byPoint(prev.point, item.point) === 0);
        if (started) partial.push(started);
        else ready.push(item.point);
      }
      totals[source] = count;
      // Keep a few lanes to preserve the regular batch size.
      for (let lane = 0; lane < Math.min(ready.length, FORGE_PER_BATCH); lane++) {
        forge.push({ source, remaining: [], ready: ready.filter((_, index) => index % FORGE_PER_BATCH === lane) });
      }
    }
  }
  for (const { source, count, ...window } of plan.inventory.bands) {
    if (sameWindow && source !== "issue") continue;
    const boundary = cursor.sources[source];
    const clipped = intersects(window, plan.mode === "weekly" ? boundary?.newest.at : undefined);
    if (!clipped || !count) continue;
    // On a new backfill window keep the boundary second so ties can be ordered by ID.
    if (plan.mode === "backfill" && boundary && boundary.oldest.at < clipped.until) clipped.until = boundary.oldest.at;
    if (clipped.since <= clipped.until) {
      forge.push({ source, remaining: [{ window: clipped }], ready: [] });
      totals[source] = (totals[source] ?? 0) + count;
    }
  }
  if (sameWindow) {
    old.lanes.push(...forge);
    Object.assign(old.totals, totals);
    return old;
  }
  const local: HarvestLane[] = localSources.map(source => {
    const boundary = cursor.sources[source];
    const ready = plan.inventory.local[source].filter(point => !boundary ||
      (plan.mode === "weekly" ? point.at > boundary.newest.at : byPoint(point, boundary.oldest) < 0)).sort((a, b) => byPoint(b, a));
    return { source, ready, remaining: [] };
  });
  // Round-robin time bands while making room for local evidence in each batch.
  const lanes = [...forge.filter(lane => lane.source === "merged"), ...local, ...forge.filter(lane => lane.source !== "merged")];
  return { window: { since: plan.since, until: plan.until }, head: plan.head, lanes, next: 0, partial, boundary, completed: {}, totals };
}

function matchesWindow(scan: HarvestScan, window: SourceWindow): boolean {
  return scan.window.since === window.since && scan.window.until === window.until;
}

function containsWindow(outer: SourceWindow, inner: SourceWindow): boolean {
  return outer.since <= inner.since && outer.until >= inner.until;
}

function laneNeedsSearch(scan: HarvestScan, plan: HarvestPlan): boolean {
  return active(scan, plan).some(lane => forgeSource(lane.source) && !lane.ready.length && lane.remaining.length > 0);
}

function active(scan: HarvestScan, plan: HarvestPlan): HarvestLane[] {
  const lanes = scan.lanes.filter(lane => lane.ready.length || lane.remaining.length);
  const primary = lanes.filter(lane => lane.source !== "issue");
  return primary.length || scan.partial.some(item => item.source !== "issue") ? primary
    : plan.issues ? lanes : [];
}

function scanHasWork(scan: HarvestScan, plan: HarvestPlan): boolean {
  return active(scan, plan).length > 0 || scan.partial.some(item => item.source !== "issue" || plan.issues);
}

function divide(page: SearchPage): SearchPage[] | undefined {
  if (page.after) return undefined;
  const lo = Date.parse(page.window.since), hi = Date.parse(page.window.until);
  if (hi <= lo) return undefined;
  const middle = lo + Math.floor((hi - lo) / (SECOND * 2)) * SECOND;
  return [
    { window: { since: new Date(middle + SECOND).toISOString(), until: page.window.until } },
    { window: { since: page.window.since, until: new Date(middle).toISOString() } },
  ];
}

/** One search. A timeout or resource limit tries each half, down to a single lane. */
async function searchPages(client: NonNullable<ReturnType<typeof clientFor>>, requests: Array<{ source: ForgeSource; page: SearchPage }>): Promise<Awaited<ReturnType<typeof search>>> {
  try {
    return await search(client, requests);
  } catch (error) {
    if (!(error instanceof SourceError) || error.problem !== "limit" || requests.length < 2) {
      if (error instanceof SourceError && error.dropped && requests.length < 2) throw new SourceError("offline");
      throw error;
    }
    const mid = Math.ceil(requests.length / 2);
    return [...await searchPages(client, requests.slice(0, mid)), ...await searchPages(client, requests.slice(mid))];
  }
}

/**
 * Pull requests already seen on a search page, keyed by the plan, with the ones skipped before the full read:
 * nobody said anything, or a bot opened it and nobody reviewed its lines.
 * The scan object is cloned between batches, so a WeakMap on the scan would reset the counter.
 * Only the live fill passes `notify`; the lookahead copy must not record pages or the bar jumps.
 */
const seenPulls = new Map<string, { seen: Set<string>; skipped: Set<string>; bots: Set<string> }>();

function rememberPulls(planId: string, source: ForgeSource, points: readonly { id: string; silent: boolean; bot: boolean }[]): boolean {
  if (source !== "merged" && source !== "closed") return false;
  const memo = seenPulls.get(planId);
  if (!memo) return false;
  const before = memo.seen.size;
  for (const point of points) {
    const key = `${source}:${point.id}`;
    memo.seen.add(key);
    if (point.silent) memo.skipped.add(key);
    if (point.bot) memo.bots.add(key);
  }
  return memo.seen.size !== before;
}

async function fill(plan: HarvestPlan, cursor: HarvestCursor, scan: HarvestScan, client: ReturnType<typeof clientFor>, gaps: Gaps, notify?: () => void): Promise<void> {
  const pending = active(scan, plan).filter((lane): lane is HarvestLane & { source: ForgeSource } =>
    forgeSource(lane.source) && !lane.ready.length && lane.remaining.length > 0).slice(0, SEARCHES_PER_BATCH);
  if (!client) {
    if (pending.length) throw new SourceError("login");
    return;
  }
  // Claim these pages before the request. A second fill can then start the next lanes
  // while this one is still in flight, and a failure puts the pages back.
  const pages = pending.map(lane => lane.remaining.shift()!);
  let replies: Awaited<ReturnType<typeof search>>;
  try {
    replies = await searchPages(client, pending.map((lane, i) => ({ source: lane.source, page: pages[i]! })));
  } catch (error) {
    for (let i = pages.length - 1; i >= 0; i--) pending[i]!.remaining.unshift(pages[i]!);
    throw error;
  }
  for (const [i, lane] of pending.entries()) {
    const page = pages[i]!;
    const { points, next, count } = replies[i]!;
    // Count the page before a split discards it. Completed bands stay at 0 until a window is kept.
    if (notify && rememberPulls(plan.id, lane.source, points)) notify();
    // GitHub Search does not sort by close or merge time. Split crowded
    // windows before consuming the first page, preserving newest-first order.
    const halves = next && divide(page);
    if (halves) { lane.remaining.unshift(...halves); continue; }
    if (next) {
      lane.remaining.unshift({ ...page, after: next });
      if (count > 1000) gaps.messages.add("GitHub search can expose at most 1,000 changes at the same timestamp.");
    }
    const initial = scan.boundary[lane.source];
    const other = plan.mode === "weekly" ? cursor.backfill : cursor.weekly;
    const excluded = new Set(other?.partial.filter(item => item.source === lane.source).map(item => item.point.id));
    const found = [...new Map(points.map(point => [point.id, point])).values()]
      .filter(point => !excluded.has(point.id) && (!initial ||
        (plan.mode === "weekly" ? point.at > initial.at : byPoint(point, initial) < 0)))
      .sort((a, b) => byPoint(b, a));
    for (const { silent, bot, title, ...point } of found) {
      if (plan.recentDecisions && silent && !bot && title && lane.source !== "issue") {
        const clean = cleanText(title, gaps, new Reviewers(), 180);
        if (clean) cursor.recentPulls = newestRecentPulls([...(cursor.recentPulls ?? []),
          { source: lane.source, point, title: clean, paths: [], texts: [] }], plan.until);
      }
      if (!silent) { lane.ready.push(point); continue; }
      // Nothing to read in it, so it costs no request.
      finished(cursor, lane.source, point);
      scan.completed[lane.source] = (scan.completed[lane.source] ?? 0) + 1;
      scan.skipped = { ...scan.skipped, [lane.source]: (scan.skipped?.[lane.source] ?? 0) + 1 };
      if (bot) scan.bots = { ...scan.bots, [lane.source]: (scan.bots?.[lane.source] ?? 0) + 1 };
    }
  }
}

function take(scan: HarvestScan, plan: HarvestPlan): HarvestScan["partial"] {
  const partial = scan.partial.filter(item => item.source !== "issue" || plan.issues);
  if (partial.length) return partial;
  const allowed = new Set(active(scan, plan));
  let forge = 0, local = 0;
  const work: HarvestScan["partial"] = [];
  for (let steps = 0; steps < scan.lanes.length && (forge < FORGE_PER_BATCH || local < LOCAL_PER_BATCH); steps++) {
    const index = (scan.next + steps) % scan.lanes.length;
    const lane = scan.lanes[index]!;
    if (!allowed.has(lane) || !lane.ready.length) continue;
    if (forgeSource(lane.source)) {
      if (forge >= FORGE_PER_BATCH) continue;
      forge++;
    } else {
      if (local >= LOCAL_PER_BATCH) continue;
      local++;
    }
    work.push({ source: lane.source, point: lane.ready.shift()!, emitted: [] });
  }
  if (scan.lanes.length) scan.next = (scan.next + 1) % scan.lanes.length;
  scan.partial.push(...work);
  return work;
}

function finished(cursor: HarvestCursor, source: HarvestSource, point: HarvestPoint): void {
  const prior = cursor.sources[source];
  cursor.sources[source] = {
    oldest: !prior || byPoint(point, prior.oldest) < 0 ? point : prior.oldest,
    newest: !prior || byPoint(point, prior.newest) > 0 ? point : prior.newest,
  };
}

const itemKey = (item: HarvestScan["partial"][number]) => item.source + ":" + item.point.id;

export const REVERTED_GAP = "Review threads on changes the team later reverted were left out.";

/** How many of `ranked` fit, in order. A later one is not kept once an earlier one does not. */
function prefixThatFits(count: number, fits: (n: number) => boolean): number {
  if (count === 0 || fits(count)) return count;
  if (!fits(1)) return 0;
  let low = 1;
  let high = count;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  while (low < count && fits(low + 1)) low++;
  while (low > 0 && !fits(low)) low--;
  return low;
}

function englishList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * `plan.budget` is the projected learning allowance, not the GitHub request cap.
 * Crossing it leaves sources unread. Name those. A walk that finished every source says nothing:
 * the allowance check can trip on the next empty step after the last real source.
 */
function pullCoverage(scan: HarvestScan, plan: HarvestPlan): { analysed: number; read?: number } {
  const finished = (scan.completed.merged ?? 0) + (scan.completed.closed ?? 0)
    - (scan.skipped?.merged ?? 0) - (scan.skipped?.closed ?? 0);
  const started = scan.partial.filter(item =>
    (item.source === "merged" || item.source === "closed") && item.emitted.length > 0).length;
  const analysed = Math.max(0, finished) + started;
  const listed = (scan.totals.merged ?? 0) + (scan.totals.closed ?? 0);
  // The offer's read already kept only pull requests with something from people.
  if (plan.inventory.pulls?.length) return { analysed, read: listed || plan.inventory.pulls.length };
  const stillListing = active(scan, plan).some(lane =>
    (lane.source === "merged" || lane.source === "closed") && lane.remaining.length > 0);
  if (!stillListing && listed > 0) {
    const skipped = (scan.skipped?.merged ?? 0) + (scan.skipped?.closed ?? 0);
    return { analysed, read: Math.max(analysed, listed - skipped) };
  }
  return { analysed };
}

function noteUnreadLimit(gaps: Gaps, scan: HarvestScan, plan: HarvestPlan): void {
  const pending = new Set<string>();
  for (const lane of active(scan, plan)) pending.add(lane.source);
  for (const item of scan.partial) {
    if (item.source === "issue" && !plan.issues) continue;
    pending.add(item.source);
  }
  const pullsLeft = pending.has("merged") || pending.has("closed");
  const { analysed, read } = pullCoverage(scan, plan);
  // The gap scanner reads these templates literally, so the counts are interpolated outside the call.
  const analysedText = analysed.toLocaleString("en-US");
  const readText = (read ?? 0).toLocaleString("en-US");
  if (read !== undefined && analysed < read) {
    gaps.messages.add(`Analyses ${analysedText} of the ${readText} pull requests with comments from people (the newest); the rest would pass the run's limit.`);
  } else if (pullsLeft && analysed > 0) {
    gaps.messages.add(`Analyses the newest ${analysedText} pull requests with comments from people; the rest would pass the run's limit.`);
  } else if (pullsLeft) {
    gaps.messages.add("Some pull requests with comments from people were left out; they would pass the run's limit.");
  }
  const names = [
    pending.has("doc") || pending.has("adr") ? "contributor docs" : "",
    pending.has("revert") || pending.has("cause") ? "past fixes" : "",
    pending.has("issue") ? "closed issues" : "",
  ].filter(name => name.length > 0);
  if (!names.length) return;
  const leftOut = englishList(names);
  gaps.messages.add(`Learning left out ${leftOut} to stay within its limit.`);
}

export async function harvestBatch(plan: HarvestPlan, cursor: HarvestCursor | undefined, deps: HarvestDeps = {}): Promise<HarvestBatch> {
  checkBudget(plan.mode, plan.budget, plan.requestBudget);
  const next: HarvestCursor = structuredClone(cursor ?? { sources: {} });
  if (plan.recentDecisions && deps.recentHeaders?.length) {
    const reviewers = new Reviewers(), gaps = new Gaps();
    const headers = deps.recentHeaders.flatMap(pull => {
      const title = cleanText(pull.title, gaps, reviewers, 180);
      return title ? [{ ...pull, title }] : [];
    });
    next.recentPulls = newestRecentPulls([...(next.recentPulls ?? []), ...headers], plan.until);
  }
  // All search totals come from a single inventory request.
  const run: NonNullable<HarvestCursor["run"]> = next.run?.id === plan.id ? next.run : {
    id: plan.id, evidence: emptyHarvestEvidence, requests: Number(plan.inventory.bands.length > 0),
  };
  next.run = run;
  const scan = next[plan.mode] = scanFor(plan, next);
  if (!seenPulls.has(plan.id)) seenPulls.set(plan.id, { seen: new Set(), skipped: new Set(), bots: new Set() });
  const descriptions = { decisions: 0, plain: 0 };
  const gaps = new Gaps();
  // Plan gaps are recorded once, on the first batch of a run. A resumed cursor already has evidence.
  const rawBefore = projectHarvestSpend(run.evidence, plan.agent);
  if (rawBefore === 0) for (const gap of plan.gaps) gaps.messages.add(gap);
  const candidates: Candidate[] = [];
  // An unlimited walk needs only the running evidence counts, not a second
  // copy of the whole candidate set for repeated pricing and prefix probes.
  const limit = plan.budget === "unlimited" ? undefined : {
    tokens: plan.budget, raw: harvestRawCeiling(plan.budget), quote: deps.quote ?? censusQuote(plan.agent),
  };
  limit?.quote.ensure(deps.included ?? []);
  const already = limit?.quote.total("harvest") ?? rawBefore;
  let budgetStopped = false;
  let hitLearningLimit = false;
  let reading: "reviews" | "past fixes" | "docs" | undefined;
  // The total counts what will be read: pull requests found, less the ones skipped so far. Search can't
  // count bots or silent changes ahead, so the total shrinks while pages are listed and is exact once they all are.
  const report = (nextReading?: typeof reading) => {
    if (nextReading) reading = nextReading;
    const memo = seenPulls.get(plan.id);
    const pulls = (counts?: Partial<Record<ForgeSource, number>>) => (counts?.merged ?? 0) + (counts?.closed ?? 0);
    const found = pulls(scan.totals);
    const skipped = Math.max(memo?.skipped.size ?? 0, pulls(scan.skipped));
    const total = Math.max(0, found - skipped);
    const noted = (memo?.seen.size ?? 0) - (memo?.skipped.size ?? 0);
    const done = Math.min(total, Math.max(noted, pulls(scan.completed) - pulls(scan.skipped)));
    const bots = Math.max(memo?.bots.size ?? 0, pulls(scan.bots));
    if (found > 0) deps.onProgress?.({ done, total, bots, ...(reading ? { reading } : {}) });
  };
  const result = (): HarvestBatch => {
    report();
    if (hitLearningLimit) noteUnreadLimit(gaps, scan, plan);
    const done = budgetStopped || !scanHasWork(scan, plan) && matchesWindow(scan, plan);
    if (done) seenPulls.delete(plan.id);
    const spentEstimate = (limit?.quote.total("harvest") ?? projectHarvestSpend(run.evidence, plan.agent)) - already;
    const ordered = candidates.sort(rankCandidates);
    // The next batch prices this rank order. Several groups in one batch can differ from keep order.
    limit?.quote.align(ordered);
    return { candidates: ordered, cursor: next, spentEstimate, gaps: gaps.list(), descriptions, done };
  };
  // A finished quote can still name a group it already fetched and put back. Another query would read those pages again.
  if (deps.quoteDone) {
    budgetStopped = scanHasWork(scan, plan);
    return result();
  }
  if (limit && scanHasWork(scan, plan) && (already >= limit.tokens ||
      projectHarvestSpend(addHarvestEvidence(run.evidence, { text: "" }), plan.agent) > limit.raw)) {
    hitLearningLimit = true;
    budgetStopped = true;
    return result();
  }
  const available = () => requestAvailable(plan, run.requests);
  const rawClient = blobClientFor(plan, deps);
  const blobClient = rawClient && countedClient(rawClient, run, available, gaps, deps);
  const client = plan.source.host === "github.com" ? blobClient : undefined;
  const forgeWaiting = active(scan, plan).some(lane => forgeSource(lane.source))
    || scan.partial.some(item => forgeSource(item.source) && (item.source !== "issue" || plan.issues));
  // The job stops before taking another group. A preview may already have fetched the next
  // pages, so it tries the cache before treating the budget as spent.
  if (client && !available() && forgeWaiting && !deps.pace) {
    gaps.messages.add(FORGE_BUDGET_GAP);
    budgetStopped = true;
    return result();
  }
  const open = (item: { source: string }) => item.source !== "issue" || !!plan.issues;
  // The job's checkpoint stays one `take` of FORGE_PER_BATCH. A preview may read several of
  // those groups in one query once they are already known, then apply them in the same order.
  function restore(groups: Array<HarvestScan["partial"]>): void {
    for (const group of [...groups].reverse()) {
      for (const item of [...group].reverse()) scan.lanes.find(lane => lane.source === item.source)?.ready.unshift(item.point);
    }
  }
  async function primeAhead(): Promise<void> {
    if (!client) return;
    // Walk a copy the same way the real batches will: search, then one group.
    // Rows for several groups share one query, so the next search overlaps that read.
    // The copy never touches the real scan.
    const copy = structuredClone(scan);
    const cursorCopy = structuredClone(next);
    const throwaway = new Gaps();
    const buffered: ForgeItem[] = [];
    let waves = 0;
    const flush = () => {
      if (!buffered.length || waves >= HEAVY_READS) return;
      const chunk = buffered.splice(0, buffered.length);
      waves++;
      // Not awaited: the pace keeps at most two GraphQL reads in flight, so a search can still overlap one.
      void warmChanges(client, chunk).catch(() => undefined);
    };
    // One pass ahead. The width can shrink while this walk runs, so each flush reads it again.
    for (let n = 0; n < PREVIEW_WIDTH_CAP * HEAVY_READS && waves < HEAVY_READS; n++) {
      if (deps.signal?.aborted || !available()) return;
      if (!copy.partial.some(open) && laneNeedsSearch(copy, plan)) {
        flush();
        try { await fill(plan, cursorCopy, copy, client, throwaway); }
        catch (error) {
          if (error instanceof Stopped || error instanceof SourceError) return;
          throw error;
        }
      }
      const group = take(copy, plan);
      if (!group.length) break;
      copy.partial = [];
      buffered.push(...group.filter((item): item is typeof item & ForgeItem => forgeSource(item.source)));
      if (buffered.length >= (deps.changeRows?.width ?? PREVIEW_WIDTH_START)) flush();
    }
    flush();
  }
  async function consume(work: HarvestScan["partial"]): Promise<void> {
    if (!work.length) return;
    const forge = work.filter((item): item is typeof item & ForgeItem => forgeSource(item.source));
    if (forge.length && !client) throw new SourceError("login");
    // A paced wave already fetched these pages. Stopping here would drop candidates the
    // serial walk would have kept, because the counter includes the rest of the wave.
    if (forge.length && !available() && !deps.pace) {
      gaps.messages.add(FORGE_BUDGET_GAP);
      budgetStopped = true;
      return;
    }
  const tree = await openTree(plan, deps);
  const docTree = scan.head !== tree.head && work.some(item => documentSource(item.source))
    ? await openTree({ ...plan, head: scan.head }, deps) : tree;
  const read = client ? new ReviewRead(client, gaps, run.access ??= {}) : undefined;
  const reviewers = read?.reviewers ?? new Reviewers();
  const reader = new RegionReader(tree.root, blobClient && reviewedFiles(blobClient, available, gaps), deps.signal);
  // Local history and reviewed files can be read at different times while retaining their own bounds.
  const reviewReader = new RegionReader(tree.root, client && reviewedFiles(client, available, gaps), deps.signal);
  const changesByPull = client ? await changes(client, forge, gaps, available) : [];
  const familiarity = !deps.censusOnly && changesByPull.some(change => change.item.source === "merged" && change.threads.length)
    ? await Familiarity.open(plan.source.slug, tree, next.familiarity ??= {}, deps.teams) : undefined;
  const reverts = new Map<string, Awaited<ReturnType<typeof readRevert>>>();
  for (const item of work) if (item.source === "revert") reverts.set(item.point.id, await readRevert(plan, item.point, deps.signal));
  const relatedPulls = [...new Set([...reverts.values()].flatMap(revert => revert && !revert.reason ? revert.reasonPulls : []))];
  if (client && relatedPulls.length && !available()) gaps.messages.add(FORGE_BUDGET_GAP);
  const related = client && available() ? await revertDiscussion(client, relatedPulls, gaps) : new Map();
  const threads = new Map<string, Awaited<ReturnType<typeof readyThreads>>>();
  if (read) {
    observeAuthors(read, changesByPull, related);
    for (const change of changesByPull) if (change.item.source === "merged") {
      threads.set(itemKey({ ...change.item, emitted: [] }), await readyThreads(change, read, familiarity, plan.until));
    }
  }
  const template = changesByPull.length ? await templateLines(tree) : new Set<string>();
  const byItem = new Map(changesByPull.map(change => [change.item, change]));
  const foundByItem = new Map<typeof work[number], Candidate[]>();
  for (const item of work) {
    const change = byItem.get(item as ForgeItem);
    const revert = reverts.get(item.point.id);
    const discussion = revert && !revert.reason && read
      ? await revertReasonDiscussion(revert, related, read, plan.until) : undefined;
    const found = change && read ? await changeCandidates(plan, change, threads.get(itemKey(item)) ?? [], read, familiarity, reviewReader, deps, gaps,
        template, item.emitted.length ? undefined : descriptions)
      : await localCandidates(plan, item.source, item.point, docTree, reader, gaps, reviewers, revert, discussion);
    foundByItem.set(item, found);
  }
  // Plain discussion comments have no direct permission field. Reuse grants
  // established by changeCandidates in this batch, without another forge call.
  if (plan.recentDecisions && read) {
    const recent = changesByPull.flatMap(change => recentPull(change, plan, template, reviewers, gaps, read) ?? []);
    if (recent.length) next.recentPulls = newestRecentPulls([...recent, ...(next.recentPulls ?? [])], plan.until);
  }
  const ranked = [...foundByItem].flatMap(([item, found]) =>
    found.filter(candidate => !item.emitted.includes(candidate.id)).map(candidate => ({ item, candidate })))
    .sort((a, b) => rankCandidates(a.candidate, b.candidate));
  const skipped = new Set<Candidate>();
  const reverted = revertedPulls(plan.inventory);
  const affordable: typeof ranked = [];
  for (const entry of ranked) {
    if (entry.item.emitted.includes(entry.candidate.id)) continue;
    // The team undid this change and never re-landed it: its review is not what the code holds.
    if (entry.candidate.prState === "merged" && entry.candidate.pull !== undefined && reverted.has(entry.candidate.pull)) {
      gaps.messages.add(REVERTED_GAP);
      skipped.add(entry.candidate);
      continue;
    }
    affordable.push(entry);
  }
  let keep = affordable.length;
  if (limit) {
    const cache = new Map<number, boolean>();
    keep = prefixThatFits(affordable.length, n => {
      const cached = cache.get(n);
      if (cached !== undefined) return cached;
      let evidence = run.evidence;
      for (let i = 0; i < n; i++) evidence = addHarvestEvidence(evidence, affordable[i]!.candidate);
      const priced = projectHarvestSpend(evidence, plan.agent) <= limit.raw
        && limit.quote.total("harvest", affordable.slice(0, n).map(entry => entry.candidate)) <= limit.tokens;
      cache.set(n, priced);
      return priced;
    });
  }
  if (keep < affordable.length) {
    hitLearningLimit = true;
    budgetStopped = true;
  }
  let evidence = run.evidence;
  const keptNow: Candidate[] = [];
  for (const entry of affordable.slice(0, keep)) {
    evidence = addHarvestEvidence(evidence, entry.candidate);
    candidates.push(entry.candidate);
    entry.item.emitted.push(entry.candidate.id);
    keptNow.push(entry.candidate);
  }
  run.evidence = evidence;
  limit?.quote.add(keptNow);
  if (deps.reviewFill) {
    const kept = new Set(keptNow.filter(candidate => candidate.kind === "review-thread").map(candidate => candidate.id));
    const group: ReviewFillGroup = [];
    for (const [item, found] of foundByItem) {
      const ready = threads.get(itemKey(item));
      if (!ready?.length) continue;
      const located = new Set(found.filter(candidate => candidate.kind === "review-thread").map(candidate => candidate.id));
      group.push({ point: item.point, threads: ready.map(thread => {
        const id = "gh:thread:" + thread.id;
        return { id: thread.id, comments: thread.comments.map(comment => comment.id),
          locate: kept.has(id) ? "kept" : located.has(id) ? "read" : undefined };
      }) });
    }
    if (group.length) deps.reviewFill.push(group);
  }
  for (const [item, found] of foundByItem) {
    if (found.some(candidate => !item.emitted.includes(candidate.id) && !skipped.has(candidate))) continue;
    finished(next, item.source, item.point);
    scan.completed[item.source] = (scan.completed[item.source] ?? 0) + 1;
    scan.partial = scan.partial.filter(pending => pending !== item);
  }
  }

  if (deps.pace && client && !scan.partial.some(open)) {
    // Same search-then-one-group order as a serial preview. Several groups that are already
    // ready share one change query; each group is still applied on its own, in that order.
    if (available() && deps.requestCache) {
      // One walk ahead for this preview. A new one starts when it finishes.
      const running = priming.get(deps.requestCache);
      if (!running) {
        const run = primeAhead().catch(() => undefined).finally(() => { if (deps.requestCache) priming.delete(deps.requestCache); });
        priming.set(deps.requestCache, run);
      }
    }
    const groups: Array<HarvestScan["partial"]> = [];
    let pulled = 0;
    while (pulled < (deps.changeRows?.width ?? FORGE_PER_BATCH)) {
      if (!scan.partial.some(open) && laneNeedsSearch(scan, plan)) {
        if (groups.length) break;
        await fill(plan, next, scan, client, gaps, () => report("reviews"));
      }
      if (deps.signal?.aborted) throw new Stopped();
      const group = take(scan, plan);
      if (!group.length) break;
      groups.push(group);
      scan.partial = [];
      pulled += group.filter(item => forgeSource(item.source)).length;
    }
    if (!groups.length) {
      if (!available() && forgeWaiting) { gaps.messages.add(FORGE_BUDGET_GAP); budgetStopped = true; }
      return result();
    }
    const forgeItems = groups.flatMap(group => group.filter((item): item is typeof item & ForgeItem => forgeSource(item.source)));
    let started = -1;
    try {
      await warmChanges(client, forgeItems);
      for (let i = 0; i < groups.length; i++) {
        if (budgetStopped) { restore(groups.slice(i)); break; }
        started = i;
        scan.partial = groups[i]!;
        const kind = groups[i]!.some(item => item.source === "revert" || item.source === "cause") ? "past fixes" as const
          : groups[i]!.some(item => documentSource(item.source)) ? "docs" as const
          : groups[i]!.some(item => item.source === "merged" || item.source === "closed") ? "reviews" as const : undefined;
        if (kind) report(kind);
        await consume(groups[i]!);
      }
    } catch (error) {
      if (!(error instanceof SourceError) || error.problem !== "unavailable") throw error;
      restore(started < 0 ? groups : groups.slice(started + 1));
      gaps.messages.add(FORGE_BUDGET_GAP);
      budgetStopped = true;
    }
    return result();
  }
  if (!scan.partial.some(open)) await fill(plan, next, scan, client, gaps, () => report("reviews"));
  const work = take(scan, plan);
  const kind = work.some(item => item.source === "revert" || item.source === "cause") ? "past fixes" as const
    : work.some(item => documentSource(item.source)) ? "docs" as const
    : work.some(item => item.source === "merged" || item.source === "closed") ? "reviews" as const : undefined;
  if (kind) report(kind);
  await consume(work);
  return result();
}

/** Weekly harvests only new changes. Reread the older PRs that still fit the
 * recent sample by number, without repeating the search. */
export async function finishRecentPulls(plan: HarvestPlan, cursor: HarvestCursor, deps: HarvestDeps): Promise<string[]> {
  const current = cursor.recentPulls ?? [];
  const selected = newestRecentPulls([...current, ...(cursor.recentRefs ?? [])], plan.until);
  const seen = new Set(current.map(item => item.point.id));
  const missing = selected.filter(item => !seen.has(item.point.id));
  const gaps = new Gaps();
  const raw = clientFor(plan, deps), run = cursor.run;
  const available = () => !!run && requestAvailable(plan, run.requests);
  if (missing.length && raw && run) {
    const client = countedClient(raw, run, available, gaps, deps);
    const tree = await openTree(plan, deps), template = await templateLines(tree);
    const reviewers = new Reviewers();
    const read = new ReviewRead(client, gaps);
    for (let start = 0; start < missing.length && available(); start += PREVIEW_WIDTH_START) {
      let group;
      try { group = await changes(client, missing.slice(start, start + PREVIEW_WIDTH_START), gaps, available); }
      catch (error) {
        if (!(error instanceof SourceError)) throw error;
        gaps.messages.add("Some older pull requests could not be reread for recent decisions.");
        break;
      }
      observeAuthors(read, group, new Map());
      for (const change of group) {
        const pull = recentPull(change, plan, template, read.reviewers, gaps, read);
        if (pull) current.push(pull);
      }
    }
  }
  const undone = revertedPulls(plan.inventory);
  for (const pull of cursor.recentRefs ?? []) if (pull.reverted) undone.add(Number(pull.point.id));
  cursor.recentPulls = newestRecentPulls(current, plan.until).map(pull =>
    undone.has(Number(pull.point.id)) ? { ...pull, reverted: true } : pull);
  // Keep coordinates and whether the team reverted the merge. Even a missing row may be readable next week.
  cursor.recentRefs = selected.map(({ source, point }) => ({
    source, point, ...(undone.has(Number(point.id)) ? { reverted: true } : {}),
  }));
  return gaps.list();
}
