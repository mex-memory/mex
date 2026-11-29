import { afterEach, describe, expect, it } from "vitest";
import { installV5GraphViews } from "../db/v5.js";
import { openSqlite, type SqliteDatabase } from "../db/sqlite.js";

const databases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

// The read views are one script. SQLite resolves every referenced table when
// that script is created, so the unused tables stay empty.
const SCHEMA = `
CREATE TABLE languages (id INTEGER, name TEXT);
CREATE TABLE files (
  id INTEGER, path TEXT, content_hash BLOB, language INTEGER, size INTEGER, modified_at INTEGER,
  parse_status INTEGER, error_count INTEGER, missing_count INTEGER, error_coverage INTEGER,
  extractor_version TEXT
);
CREATE TABLE file_diagnostics (file INTEGER, position INTEGER, code TEXT, start_line INTEGER, end_line INTEGER);
CREATE TABLE node_kinds (id INTEGER, name TEXT);
CREATE TABLE nodes (
  id INTEGER, public_id BLOB, kind INTEGER, file INTEGER, parent INTEGER, name TEXT, qualified_name TEXT,
  start_line INTEGER, start_col INTEGER, end_line INTEGER, end_col INTEGER, signature TEXT, flags INTEGER,
  body_hash BLOB, docstring TEXT, visibility TEXT, return_type TEXT
);
CREATE TABLE node_attributes (node INTEGER, kind INTEGER, position INTEGER, value TEXT);
CREATE TABLE edge_kinds (id INTEGER, name TEXT);
CREATE TABLE provenances (id INTEGER, name TEXT);
CREATE TABLE resolution_methods (id INTEGER, name TEXT);
CREATE TABLE edges (
  source INTEGER, kind INTEGER, target INTEGER, line INTEGER, col INTEGER, site_file INTEGER,
  provenance INTEGER, confidence REAL, method INTEGER, target_name TEXT, detail_kind INTEGER,
  detail TEXT, argument INTEGER, sequence INTEGER
);
CREATE TABLE unresolved_names (id INTEGER, name TEXT);
CREATE TABLE unresolved_reasons (id INTEGER, name TEXT);
CREATE TABLE unresolved_calls (
  id INTEGER, source INTEGER, name INTEGER, kind INTEGER, reason INTEGER, line INTEGER, col INTEGER,
  candidate INTEGER, receiver INTEGER, written_name INTEGER
);
CREATE TABLE unresolved_other (
  id INTEGER, source INTEGER, name INTEGER, kind INTEGER, reason INTEGER, line INTEGER, col INTEGER
);
CREATE TABLE fingerprints (node INTEGER, minhash BLOB, token_count INTEGER);
CREATE TABLE aliases (
  old_public_id BLOB, old_kind INTEGER, node INTEGER, match_method TEXT, confidence REAL
);
CREATE TABLE source_chunks (id INTEGER, file INTEGER, start_line INTEGER, end_line INTEGER);
CREATE TABLE _mex_grounded_source (
  subject_kind TEXT, subject_id TEXT, node_kind TEXT, public_id BLOB, source TEXT, body_hash BLOB,
  fingerprint TEXT
);
CREATE TABLE meta (key TEXT, value TEXT);
CREATE TABLE snapshot (
  indexed_at INTEGER, indexed_branch TEXT, indexed_head BLOB, extractor_version TEXT,
  resolver_version TEXT, grammar_hash BLOB, config_hash BLOB, manifest_hash BLOB, corpus_digest BLOB,
  source_count INTEGER, partial_count INTEGER, failed_count INTEGER
);
CREATE TABLE coverage_summary (id INTEGER, policy BLOB, total INTEGER, truncated INTEGER);
CREATE TABLE coverage_extensions (extension TEXT, files INTEGER);
CREATE TABLE coverage_directories (path TEXT, stamp TEXT);
PRAGMA user_version = 5;
`;

function coverageDb(input: {
  total: number;
  extensions: ReadonlyArray<{ extension: string; files: number }>;
  directories: ReadonlyArray<{ path: string; stamp: string }>;
}): SqliteDatabase {
  const db = openSqlite(":memory:");
  databases.push(db);
  db.exec(SCHEMA);
  installV5GraphViews(db);
  db.prepare(`INSERT INTO snapshot (
    indexed_at, indexed_branch, indexed_head, extractor_version, resolver_version,
    grammar_hash, config_hash, manifest_hash, corpus_digest, source_count, partial_count, failed_count
  ) VALUES (0, NULL, NULL, 'test', 'test', zeroblob(32), zeroblob(32), zeroblob(32), zeroblob(32), 0, 0, 0)`).run();
  db.prepare("INSERT INTO coverage_summary (id, policy, total, truncated) VALUES (1, zeroblob(32), ?, 0)").run(input.total);
  const extension = db.prepare("INSERT INTO coverage_extensions (extension, files) VALUES (?, ?)");
  for (const row of input.extensions) extension.run(row.extension, row.files);
  const directory = db.prepare("INSERT INTO coverage_directories (path, stamp) VALUES (?, ?)");
  for (const row of input.directories) directory.run(row.path, row.stamp);
  return db;
}

function readCoverage(db: SqliteDatabase): { histogram: { entries: unknown }; directories: unknown } {
  const row = db.prepare("SELECT value FROM project_metadata WHERE key = 'unindexed_source_coverage'").get() as
    { value: unknown } | undefined;
  expect(typeof row?.value).toBe("string");
  return JSON.parse(row?.value as string) as { histogram: { entries: unknown }; directories: unknown };
}

describe("v5 unindexed source coverage JSON", () => {
  it("keeps histogram entries and directories as arrays", () => {
    const coverage = readCoverage(coverageDb({
      total: 4,
      extensions: [{ extension: ".go", files: 4 }],
      directories: [
        { path: ".", stamp: "1:2:3:4" },
        { path: "src", stamp: "5:6:7:8" },
      ],
    }));

    expect(coverage.histogram.entries).toEqual([{ extension: ".go", files: 4 }]);
    expect(coverage.directories).toHaveLength(2);
    expect(coverage.directories).toEqual(expect.arrayContaining([
      { path: ".", stamp: "1:2:3:4" },
      { path: "src", stamp: "5:6:7:8" },
    ]));
  });

  it("returns empty arrays when a summary has no extension or directory rows", () => {
    const coverage = readCoverage(coverageDb({ total: 0, extensions: [], directories: [] }));

    expect(coverage.histogram.entries).toEqual([]);
    expect(coverage.directories).toEqual([]);
  });
});
