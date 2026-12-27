import { currentGraphPath } from "./storage.js";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { readsV5Graph } from "./db/v5.js";
import { isAbsolute, relative, resolve } from "node:path";
import type { SqliteDatabase } from "./db/sqlite.js";
import {
  GRAPH_COVERAGE_LIMITS, graphCorpusPolicyHash, OTHER_KNOWN_SOURCE_EXTENSIONS,
  unindexedExtensionHistogram, type GraphCoverageHistogram,
} from "./corpus-policy.js";
import { isSupportedSourceFile } from "./extraction/grammars.js";

export const GRAPH_COVERAGE_METADATA_KEY = "unindexed_source_coverage";
export const COVERAGE_CACHE_LIMITS = Object.freeze({ directories: 2048, entries: 100_000, bytes: 512 * 1024 });
export const V5_COVERAGE_CACHE_LIMITS = Object.freeze({ ...COVERAGE_CACHE_LIMITS, directories: 4096 });
export type CoverageCacheLimits = {
  directories: number;
  entries: number;
  bytes: number;
  /** Wall-clock nanoseconds since the epoch. Tests set this; production uses the real clock. */
  now?: bigint;
};
/**
 * NTFS directory times advance on a tick of about 15.6 ms, so a change in that
 * tick leaves mtime and ctime unchanged. 100 ms covers the tick and a short
 * scheduling delay. A stamp inside the window, or in the future, cannot prove
 * the directory was quiet.
 */
export const COVERAGE_STAMP_RACE_MARGIN_NS = 100_000_000n;
type DirectoryStamp = { path: string; stamp: string };
export interface CoverageCache {
  version: 1;
  policy: string;
  histogram: GraphCoverageHistogram;
  /** Empty when the tree was too large to stamp, or a directory time was too recent to trust. */
  directories: DirectoryStamp[];
}

/**
 * A stored coverage observation.
 *
 * `verified` means every stamped directory still matches and the caller's graph
 * is current, so the counts are exact now. Otherwise the counts are exact as of
 * the last graph build only: callers say so rather than drop them, because an
 * unrelated directory change (an editor's atomic save, a new test file) says
 * nothing about which languages the repository contains.
 */
export interface GraphCoverageObservation {
  histogram: GraphCoverageHistogram;
  verified: boolean;
}

function directoryStats(absolute: string): fs.BigIntStats {
  const stats = fs.lstatSync(absolute, { bigint: true });
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("Not a coverage directory");
  return stats;
}

function formatStamp(stats: fs.BigIntStats): string {
  return [stats.dev, stats.ino, stats.mtimeNs, stats.ctimeNs].join(":");
}

function directoryTimeNs(stats: fs.BigIntStats): bigint {
  return stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs;
}

/** Later than the capture start minus the race margin, so it cannot vouch for itself. */
function stampIsRacy(stats: fs.BigIntStats, nowNs: bigint): boolean {
  return directoryTimeNs(stats) > nowNs - COVERAGE_STAMP_RACE_MARGIN_NS;
}

/**
 * Wait until the wall clock passes `newestNs` plus the race margin.
 * A time more than that margin plus a second ahead is skew or a remote
 * drive, and waiting cannot make it trustworthy.
 */
function waitOutRacyCoverageStamp(newestNs: bigint): boolean {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  if (newestNs > nowNs + COVERAGE_STAMP_RACE_MARGIN_NS + 1_000_000_000n) return false;
  const deadlineNs = newestNs + COVERAGE_STAMP_RACE_MARGIN_NS;
  // Date.now() is whole milliseconds, and the wait can wake early. Stop once
  // the clock is past the deadline. A few tries covers an early wake without
  // spinning if the clock is not moving.
  for (let attempt = 0; attempt < 3; attempt++) {
    const currentNs = BigInt(Date.now()) * 1_000_000n;
    if (currentNs > deadlineNs) return true;
    const ms = Number((deadlineNs - currentNs) / 1_000_000n) + 1;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
  return true;
}

/** Stamp only what directory entry changes move. Capture-time containment is checked separately. */
function lstatStamp(absolute: string): string {
  return formatStamp(directoryStats(absolute));
}

function containedStats(root: string, canonicalRoot: string, path: string): fs.BigIntStats {
  const absolute = resolve(root, path);
  const rel = relative(canonicalRoot, fs.realpathSync.native(absolute));
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) throw new Error("Outside coverage root");
  return directoryStats(absolute);
}

function policy(root: string): string {
  return JSON.stringify([graphCorpusPolicyHash(root), [...OTHER_KNOWN_SOURCE_EXTENSIONS]
    .filter((extension) => !isSupportedSourceFile(`source${extension}`))]);
}

type CoverageCaptureAttempt = { raw: string; newestRacyNs: bigint | null };

/**
 * One walk. `followRacyTimes` records the newest racy directory so the caller
 * can wait and try again.
 */
function captureGraphCoverageOnce(
  root: string,
  limits: CoverageCacheLimits,
  followRacyTimes: boolean,
): CoverageCaptureAttempt {
  const done = (raw: string, racyNs: bigint | null = null): CoverageCaptureAttempt => ({ raw, newestRacyNs: racyNs });
  const nowNs = limits.now ?? BigInt(Date.now()) * 1_000_000n;
  const directories = new Map<string, string>();
  let entries = 0;
  let failed = false;
  let stamping = true;
  let newestRacyNs = 0n;
  let sawRacy = false;
  const remember = (stats: fs.BigIntStats): void => {
    const stampNs = directoryTimeNs(stats);
    if (!sawRacy || stampNs > newestRacyNs) {
      newestRacyNs = stampNs;
      sawRacy = true;
    }
  };
  let canonicalRoot: string;
  try { canonicalRoot = fs.realpathSync.native(root); } catch { return done("null"); }
  const readdirSync: typeof fs.readdirSync = ((path: fs.PathLike, options: unknown) => {
    try {
      if (failed) throw new Error("Coverage observation already stopped");
      if (!(options as { withFileTypes?: boolean })?.withFileTypes) throw new Error("Unexpected directory options");
      if (!stamping) {
        // The directory that stopped stamping is often an ancestor. A child
        // written later is newer, and the wait has to clear that time or the
        // retry is still inside the margin.
        if (followRacyTimes && sawRacy) {
          try {
            const later = fs.lstatSync(path, { bigint: true });
            if (later.isDirectory() && !later.isSymbolicLink()) remember(later);
          } catch { /* an unreadable time cannot extend the wait */ }
        }
        return fs.readdirSync(path, { withFileTypes: true });
      }
      const rel = relative(resolve(root), String(path)).split("\\").join("/") || ".";
      if (!directories.has(rel) && directories.size >= limits.directories) {
        stamping = false;
        return fs.readdirSync(path, { withFileTypes: true });
      }
      const stats = containedStats(root, canonicalRoot, rel);
      if (stampIsRacy(stats, nowNs)) {
        stamping = false;
        if (followRacyTimes) remember(stats);
        return fs.readdirSync(path, { withFileTypes: true });
      }
      const before = formatStamp(stats);
      // Glob requests Dirents. Stream the directory so even one huge directory
      // cannot allocate an unbounded readdir array before the limit is checked.
      const result: fs.Dirent[] = [];
      const directory = fs.opendirSync(path);
      try {
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
          if (++entries > limits.entries) { stamping = false; break; }
          result.push(entry);
        }
      } finally { directory.closeSync(); }
      if (!stamping) return fs.readdirSync(path, { withFileTypes: true });
      // Containment was proven just above. A directory replaced since then
      // fails its stamp, as a changed ancestor fails its own in the final
      // pass, so the later checks need no realpath (most of the walk's cost
      // on Windows), the same argument as the read-time verification below.
      if (before !== lstatStamp(resolve(root, rel))) throw new Error("Directory changed");
      directories.set(rel, before);
      return result;
    } catch (error) {
      failed = true;
      throw error;
    }
  }) as typeof fs.readdirSync;
  try {
    const histogram = unindexedExtensionHistogram(root, GRAPH_COVERAGE_LIMITS, { ...fs, readdirSync });
    if (failed || (stamping && directories.size === 0)) return done("null");
    const stamped = stamping ? [...directories].map(([path, stamp]) => ({ path, stamp })) : [];
    if (!stamped.every((entry) => lstatStamp(resolve(root, entry.path)) === entry.stamp)) return done("null");
    const cache: CoverageCache = { version: 1, policy: policy(root), histogram, directories: stamped };
    const raw = JSON.stringify(cache);
    const body = Buffer.byteLength(raw) <= limits.bytes ? raw : JSON.stringify({ ...cache, directories: [] });
    // `sawRacy` is set only by the race stop, so a budget stop does not wait.
    return done(body, followRacyTimes && sawRacy ? newestRacyNs : null);
  } catch { return done("null"); }
}

/**
 * Build-only observation. Directory entry changes invalidate verification without a read-time walk.
 *
 * Past the directory or entry budget the walk still finishes (the build's own
 * discovery has just walked the same tree) but stops stamping, so the counts
 * stay available as a last-build observation instead of disappearing on the
 * large repositories where they matter most.
 *
 * A directory whose mtime or ctime is later than the capture start minus the
 * race margin, including a future stamp, cannot vouch for itself. A racy
 * capture waits the margin out once, so a build right after an edit still
 * stamps.
 */
export function captureGraphCoverage(root: string, limits: CoverageCacheLimits = COVERAGE_CACHE_LIMITS): string {
  // An injected clock stays a single walk: tests pin the racy result on purpose.
  const mayRetry = limits.now === undefined;
  const first = captureGraphCoverageOnce(root, limits, mayRetry);
  if (!mayRetry || first.newestRacyNs === null) return first.raw;
  if (!waitOutRacyCoverageStamp(first.newestRacyNs)) return first.raw;
  return captureGraphCoverageOnce(root, limits, false).raw;
}

export function coveragePolicyHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Legacy indexes have no coverage observation; distinguish them from an unreadable one. */
export function hasGraphCoverageCache(db: SqliteDatabase): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM project_metadata WHERE key = ?").get(GRAPH_COVERAGE_METADATA_KEY));
  } catch { return false; }
}

export interface ReadGraphCoverageOptions {
  /** The caller's own freshness observation; a stale graph never verifies. */
  graphCurrent: boolean;
  /**
   * `"when-reported"` skips directory stamps when the stored histogram is empty.
   * Nobody reports an empty histogram (a fully covered repository keeps its
   * prior output either way), so verifying it would only add filesystem work
   * to every read. The cost: an unsupported file added to a previously fully
   * covered repository stays silent until the next build, as it was before
   * coverage reporting existed.
   */
  verify: "always" | "when-reported";
}

/** No discovery, source reads, or writes. Malformed or foreign-policy metadata yields null (unknown). */
export function readGraphCoverageObservation(
  db: SqliteDatabase,
  root: string,
  options: ReadGraphCoverageOptions,
): GraphCoverageObservation | null {
  try {
    const row = db.prepare("SELECT value FROM project_metadata WHERE key = ? AND length(CAST(value AS BLOB)) <= ?")
      .get(GRAPH_COVERAGE_METADATA_KEY, COVERAGE_CACHE_LIMITS.bytes) as { value?: unknown } | undefined;
    if (typeof row?.value !== "string" || Buffer.byteLength(row.value) > COVERAGE_CACHE_LIMITS.bytes) return null;
    const cache = JSON.parse(row.value) as CoverageCache | null;
    const native = readsV5Graph(db);
    if (!cache || cache.version !== 1 || cache.policy !== (native ? coveragePolicyHash(policy(root)) : policy(root))
      || !Array.isArray(cache.directories) || cache.directories.length > (native ? V5_COVERAGE_CACHE_LIMITS : COVERAGE_CACHE_LIMITS).directories) return null;
    const histogram = cache.histogram;
    if (!histogram || !Number.isSafeInteger(histogram.total) || histogram.total < 0
      || histogram.total > GRAPH_COVERAGE_LIMITS.maxUnindexedFiles || typeof histogram.truncated !== "boolean"
      || !Array.isArray(histogram.entries) || histogram.entries.length > GRAPH_COVERAGE_LIMITS.maxUnindexedEntries) return null;
    const extensions = new Set<string>();
    let sum = 0;
    for (const entry of histogram.entries) {
      if (!entry || !OTHER_KNOWN_SOURCE_EXTENSIONS.has(entry.extension) || extensions.has(entry.extension)
        || isSupportedSourceFile(`source${entry.extension}`) || !Number.isSafeInteger(entry.files) || entry.files <= 0) return null;
      extensions.add(entry.extension);
      sum += entry.files;
    }
    if (sum > histogram.total || (histogram.total > 0 && sum === 0)) return null;
    const paths = new Set<string>();
    for (const entry of cache.directories) {
      if (!entry || typeof entry.path !== "string" || entry.path.length > 4096
        || (entry.path !== "." && (!entry.path || entry.path.startsWith("/") || entry.path.includes("\\")
          || entry.path.includes(":") || entry.path.split("/").some((part) => !part || part === "." || part === "..")))
        || paths.has(entry.path) || typeof entry.stamp !== "string" || !/^\d+:\d+:\d+:\d+$/u.test(entry.stamp)) return null;
      paths.add(entry.path);
    }
    if (cache.directories.length > 0 && !paths.has(".")) return null;
    const empty = histogram.total === 0 && !histogram.truncated;
    if (!options.graphCurrent || cache.directories.length === 0 || (empty && options.verify === "when-reported")) {
      return { histogram, verified: false };
    }
    // Paths were validated as normalized and relative above, and containment
    // was proven when they were stamped at build time. A directory later
    // replaced by a link fails `lstatStamp`, and a changed ancestor fails its
    // own stamp, so reads need no realpath, which is most of the cost on Windows.
    for (const entry of cache.directories) {
      try {
        if (lstatStamp(resolve(root, entry.path)) !== entry.stamp) return { histogram, verified: false };
      } catch { return { histogram, verified: false }; }
    }
    return { histogram, verified: true };
  } catch { return null; }
}

/** Reuse the last v5 build's histogram only when every covered directory still matches. */
export function reuseV5Coverage(db: SqliteDatabase, root: string): CoverageCache | undefined {
  const observed = readGraphCoverageObservation(db, root, { graphCurrent: true, verify: "always" });
  if (!observed?.verified) return undefined;
  const directories = db.prepare("SELECT path, stamp FROM main.coverage_directories").all() as DirectoryStamp[];
  return { version: 1, policy: policy(root), histogram: observed.histogram, directories };
}

/** Exact counts only: a stale graph, changed directories, or unreadable metadata yields null. */
export function readGraphCoverage(db: SqliteDatabase, root: string, fresh: boolean): GraphCoverageHistogram | null {
  const observation = readGraphCoverageObservation(db, root, { graphCurrent: fresh, verify: "always" });
  return observation?.verified ? observation.histogram : null;
}

/** Caller supplies its existing status observation; immutable open validates the store again. */
export async function readStoredGraphCoverage(
  root: string,
  graphCurrent: boolean,
): Promise<GraphCoverageObservation | null> {
  try {
    const { openImmutableGraphReadSessionSync } = await import("./read-session.js");
    const session = openImmutableGraphReadSessionSync(root, currentGraphPath(root));
    try {
      const coverage = readGraphCoverageObservation(session.db, root, { graphCurrent, verify: "always" });
      return session.validate().valid ? coverage : null;
    } finally { session.close(); }
  } catch { return null; }
}

/** True when an observation changes what a reader should conclude. */
export function coverageReportable(histogram: GraphCoverageHistogram): boolean {
  return histogram.total > 0 || histogram.truncated;
}

export function coverageFields(coverage: GraphCoverageObservation | null): Record<string, unknown> {
  if (!coverage || !coverageReportable(coverage.histogram)) return {};
  const { histogram } = coverage;
  return {
    unindexedSources: {
      total: histogram.total,
      byExtension: Object.fromEntries(histogram.entries.map((entry) => [entry.extension, entry.files])),
      truncated: histogram.truncated,
      ...(coverage.verified ? {} : { observedAt: "last-build" }),
    },
  };
}
