import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MIN_TOKENS } from "../config.js";
import { GraphStore } from "../db/store.js";
import { openSqlite, type SqliteDatabase } from "../db/sqlite.js";
import { installV5GraphViews } from "../db/v5.js";
import { restoreGraphAliases } from "../engine-impl.js";
import { encodeMinhash } from "../fingerprint.js";
import { FingerprintStore } from "../fingerprint-store.js";
import { minhashJaccard } from "../reconcile-engine.js";
import type { Fingerprint } from "../reconcile.js";
import type { GraphNode } from "../types.js";

const databases: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

const SCHEMA = readFileSync(new URL("../../../native/engine/core/src/schema_v5.sql", import.meta.url), "utf8");

interface PlantedNode {
  key: number;
  kind?: "function" | "method";
  name: string;
  file?: string;
  qualifiedName?: string;
  signature?: string;
  bodyHash?: string;
  minhash: number[];
  tokenCount?: number;
  minhashBytes?: Uint8Array;
}

function publicId(kind: string, key: number): string {
  return `${kind}:${key.toString(16).padStart(32, "0")}`;
}

function digest(key: number): Buffer {
  return Buffer.from(key.toString(16).padStart(32, "0"), "hex");
}

function sketch(seed: number, highBits = false): number[] {
  const base = highBits ? 0x8000_0000 : 0;
  return Array.from({ length: 64 }, (_, index) => (base + seed * 64 + index) >>> 0);
}

function withSharedPrefix(base: readonly number[], matches: number, salt: number): number[] {
  return base.map((value, index) => (index < matches ? value : (0x7000_0000 + salt * 64 + index) >>> 0));
}

function fingerprint(minhash: number[], tokenCount = MIN_TOKENS + 8): Fingerprint {
  return { minhash, neighbors: [], tokenCount };
}

function withIgnoredChecks(db: SqliteDatabase, write: () => void): void {
  db.exec("PRAGMA ignore_check_constraints = ON");
  try { write(); }
  finally { db.exec("PRAGMA ignore_check_constraints = OFF"); }
}

function v5Graph(nodes: readonly PlantedNode[], aliases: ReadonlyArray<{
  aliasKey: number; aliasKind?: "function" | "method"; canonicalKey: number;
}> = []): SqliteDatabase {
  const db = openSqlite(":memory:");
  databases.push(db);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO languages (id, name) VALUES (1, 'typescript')").run();
  db.prepare("INSERT INTO node_kinds (id, name) VALUES (1, 'function'), (2, 'method')").run();
  db.exec("INSERT INTO snapshot VALUES(1,0,null,null,'v','v','v',zeroblob(32),zeroblob(32),zeroblob(32),zeroblob(32),1,0,0)");

  const files = new Map<string, number>();
  const insertFile = db.prepare(`INSERT INTO files (
    id, path, content_hash, language, size, modified_at, parse_status, error_count, missing_count,
    error_coverage, extractor_version
  ) VALUES (?, ?, zeroblob(32), 1, 0, 0, 0, 0, 0, 0, 'v')`);
  const insertNode = db.prepare(`INSERT INTO nodes (
    id, public_id, kind, file, parent, name, qualified_name, start_line, start_col, end_line, end_col,
    signature, flags, body_hash
  ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1, 0, 1, 1, ?, 0, ?)`);
  const insertFingerprint = db.prepare(
    "INSERT INTO fingerprints (node, minhash, token_count) VALUES (?, ?, ?)",
  );

  for (const node of nodes) {
    const path = node.file ?? `src/${node.name}.ts`;
    let file = files.get(path);
    if (file === undefined) {
      file = files.size + 1;
      files.set(path, file);
      insertFile.run(file, path);
    }
    const kind = node.kind === "method" ? 2 : 1;
    insertNode.run(
      node.key, digest(node.key), kind, file, node.name, node.qualifiedName ?? node.name,
      node.signature ?? "", Buffer.from((node.bodyHash ?? node.key.toString(16).padStart(64, "0")), "hex"),
    );
    const writeFingerprint = () => insertFingerprint.run(
      node.key,
      node.minhashBytes ?? encodeMinhash(node.minhash),
      node.tokenCount ?? MIN_TOKENS + 8,
    );
    if (node.minhashBytes || (node.tokenCount !== undefined && node.tokenCount < 0)) withIgnoredChecks(db, writeFingerprint);
    else writeFingerprint();
  }

  const insertAlias = db.prepare(
    "INSERT INTO aliases (old_public_id, old_kind, node, match_method, confidence) VALUES (?, ?, ?, 'identity', 1)",
  );
  for (const alias of aliases) {
    insertAlias.run(digest(alias.aliasKey), alias.aliasKind === "method" ? 2 : 1, alias.canonicalKey);
  }

  installV5GraphViews(db);
  return db;
}

function restore(previous: SqliteDatabase, destination: SqliteDatabase): void {
  restoreGraphAliases(
    new GraphStore(previous),
    new GraphStore(destination),
    new FingerprintStore(previous),
    new FingerprintStore(destination),
  );
}

function aliases(db: SqliteDatabase) {
  return new GraphStore(db).getAllAliases()
    .sort((left, right) => left.aliasId.localeCompare(right.aliasId));
}

function oracleAlias(
  destination: FingerprintStore,
  baseline: Fingerprint,
  kind: string,
  freshById: ReadonlyMap<string, GraphNode>,
): { nodeId: string; score: number } | null {
  if (baseline.tokenCount < MIN_TOKENS) return null;
  const scored = destination.lookup(baseline)
    .filter((candidate) => freshById.get(candidate.nodeId)?.kind === kind)
    .map((candidate) => ({
      nodeId: candidate.nodeId,
      score: minhashJaccard(baseline.minhash, candidate.fingerprint.minhash),
    }))
    .sort((left, right) => right.score - left.score || left.nodeId.localeCompare(right.nodeId));
  const best = scored[0];
  if (!best || best.score < 0.95) return null;
  const runnerUp = scored[1];
  if (runnerUp && best.score - runnerUp.score < 0.08) return null;
  return best;
}

function fingerprintScans(db: SqliteDatabase): { scans: number; neighbourReads: number } {
  const counts = { scans: 0, neighbourReads: 0 };
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (sql.includes("FROM temp.node_fingerprints") && !/\bWHERE\b/u.test(sql)) {
      const iterate = statement.iterate.bind(statement);
      statement.iterate = (...params) => {
        counts.scans += 1;
        return iterate(...params);
      };
    }
    if (sql.includes("fingerprint_neighbours")) counts.neighbourReads += 1;
    return statement;
  });
  return counts;
}

function vanished(key: number, minhash: number[], extras: Partial<PlantedNode> = {}): PlantedNode {
  return {
    key, name: `old${key}`, file: `src/old-${key}.ts`, qualifiedName: `old${key}`,
    bodyHash: key.toString(16).padStart(64, "a"), minhash, ...extras,
  };
}

function fresh(key: number, minhash: number[], extras: Partial<PlantedNode> = {}): PlantedNode {
  return {
    key, name: `new${key}`, file: `src/new-${key}.ts`, qualifiedName: `new${key}`,
    bodyHash: key.toString(16).padStart(64, "b"), minhash, ...extras,
  };
}

describe("V5 alias fingerprint batch restore", () => {
  it("matches original V5 lookup decisions, including uncommon band and score cases", () => {
    const exact = sketch(1);
    const high = sketch(2, true);
    const miss = sketch(90);
    const nearQuery = sketch(3);
    const kindQuery = sketch(4);
    const smallQuery = sketch(5);
    const wrongBandQuery = sketch(6);
    const passScore = sketch(7);
    const failScore = sketch(8);
    const shortQuery = sketch(9);
    const previous = v5Graph([
      vanished(1, exact),
      vanished(2, high),
      vanished(3, miss),
      vanished(4, smallQuery, { tokenCount: MIN_TOKENS - 1 }),
      vanished(5, nearQuery),
      vanished(6, kindQuery),
      vanished(7, smallQuery),
      vanished(8, wrongBandQuery),
      vanished(9, passScore),
      vanished(10, failScore),
      vanished(14, shortQuery),
    ]);
    const destination = v5Graph([
      fresh(21, exact),
      fresh(22, high),
      fresh(23, withSharedPrefix(nearQuery, 40, 3)),
      fresh(24, kindQuery, { kind: "method" }),
      fresh(25, smallQuery, { tokenCount: MIN_TOKENS - 1 }),
      fresh(26, [...wrongBandQuery.slice(2), ...wrongBandQuery.slice(0, 2)]),
      fresh(27, withSharedPrefix(passScore, 61, 4)),
      fresh(28, withSharedPrefix(failScore, 60, 5)),
      fresh(29, shortQuery, { minhashBytes: encodeMinhash(shortQuery).subarray(0, 255) }),
    ]);

    const previousStore = new FingerprintStore(previous);
    const destinationStore = new FingerprintStore(destination);
    const freshById = new Map(new GraphStore(destination).getAllNodes().map((node) => [node.id, node]));
    const expected = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 14].flatMap((key) => {
      const baseline = previousStore.get(publicId("function", key));
      if (!baseline) return [];
      const winner = oracleAlias(destinationStore, baseline, "function", freshById);
      return winner ? [{
        aliasId: publicId("function", key),
        canonicalNodeId: winner.nodeId,
        matchMethod: "fingerprint",
        confidence: winner.score,
      }] : [];
    }).sort((left, right) => left.aliasId.localeCompare(right.aliasId));

    restore(previous, destination);
    expect(aliases(destination)).toEqual(expected);
    expect(aliases(destination)).toEqual([
      { aliasId: publicId("function", 1), canonicalNodeId: publicId("function", 21), matchMethod: "fingerprint", confidence: 1 },
      { aliasId: publicId("function", 2), canonicalNodeId: publicId("function", 22), matchMethod: "fingerprint", confidence: 1 },
      { aliasId: publicId("function", 7), canonicalNodeId: publicId("function", 25), matchMethod: "fingerprint", confidence: 1 },
      { aliasId: publicId("function", 9), canonicalNodeId: publicId("function", 27), matchMethod: "fingerprint", confidence: 61 / 64 },
    ]);
    expect(destinationStore.lookup(fingerprint(smallQuery)).map((entry) => entry.nodeId))
      .toEqual([publicId("function", 25)]);
    expect(destinationStore.lookup(fingerprint(wrongBandQuery)).map((entry) => entry.nodeId)).toEqual([]);
    expect(destinationStore.lookup(fingerprint(shortQuery)).map((entry) => entry.nodeId)).toEqual([]);
  });

  it("accepts a runner-up gap of 0.08 and rejects a closer competitor or equal scores", () => {
    const query = sketch(7);
    const previousInside = v5Graph([vanished(1, query)]);
    const inside = v5Graph([fresh(11, query), fresh(12, withSharedPrefix(query, 58, 8))]);
    restore(previousInside, inside);
    expect(aliases(inside)).toEqual([{
      aliasId: publicId("function", 1),
      canonicalNodeId: publicId("function", 11),
      matchMethod: "fingerprint",
      confidence: 1,
    }]);

    const previousOutside = v5Graph([vanished(2, query)]);
    const outside = v5Graph([fresh(21, query), fresh(22, withSharedPrefix(query, 59, 9))]);
    restore(previousOutside, outside);
    expect(aliases(outside)).toEqual([]);

    const previousTie = v5Graph([vanished(3, query)]);
    const tie = v5Graph([fresh(31, query), fresh(32, query)]);
    restore(previousTie, tie);
    expect(aliases(tie)).toEqual([]);
  });

  it("scans destination fingerprints once for many queries and skips the scan when none are eligible", () => {
    const hits = Array.from({ length: 8 }, (_, index) => sketch(20 + index));
    const misses = Array.from({ length: 8 }, (_, index) => sketch(80 + index));
    const previous = v5Graph([
      ...hits.map((minhash, index) => vanished(index + 1, minhash)),
      ...misses.map((minhash, index) => vanished(index + 21, minhash)),
    ]);
    const destination = v5Graph(hits.map((minhash, index) => fresh(index + 41, minhash)));
    const counts = fingerprintScans(destination);
    restore(previous, destination);
    expect(counts.scans).toBe(1);
    expect(counts.neighbourReads).toBe(0);
    expect(aliases(destination)).toHaveLength(8);

    const unmatched = v5Graph(misses.map((minhash, index) => vanished(index + 61, minhash)));
    const emptyHits = v5Graph(hits.map((minhash, index) => fresh(index + 71, minhash)));
    const missCounts = fingerprintScans(emptyHits);
    restore(unmatched, emptyHits);
    expect(missCounts.scans).toBe(1);
    expect(aliases(emptyHits)).toEqual([]);

    const small = v5Graph(hits.map((minhash, index) => vanished(index + 81, minhash, { tokenCount: MIN_TOKENS - 1 })));
    const smallDest = v5Graph(hits.map((minhash, index) => fresh(index + 91, minhash)));
    const smallCounts = fingerprintScans(smallDest);
    restore(small, smallDest);
    expect(smallCounts.scans).toBe(0);
    expect(aliases(smallDest)).toEqual([]);
  });

  it("rescans the destination once per 8_192 eligible queries and keeps global indexes", () => {
    const minhash = sketch(15);
    const destination = v5Graph([fresh(1, minhash)]);
    const queries = Array.from({ length: 8_193 }, () => fingerprint(minhash));
    const counts = fingerprintScans(destination);
    const hits = new Map<number, number>();
    expect(new FingerprintStore(destination).forEachV5BandMatch(queries, (queryIndex) => {
      hits.set(queryIndex, (hits.get(queryIndex) ?? 0) + 1);
    })).toBe(true);
    expect(counts.scans).toBe(2);
    expect(counts.neighbourReads).toBe(0);
    expect(hits.get(8_191)).toBe(1);
    expect(hits.get(8_192)).toBe(1);
    expect(hits.size).toBe(8_193);
    expect([...hits.values()].every((count) => count === 1)).toBe(true);
  });

  it("scans source fingerprints once for unresolved nodes and skips direct-only matches", () => {
    const hits = Array.from({ length: 4 }, (_, index) => sketch(30 + index));
    const misses = Array.from({ length: 4 }, (_, index) => sketch(70 + index));
    const previous = v5Graph([
      ...hits.map((minhash, index) => vanished(index + 1, minhash)),
      ...misses.map((minhash, index) => vanished(index + 11, minhash)),
    ]);
    const destination = v5Graph(hits.map((minhash, index) => fresh(index + 21, minhash)));
    const sourceCounts = fingerprintScans(previous);
    restore(previous, destination);
    expect(sourceCounts.scans).toBe(1);
    expect(sourceCounts.neighbourReads).toBe(0);
    expect(aliases(destination)).toHaveLength(4);

    const kept = sketch(33);
    const directPrevious = v5Graph([
      vanished(41, kept, { file: "src/keep.ts", qualifiedName: "kept", name: "kept" }),
    ]);
    const directDestination = v5Graph([
      fresh(51, sketch(90), { file: "src/keep.ts", qualifiedName: "kept", name: "kept" }),
    ]);
    const directCounts = fingerprintScans(directPrevious);
    restore(directPrevious, directDestination);
    expect(directCounts.scans).toBe(0);
    expect(aliases(directDestination)).toEqual([{
      aliasId: publicId("function", 41),
      canonicalNodeId: publicId("function", 51),
      matchMethod: "qualified-name",
      confidence: 1,
    }]);
  });

  it("uses old alias fallback and lets a direct short fingerprint suppress it", () => {
    const matched = sketch(14);
    const previousFallback = v5Graph(
      [vanished(1, sketch(91)), vanished(2, matched)],
      [{ aliasKey: 1, canonicalKey: 2 }],
    );
    previousFallback.prepare("DELETE FROM fingerprints WHERE node = 1").run();
    const fallbackStore = new FingerprintStore(previousFallback);
    const fallbackAliases = new GraphStore(previousFallback).getAllAliases();
    expect(fallbackStore.get(publicId("function", 1))?.minhash).toEqual(matched);
    expect(fallbackStore.getV5ContinuityBaselines([publicId("function", 1)], fallbackAliases)
      ?.get(publicId("function", 1))).toEqual(fingerprint(matched));

    const fallbackDestination = v5Graph([fresh(12, matched)]);
    restore(previousFallback, fallbackDestination);
    expect(aliases(fallbackDestination)).toEqual([
      {
        aliasId: publicId("function", 1),
        canonicalNodeId: publicId("function", 12),
        matchMethod: "identity",
        confidence: 1,
      },
      {
        aliasId: publicId("function", 2),
        canonicalNodeId: publicId("function", 12),
        matchMethod: "fingerprint",
        confidence: 1,
      },
    ]);

    const previousShort = v5Graph(
      [vanished(3, sketch(92), { tokenCount: MIN_TOKENS - 1 }), vanished(4, matched)],
      [{ aliasKey: 3, canonicalKey: 4 }],
    );
    const shortStore = new FingerprintStore(previousShort);
    const shortAliases = new GraphStore(previousShort).getAllAliases();
    expect(shortStore.get(publicId("function", 3))?.tokenCount).toBe(MIN_TOKENS - 1);
    expect(shortStore.getV5ContinuityBaselines([publicId("function", 3)], shortAliases)
      ?.get(publicId("function", 3))?.tokenCount).toBe(MIN_TOKENS - 1);

    const shortDestination = v5Graph([fresh(14, matched)]);
    restore(previousShort, shortDestination);
    expect(aliases(shortDestination)).toEqual([
      {
        aliasId: publicId("function", 3),
        canonicalNodeId: publicId("function", 14),
        matchMethod: "identity",
        confidence: 1,
      },
      {
        aliasId: publicId("function", 4),
        canonicalNodeId: publicId("function", 14),
        matchMethod: "fingerprint",
        confidence: 1,
      },
    ]);
  });

  it("keeps direct matches ahead of fingerprints and chains historical aliases", () => {
    const body = sketch(11);
    const previous = v5Graph(
      [
        vanished(1, body, { file: "src/keep.ts", qualifiedName: "kept", name: "kept" }),
        vanished(2, body),
        vanished(3, sketch(12)),
      ],
      [{ aliasKey: 99, canonicalKey: 2 }],
    );
    const destination = v5Graph([
      fresh(11, sketch(40), { file: "src/keep.ts", qualifiedName: "kept", name: "kept" }),
      fresh(12, body),
      fresh(13, sketch(12)),
    ]);
    restore(previous, destination);
    expect(aliases(destination)).toEqual([
      {
        aliasId: publicId("function", 1),
        canonicalNodeId: publicId("function", 11),
        matchMethod: "qualified-name",
        confidence: 1,
      },
      {
        aliasId: publicId("function", 2),
        canonicalNodeId: publicId("function", 12),
        matchMethod: "fingerprint",
        confidence: 1,
      },
      {
        aliasId: publicId("function", 3),
        canonicalNodeId: publicId("function", 13),
        matchMethod: "fingerprint",
        confidence: 1,
      },
      {
        aliasId: publicId("function", 99),
        canonicalNodeId: publicId("function", 12),
        matchMethod: "identity",
        confidence: 1,
      },
    ].sort((left, right) => left.aliasId.localeCompare(right.aliasId)));
  });

  it("rolls back alias writes when a matched destination fingerprint is invalid", () => {
    const query = sketch(13);
    const previous = v5Graph([
      vanished(1, query, { file: "src/keep.ts", qualifiedName: "kept", name: "kept" }),
      vanished(2, query),
    ]);
    const destination = v5Graph(
      [
        fresh(11, sketch(40), { file: "src/keep.ts", qualifiedName: "kept", name: "kept" }),
        fresh(12, query),
      ],
      [{ aliasKey: 99, canonicalKey: 11 }],
    );
    withIgnoredChecks(destination, () => {
      destination.prepare("UPDATE fingerprints SET token_count = -1 WHERE node = 12").run();
    });
    expect(aliases(destination)).toEqual([{
      aliasId: publicId("function", 99),
      canonicalNodeId: publicId("function", 11),
      matchMethod: "identity",
      confidence: 1,
    }]);
    expect(() => destination.transaction(() => restore(previous, destination))).toThrow("Invalid fingerprint");
    expect(aliases(destination)).toEqual([{
      aliasId: publicId("function", 99),
      canonicalNodeId: publicId("function", 11),
      matchMethod: "identity",
      confidence: 1,
    }]);
  });
});
