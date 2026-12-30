import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assertPersonQuote, CheckSchema, KNOWLEDGE_LIMITS, parseEntry, serializeEntry, validateEntry, type KnowledgeEntry } from "../entry.js";

export function sample(): KnowledgeEntry {
  return {
    mex: {
      id: "mx_7f3k2a", kind: "recipe", scope: ["tests/**"],
      source: { type: "person", ref: "mex note 2026-11-13", quote: "Tests use fixtures because they are reproducible." },
      evidence: "person", one_line: "Tests use fixtures because they are reproducible.",
      checks: [], status: "active", created: "2026-11-13",
    }, text: "Tests use fixtures because they are reproducible.",
  };
}
const digest = `sha256:${"a".repeat(64)}`;
const learnedFixtures = new URL("../../../native/delivery/entries/testdata/learn-deeper/", import.meta.url);
describe("learned entry codec parity", () => {
  it.each(readdirSync(learnedFixtures).sort())("preserves %s", name => {
    const text = readFileSync(new URL(name, learnedFixtures), "utf8").replace(/\r\n/gu, "\n");
    const [, metadata, body] = text.split("---\n");
    const parsed = parseEntry(text);
    expect(parsed).toEqual({ ...JSON.parse(metadata), text: body.trim() });
    expect(parseEntry(serializeEntry(parsed))).toEqual(parsed);
  });
});
const observations = [
  { kind: "key", target: { file: "pyproject.toml", pointer: "/project/dependencies", member: "colorama" }, saw: { value: true } },
  { kind: "key", target: { file: "package.json", pointer: "/scripts/test" }, saw: { value: "vitest run" } },
  { kind: "command", target: { run: "npm test", file: "package.json", pointer: "/scripts/test" }, saw: { exists: true } },
  { kind: "section", target: { file: "CONTRIBUTING.md", heading: "Tests" }, saw: { hash: digest } },
  { kind: "source", target: { file: "README.md" }, saw: { hash: digest } },
  { kind: "source", target: { url: "https://example.test/docs" }, saw: { hash: digest } },
  { kind: "value", target: { file: "src/defaults.ts", symbol: "defaults" }, saw: { value: { methods: ["GET", "POST"], retries: 3, enabled: true, other: null } } },
  { kind: "symbol", target: { file: "src/router.ts", symbol: "Router.match" }, saw: { fingerprint: "mh2:64:recorded-fingerprint" } },
  { kind: "pattern", target: { scope: "src/**", pattern: "console.log", match: "literal" }, saw: { count: 0 } },
  { kind: "relation", target: { query: "imports", from: "core/**", to: "adapters/**" }, saw: { count: 0 } },
];
describe("entry-file v0", () => {
  it("rejects membership checks with invalid names or non-presence observations", () => {
    const base = { kind: "key", role: "complete", target: { file: "pyproject.toml", pointer: "/project/dependencies", member: "colorama" }, saw: { value: true }, files: {} };
    for (const member of ["", " colorama", "colorama ", "a\n", "a\u0085b", "a\uFEFFb", "a".repeat(513)]) expect(CheckSchema.safeParse({ ...base, target: { ...base.target, member } }).success).toBe(false);
    for (const value of [false, "colorama", ["colorama"], null]) expect(CheckSchema.safeParse({ ...base, saw: { value } }).success).toBe(false);
  });
  it("round-trips the metadata and full text, including CRLF files", () => {
    const entry = sample();
    const encoded = serializeEntry(entry);
    expect(parseEntry(encoded)).toEqual(entry);
    expect(parseEntry(encoded.replace(/\n/g, "\r\n"))).toEqual(entry);
    expect(encoded).toMatch(/^---\nmex:\n/);
  });
  it.each(observations)("round-trips a $kind check without evaluating it", observation => {
    const entry = sample();
    entry.mex.checks = [CheckSchema.parse({ ...observation, role: "supporting", files: { "package.json": digest } })];
    expect(parseEntry(serializeEntry(entry))).toEqual(entry);
  });
  it.each(["verdict", "last_used", "delivery_count", "level", "triggers", "edges"])("rejects %s in tracked metadata", key => {
    const entry = sample();
    expect(() => validateEntry({ ...entry, mex: { ...entry.mex, [key]: "extra" } })).toThrow();
  });
  it("rejects an extra top-level frontmatter key", () => {
    expect(() => parseEntry(serializeEntry(sample()).replace("mex:\n", "unexpected: true\nmex:\n"))).toThrow();
  });
  it("requires the person's quote and verifies it against the original typed text", () => {
    const entry = sample();
    expect(() => assertPersonQuote(entry, `Please remember: ${entry.mex.source.quote}`)).not.toThrow();
    expect(() => assertPersonQuote(entry, "A model invented this instead.")).toThrow(/not found/);
    delete entry.mex.source.quote;
    expect(() => validateEntry(entry)).toThrow();
  });
  it("retains a team retirement record in the same format", () => {
    const entry = sample();
    entry.mex.status = "retired";
    expect(() => serializeEntry(entry)).toThrow();
    entry.mex.retired = { reason: "The test system changed", by: "maintainer", at: "2026-11-13" };
    expect(parseEntry(serializeEntry(entry))).toEqual(entry);
    entry.mex.status = "active";
    expect(() => serializeEntry(entry)).toThrow();
  });
  it.each(["2026-02-30", "2026-13-01", "2026-11-13T01:02:03Z"])("rejects a non-calendar date %s", created => {
    const entry = sample(); entry.mex.created = created;
    expect(() => serializeEntry(entry)).toThrow();
  });
  it.each(["../outside/**", "/outside/**", "C:/outside/**", "src/../outside", "src\\outside"])("rejects escaping scope %s", glob => {
    const entry = sample(); entry.mex.scope = [glob];
    expect(() => serializeEntry(entry)).toThrow();
  });
  it("rejects duplicate keys, aliases, custom tags and missing frontmatter", () => {
    const original = serializeEntry(sample());
    for (const invalid of [
      original.replace("  kind: recipe", "  kind: recipe\n  kind: rule"),
      original.replace("  scope:", "  scope: &scopes" ).replace("  checks: []", "  checks: *scopes"),
      original.replace("  kind: recipe", "  kind: !unknown recipe"),
      "A fact without frontmatter.",
    ]) expect(() => parseEntry(invalid)).toThrow();
  });
  it("rejects unbounded observations, unknown check fields, and bad pointers", () => {
    const base = { ...observations[0], role: "complete", files: {} };
    for (const invalid of [
      { ...base, target: { file: "../package.json", pointer: "/scripts/test" } },
      { ...base, target: { file: "package.json", pointer: "/bad~escape" } },
      { ...base, evaluated: true },
      { ...base, saw: { value: Infinity } },
      { ...base, saw: { value: Array.from({ length: 1025 }, () => 1) } },
    ]) expect(CheckSchema.safeParse(invalid).success).toBe(false);
  });
  it("bounds file input before YAML parsing and never truncates the short form", () => {
    expect(() => parseEntry("x".repeat(KNOWLEDGE_LIMITS.entryBytes + 1))).toThrow(/size/);
    const entry = sample(); entry.mex.one_line = "x".repeat(1025);
    expect(() => serializeEntry(entry)).toThrow();
  });
});
describe("retrieval aids and commit anchors", () => {
  const sha = "a".repeat(40);
  it("round-trips aliases, asks, a commit anchor and supersedes, and old entries stay valid", () => {
    const entry = sample();
    entry.mex.kind = "decision";
    entry.mex.status = "proposed";
    Object.assign(entry.mex, {
      aliases: ["fixture setup", "flaky tests"], asks: ["why do the tests use fixtures?"],
      commit: { sha, patch_id: "b".repeat(40), subject: "Use fixtures in tests", files: ["tests/a.test.ts"] },
      supersedes: ["mx_older1"],
    });
    expect(parseEntry(serializeEntry(entry))).toEqual(entry);
    expect(parseEntry(serializeEntry(sample())).mex.aliases).toBeUndefined();
  });
  it("rejects out-of-bound aids cleanly", () => {
    const bad = (patch: Record<string, unknown>) => () => validateEntry({ ...sample(), mex: { ...sample().mex, ...patch } });
    expect(bad({ aliases: Array.from({ length: KNOWLEDGE_LIMITS.aliases + 1 }, (_, i) => `alias ${i}`) })).toThrow(/aliases/u);
    expect(bad({ aliases: ["x".repeat(KNOWLEDGE_LIMITS.aliasCharacters + 1)] })).toThrow(/aliases/u);
    expect(bad({ asks: ["y".repeat(KNOWLEDGE_LIMITS.askCharacters + 1)] })).toThrow(/asks/u);
    expect(bad({ aliases: ["Fixture", "fixture"] })).toThrow(/Duplicate alias/u);
    expect(bad({ commit: { sha: "abc" } })).toThrow(/commit/u);
  });
});
describe("source URL bytes", () => {
  const source = (url: string) => ({ kind: "source", role: "supporting", files: {}, target: { url }, saw: { hash: digest } });
  it("keeps the original HTTP URL and applies the 2048 limit to that string", () => {
    const url = "https://example.test/docs";
    expect(CheckSchema.parse(source(url)).target).toEqual({ url });
    expect(CheckSchema.parse(source("https://example.test")).target).toEqual({ url: "https://example.test" });
    const prefix = "https://example.test/";
    const original = prefix + "é".repeat(2048 - prefix.length);
    expect(original).toHaveLength(2048);
    expect(Buffer.byteLength(original)).toBeGreaterThan(original.length);
    expect(new URL(original).href.length).toBeGreaterThan(2048);
    expect(CheckSchema.parse(source(original)).target).toEqual({ url: original });
    expect(CheckSchema.safeParse(source(original + "a")).success).toBe(false);
    expect(CheckSchema.parse(source("https://example.test/docs ")).target).toEqual({ url: "https://example.test/docs " });
    expect(CheckSchema.safeParse(source(" https://example.test/docs")).success).toBe(false);
    expect(CheckSchema.safeParse(source("ftp://example.test/docs")).success).toBe(false);
    expect(CheckSchema.safeParse(source("https://")).success).toBe(false);
  });
});
