/**
 * Legacy scaffolds can have groundings both at the root and under mex (#226).
 * Keep the union readable by drift checks and the upgrade preview, without
 * assigning file-level evidence to the wrong section or changing a user's file.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import type { Grounding, MexConfig } from "../src/types.js";
import { extractGroundings, writeGroundings } from "../src/markdown.js";
import { runDriftCheckWithGraphStatus } from "../src/drift/index.js";
import { createGraphEngine } from "../src/graph/engine-impl.js";
import { loadGroundingRuntime } from "../src/graph/runtime.js";
import { serializeFingerprint } from "../src/graph/fingerprint.js";
import { runDriftCheck } from "../src/index.js";
import { readLegacyScaffold } from "../src/upgrade/legacy-reader.js";
import { convertLegacy } from "../src/upgrade/convert-legacy.js";
import { parseWikiMarkdown } from "../src/wiki/markdown/codec.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NODE_A = "function:1c9d4b7e2f5a8036c4e1b9d7a2f60358";
const NODE_B = "function:a3f8c21d9e4b7f60a1c2d3e4f5061728";
const A: Grounding = { node: NODE_A, fingerprint: "mh:64:4b1c7e29", bodyHash: "a".repeat(64) };
const B: Grounding = { node: NODE_B, fingerprint: "mh:64:9f2a4c6e", bodyHash: "b".repeat(64) };

const ARCH_ID = "mx_01KR2E4K002H3ZYA9G0C4XV531";
const INGEST_ID = "mx_01KR2E4K002H3ZYA9G0C4XV532";
const ROUTING_ID = "mx_01KR2E4K002H3ZYA9G0C4XV533";
const CONV_ID = "mx_01KR2E4K002H3ZYA9G0C4XV534";
const ERRORS_ID = "mx_01KR2E4K002H3ZYA9G0C4XV535";
const PATTERN_ID = "mx_01KR2E4K002H3ZYA9G0C4XV536";

function yamlList(key: string, groundings: readonly Grounding[], indent = ""): string {
  if (groundings.length === 0) return `${indent}${key}: []\n`;
  return `${indent}${key}:\n` + groundings.map((entry) =>
    `${indent}  - node: ${entry.node}\n${indent}    fingerprint: ${entry.fingerprint}\n` +
    (entry.bodyHash === undefined ? "" : `${indent}    bodyHash: ${entry.bodyHash}\n`)).join("");
}

/** Hono's `architecture.md` shape: root groundings, then a `mex:` map added by migration. */
function mixedDoc(root: readonly Grounding[], mex: readonly Grounding[] | null, id = ARCH_ID): string {
  return "---\nname: architecture\n# authored comment, kept byte for byte\ndescription: \"How it fits\"\n" +
    yamlList("grounds_to", root) +
    "last_updated: 2026-09-21\n" +
    `mex:\n  id: ${id}\n  type: architecture\n  status: promoted\n  revision: 2\n` +
    (mex === null ? "" : yamlList("grounds_to", mex, "  ")) +
    "---\n\n# Architecture\n\nBody prose.\n";
}

const SECTION_PROSE =
  "Prose enough to clear the threshold, over several lines of it here.\n" +
  "A second line of prose that carries several more words along with it.\n" +
  "And a third line of prose to be certain the bar is cleared.\n";

describe("extractGroundings reads both stores (#226)", () => {
  it("reads a root-only file", () => {
    const text = `---\nname: x\n${yamlList("grounds_to", [A, B])}---\n\n# X\n`;
    expect(extractGroundings(text).map((entry) => entry.node)).toEqual([NODE_A, NODE_B]);
  });

  it("reads a mex-only file", () => {
    expect(extractGroundings(mixedDoc([], [A])).map((entry) => entry.node)).toEqual([NODE_A]);
  });

  it("reads the union of a mixed file, mex entries first", () => {
    expect(extractGroundings(mixedDoc([B], [A])).map((entry) => entry.node)).toEqual([NODE_A, NODE_B]);
    // Hono's own shape: root groundings beside a `mex:` map that has none.
    expect(extractGroundings(mixedDoc([A, B], null)).map((entry) => entry.node)).toEqual([NODE_A, NODE_B]);
  });

  it("deduplicates a node both stores carry identically", () => {
    expect(extractGroundings(mixedDoc([A, B], [A]))).toEqual([A, B]);
  });

  it("returns the mex entry for a node the two stores ground differently", () => {
    const stale = { ...A, bodyHash: "c".repeat(64) };
    expect(extractGroundings(mixedDoc([stale, B], [A]))).toEqual([A, B]);
  });

  it("keeps one store's entries when the other is malformed", () => {
    const text = mixedDoc([], [A]).replace("grounds_to: []\n", "grounds_to:\n  - node: 42\n");
    expect(extractGroundings(text)).toEqual([A]);
  });
});

describe("writeGroundings consolidates a mixed file (#226)", () => {
  it("moves root entries under mex.grounds_to, removes the root key, and touches nothing else", () => {
    const before = mixedDoc([A, B], null);
    const after = writeGroundings(before, extractGroundings(before));

    const frontmatter = YAML.parse(after.split("---\n")[1]!) as Record<string, unknown>;
    expect(frontmatter["grounds_to"]).toBeUndefined();
    expect((frontmatter["mex"] as Record<string, unknown>)["grounds_to"]).toEqual([A, B]);
    expect(extractGroundings(after)).toEqual([A, B]);

    // Everything outside the two keys is byte-identical.
    const strip = (text: string) => text
      .replace(/^grounds_to:\n(?: {2}.*\n)*/m, "")
      .replace(/^ {2}grounds_to:\n(?: {4}.*\n)*/m, "");
    expect(strip(after)).toBe(strip(before));
    expect(after).toContain("# authored comment, kept byte for byte\n");

    // A second write of the same set is a no-op.
    expect(writeGroundings(after, extractGroundings(after))).toBe(after);
  });

  it("merges into an existing mex.grounds_to and drops an identical root duplicate", () => {
    const before = mixedDoc([A, B], [A]);
    const after = writeGroundings(before, extractGroundings(before));
    expect(after).not.toMatch(/^grounds_to:/m);
    expect((after.match(/grounds_to:/g) ?? []).length).toBe(1);
    expect(extractGroundings(after)).toEqual([A, B]);
  });

  it("removes an empty root list beside a mex map", () => {
    const before = mixedDoc([], [A]);
    const after = writeGroundings(before, [A]);
    expect(after).not.toMatch(/^grounds_to:/m);
    expect(after.replace(/^grounds_to: \[\]\n/m, "")).toBe(before.replace(/^grounds_to: \[\]\n/m, ""));
  });

  it("keeps a conflicting root entry at the root, and moves the rest", () => {
    const stale = { ...A, bodyHash: "c".repeat(64) };
    const before = mixedDoc([stale, B], [A]);
    const after = writeGroundings(before, extractGroundings(before));
    const frontmatter = YAML.parse(after.split("---\n")[1]!) as Record<string, unknown>;
    expect(frontmatter["grounds_to"]).toEqual([stale]);
    expect((frontmatter["mex"] as Record<string, unknown>)["grounds_to"]).toEqual([A, B]);
    expect(writeGroundings(after, extractGroundings(after))).toBe(after);
  });

  it("consolidates a CRLF file whose root key is the last frontmatter key", () => {
    const before = ("---\nname: x\nmex:\n  id: " + ARCH_ID + "\n  type: pattern\n  status: promoted\n" +
      yamlList("grounds_to", [A]) + "---\n\n# X\n").replace(/\n/g, "\r\n");
    const after = writeGroundings(before, extractGroundings(before));
    expect(after).not.toMatch(/^grounds_to:/m);
    expect(after).not.toMatch(/(?<!\r)\n/);
    expect(extractGroundings(after)).toEqual([A]);
    expect(after.endsWith("---\r\n\r\n# X\r\n")).toBe(true);
  });
});

describe("the Markdown reader attaches root groundings to the file-level entity only (#226)", () => {
  const multi = (rootGroundings: readonly Grounding[]) =>
    "---\nname: architecture\n" + yamlList("grounds_to", rootGroundings) +
    `mex:\n  id: ${ARCH_ID}\n  type: architecture\n  status: promoted\n  revision: 1\n---\n\n# Architecture\n\nIntro.\n\n` +
    `<!-- mex:entity\nid: ${INGEST_ID}\ntype: component\nstatus: promoted\nrevision: 1\n-->\n## Ingest\n\n${SECTION_PROSE}\n` +
    `<!-- mex:entity\nid: ${ROUTING_ID}\ntype: component\nstatus: promoted\nrevision: 1\n-->\n## Routing\n\n${SECTION_PROSE}`;

  it("gives the file-level entity the root groundings and every section none", () => {
    const parsed = parseWikiMarkdown({ path: "context/architecture.md", text: multi([A, B]) });
    const byId = new Map(parsed.entities.map((entry) => [entry.entity.id as string, entry.entity]));
    expect(byId.get(ARCH_ID)!.groundsTo.map((entry) => entry.node)).toEqual([NODE_A, NODE_B]);
    expect(byId.get(INGEST_ID)!.groundsTo).toEqual([]);
    expect(byId.get(ROUTING_ID)!.groundsTo).toEqual([]);
    expect(parsed.diagnostics.map((entry) => [entry.code, entry.severity])).toEqual([["GROUNDING_MIXED_SHAPE", "info"]]);
  });

  it("warns on a same-node conflict and keeps the mex entry", () => {
    const stale = { ...A, bodyHash: "c".repeat(64) };
    const text = multi([stale]).replace("  revision: 1\n---", "  revision: 1\n" + yamlList("grounds_to", [A], "  ") + "---");
    const parsed = parseWikiMarkdown({ path: "context/architecture.md", text });
    const fileLevel = parsed.entities.find((entry) => entry.entity.id === ARCH_ID)!;
    expect(fileLevel.entity.groundsTo).toEqual([A]);
    expect(parsed.diagnostics.map((entry) => [entry.code, entry.severity])).toEqual([["GROUNDING_MIXED_SHAPE", "warning"]]);
  });

  it("never attaches a root grounding in a file with only section entities", () => {
    const text = "---\nname: risks\n" + yamlList("grounds_to", [A]) + "---\n\n# Risks\n\n" +
      `<!-- mex:entity\nid: ${INGEST_ID}\ntype: risk\nstatus: promoted\nrevision: 1\n-->\n## One\n\n${SECTION_PROSE}`;
    const parsed = parseWikiMarkdown({ path: "context/risks.md", text });
    expect(parsed.entities).toHaveLength(1);
    expect(parsed.entities[0]!.entity.groundsTo).toEqual([]);
    expect(parsed.legacy.groundsTo).toHaveLength(1);
  });

  it("drops a malformed root entry rather than the entity beside it", () => {
    const text = multi([A]).replace(`fingerprint: ${A.fingerprint}`, "fingerprint: not-a-fingerprint");
    const parsed = parseWikiMarkdown({ path: "context/architecture.md", text });
    expect(parsed.entities.map((entry) => entry.entity.id)).toContain(ARCH_ID);
    expect(parsed.entities.find((entry) => entry.entity.id === ARCH_ID)!.entity.groundsTo).toEqual([]);
  });
});

describe("upgrade preview preserves mixed grounding evidence (#226)", () => {
  function preview(text: string) {
    const root = mkdtempSync(join(tmpdir(), "mex-226-upgrade-"));
    roots.push(root);
    mkdirSync(join(root, ".mex", "context"), { recursive: true });
    const path = join(root, ".mex", "context", "architecture.md");
    writeFileSync(path, text);
    const snapshot = readLegacyScaffold(root);
    const conversion = convertLegacy(snapshot, "2026-12-29");
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(existsSync(join(root, ".mex", "wiki.db"))).toBe(false);
    return { snapshot, conversion };
  }

  it("carries each distinct node once without rewriting either store", () => {
    const { snapshot, conversion } = preview(mixedDoc([A, B], [A]));
    expect(snapshot.complete).toBe(true);
    expect(conversion.issues).toEqual([]);
    expect(conversion.candidates).toHaveLength(1);
    const checks = conversion.candidates[0]!.entry.mex.checks.filter(check => check.kind === "legacy-grounding");
    expect(checks).toMatchObject([A, B].map(({ node, fingerprint, bodyHash }) => ({
      target: { node }, saw: { fingerprint, bodyHash },
    })));
  });

  it.each([
    { name: "malformed", root: { ...B, fingerprint: "not-a-fingerprint" }, code: "LEGACY_INVALID_GROUNDING", severity: "error" },
    { name: "conflicting", root: { ...A, bodyHash: "c".repeat(64) }, code: "GROUNDING_MIXED_SHAPE", severity: "warning" },
  ])("blocks a partial conversion with a $name root entry", ({ root, code, severity }) => {
    const { snapshot, conversion } = preview(mixedDoc([root], [A]));
    expect(snapshot.complete).toBe(false);
    expect(snapshot.diagnostics).toContainEqual({ path: ".mex/context/architecture.md", code, severity });
    expect(conversion.candidates).toEqual([]);
    expect(conversion.issues).toEqual([{ code: "INCOMPLETE_LEGACY_INPUT", path: ".mex" }]);
  });
});

describe("check reports the split without a graph (#226)", () => {
  it("is info for a plain split and a warning for a same-node conflict", async () => {
    const root = mkdtempSync(join(tmpdir(), "mex-226-shape-"));
    roots.push(root);
    const scaffoldRoot = join(root, ".mex");
    mkdirSync(join(scaffoldRoot, "context"), { recursive: true });
    writeFileSync(join(scaffoldRoot, "ROUTER.md"), "# Router\n");
    writeFileSync(join(scaffoldRoot, "context", "architecture.md"), mixedDoc([B], [A]));
    writeFileSync(join(scaffoldRoot, "context", "conventions.md"),
      mixedDoc([{ ...A, bodyHash: "c".repeat(64) }], [A], CONV_ID).replace("name: architecture", "name: conventions"));
    writeFileSync(join(scaffoldRoot, "context", "stack.md"), mixedDoc([], [A], PATTERN_ID).replace("name: architecture", "name: stack"));

    const report = await runDriftCheck({ projectRoot: root, scaffoldRoot, aiTools: [] }, { graphWarning: () => {} });
    const shape = report.issues.filter((issue) => issue.code === "GROUNDING_MIXED_SHAPE");
    expect(shape.map((issue) => [issue.file, issue.severity]).sort()).toEqual([
      [".mex/context/architecture.md", "info"],
      [".mex/context/conventions.md", "warning"],
    ]);
    expect(shape.find((issue) => issue.severity === "warning")!.message).toContain(NODE_A);
    expect(shape.find((issue) => issue.file === ".mex/context/architecture.md")).toMatchObject({
      entity: { id: ARCH_ID, title: "architecture" },
    });
    expect(shape.find((issue) => issue.file === ".mex/context/conventions.md")).toMatchObject({
      entity: { id: CONV_ID, title: "conventions" },
    });
    for (const issue of shape) {
      expect(issue.message).toContain("entity:");
      expect(issue.message).toContain("Review");
      expect(issue.message).not.toContain("keep one entry");
      expect(issue.message).not.toContain("delete the other");
      expect(issue.message).not.toContain("keep the right one");
    }
  });

  it("keeps the ordinary consolidation note when a mixed file has no file-level entity id", async () => {
    const root = mkdtempSync(join(tmpdir(), "mex-226-shape-unowned-"));
    roots.push(root);
    const scaffoldRoot = join(root, ".mex");
    mkdirSync(join(scaffoldRoot, "context"), { recursive: true });
    writeFileSync(join(scaffoldRoot, "ROUTER.md"), "# Router\n");
    writeFileSync(join(scaffoldRoot, "context", "legacy.md"),
      "---\nname: legacy\n" + yamlList("grounds_to", [B]) +
      "mex:\n  type: architecture\n  status: promoted\n" + yamlList("grounds_to", [A], "  ") +
      "---\n\n# Legacy\n");

    const report = await runDriftCheck({ projectRoot: root, scaffoldRoot, aiTools: [] }, { graphWarning: () => {} });
    const shape = report.issues.filter((issue) => issue.code === "GROUNDING_MIXED_SHAPE");
    expect(shape).toHaveLength(1);
    expect(shape[0]!.entity).toBeUndefined();
    expect(shape[0]!.message).toContain("keep one entry per node under `mex.grounds_to`");
  });
});

// -- Against a real graph -----------------------------------------------------

const APP = `export function compose(middleware: Array<(next: () => number) => number>): () => number {
  let index = -1;
  const dispatch = (i: number): number => {
    if (i <= index) throw new Error("next() called multiple times");
    index = i;
    const handler = middleware[i];
    return handler ? handler(() => dispatch(i + 1)) : 0;
  };
  return () => dispatch(0);
}

export function errorHandler(error: Error): { status: number; body: string } {
  // Unknown errors are reported as a generic 500.
  const status = error.name === "HTTPException" ? 400 : 500;
  return { status, body: status === 500 ? "Internal Server Error" : error.message };
}
`;

interface Project { root: string; config: MexConfig; scaffoldRoot: string }

function project(prefix: string): Project {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".mex", "context"), { recursive: true });
  mkdirSync(join(root, ".mex", "patterns"), { recursive: true });
  writeFileSync(join(root, ".mex", "ROUTER.md"), "# Router\n");
  writeFileSync(join(root, "src", "app.ts"), APP);
  const scaffoldRoot = join(root, ".mex");
  return { root, scaffoldRoot, config: { projectRoot: root, scaffoldRoot, aiTools: [] } };
}

async function buildGraph(root: string): Promise<void> {
  const engine = createGraphEngine({ rootDir: root });
  await engine.build();
  engine.close();
}

/** Graph-derived grounding for one symbol, as setup's population agent copies it. */
async function groundingFor(config: MexConfig, symbol: string, withBodyHash: boolean): Promise<Grounding> {
  const runtime = await loadGroundingRuntime(config);
  try {
    const node = runtime!.graph.searchNodes(symbol).find((entry) => entry.kind === "function" && entry.name === symbol)!;
    const fingerprint = serializeFingerprint(runtime!.reconciler.getFingerprint(node.id)!);
    return withBodyHash ? { node: node.id, fingerprint, bodyHash: node.bodyHash! } : { node: node.id, fingerprint };
  } finally {
    runtime!.close();
  }
}

const multiEntityDoc = (name: string, type: string, rootGroundings: readonly Grounding[], ids: readonly string[] | null) =>
  `---\nname: ${name}\ndescription: "${name}"\n` + yamlList("grounds_to", rootGroundings) + "last_updated: 2026-09-21\n" +
  (ids === null ? "" : `mex:\n  id: ${ids[0]}\n  type: ${type}\n  status: promoted\n  revision: 2\n`) +
  `---\n\n# ${name}\n\nIntro.\n\n` +
  (ids === null ? "" : `<!-- mex:entity\nid: ${ids[1]}\ntype: ${type === "architecture" ? "component" : type}\nstatus: promoted\nrevision: 1\n-->\n`) +
  `## First\n\n${SECTION_PROSE}\n` +
  (ids === null ? "" : `<!-- mex:entity\nid: ${ids[2]}\ntype: ${type === "architecture" ? "component" : type}\nstatus: promoted\nrevision: 1\n-->\n`) +
  `## Second\n\n${SECTION_PROSE}`;

describe("a setup-shaped scaffold against a real graph (#226)", () => {
  it("check reports drift on root groundings in mixed files, as the issue's compose()/errorHandler scenario", async () => {
    const p = project("mex-226-check-");
    await buildGraph(p.root);
    const compose = await groundingFor(p.config, "compose", true);
    const errorHandler = await groundingFor(p.config, "errorHandler", true);

    // The pattern grounds compose() under mex.grounds_to; architecture.md and
    // conventions.md carry setup's root groundings beside their `mex:` maps.
    writeFileSync(join(p.scaffoldRoot, "patterns", "compose.md"),
      `---\nname: compose\nmex:\n  id: ${PATTERN_ID}\n  type: pattern\n  status: promoted\n  revision: 1\n` +
      yamlList("grounds_to", [compose], "  ") + "---\n\n# Compose\n\nHow middleware composes.\n");
    writeFileSync(join(p.scaffoldRoot, "context", "architecture.md"),
      multiEntityDoc("architecture", "architecture", [compose], [ARCH_ID, INGEST_ID, ROUTING_ID]));
    writeFileSync(join(p.scaffoldRoot, "context", "conventions.md"),
      multiEntityDoc("conventions", "convention", [errorHandler], [CONV_ID, ERRORS_ID, "mx_01KR2E4K002H3ZYA9G0C4XV537"]));

    const clean = await runDriftCheckWithGraphStatus(p.config, { graphWarning: () => {} });
    expect(clean.graphStatus?.status).toBe("fresh");
    expect(clean.issues.filter((issue) => issue.code === "GROUNDING_DRIFT")).toEqual([]);

    // Body edit in compose(), comment-only edit inside errorHandler().
    writeFileSync(join(p.root, "src", "app.ts"), APP
      .replace("if (i <= index) throw", "if (i < index + 1) throw")
      .replace("reported as a generic 500", "reported as an opaque 500"));
    (await loadGroundingRuntime(p.config))!.close();

    const drifted = await runDriftCheckWithGraphStatus(p.config, { graphWarning: () => {} });
    expect(drifted.graphStatus?.status).toBe("fresh");
    expect(drifted.issues.filter((issue) => issue.code === "GROUNDING_DRIFT").map((issue) => issue.file).sort()).toEqual([
      ".mex/context/architecture.md",
      ".mex/context/conventions.md",
      ".mex/patterns/compose.md",
    ]);
    // Both mixed files are reported as split stores, at info.
    expect(clean.issues.filter((issue) => issue.code === "GROUNDING_MIXED_SHAPE")
      .map((issue) => [issue.file, issue.severity]).sort()).toEqual([
      [".mex/context/architecture.md", "info"],
      [".mex/context/conventions.md", "info"],
    ]);
    // Fresh code: the split is the only grounding finding, and it names the file-level entity.
    expect(clean.issues.filter((issue) => issue.code.startsWith("GROUNDING_") && issue.code !== "GROUNDING_MIXED_SHAPE")).toEqual([]);
    for (const issue of clean.issues.filter((entry) => entry.code === "GROUNDING_MIXED_SHAPE")) {
      expect(issue.entity?.id).toBe(issue.file.endsWith("architecture.md") ? ARCH_ID : CONV_ID);
      expect(issue.message).toContain(`entity: ${issue.entity!.id}`);
      expect(issue.message).not.toContain("keep one entry");
      expect(issue.message).not.toContain("delete the other");
    }
  }, 60_000);

  it("upgrade reads root groundings on the file-level entity, never on a section", async () => {
    const p = project("mex-226-upgrade-sections-");
    await buildGraph(p.root);
    const compose = await groundingFor(p.config, "compose", true);
    writeFileSync(join(p.scaffoldRoot, "context", "architecture.md"),
      multiEntityDoc("architecture", "architecture", [compose], [ARCH_ID, INGEST_ID, ROUTING_ID]));
    // A file with only section entities: its root grounding has no owner.
    writeFileSync(join(p.scaffoldRoot, "context", "risks.md"),
      "---\nname: risks\n" + yamlList("grounds_to", [compose]) + "---\n\n# Risks\n\n" +
      `<!-- mex:entity\nid: ${ERRORS_ID}\ntype: risk\nstatus: promoted\nrevision: 1\n-->\n## One\n\n${SECTION_PROSE}`);

    const snapshot = readLegacyScaffold(p.root);
    expect(snapshot.complete).toBe(true);
    const owners = snapshot.documents.flatMap(doc => doc.parsed.entities)
      .filter(({ entity }) => entity.groundsTo.some(link => link.node === compose.node));
    expect(owners.map(({ entity }) => entity.id)).toEqual([ARCH_ID]);
    const risks = snapshot.documents.find(doc => doc.path === ".mex/context/risks.md")!;
    expect(risks.parsed.legacy.groundsTo).toEqual([compose]);
  }, 60_000);

  it("upgrade preserves both root-only links from a pre-migration scaffold", async () => {
    const p = project("mex-226-setup-");
    await buildGraph(p.root);
    const compose = await groundingFor(p.config, "compose", false);
    const errorHandler = await groundingFor(p.config, "errorHandler", false);

    // Distinct authored claims in pre-migration files. The converter deduplicates identical prose.
    const files = {
      architecture: join(p.scaffoldRoot, "context", "architecture.md"),
      conventions: join(p.scaffoldRoot, "context", "conventions.md"),
    };
    writeFileSync(files.architecture, multiEntityDoc("architecture", "architecture", [compose], null)
      .replace("Intro.", "compose rejects a second call to next()."));
    writeFileSync(files.conventions, multiEntityDoc("conventions", "convention", [errorHandler], null)
      .replace("Intro.", "errorHandler returns HTTP 500 for unknown errors."));

    const before = Object.values(files).map(path => readFileSync(path, "utf8"));
    const snapshot = readLegacyScaffold(p.root);
    expect(snapshot.complete).toBe(true);
    expect(snapshot.documents.flatMap(doc => doc.parsed.legacy.groundsTo)).toEqual([compose, errorHandler]);
    const { candidates, issues } = convertLegacy(snapshot, "2026-12-29");
    expect(issues).toEqual([]);
    const links = new Set(candidates.flatMap(({ entry, source }) => entry.mex.checks.flatMap(check =>
      check.kind === "legacy-grounding" ? [source.path + ":" + check.target.node] : [])));
    expect(links).toEqual(new Set([
      ".mex/context/architecture.md:" + compose.node,
      ".mex/context/conventions.md:" + errorHandler.node,
    ]));
    expect(Object.values(files).map(path => readFileSync(path, "utf8"))).toEqual(before);
    expect(existsSync(join(p.scaffoldRoot, "wiki.db"))).toBe(false);
  }, 90_000);
});
