import { describe, expect, it } from "vitest";
import { entry } from "./fixtures.js";
import type { KnowledgeEntry } from "../entry.js";
import { areaOf, isBroad, LEARNED_ALWAYS_ON_SETTING, LEARNED_BY_HOOKS, nativeRuleText, selectNative, type Candidate } from "../native-select.js";

const team = (e: KnowledgeEntry): Candidate => ({ level: "team", entry: e });
const pr = (n: number) => `https://github.com/acme/app/pull/${n}`;
const hash = `sha256:${"0".repeat(64)}`;
/** A learned entry whose rendered bullet occupies exactly `tokens` estimated tokens. */
function learned(id: string, pulls: number[], tokens = 10, over: Partial<KnowledgeEntry["mex"]> = {}): KnowledgeEntry {
  const checks = pulls.map(n => ({ kind: "source", role: "supporting", files: {}, target: { url: `${pr(n)}#discussion_r${n}` },
    saw: { hash } })) as KnowledgeEntry["mex"]["checks"];
  const text = "x".repeat(tokens * 4 - `-  <!-- mex:${id} -->\n`.length);
  return entry(id, { source: { type: "review", ref: pulls.length ? pr(pulls[0]!) : "https://example.com/x", producer: "learn-deeper" },
    evidence: "review", checks, ...over }, text);
}
const held = (...ids: string[]) => new Map(ids.map(id => [`team/${id}`, "held" as const]));
const quote: KnowledgeEntry["mex"]["checks"][number] = { kind: "quote", role: "complete", files: {}, saw: { hash },
  target: { file: "CONTRIBUTING.md", exact: "Always use the stable branch for release fixes.", prefix: "", suffix: "" } };
const docs: Partial<KnowledgeEntry["mex"]> = {
  source: { type: "docs", ref: "CONTRIBUTING.md", producer: "learn-deeper" }, evidence: "docs", checks: [quote],
};
describe("layer A selection", () => {
  it("knows an area from a file pattern", () => {
    expect(isBroad("**")).toBe(true);
    expect(isBroad("apps/api/**")).toBe(true);
    expect(isBroad("src/**/*.ts")).toBe(false);
    expect(isBroad("src/index.ts")).toBe(false);
    expect(areaOf("apps/api/**")).toBe("apps/api");
    expect(areaOf("apps\\api\\**")).toBe("apps/api");
    expect(areaOf("**")).toBe("");
  });

  it("keeps only broad, strong, stable entries", () => {
    const { selected, skipped } = selectNative([
      team(entry("mx_good01")),
      team(entry("mx_fact01", { kind: "fact" })),
      team(entry("mx_mine01", { evidence: "mined", source: { type: "mined", ref: "git" } })),
      team(entry("mx_file01", { scope: ["src/**/*.ts"] })),
      team(entry("mx_rule01", { source: { type: "rule-file", ref: "CLAUDE.md" }, evidence: "docs" })),
      team(entry("mx_brok01")),
      team(entry("mx_chng01")),
      team(entry("mx_long01", {}, "x".repeat(700))),
      team(entry("mx_gone01", { status: "retired", retired: { reason: "old", by: "me", at: "2026-11-15" } })),
    ], new Map([["team/mx_brok01", "broken"], ["team/mx_chng01", "changed"], ["team/mx_good01", "held"]]));
    expect(selected.map(c => c.entry.mex.id)).toEqual(["mx_good01"]);
    expect(Object.fromEntries(skipped.map(s => [s.id, s.reason]))).toEqual({
      mx_fact01: "a fact isn't loaded every session", mx_mine01: "evidence too weak", mx_file01: "scoped to files, not an area",
      mx_rule01: "already in a rule file", mx_brok01: "verdict is broken", mx_chng01: "verdict is changed",
      mx_long01: "too long for a rule file", mx_gone01: "retired",
    });
  });

  // A rule file is read before any check can run, so a learned rule there
  // could be loaded as true after its code or source changed. Hooks give
  // each learned rule only when it is checked.
  it("keeps every learned rule out of rule files, whatever its scope, verdict or setting", () => {
    const handIn = { type: "hand-in" as const, match: "structural" as const, pattern: "hand-in" };
    const rules = [
      team(learned("mx_deepwide1", [1, 2], 20)),
      team(learned("mx_deeparea1", [1], 20, { scope: ["src/**"] })),
      team(learned("mx_deepproc1", [1, 2], 20, { when: [handIn] })),
      team(learned("mx_deepdocs1", [], 20, docs)),
      { level: "personal" as const, entry: learned("mx_deepmine1", [3], 20, { scope: ["src/**"] }) },
    ];
    const human = team(entry("mx_human01"));
    const verdicts = new Map([...held(...rules.map(c => c.entry.mex.id), "mx_human01"), ["personal/mx_deepmine1", "held" as const]]);
    const { selected, skipped } = selectNative([...rules, human], verdicts);
    expect(selected.map(c => c.entry.mex.id)).toEqual(["mx_human01"]);
    expect(skipped).toEqual(rules.map(c => ({ id: c.entry.mex.id, reason: LEARNED_BY_HOOKS })));
    // The setting is still accepted; it no longer changes what rule files hold.
    expect(LEARNED_ALWAYS_ON_SETTING).toBe("learning.alwaysOn");
  });

  it("uses the body when a saved one-line claim could leave off a condition", () => {
    const body = "Use the stable branch for fixes only after the freeze.";
    const rule = learned("mx_deeplegacy", [1]);
    rule.text = body;
    rule.mex.one_line = "Use the stable branch";
    expect(nativeRuleText(rule)).toBe(body);
    rule.mex.one_line = "Use the development branch for fixes.";
    expect(nativeRuleText(rule)).toBe(body);
  });
});
