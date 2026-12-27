import fs from "node:fs";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureGraphCoverage, COVERAGE_CACHE_LIMITS, COVERAGE_STAMP_RACE_MARGIN_NS, readGraphCoverage,
  readGraphCoverageObservation, type CoverageCacheLimits,
} from "../coverage.js";
import type { SqliteDatabase } from "../db/sqlite.js";
import {
  GRAPH_COVERAGE_LIMITS,
  unindexedExtensionHistogram,
} from "../corpus-policy.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(prefix = "mex-graph-coverage-"): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function source(root: string, path: string, contents: string): void {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, contents);
}

describe("unindexedExtensionHistogram", () => {
  it("reports recognized source extensions no extractor handles", () => {
    const root = temporaryRoot();
    source(root, "main.go", "package main\n");
    source(root, "internal/server/server.go", "package server\n");
    source(root, "src/App.svelte", "<script>let x = 1;</script>\n");
    source(root, "src/api.ts", "export const api = true;\n");

    const coverage = unindexedExtensionHistogram(root);

    expect(coverage.total).toBe(3);
    expect(coverage.entries).toEqual([
      { extension: ".go", files: 2 },
      { extension: ".svelte", files: 1 },
    ]);
    expect(coverage.truncated).toBe(false);
  });

  it("ignores unsupported-but-uninteresting extensions, dotfiles and dot-directories", () => {
    const root = temporaryRoot();
    source(root, "README.md", "# readme\n");
    source(root, "package.json", "{}\n");
    source(root, "assets/logo.png", "png");
    source(root, ".github/workflows/deploy.yml", "on: push\n");
    source(root, ".gitignore", "node_modules\n");
    source(root, "Dockerfile", "FROM node\n");
    source(root, "src/api.ts", "export const api = true;\n");

    const coverage = unindexedExtensionHistogram(root);

    expect(coverage.total).toBe(0);
    expect(coverage.entries).toEqual([]);
  });

  it("honors the repository's configured graph.ignore globs", () => {
    const root = temporaryRoot();
    source(root, "vendor/legacy.go", "package legacy\n");
    source(root, "main.rb", "puts 1\n");
    source(root, ".mex/config.json", JSON.stringify({
      graph: { ignore: ["vendor/**"] },
    }));

    const coverage = unindexedExtensionHistogram(root);

    expect(coverage.total).toBe(1);
    expect(coverage.entries).toEqual([{ extension: ".rb", files: 1 }]);
  });

  it("is empty on a repository with nothing recognized at all", () => {
    const root = temporaryRoot();
    source(root, "notes.txt", "hello\n");

    const coverage = unindexedExtensionHistogram(root);

    expect(coverage.total).toBe(0);
  });

  it("stops the walk when the scan cap is crossed and reports truncation", () => {
    const root = temporaryRoot();
    const limits = { maxUnindexedFiles: 50, maxUnindexedEntries: 24 };
    // Only counted files, so the processed-file cap maps exactly onto the total.
    for (let i = 0; i < limits.maxUnindexedFiles + 10; i++) {
      source(root, `generated/file-${i}.go`, "package main\n");
    }

    const coverage = unindexedExtensionHistogram(root, limits);

    expect(coverage.truncated).toBe(true);
    expect(coverage.total).toBe(limits.maxUnindexedFiles);
    expect(coverage.entries[0]).toEqual({ extension: ".go", files: limits.maxUnindexedFiles });
  });

  it("caps the reported entries at maxUnindexedEntries, most common first", () => {
    const root = temporaryRoot();
    const limits = { maxUnindexedFiles: 1000, maxUnindexedEntries: 3 };
    for (const extension of [".go", ".rb", ".java", ".kt", ".scala"]) {
      source(root, `src/main${extension}`, "x\n");
    }
    source(root, "src/extra.go", "package extra\n");

    const coverage = unindexedExtensionHistogram(root, limits);

    expect(coverage.total).toBe(6);
    expect(coverage.entries).toEqual([
      { extension: ".go", files: 2 },
      { extension: ".java", files: 1 },
      { extension: ".kt", files: 1 },
    ]);
    expect(coverage.truncated).toBe(false);
  });
});

function cachedDb(raw: string): SqliteDatabase {
  return { prepare: () => ({ get: () => ({ value: raw }) }) } as unknown as SqliteDatabase;
}

/**
 * Wall clock past every fixture stamp. utimes cannot age ctime on Windows, and
 * a stamp can sit one tick ahead of Date.now(), so the gap is the race margin
 * plus a minute.
 */
function trustedNow(): bigint {
  return BigInt(Date.now()) * 1_000_000n + COVERAGE_STAMP_RACE_MARGIN_NS + 60_000_000_000n;
}

function captureTrusted(root: string, limits: CoverageCacheLimits = COVERAGE_CACHE_LIMITS): string {
  return captureGraphCoverage(root, { ...limits, now: trustedNow() });
}

/** Latest mtime or ctime under `root`, the clock a same-tick capture has to refuse. */
function newestDirectoryStamp(root: string): bigint {
  let newest = 0n;
  const visit = (directory: string): void => {
    const stats = fs.lstatSync(directory, { bigint: true });
    const stamp = stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs;
    if (stamp > newest) newest = stamp;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(join(directory, entry.name));
    }
  };
  visit(root);
  return newest;
}

describe("build-time coverage cache", () => {
  it("does not trust a directory stamp from the same clock tick as the capture", () => {
    const root = temporaryRoot();
    source(root, "src/App.vue", "<template />");
    const stamp = newestDirectoryStamp(root);
    // Equal to the stamp, and one nanosecond before it (a future stamp).
    for (const now of [stamp, stamp - 1n]) {
      const raw = captureGraphCoverage(root, { ...COVERAGE_CACHE_LIMITS, now });
      expect(JSON.parse(raw)).toMatchObject({ directories: [], histogram: { total: 1 } });
      expect(readGraphCoverage(cachedDb(raw), root, true)).toBeNull();
      expect(readGraphCoverageObservation(cachedDb(raw), root, { graphCurrent: true, verify: "always" }))
        .toMatchObject({ verified: false, histogram: { total: 1, entries: [{ extension: ".vue", files: 1 }] } });
    }
  });

  it("waits out a racy directory and stamps a capture taken right after a write", () => {
    const root = temporaryRoot();
    // The child is written a tick later than its parent. The walk meets the
    // parent first, and both times are still inside the race margin.
    source(root, "src/keep.go", "package keep\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    source(root, "src/App.vue", "<template />");
    const started = Date.now();
    const raw = captureGraphCoverage(root);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((JSON.parse(raw) as { directories: unknown[] }).directories.length).toBeGreaterThan(0);
    expect(readGraphCoverage(cachedDb(raw), root, true)?.total).toBe(2);
    source(root, "src/added.vue", "<template />");
    expect(readGraphCoverage(cachedDb(raw), root, true)).toBeNull();
  });

  it("does not wait for a directory time more than a second past the race margin", () => {
    const root = temporaryRoot();
    source(root, "src/App.vue", "<template />");
    const future = new Date(Date.now() + 30_000);
    fs.utimesSync(root, future, future);
    fs.utimesSync(join(root, "src"), future, future);
    const started = Date.now();
    const raw = captureGraphCoverage(root);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(JSON.parse(raw)).toMatchObject({ directories: [] });
  });

  it("counts 600 candidates exactly in a 30k-file tree", () => {
    const root = temporaryRoot();
    for (let i = 0; i < 30_000; i++) source(root, `data/${i}.txt`, "");
    for (let i = 0; i < 600; i++) source(root, `src/${i}.go`, "package main");
    const raw = captureTrusted(root);
    expect(readGraphCoverage(cachedDb(raw), root, true)).toMatchObject({ total: 600, truncated: false });
    // Large fixture cleanup belongs to this test's explicit runtime budget.
    roots.splice(roots.indexOf(root), 1);
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  it("reuses metadata without any directory discovery on reads", () => {
    const root = temporaryRoot();
    source(root, "src/main.go", "package main");
    const raw = captureTrusted(root);
    const spy = vi.spyOn(fs, "opendirSync").mockImplementation(() => { throw new Error("read-time walk"); });
    try {
      for (let i = 0; i < 3; i++) expect(readGraphCoverage(cachedDb(raw), root, true)?.total).toBe(1);
    } finally { spy.mockRestore(); }
  });

  it("invalidates nested additions, new directories and deletions even without supported-source drift", () => {
    const root = temporaryRoot();
    source(root, "src/main.go", "package main");
    // The capture clock sits on the directory stamp, so a same-tick edit stays
    // unverified even when it leaves mtime and ctime unchanged.
    const capture = (): string => captureGraphCoverage(root, { ...COVERAGE_CACHE_LIMITS, now: newestDirectoryStamp(root) });
    let raw = capture();
    expect(JSON.parse(raw)).toMatchObject({ directories: [] });
    source(root, "src/added.vue", "<template />");
    expect(readGraphCoverage(cachedDb(raw), root, true)).toBeNull();
    raw = capture();
    expect(JSON.parse(raw)).toMatchObject({ directories: [] });
    source(root, "new/deep/added.go", "package main");
    expect(readGraphCoverage(cachedDb(raw), root, true)).toBeNull();
    raw = capture();
    expect(JSON.parse(raw)).toMatchObject({ directories: [] });
    rmSync(join(root, "src/main.go"));
    expect(readGraphCoverage(cachedDb(raw), root, true)).toBeNull();
  });

  it("does not claim exact counts for stale/degraded, malformed or over-bound metadata", () => {
    const root = temporaryRoot();
    source(root, "main.go", "package main");
    const raw = captureGraphCoverage(root);
    expect(readGraphCoverage(cachedDb(raw), root, false)).toBeNull();
    for (const malformed of ["{", "null", "{}", JSON.stringify({ ...JSON.parse(raw), directories: Array(COVERAGE_CACHE_LIMITS.directories + 1).fill({}) })]) {
      expect(readGraphCoverage(cachedDb(malformed), root, true)).toBeNull();
    }
  });

  it("returns unknown when a directory cannot be observed", () => {
    const root = temporaryRoot();
    const denied = vi.spyOn(fs, "opendirSync").mockImplementation(() => { throw new Error("denied"); });
    try { expect(captureTrusted(root)).toBe("null"); } finally { denied.mockRestore(); }
  });

  it("keeps build-time counts, unstamped, once the entry or directory budget is crossed", () => {
    const root = temporaryRoot();
    source(root, "a/one.go", "package a");
    source(root, "b/two.vue", "<template />");
    source(root, "c/three.go", "package c");
    const huge = vi.spyOn(fs, "opendirSync").mockImplementation(() => ({
      readSync: () => ({ name: "entry" }), closeSync: () => {},
    }) as unknown as fs.Dir);
    let raw: string;
    try { raw = captureTrusted(root); } finally { huge.mockRestore(); }
    expect(JSON.parse(raw)).toMatchObject({ directories: [], histogram: { total: 3, truncated: false } });

    raw = captureTrusted(root, { ...COVERAGE_CACHE_LIMITS, directories: 2 });
    expect(JSON.parse(raw)).toMatchObject({ directories: [], histogram: { total: 3, truncated: false } });
    const observation = readGraphCoverageObservation(cachedDb(raw), root, { graphCurrent: true, verify: "always" });
    // Counts past the budget can never verify, but they are not discarded.
    expect(observation).toMatchObject({ verified: false, histogram: { total: 3 } });
    expect(readGraphCoverage(cachedDb(raw), root, true)).toBeNull();
  });

  it("keeps counts as a last-build observation when an unrelated directory entry changes", () => {
    const root = temporaryRoot();
    source(root, "src/App.vue", "<template />");
    source(root, "README.md", "# readme");
    // mtime an hour back, so the rename cannot land on the same timestamp.
    // ctime stays recent; captureTrusted places the clock past it.
    const past = new Date(Date.now() - 3_600_000);
    fs.utimesSync(root, past, past);
    fs.utimesSync(join(root, "src"), past, past);
    const raw = captureTrusted(root);
    expect(readGraphCoverageObservation(cachedDb(raw), root, { graphCurrent: true, verify: "always" }))
      .toMatchObject({ verified: true, histogram: { total: 1 } });
    // An editor's atomic save: write a temporary file, then rename it over the original.
    writeFileSync(join(root, "README.md.tmp"), "# readme v2");
    renameSync(join(root, "README.md.tmp"), join(root, "README.md"));
    expect(readGraphCoverageObservation(cachedDb(raw), root, { graphCurrent: true, verify: "always" }))
      .toMatchObject({ verified: false, histogram: { total: 1, entries: [{ extension: ".vue", files: 1 }] } });
    expect(readGraphCoverageObservation(cachedDb(raw), root, { graphCurrent: false, verify: "always" }))
      .toMatchObject({ verified: false, histogram: { total: 1 } });
  });

  it("verifies stamps with lstat alone, never realpath, on reads", () => {
    const root = temporaryRoot();
    source(root, "src/deep/main.go", "package main");
    const raw = captureTrusted(root);
    const realpath = vi.spyOn(fs, "realpathSync").mockImplementation(() => { throw new Error("read-time realpath"); });
    try {
      expect(readGraphCoverage(cachedDb(raw), root, true)?.total).toBe(1);
    } finally { realpath.mockRestore(); }
  });

  it("resolves each directory once at capture and still notices one replaced during the walk", () => {
    const root = temporaryRoot();
    for (const directory of ["a", "a/b", "c", "c/d/e"]) source(root, `${directory}/main.go`, "package main");
    const native = vi.spyOn(fs.realpathSync, "native");
    let raw: string;
    let resolutions: number;
    try {
      raw = captureTrusted(root);
      resolutions = native.mock.calls.length;
    } finally { native.mockRestore(); }
    const stamped = (JSON.parse(raw) as { directories: unknown[] }).directories.length;
    expect(stamped).toBe(6);
    // The root once for the walk, then one containment proof per directory.
    expect(resolutions).toBe(stamped + 1);

    // Replace a directory after its entries are read: the final pass sees a new identity.
    const opendir = fs.opendirSync;
    let swapped = false;
    const swap = vi.spyOn(fs, "opendirSync").mockImplementation((path, options) => {
      const directory = opendir(path, options);
      // The exact path: a random temp root can itself end in "b".
      if (!swapped && String(path) === join(root, "a", "b")) {
        swapped = true;
        renameSync(join(root, "a/b"), join(root, "a/old"));
        source(root, "a/b/main.go", "package main");
      }
      return directory;
    });
    try { expect(captureTrusted(root)).toBe("null"); } finally { swap.mockRestore(); }
  });

  it("skips directory stamps entirely when nothing would be reported", () => {
    const root = temporaryRoot();
    source(root, "src/api.ts", "export const api = 1;");
    const raw = captureTrusted(root);
    const lstat = vi.spyOn(fs, "lstatSync");
    try {
      expect(readGraphCoverageObservation(cachedDb(raw), root, { graphCurrent: true, verify: "when-reported" }))
        .toMatchObject({ histogram: { total: 0, truncated: false } });
      expect(lstat).not.toHaveBeenCalled();
      readGraphCoverageObservation(cachedDb(raw), root, { graphCurrent: true, verify: "always" });
      expect(lstat).toHaveBeenCalled();
    } finally { lstat.mockRestore(); }
  });

  it("drops schema and shell extension noise", () => {
    const root = temporaryRoot();
    for (const ext of ["sql", "proto", "gradle", "ps1", "bash", "zsh", "vim"]) source(root, `file.${ext}`, "text");
    expect(unindexedExtensionHistogram(root)).toEqual({ total: 0, entries: [], truncated: false });
  });
});
