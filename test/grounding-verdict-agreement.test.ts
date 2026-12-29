/** Compare the public drift API with direct graph resolution on real edits.
 * Reading either verdict must leave the historical Markdown baseline intact. */
import { currentGraphPath } from "../src/graph/storage.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MexConfig } from "../src/types.js";
import { runDriftCheck } from "../src/index.js";
import { openGraphDatabase } from "../src/graph/db/database.js";
import { createGraphEngine } from "../src/graph/engine-impl.js";
import { FingerprintStore } from "../src/graph/fingerprint-store.js";
import { serializeFingerprint } from "../src/graph/fingerprint.js";
import { MinHashReconciler } from "../src/graph/reconcile-engine.js";
import { captureGroundingBaselines, loadGroundingRuntime, previewGroundingBaseline, refreshGroundingBaselines } from "../src/graph/runtime.js";
import { extractGroundings, writeGroundings } from "../src/markdown.js";
import { createGroundingGraph } from "../src/wiki/grounding/adapter.js";
import { resolveGrounding } from "../src/wiki/grounding/resolve.js";
import { groundingVerdict, type GroundingVerdict } from "../src/wiki/grounding/verdict.js";
import { parseWikiMarkdown } from "../src/wiki/markdown/codec.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SOURCE = `export function calculateOrderTotal(items: number[]): number {
  const subtotal = items.reduce((sum, item) => sum + item, 0);
  const tax = subtotal * 0.18;
  const taxed = subtotal + tax;
  const count = items.length;
  const heavy = count > 20;
  const label = heavy ? "bulk" : "standard";
  const shipping = label === "bulk" ? 0 : 75;
  return taxed + shipping;
}

export function formatReceipt(lines: string[]): string {
  return lines.map((line) => line.trim()).join(", ");
}
`;

const FACT = "calculateOrderTotal sets `tax` to `subtotal * 0.18`.";
const ENTITY_ID = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAA";

const EDITS: Array<{ name: string; edit: (source: string) => string; expected: GroundingVerdict }> = [
  { name: "unchanged", edit: (source) => source, expected: "fresh" },
  {
    name: "comment-only",
    edit: (source) => source.replace("const tax = subtotal * 0.18;", "const tax = subtotal * 0.18; // GST"),
    expected: "fresh",
  },
  {
    name: "formatting",
    edit: (source) => source.replace("const tax = subtotal * 0.18;", "const tax = subtotal * 0.18"),
    expected: "fresh",
  },
  {
    name: "changed away from the fact",
    edit: (source) => source.replace('? 0 : 75;', '? 0 : 95;'),
    expected: "changed-nearby",
  },
  {
    name: "behaviour change",
    edit: (source) => source.replace("subtotal * 0.18", "subtotal * 0.21"),
    expected: "changed",
  },
  {
    name: "rename",
    edit: (source) => source.replace("calculateOrderTotal", "computeOrderTotal"),
    expected: "moved",
  },
  {
    name: "rename plus literal change",
    edit: (source) => source.replace("calculateOrderTotal", "computeOrderTotal").replace("subtotal * 0.18", "subtotal * 0.21"),
    expected: "changed",
  },
  {
    name: "deleted",
    edit: (source) => source.slice(source.indexOf("export function formatReceipt")),
    expected: "missing",
  },
];

interface Fixture {
  root: string;
  source: string;
  scaffold: string;
  config: MexConfig;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "mex-verdict-agreement-"));
  roots.push(root);
  const source = join(root, "src", "orders.ts");
  const scaffold = join(root, ".mex", "context", "orders.md");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".mex", "context"), { recursive: true });
  writeFileSync(join(root, ".mex", "ROUTER.md"), "# Router\n");
  writeFileSync(join(root, "CLAUDE.md"), "Read `.mex/ROUTER.md` before starting.\n");
  const today = new Date().toISOString().slice(0, 10);
  writeFileSync(scaffold, [
    "---", "name: orders", "description: Order totals.", `last_updated: ${today}`,
    "mex:", `  id: ${ENTITY_ID}`, "  type: pattern", "  status: promoted", "---", "", "# Order totals", "", FACT, "",
  ].join("\n"));
  writeFileSync(source, SOURCE);
  return { root, source, scaffold, config: { projectRoot: root, scaffoldRoot: join(root, ".mex"), aiTools: ["claude"] } };
}

async function build(root: string): Promise<void> {
  const engine = createGraphEngine({ rootDir: root });
  await engine.build();
  engine.close();
}

/** Ground the entity to `calculateOrderTotal` and record its baseline. */
async function ground(fx: Fixture, symbol = "calculateOrderTotal"): Promise<void> {
  const runtime = await loadGroundingRuntime(fx.config);
  try {
    const node = runtime!.graph.searchNodes(symbol).find((entry) => entry.kind === "function")!;
    const fingerprint = runtime!.reconciler.getFingerprint(node.id)!;
    writeFileSync(fx.scaffold, writeGroundings(readFileSync(fx.scaffold, "utf-8"), [{
      node: node.id,
      fingerprint: serializeFingerprint(fingerprint),
    }]));
    refreshGroundingBaselines(fx.config, [fx.scaffold], runtime!);
  } finally {
    runtime!.close();
  }
}

/** The verdict `check` reports for the entity's one link, with the entity it names. */
async function checkVerdict(fx: Fixture): Promise<{ verdict: GroundingVerdict | "silent"; entity?: string }> {
  const report = await runDriftCheck(fx.config, { graphWarning: () => {} });
  const found = report.issues.filter((issue) => issue.code.startsWith("GROUNDING_"));
  const withVerdict = found.find((issue) => issue.verdict !== undefined);
  return withVerdict === undefined
    ? { verdict: "silent" }
    : { verdict: withVerdict.verdict!, ...(withVerdict.entity ? { entity: withVerdict.entity.id } : {}) };
}

function graphVerdict(fx: Fixture) {
  const parsed = parseWikiMarkdown({ path: "context/orders.md", text: readFileSync(fx.scaffold, "utf-8") });
  const entity = parsed.entities[0]!.entity;
  const dbPath = currentGraphPath(fx.root);
  const db = openGraphDatabase(dbPath, { readOnly: true, immutable: true });
  const engine = createGraphEngine({ rootDir: fx.root });
  try {
    const graph = createGroundingGraph(engine, new MinHashReconciler(new FingerprintStore(db)), db, { projectRoot: fx.root });
    const resolution = resolveGrounding(entity.groundsTo[0]!, graph, { fact: `${entity.title}\n\n${entity.body}` });
    return { ...groundingVerdict(resolution), health: resolution.health };
  } finally {
    engine.close();
    db.close();
  }
}

describe("the public drift API and graph resolver agree on code links", () => {
  it.each(EDITS)("$name: both say $expected", async ({ edit, expected }) => {
    const fx = fixture();
    await build(fx.root);
    await ground(fx);
    writeFileSync(fx.source, edit(SOURCE));
    await build(fx.root);

    const before = readFileSync(fx.scaffold, "utf8");
    const check = await checkVerdict(fx);
    const graph = graphVerdict(fx);
    expect(graph.verdict).toBe(expected);
    // Reconciliation can verify a moved or nearby change as still healthy.
    const health: Record<string, string> = { "changed-nearby": "fresh", moved: "fresh" };
    expect(graph.health).toBe(health[expected] ?? expected);
    expect(check.verdict === "silent" ? "fresh" : check.verdict).toBe(expected);
    if (check.verdict !== "silent") expect(check.entity).toBe(ENTITY_ID);
    expect(readFileSync(fx.scaffold, "utf8")).toBe(before);
  }, 60_000);

  it("h018: both flag QUERY added to the complete CORS default list", async () => {
    const fx = fixture();
    const before = "export function cors() {\n  const origin = '*'\n  const methods = [\n    'GET',\n    'HEAD',\n    'PUT',\n    'POST',\n    'DELETE',\n    'PATCH',\n  ]\n  return { origin, methods }\n}\n";
    const fact = "cors() defaults to origin '*' and to allowing the methods GET, HEAD, PUT, POST, DELETE and PATCH.";
    writeFileSync(fx.source, before);
    writeFileSync(fx.scaffold, readFileSync(fx.scaffold, "utf8").replace(FACT, fact));
    await build(fx.root);
    await ground(fx, "cors");
    writeFileSync(fx.source, before.replace("    'PATCH',", "    'PATCH',\n    'QUERY',"));
    await build(fx.root);
    expect((await checkVerdict(fx)).verdict).toBe("changed");
    expect(graphVerdict(fx)).toMatchObject({ verdict: "changed", health: "changed" });
  }, 60_000);

});

async function preview(fx: Fixture) {
  const runtime = await loadGroundingRuntime(fx.config);
  try {
    const [link] = extractGroundings(readFileSync(fx.scaffold, "utf8"));
    return previewGroundingBaseline(fx.config, ".mex/context/orders.md", link!.node, runtime!);
  } finally {
    runtime!.close();
  }
}

describe("reviewing a legacy grounding against the graph", () => {
  it("keeps a changed link flagged through preview until its new baseline is accepted", async () => {
    const fx = fixture();
    await build(fx.root);
    await ground(fx);
    writeFileSync(fx.source, SOURCE.replace("subtotal * 0.18", "subtotal * 0.21"));
    await build(fx.root);
    expect((await checkVerdict(fx)).verdict).toBe("changed");

    const before = readFileSync(fx.scaffold, "utf8");
    const review = await preview(fx);
    expect(review?.newBody).toContain("subtotal * 0.21");
    expect(readFileSync(fx.scaffold, "utf8")).toBe(before);
    expect((await checkVerdict(fx)).verdict).toBe("changed");

    // A reviewed edit must be previewed again before its new evidence can be accepted.
    writeFileSync(fx.scaffold, before.replace("subtotal * 0.18", "subtotal * 0.21"));
    const revised = await preview(fx);
    expect(revised!.acceptance.contentHash).not.toBe(review!.acceptance.contentHash);
    const result = await captureGroundingBaselines(fx.config, { acceptedGroundings: [revised!.acceptance] });
    expect(result).toEqual({ captured: 1, skipped: 0 });
    expect((await checkVerdict(fx)).verdict).toBe("silent");
  }, 60_000);

  it("identifies the new node after a rename and verifies the updated link", async () => {
    const fx = fixture();
    await build(fx.root);
    await ground(fx);
    const [old] = extractGroundings(readFileSync(fx.scaffold, "utf8"));
    writeFileSync(fx.source, SOURCE.replace("calculateOrderTotal", "computeOrderTotal"));
    await build(fx.root);

    const moved = graphVerdict(fx);
    expect(moved.verdict).toBe("moved");
    expect(moved.resolvedNode).not.toBe(old!.node);
    // Bind the reviewed claim to the new node and its exact current body.
    // A fingerprint alone can inherit the pre-rename baseline from the cache.
    const runtime = await loadGroundingRuntime(fx.config);
    try {
      const node = runtime!.graph.getNode(moved.resolvedNode!)!;
      expect(node.name).toBe("computeOrderTotal");
      const fingerprint = serializeFingerprint(runtime!.reconciler.getFingerprint(node.id)!);
      const reviewed = readFileSync(fx.scaffold, "utf8").replace("calculateOrderTotal", "computeOrderTotal");
      writeFileSync(fx.scaffold, writeGroundings(reviewed, [{ node: node.id, fingerprint, bodyHash: node.bodyHash! }]));
    } finally {
      runtime!.close();
    }
    expect(extractGroundings(readFileSync(fx.scaffold, "utf8"))[0]!.node).toBe(moved.resolvedNode);
    expect((await checkVerdict(fx)).verdict).toBe("silent");
  }, 60_000);

  it("refuses to preview a missing link and writes nothing", async () => {
    const fx = fixture();
    await build(fx.root);
    await ground(fx);
    writeFileSync(fx.source, SOURCE.slice(SOURCE.indexOf("export function formatReceipt")));
    await build(fx.root);
    const before = readFileSync(fx.scaffold, "utf8");
    expect(await preview(fx)).toBeNull();
    expect((await checkVerdict(fx)).verdict).toBe("missing");
    expect(readFileSync(fx.scaffold, "utf8")).toBe(before);
  }, 60_000);
});
