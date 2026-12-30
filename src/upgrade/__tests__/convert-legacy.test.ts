import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { convertLegacy } from "../convert-legacy.js";
import type { LegacyDocument, LegacySnapshot } from "../legacy-reader.js";
import { parseWikiMarkdown } from "../../wiki/markdown/contract.js";
import { KNOWLEDGE_LIMITS, serializeEntry } from "../../knowledge/entry.js";
import { selectNative } from "../../knowledge/native-select.js";
import { canonicalFingerprint, deserializeFingerprint } from "../../graph/fingerprint.js";
import { K } from "../../graph/config.js";

const ID = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TODAY = "2026-11-15";
function document(text: string, kind: LegacyDocument["kind"] = "context", path = ".mex/context/conventions.md"): LegacyDocument {
  return { path, text, kind, bytes: Buffer.byteLength(text), hash: `sha256:${createHash("sha256").update(text).digest("hex")}`, parsed: parseWikiMarkdown({ path: path.replace(/^\.mex\//u, ""), text }) };
}
function snapshot(...documents: LegacyDocument[]): LegacySnapshot {
  return { present: true, complete: true, documents, logRows: [], retained: [], excluded: [], diagnostics: [] };
}
function wiki(extra = "", body = "The cache is disposable because Markdown owns the knowledge.", status = "promoted") {
  return `---\nmex:\n  id: ${ID}\n  type: convention\n  status: ${status}\n${extra}---\n# Source heading\n${body}\n`;
}

describe("legacy conversion candidates", () => {
  it("preserves inherited identity, authored source and historical date", () => {
    const input = snapshot(document(wiki("  title: Display title\n  provenance:\n    createdBy: {kind: human, id: original-author}\n    createdAt: 2026-10-01T10:00:00Z\n")));
    const before = JSON.stringify(input);
    const result = convertLegacy(input, TODAY);
    expect(result.issues).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    const converted = result.candidates[0];
    expect(converted.source).toEqual({ path: ".mex/context/conventions.md", entityId: ID });
    expect(converted.entry.mex).toMatchObject({ id: ID.toLowerCase(), kind: "rule", created: "2026-10-01",
      source: { type: "docs", ref: ".mex/context/conventions.md" }, evidence: "docs" });
    expect(converted.entry.mex.source.quote).toBeUndefined();
    expect(converted.entry.mex.checks[0]).toMatchObject({ kind: "section", target: { heading: "Source heading" } });
    expect(converted.entry.text).toBe("The cache is disposable because Markdown owns the knowledge.");
    expect(JSON.stringify(input)).toBe(before);
    expect(convertLegacy(input, TODAY)).toEqual(result);
  });

  it("uses the migration date when the source does not record an original date", () => {
    const result = convertLegacy(snapshot(document(wiki())), TODAY);
    expect(result.candidates[0].entry.mex.created).toBe(TODAY);
  });

  it("keeps deprecated knowledge retired", () => {
    const result = convertLegacy(snapshot(document(wiki("", "This older recipe is kept for history.", "deprecated"))), TODAY);
    expect(result.candidates[0].entry.mex).toMatchObject({ status: "retired", retired: { reason: "Imported legacy status: deprecated", by: "mex upgrade", at: TODAY } });
  });

  it("imports logged decisions as unchecked documentation, without inventing a typed quote", () => {
    const input = snapshot();
    const path = ".mex/events/decisions.jsonl";
    input.log = { path, text: "retained original log", hash: "sha256:" + "a".repeat(64), bytes: 21 };
    input.logRows = [
      { line: 1, value: { kind: "decision", message: "Keep the shared pool open.", timestamp: "2026-10-03T10:00:00Z", actor: "someone", cwd: "/private/source" } },
      { line: 2, value: { kind: "note", message: "Not a recorded decision.", timestamp: "2026-10-04T10:00:00Z" } },
    ];
    const result = convertLegacy(input, TODAY);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].entry).toMatchObject({ text: "Keep the shared pool open.", mex: {
      kind: "decision", source: { type: "docs", ref: path }, checks: [], created: "2026-10-03" } });
    expect(JSON.stringify(result.candidates)).not.toContain("/private/source");
    expect(result.candidates[0].source).toEqual({ path, line: 1 });
    expect(convertLegacy(input, TODAY).candidates[0].entry.mex.id).toBe(result.candidates[0].entry.mex.id);
  });

  it("keeps router rows and obsolete workflow instructions out of delivered knowledge", () => {
    const input = snapshot(document(wiki(), "router", ".mex/ROUTER.md"), document("old setup", "obsolete", ".mex/SETUP.md"));
    const result = convertLegacy(input, TODAY);
    expect(result.candidates).toEqual([]);
    expect(result.preserved).toEqual([".mex/ROUTER.md", ".mex/SETUP.md"]);
  });

  it("uses the existing rule-file conversion for unadopted human rules and recipes", () => {
    const text = "# Rules\nKeep mutations explicit.\n\n## Pitfalls\nA stale cache cannot prove the current source.\n\n<!-- mex-agent:skills:start -->\nObsolete wiki instructions.\n<!-- mex-agent:skills:end -->\n";
    const result = convertLegacy(snapshot(document(text, "instructions", "AGENTS.md")), TODAY);
    expect(result.issues).toEqual([]);
    expect(result.candidates.map(item => item.entry.mex.kind)).toEqual(["rule", "pitfall"]);
    expect(JSON.stringify(result.candidates)).not.toContain("Obsolete wiki instructions");
    expect(result.candidates.every(item => item.entry.mex.source.type === "rule-file")).toBe(true);
  });

  it.each([".mex/context/conventions.md", ".mex/patterns/cache.md", ".mex/AGENTS.md"])("lets checked imported rules from %s reach agents after the old router stops loading them", path => {
    const result = convertLegacy(snapshot(document("# Cache rule\nThe cache is disposable because Markdown owns the knowledge.\n", "context", path)), TODAY);
    expect(result.issues).toEqual([]);
    const entry = result.candidates[0].entry;
    expect(entry.mex.source).toEqual({ type: "docs", ref: path });
    expect(selectNative([{ level: "team", entry }], new Map([[`team/${entry.mex.id}`, "held" as const]])).selected).toHaveLength(1);
  });

  it("preserves legacy grounding baselines without inventing current file hashes", () => {
    const source = document(wiki("  grounds_to:\n    - node: function:12345678abcdefab\n      fingerprint: mh:2:0123456789abcdef\n      bodyHash: historical-body\n      codeHash: historical-code\n      file: src/api.ts\n    - node: class:abcdefab12345678\n      fingerprint: mh2:64:Original_CASE\n"));
    const result = convertLegacy(snapshot(source), TODAY);
    expect(result.issues).toEqual([]);
    expect(result.candidates[0].entry.mex.checks.slice(1)).toEqual([
      { kind: "legacy-grounding", role: "supporting", target: { node: "function:12345678abcdefab", file: "src/api.ts" },
        saw: { fingerprint: "mh:2:0123456789abcdef", bodyHash: "historical-body", codeHash: "historical-code" }, files: {} },
      { kind: "legacy-grounding", role: "supporting", target: { node: "class:abcdefab12345678" }, saw: { fingerprint: "mh2:64:Original_CASE" }, files: {} },
    ]);
    expect(source.parsed.entities[0].entity.groundsTo[0].bodyHash).toBe("historical-body");
  });

  it("keeps ownerless root groundings on the source document when only section entities are present", () => {
    const first = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const second = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAX";
    const text = "---\nname: risks\ngrounds_to:\n  - node: function:12345678abcdefab\n    fingerprint: mh:2:0123456789abcdef\n    bodyHash: historical-body\n---\n# Risks\n\n"
      + `<!-- mex:entity\nid: ${first}\ntype: risk\nstatus: promoted\nrevision: 1\n-->\n## One\nKeep writes explicit.\n\n`
      + `<!-- mex:entity\nid: ${second}\ntype: risk\nstatus: promoted\nrevision: 1\n-->\n## Two\nKeep reads bounded.\n`;
    const source = document(text, "context", ".mex/context/risks.md");
    expect(source.parsed.entities.map(item => item.metadataKind)).toEqual(["comment", "comment"]);
    expect(source.parsed.entities.every(item => item.entity.groundsTo.length === 0)).toBe(true);
    expect(source.parsed.legacy.groundsTo).toEqual([{ node: "function:12345678abcdefab", fingerprint: "mh:2:0123456789abcdef", bodyHash: "historical-body" }]);
    const result = convertLegacy(snapshot(source), TODAY);
    expect(result.issues).toEqual([]);
    expect(result.candidates.map(item => item.entry.mex.id)).toEqual([first.toLowerCase(), second.toLowerCase()]);
    expect(result.candidates.every(item => item.entry.mex.checks.every(check => check.kind !== "legacy-grounding"))).toBe(true);
    expect(source.text).toBe(text);
    expect(source.parsed.legacy.groundsTo[0]).toMatchObject({ bodyHash: "historical-body" });
  });

  it("still imports a file-level grounding and a root grounding on a document with no entities", () => {
    const owned = convertLegacy(snapshot(document(wiki("  grounds_to:\n    - node: function:12345678abcdefab\n      fingerprint: mh:2:0123456789abcdef\n"))), TODAY);
    expect(owned.candidates[0].entry.mex.checks.filter(check => check.kind === "legacy-grounding")).toEqual([
      { kind: "legacy-grounding", role: "supporting", target: { node: "function:12345678abcdefab" }, saw: { fingerprint: "mh:2:0123456789abcdef" }, files: {} },
    ]);
    const rootOnly = document("---\ngrounds_to:\n  - node: function:12345678abcdefab\n    fingerprint: mh:2:0123456789abcdef\n---\n# Cache rule\nThe cache is disposable because Markdown owns the knowledge.\n", "context", ".mex/context/cache.md");
    expect(rootOnly.parsed.entities).toEqual([]);
    const imported = convertLegacy(snapshot(rootOnly), TODAY);
    expect(imported.issues).toEqual([]);
    expect(imported.candidates[0].entry.mex.checks.filter(check => check.kind === "legacy-grounding")).toEqual([
      { kind: "legacy-grounding", role: "supporting", target: { node: "function:12345678abcdefab" }, saw: { fingerprint: "mh:2:0123456789abcdef" }, files: {} },
    ]);
  });

  it("keeps an entry whose 0.8 fingerprint is longer than a line, in its compact lossless form", () => {
    // A real 0.8 `mh:` fingerprint: hex of JSON, the minhash values and the neighbour ids.
    const value = { minhash: Array.from({ length: K }, (_, i) => 4_000_000_000 - i * 7919), neighbors: Array.from({ length: 12 }, (_, i) => `function:${String(i).padStart(32, "a")}`), tokenCount: 420 };
    const long = `mh:${K}:${Buffer.from(JSON.stringify(value)).toString("hex")}`;
    expect(long.length).toBeGreaterThan(2048);
    const result = convertLegacy(snapshot(document(wiki(`  grounds_to:\n    - node: function:12345678abcdefab\n      fingerprint: ${long}\n`))), TODAY);
    expect(result.issues).toEqual([]);
    const saw = result.candidates[0].entry.mex.checks.find(check => check.kind === "legacy-grounding")?.saw as { fingerprint: string };
    expect(saw.fingerprint).toBe(canonicalFingerprint(long));
    expect(saw.fingerprint.startsWith("mh2:")).toBe(true);
    expect(deserializeFingerprint(saw.fingerprint)).toEqual(value);
  });

  it("reports oversized prose for review instead of truncating it", () => {
    const source = document(wiki("", "A".repeat(9000)));
    const result = convertLegacy(snapshot(source), TODAY);
    expect(result.candidates).toEqual([]);
    expect(result.issues.some(issue => issue.code === "ENTRY_NEEDS_REVIEW")).toBe(true);
    expect(source.text).toContain("A".repeat(9000));
  });

  it("refuses conversion from a partial read", () => {
    const source = snapshot(document(wiki()));
    source.complete = false;
    expect(convertLegacy(source, TODAY)).toEqual({ candidates: [], preserved: [], issues: [{ code: "INCOMPLETE_LEGACY_INPUT", path: ".mex" }] });
  });

  it("bounds imported output by the destination store's byte budget", () => {
    const input = snapshot();
    input.log = { path: ".mex/events/decisions.jsonl", text: "source retained", bytes: 15, hash: "sha256:" + "a".repeat(64) };
    const message = "A complete claim.\n\n" + "A".repeat(7900);
    input.logRows = Array.from({ length: 1100 }, (_, index) => ({ line: index + 1,
      value: { kind: "decision", message, timestamp: "2026-10-03T10:00:00Z" } }));
    const result = convertLegacy(input, TODAY);
    expect(result.issues.some(issue => issue.code === "CONVERSION_LIMIT")).toBe(true);
    expect(result.candidates.length).toBeLessThan(input.logRows.length);
    expect(result.candidates.reduce((bytes, item) => bytes + Buffer.byteLength(serializeEntry(item.entry)), 0)).toBeLessThanOrEqual(KNOWLEDGE_LIMITS.scanBytes);
    expect(result.candidates[0].entry.text).toBe(message);
  });

  it("bounds review diagnostics without hiding the fact that some were omitted", () => {
    const input = snapshot(...Array.from({ length: 110 }, (_, index) => {
      const id = ID.slice(0, -4) + index.toString(16).toUpperCase().padStart(4, "0");
      return document(wiki("", "A".repeat(9000)).replace(ID, id), "context", `.mex/context/${index}.md`);
    }));
    const result = convertLegacy(input, TODAY);
    expect(result.candidates).toEqual([]);
    expect(result.issues).toHaveLength(100);
    expect(result.issues.at(-1)?.code).toBe("CONVERSION_LIMIT");
  });

  it("keeps 0.8's setup templates and navigation for people instead of importing them as rules", () => {
    const templates = [
      document("# Patterns\n\n## How many patterns to generate\nDo not use a fixed number.\n", "pattern", ".mex/patterns/README.md"),
      document("# Pattern Index\n\n| Pattern | Use when |\n| --- | --- |\n| add-x.md | adding x |\n", "pattern", ".mex/patterns/INDEX.md"),
      document("# [Project Name]\n\n## What This Is\nLength: 1 sentence maximum.\n", "wiki", ".mex/.tool-configs/CLAUDE.md"),
    ];
    const result = convertLegacy(snapshot(...templates), TODAY);
    expect(result.candidates).toEqual([]);
    expect(result.issues).toEqual([]);
    expect(result.preserved).toEqual([".mex/.tool-configs/CLAUDE.md", ".mex/patterns/INDEX.md", ".mex/patterns/README.md"]);
  });

  it("imports project instructions but not the retired 0.8 workflow sections", () => {
    const text = "# Hono\n\n## What This Is\nA small web framework on Web Standard APIs.\n\n## Commands\n- Test: `npm test`\n\n"
      + "## Code Graph\nUse `mex graph query who-calls <symbol>`.\n\n## Scaffold Growth\nAfter meaningful work, run GROW.\n\n"
      + "## Navigation\nAt the start of every session, read ROUTER.md before doing anything else.\n\n## Agent Logging\nRead `mex logging --json`.\n";
    const result = convertLegacy(snapshot(document(text, "instructions", ".mex/AGENTS.md")), TODAY);
    expect(result.candidates.map(c => c.entry.mex.one_line.split(":")[0]).sort()).toEqual(["Commands", "What This Is"]);
  });

  it("skips an unfilled template's comment-only sections and imports rules copied into two files once", () => {
    const template = "# [Project Name]\n\n## What This Is\n\n<!-- One sentence. What does this project do?\n     Length: 1 sentence maximum. -->\n\n"
      + "## Commands\n\n<!-- The exact commands needed to work on this project. -->\n";
    expect(convertLegacy(snapshot(document(template, "instructions", "CLAUDE.md")), TODAY).candidates).toEqual([]);
    const rules = "# Build guide\n\n## Hard rules\nNever delete and reinsert a node row.\n\n## Stack\nTypeScript with SQLite.\n";
    const result = convertLegacy(snapshot(document(rules, "instructions", "AGENTS.md"), document(rules, "instructions", "CLAUDE.md")), TODAY);
    expect(result.candidates.map(c => [c.source.path, c.entry.mex.one_line])).toEqual([
      ["AGENTS.md", "Hard rules: Never delete and reinsert a node row."], ["AGENTS.md", "Stack: TypeScript with SQLite."]]);
  });

  it("imports a 0.8 pattern as one procedure, without its scaffold-upkeep step", () => {
    const text = "# Add Route Group\n\n## Context\nRoutes are copied when `app.route()` runs.\n\n## Steps\n1. Build the sub-app as its own `new Hono()`.\n2. Mount it.\n\n"
      + "## Gotchas\n- Add routes before mounting.\n\n## Update Scaffold\n- [ ] Update `.mex/ROUTER.md`.\n";
    const result = convertLegacy(snapshot(document(text, "pattern", ".mex/patterns/add-route-group.md")), TODAY);
    expect(result.candidates).toHaveLength(1);
    const { entry } = result.candidates[0];
    expect(entry.mex).toMatchObject({ kind: "procedure", one_line: "Add Route Group: Routes are copied when `app.route()` runs." });
    expect(entry.mex.checks[0]).toMatchObject({ kind: "section", target: { heading: "Add Route Group" } });
    expect(entry.text).toContain("## Steps\n1. Build the sub-app as its own `new Hono()`.");
    expect(entry.text).toContain("## Gotchas");
    expect(entry.text).not.toContain("Update Scaffold");
    expect(entry.text).not.toContain("ROUTER.md");
  });

  it("imports each task of a multi-task pattern as its own procedure", () => {
    const text = "# Middleware\n\n## Task: Add middleware\nCreate a factory.\n\n### Steps\n1. Export it.\n\n## Task: Order middleware\nRegister in order.\n";
    const result = convertLegacy(snapshot(document(text, "pattern", ".mex/patterns/middleware.md")), TODAY);
    expect(result.candidates.map(c => c.entry.mex.one_line)).toEqual(["Add middleware: Create a factory.", "Order middleware: Register in order."]);
    expect(new Set(result.candidates.map(c => c.entry.mex.id)).size).toBe(2);
  });

  it("writes LF entry text from a CRLF (Windows autocrlf) checkout", () => {
    const crlf = wiki("", "First line.\nSecond line.").replace(/\n/gu, "\r\n");
    const { entry } = convertLegacy(snapshot(document(crlf)), TODAY).candidates[0];
    expect(entry.text).toBe("First line.\nSecond line.");
    expect(serializeEntry(entry)).not.toContain("\r");
  });

  it("writes a one-line summary from the claim, not a heading, list marker or record label", () => {
    const decision = wiki("", "**Date:** 2023-05-09\n**Status:** Active\n**Decision:** `hono/tiny` uses the pattern router only.\n**Reasoning:** Size.");
    expect(convertLegacy(snapshot(document(decision)), TODAY).candidates[0].entry.mex.one_line).toBe("`hono/tiny` uses the pattern router only.");
    const listed = wiki("", "## Overview\n- No runtime dependencies.\n- No database.");
    expect(convertLegacy(snapshot(document(listed)), TODAY).candidates[0].entry.mex.one_line).toBe("No runtime dependencies.");
  });

  const heldNative = (candidates: ReturnType<typeof convertLegacy>["candidates"]) => {
    const items = candidates.map(item => ({ level: "team" as const, entry: item.entry }));
    return selectNative(items, new Map(items.map(item => [`team/${item.entry.mex.id}`, "held" as const])));
  };

  it("quarantines a custom Heartbeat section as a whole and leaves neighboring guidance active", () => {
    const text = "# Project\n\n## Heartbeat\nRun `mex heartbeat` at the start of each session.\n\n## Rules\nKeep mutations explicit.\n";
    const input = snapshot(document(text, "instructions", ".mex/AGENTS.md"));
    const before = JSON.stringify(input);
    const result = convertLegacy(input, TODAY);
    expect(JSON.stringify(input)).toBe(before);
    const heartbeat = result.candidates.find(item => item.entry.text.includes("mex heartbeat"));
    const rules = result.candidates.find(item => item.entry.text === "Keep mutations explicit.");
    expect(heartbeat?.entry.mex).toMatchObject({ status: "proposed" });
    expect(heartbeat?.entry.mex.commit).toBeUndefined();
    expect(heartbeat?.entry.text).toBe("Run `mex heartbeat` at the start of each session.");
    expect(heartbeat?.entry.mex.checks[0]).toMatchObject({ kind: "section", target: { heading: "Heartbeat" } });
    expect(rules?.entry.mex.status).toBe("active");
    expect(rules?.entry.mex.checks[0]).toMatchObject({ kind: "section", target: { heading: "Rules" } });
    expect(result.issues).toEqual([expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "heartbeat" })]);
    const native = heldNative(result.candidates);
    expect(native.selected.map(item => item.entry.text)).toEqual(["Keep mutations explicit."]);
    expect(native.skipped).toEqual([expect.objectContaining({ id: heartbeat!.entry.mex.id, reason: "not yet accepted" })]);
  });

  it("keeps a guarded instruction intact and withholds the whole candidate", () => {
    const text = "# Project\n\n## Deploy\nOnly when mex heartbeat succeeds:\nDeploy the project.\n\n## Rules\nKeep mutations explicit.\n";
    const result = convertLegacy(snapshot(document(text, "instructions", ".mex/AGENTS.md")), TODAY);
    const deploy = result.candidates.find(item => item.entry.text.includes("Deploy the project."));
    expect(deploy?.entry.mex.status).toBe("proposed");
    expect(deploy?.entry.text).toBe("Only when mex heartbeat succeeds:\nDeploy the project.");
    expect(result.candidates.find(item => item.entry.text === "Keep mutations explicit.")?.entry.mex.status).toBe("active");
    expect(heldNative(result.candidates).selected.map(item => item.entry.text)).toEqual(["Keep mutations explicit."]);
  });

  it("withholds a mixed section as a whole instead of editing its evidence", () => {
    const text = "# Project\n\n## Rules\nKeep mutations explicit.\n- Check freshness with `mex heartbeat`.\n- Diagnose with `mex doctor`.\n";
    const result = convertLegacy(snapshot(document(text, "instructions", ".mex/AGENTS.md")), TODAY);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].entry.mex.status).toBe("proposed");
    expect(result.candidates[0].entry.text).toContain("Keep mutations explicit.");
    expect(result.candidates[0].entry.text).toContain("`mex doctor`");
    expect(result.candidates[0].entry.text).toContain("`mex heartbeat`");
    expect(result.candidates[0].entry.mex.checks[0]).toMatchObject({ kind: "section", target: { heading: "Rules" } });
    expect(heldNative(result.candidates).selected).toEqual([]);
  });

  it.each([
    ["backticks", "Run `mex heartbeat` now."],
    ["plain words", "Run mex heartbeat now."],
    ["a bullet", "- Run `mex  heartbeat --json`."],
    ["a fence", "```bash\nmex heartbeat\n```"],
    ["help form", "See `mex help heartbeat`."],
    ["a retired subcommand", "Run `mex setup next` after install."],
    ["an interposed setup option", "Run `mex setup --terminal next` after install."],
    ["a local bin launcher", "Run `./node_modules/.bin/mex wiki query old`."],
    ["a windows launcher", "Run `mex.cmd wiki query old`."],
    ["an equals port prefix", "Run `mex --port=3000 wiki query old`."],
    ["a quoted equals port prefix", "Run `mex --port='3000' wiki query old`."],
    ["a double-quoted equals port prefix", "Run `mex --port=\"3000\" wiki query old`."],
    ["a quoted graph root wiki option", "Start with `mex graph --root='src dir' scope login --wiki`."],
    ["a double-quoted graph root wiki option", "Start with `mex graph --root=\"src dir\" scope login --wiki`."],
    ["a quoted windows path launcher", "Run `'C:\\Program Files\\nodejs\\mex.cmd' wiki query old`."],
    ["a double-quoted windows path launcher", "Run `\"C:\\Program Files\\nodejs\\mex.cmd\" wiki query old`."],
    ["a quoted wiki command", "Run `mex 'wiki' query old`."],
    ["a wrapped command", "Run mex\nheartbeat now."],
    ["a zero-width space", "Run mex\u200b heartbeat now."],
  ])("withholds a retired command written as %s", (_label, instruction) => {
    const text = `# Project\n\n## Heartbeat\n${instruction}\n\n## Commands\n- Test: \`npm test\`\n`;
    const result = convertLegacy(snapshot(document(text, "instructions", ".mex/AGENTS.md")), TODAY);
    const withheld = result.candidates.find(item => item.entry.mex.status === "proposed");
    const kept = result.candidates.find(item => item.entry.mex.one_line.startsWith("Commands"));
    expect(withheld?.entry.text).toBe(instruction);
    expect(kept?.entry.mex.status).toBe("active");
    expect(result.issues.some(issue => issue.code === "RETIRED_COMMAND")).toBe(true);
    expect(heldNative(result.candidates).selected.map(item => item.entry.mex.id)).toEqual([kept!.entry.mex.id]);
  });

  it("does not treat agent compatibility skips as a reason to import logging or timeline rules as active", () => {
    const text = "# Project\n\n## Session start\nRead `mex logging --json` and `mex timeline --limit 10`.\n\n## Rules\nKeep mutations explicit.\n";
    const result = convertLegacy(snapshot(document(text, "instructions", ".mex/AGENTS.md")), TODAY);
    expect(result.candidates.find(item => item.entry.text.includes("mex logging"))?.entry.mex.status).toBe("proposed");
    expect(result.candidates.find(item => item.entry.text === "Keep mutations explicit.")?.entry.mex.status).toBe("active");
    expect(result.issues.filter(issue => issue.code === "RETIRED_COMMAND").map(issue => issue.command).sort()).toEqual(["logging", "timeline"]);
    expect(heldNative(result.candidates).selected.map(item => item.entry.text)).toEqual(["Keep mutations explicit."]);
  });

  it("leaves valid commands, whole-word lookalikes and unmodified 0.8 workflow templates alone", () => {
    const valid = "# Project\n\n## Checks\nUse `mex doctor` and `mex graph status`.\n\n## Names\nThe heartbeats table is unrelated.\n"
      + "## Lookalikes\nSee mex heartbeat_check, ./mex status.md, mex status.md and mex heartbeat-worker.\n"
      + "## Live setup\nRun `mex setup --terminal` in this folder.\n"
      + "## Live scope\nStart with `mex graph scope \"check --wiki flag\"`.\n";
    const kept = convertLegacy(snapshot(document(valid, "instructions", ".mex/AGENTS.md")), TODAY);
    expect(kept.issues).toEqual([]);
    expect(kept.candidates.every(item => item.entry.mex.status === "active")).toBe(true);
    expect(kept.candidates.map(item => item.entry.text).join("\n")).toContain("`mex doctor`");
    expect(kept.candidates.map(item => item.entry.text).join("\n")).toContain("`mex graph status`");
    expect(kept.candidates.map(item => item.entry.text).join("\n")).toContain("mex heartbeat_check");
    const template = "# Hono\n\n## What This Is\nA small web framework on Web Standard APIs.\n\n## Commands\n- Test: `npm test`\n\n"
      + "## Code Graph\nUse `mex inbox contract --action list --json` and `mex graph query who-calls <symbol>`.\n\n"
      + "## Scaffold Growth\nAfter meaningful work, run GROW.\n\n## Agent Logging\nRead `mex logging --json`.\n"
      + "When earlier work may inform the task, use `mex timeline --limit 10`.\n\n## Navigation\nRead ROUTER.md.\n";
    const converted = convertLegacy(snapshot(document(template, "instructions", ".mex/AGENTS.md")), TODAY);
    expect(converted.issues.filter(issue => issue.code === "RETIRED_COMMAND")).toEqual([]);
    expect(converted.candidates.map(item => item.entry.mex.one_line.split(":")[0]).sort()).toEqual(["Commands", "What This Is"]);
  });

  it("leaves quoted live launchers, quoted live options and quoted --wiki task text active", () => {
    const valid = "# Project\n\n## Checks\nUse `mex --port='3000' doctor` and `\"C:\\Program Files\\nodejs\\mex.cmd\" doctor`.\n\n"
      + "## Lookalikes\nSee mex 'status.md' and mex \"status.md\".\n"
      + "## Live scope\nStart with `mex graph --root='src dir' scope \"check --wiki flag\"`.\n"
      + "## Quoted task\nStart with `mex graph scope 'use --wiki later'`.\n";
    const kept = convertLegacy(snapshot(document(valid, "instructions", ".mex/AGENTS.md")), TODAY);
    expect(kept.issues).toEqual([]);
    expect(kept.candidates.every(item => item.entry.mex.status === "active")).toBe(true);
    expect(kept.candidates.map(item => item.entry.text).join("\n")).toContain("`mex --port='3000' doctor`");
    expect(kept.candidates.map(item => item.entry.text).join("\n")).toContain("check --wiki flag");
    expect(kept.candidates.map(item => item.entry.text).join("\n")).toContain("mex 'status.md'");
  });

  it("quarantines a pattern procedure as a whole and keeps every original step", () => {
    const text = "# Recover cache\n\n## Steps\n1. Stop the writer.\n2. Run `mex heartbeat`.\n3. Start the writer.\n";
    const input = snapshot(document(text, "pattern", ".mex/patterns/recover-cache.md"));
    const before = input.documents[0].text;
    const result = convertLegacy(input, TODAY);
    expect(input.documents[0].text).toBe(before);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].entry.mex.status).toBe("proposed");
    expect(result.candidates[0].entry.mex.commit).toBeUndefined();
    expect(result.candidates[0].entry.text).toContain("1. Stop the writer.");
    expect(result.candidates[0].entry.text).toContain("2. Run `mex heartbeat`.");
    expect(result.candidates[0].entry.text).toContain("3. Start the writer.");
    expect(result.candidates[0].entry.mex.checks[0]).toMatchObject({ kind: "section", target: { heading: "Recover cache" } });
    expect(result.issues).toEqual([expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/patterns/recover-cache.md", command: "heartbeat" })]);
    expect(heldNative(result.candidates).selected).toEqual([]);
  });

  it("quarantines an imported entity as a whole and keeps its original checks", () => {
    const body = "Keep writes explicit.\nRun `mex heartbeat` after deploy.\nUse `mex check` before release.";
    const source = document(wiki("  grounds_to:\n    - node: function:12345678abcdefab\n      fingerprint: mh:2:0123456789abcdef\n", body));
    const result = convertLegacy(snapshot(source), TODAY);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].entry.mex).toMatchObject({ id: ID.toLowerCase(), status: "proposed" });
    expect(result.candidates[0].entry.mex.commit).toBeUndefined();
    expect(result.candidates[0].entry.text).toBe(body);
    expect(result.candidates[0].entry.mex.checks[0]).toMatchObject({ kind: "section", target: { heading: "Source heading" } });
    expect(result.candidates[0].entry.mex.checks[1]).toMatchObject({ kind: "legacy-grounding", target: { node: "function:12345678abcdefab" } });
    expect(result.issues[0]).toMatchObject({ code: "RETIRED_COMMAND", path: ".mex/context/conventions.md", entityId: ID, command: "heartbeat" });
    expect(heldNative(result.candidates).selected).toEqual([]);
  });

  it("keeps a previously deprecated entity retired even when it names a removed command", () => {
    const result = convertLegacy(snapshot(document(wiki("", "Run mex heartbeat every morning.", "deprecated"))), TODAY);
    expect(result.candidates[0].entry.mex).toMatchObject({ status: "retired", retired: { reason: "Imported legacy status: deprecated" } });
    expect(result.candidates[0].entry.text).toBe("Run mex heartbeat every morning.");
    expect(result.issues).toEqual([expect.objectContaining({ code: "RETIRED_COMMAND", command: "heartbeat" })]);
  });

  it("quarantines a historical decision that names a removed command, without a commit anchor", () => {
    const input = snapshot();
    input.log = { path: ".mex/events/decisions.jsonl", text: "retained original log", hash: "sha256:" + "a".repeat(64), bytes: 21 };
    input.logRows = [{ line: 3, value: { kind: "decision", message: "Run mex heartbeat every morning.", timestamp: "2026-10-03T10:00:00Z" } }];
    const result = convertLegacy(input, TODAY);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].entry).toMatchObject({
      text: "Run mex heartbeat every morning.",
      mex: { kind: "decision", status: "proposed" },
    });
    expect(result.candidates[0].entry.mex.commit).toBeUndefined();
    expect(result.candidates[0].entry.mex.retired).toBeUndefined();
    expect(result.issues).toEqual([expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/events/decisions.jsonl", line: 3, command: "heartbeat" })]);
    expect(heldNative(result.candidates).skipped).toEqual([expect.objectContaining({ reason: "not yet accepted" })]);
  });
});
