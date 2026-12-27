import { expect, it } from "vitest";
import { openSqlite } from "../db/sqlite.js";
import { installV5GraphViews } from "../db/v5.js";

function dictionaries() {
  const db = openSqlite(":memory:");
  db.exec("ATTACH DATABASE ':memory:' AS base");
  for (const name of ["languages", "node_kinds", "edge_kinds", "provenances", "resolution_methods", "unresolved_reasons", "unresolved_names"]) {
    db.exec(`CREATE TABLE main.${name}(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE) STRICT;
      CREATE TABLE base.${name}(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE) STRICT;`);
  }
  return db;
}

it("joins edge codes from both publications without expanding every combination of their unions", () => {
  const db = dictionaries();
  try {
    db.exec(`INSERT INTO base.node_kinds VALUES (1, 'function');
      INSERT INTO main.node_kinds VALUES (2, 'method');
      INSERT INTO base.edge_kinds VALUES (3, 'calls');
      INSERT INTO main.provenances VALUES (4, 'resolved');
      INSERT INTO base.resolution_methods VALUES (5, 'import');`);
    db.pragma("query_only = ON");
    installV5GraphViews(db, [], true);
    expect(db.prepare("PRAGMA query_only").get()).toEqual({ query_only: 1 });

    // One edge has five dictionary joins, including two aliases of node_kinds.
    const sql = `SELECT src.name, dst.name AS target, k.name AS kind, p.name AS provenance, m.name AS method
      FROM temp.v5_node_kinds src, temp.v5_node_kinds dst, temp.v5_edge_kinds k,
        temp.v5_provenances p, temp.v5_resolution_methods m
      WHERE src.id = ? AND dst.id = ? AND k.id = 3 AND p.id = 4 AND m.id = 5`;
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(1, 2) as { detail: string }[];
    // An unfenced join can expand into 2^5 branches. Allow different planner shapes.
    expect(plan.filter(row => row.detail.includes("UNION ALL")).length).toBeLessThan(16);
    const query = db.prepare(sql);
    expect(query.all(1, 2)).toEqual([{ name: "function", target: "method", kind: "calls", provenance: "resolved", method: "import" }]);
    expect(query.all(2, 1)).toEqual([{ name: "method", target: "function", kind: "calls", provenance: "resolved", method: "import" }]);
  } finally { db.close(); }
});

it("keeps large dictionaries and source-derived names directly searchable on both sides", () => {
  const db = dictionaries();
  try {
    db.exec(`WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM ids WHERE i < 256)
      INSERT INTO base.node_kinds SELECT i, 'kind-' || i FROM ids;
      INSERT INTO main.node_kinds VALUES (257, 'new');
      INSERT INTO main.unresolved_names VALUES (1, 'local');
      INSERT INTO base.unresolved_names VALUES (2, 'other');`);
    installV5GraphViews(db, [], true);
    for (const [table, id, name] of [["node_kinds", 256, "kind-256"], ["node_kinds", 257, "new"],
      ["unresolved_names", 1, "local"], ["unresolved_names", 2, "other"]] as const) {
      const sql = `SELECT name FROM temp.v5_${table} WHERE id = ?`;
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(id) as { detail: string }[];
      expect(plan.some(row => row.detail.startsWith("MATERIALIZE"))).toBe(false);
      expect(db.prepare(sql).all(id)).toEqual([{ name }]);
    }
  } finally { db.close(); }
});
