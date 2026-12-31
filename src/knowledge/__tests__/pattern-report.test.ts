import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { knowledgeProject } from "../context.js";
import { serializeEntry, type KnowledgeEntry } from "../entry.js";
import { formatPatternReport, patternReport } from "../pattern-report.js";
import { producerEntryId } from "../producers.js";
import { isUnsupportedInference } from "../unsupported.js";
import { entry } from "./fixtures.js";

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
afterEach(() => vi.unstubAllEnvs());

const anti = (pattern: string) => [{ type: "anti" as const, match: "literal" as const, pattern }];

function repo() {
  const base = mkdtempSync(join(tmpdir(), "mex-pattern-report-")); roots.push(base);
  const root = join(base, "repo"); mkdirSync(join(root, ".mex", "learned"), { recursive: true });
  execFileSync("git", ["init", "-q", root]);
  vi.stubEnv("MEX_HOME", join(base, "home"));
  const options = { projectPath: root };
  const team = (id: string, over: Parameters<typeof entry>[1], text: string) =>
    writeFileSync(join(root, ".mex", "learned", `${id}.md`), serializeEntry(entry(id, over, text)));
  const monitor = (entries: Record<string, unknown>) => {
    const project = knowledgeProject(options);
    const dir = join(project.location.directory, "projects", project.projectId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pattern-monitor.json"), JSON.stringify({ version: 1, entries }));
  };
  const personal = (note: KnowledgeEntry) => {
    const project = knowledgeProject(options);
    const dir = join(project.location.home, "projects", project.projectId, "notes");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${note.mex.id}.md`);
    const raw = serializeEntry(note);
    writeFileSync(path, raw);
    return { path, raw };
  };
  return { options, team, monitor, personal };
}

// Team entries pass the secret and evidence gates, which call git per
// entry: slow on a busy machine, hence the longer timeouts.
describe("pattern monitoring in mex report", () => {
  it("lists patterns silent for 90 days and the ones in the digest", () => {
    const { options, team, monitor } = repo();
    const now = new Date("2026-11-19T12:00:00Z");
    team("mx_silent", { created: "2026-06-01", when: anti("legacyCall(") }, "Don't call legacyCall, because it was replaced.");
    team("mx_firedx", { created: "2026-06-01", when: anti("moment(") }, "Use date-fns, because moment is unmaintained.");
    team("mx_younger", { created: "2026-10-01", when: anti("oldApi(") }, "Use newApi, because oldApi is gone.");
    team("mx_nopatt", { created: "2026-06-01" }, "Keep handlers small, because they are hard to test.");
    // A hand-in marker is not a code pattern, so it is not a silent pattern.
    team("mx_handin", { created: "2026-06-01", when: [{ type: "hand-in", match: "structural", pattern: "hand-in" }] }, "Start commit messages with a conventional prefix.");
    team("mx_digest", { created: "2026-06-01", when: anti("console.log(") }, "Log through the logger, because logs are shipped.");
    team("mx_oldfire", { created: "2026-01-01", when: anti("var ") }, "Use const, because var hoists.");
    monitor({
      mx_firedx: { last_fired: "2026-11-10", window: "2026-11-01", fired: 2, violations: 1 },
      mx_digest: { last_fired: "2026-11-18", window: "2026-11-01", fired: 12, violations: 0 },
      mx_oldfire: { last_fired: "2026-07-01", window: "2026-07-01", fired: 1, violations: 0 },
    });
    const report = patternReport(options, now);
    // Never fired, or last fired before the 90 days; too-young and
    // pattern-less entries are left out.
    expect(report.silent.map(row => row.id)).toEqual(["mx_silent", "mx_oldfire"]);
    expect(report.silent[1]?.last_fired).toBe("2026-07-01");
    expect(report.digest.map(row => row.id)).toEqual(["mx_digest"]);
    const lines = formatPatternReport(report).join("\n");
    expect(lines).toContain("haven't fired in 90 days");
    expect(lines).toContain("mx_silent Don't call legacyCall, because it was replaced. (last fired never)");
    expect(lines).toContain("area digest");
  }, 60_000);

  it("says nothing without patterns, and survives a broken monitor file", () => {
    const { options, team, monitor } = repo();
    team("mx_nopatt", { created: "2026-01-01" }, "Keep handlers small, because they are hard to test.");
    monitor({ mx_nopatt: "not an object" });
    const report = patternReport(options, new Date("2026-11-19T12:00:00Z"));
    expect(report).toEqual({ silent: [], digest: [] });
    expect(formatPatternReport(report)).toEqual([]);
  }, 60_000);

  it("keeps legacy template and history inferences out of silent and digest lists without a publication receipt", () => {
    const { options, monitor, personal } = repo();
    const now = new Date("2026-11-19T12:00:00Z");
    const template = ".github/pull_request_template.md", generated = "out/api.ts";
    const followId = producerEntryId("code-facts", `follow\n${template}\nCHANGELOG.md`);
    const historyId = producerEntryId("code-facts", `generated\nhistory\n${generated}`);
    const changesetId = producerEntryId("code-facts", "follow\nchangeset");
    const docsId = producerEntryId("code-facts", `follow\nCONTRIBUTING.md\nCHANGELOG.md`);
    const follow: KnowledgeEntry = {
      mex: {
        id: followId, kind: "procedure", scope: ["**"], evidence: "mined",
        source: { type: "docs", ref: template, producer: "code-facts" },
        one_line: "LEGACY_TEMPLATE_FOLLOW this pull request must update the changelog",
        when: [{ type: "file", match: "literal", pattern: "CHANGELOG.md" }],
        checks: [], status: "active", created: "2026-06-01",
      },
      text: "LEGACY_TEMPLATE_FOLLOW_TEXT update CHANGELOG.md from the pull request template.",
    };
    const history: KnowledgeEntry = {
      mex: {
        id: historyId, kind: "pitfall", scope: [generated], evidence: "mined",
        source: { type: "mined", ref: generated, producer: "code-facts" },
        one_line: "LEGACY_HISTORY_PITFALL out/api.ts is generated from history",
        when: [{ type: "file", match: "literal", pattern: generated }],
        checks: [], status: "active", created: "2026-06-01",
      },
      text: "LEGACY_HISTORY_PITFALL_TEXT out/api.ts is generated from history.",
    };
    const changeset: KnowledgeEntry = {
      mex: {
        id: changesetId, kind: "procedure", scope: ["packages/**"], evidence: "mined",
        source: { type: "config", ref: ".changeset/config.json", producer: "code-facts" },
        one_line: "This repo adds a changeset for changes there",
        when: [{ type: "file", match: "literal", pattern: ".changeset/*.md" }],
        checks: [], status: "active", created: "2026-06-01",
      },
      text: "Changes under the packages need a changeset.",
    };
    const docs: KnowledgeEntry = {
      mex: {
        id: docsId, kind: "procedure", scope: ["**"], evidence: "docs",
        source: { type: "docs", ref: "CONTRIBUTING.md", producer: "code-facts" },
        one_line: "CONTRIBUTING.md asks for a changelog update",
        when: [{ type: "file", match: "literal", pattern: "CHANGELOG.md" }],
        checks: [], status: "active", created: "2026-06-01",
      },
      text: "CONTRIBUTING.md asks for a changelog update.",
    };
    const person = entry("mx_keepchangelog1", {
      created: "2026-06-01", when: anti("legacyCall("),
      one_line: "Keep the changelog with every user-facing change.",
    }, "Keep the changelog with every user-facing change.");
    expect(followId).toMatch(/^mx_fact[a-f0-9]{32}$/u);
    expect(historyId).toMatch(/^mx_fact[a-f0-9]{32}$/u);
    expect(isUnsupportedInference(follow)).toBe(true);
    expect(isUnsupportedInference(history)).toBe(true);
    expect(isUnsupportedInference(changeset)).toBe(false);
    expect(isUnsupportedInference(docs)).toBe(false);
    expect(isUnsupportedInference(person)).toBe(false);
    const stored = [follow, history, changeset, docs, person].map(personal);
    monitor({
      [historyId]: { last_fired: "2026-11-18", window: "2026-11-01", fired: 12, violations: 0 },
      [person.mex.id]: { last_fired: "2026-11-18", window: "2026-11-01", fired: 12, violations: 0 },
    });
    const report = patternReport(options, now);
    expect(report.silent.map(row => row.id).sort()).toEqual([changesetId, docsId].sort());
    expect(report.digest.map(row => row.id)).toEqual([person.mex.id]);
    const lines = formatPatternReport(report).join("\n");
    expect(lines).not.toContain(followId);
    expect(lines).not.toContain(historyId);
    expect(lines).not.toContain("LEGACY_TEMPLATE_FOLLOW");
    expect(lines).not.toContain("LEGACY_HISTORY_PITFALL");
    expect(lines).toContain(changesetId);
    expect(lines).toContain(docsId);
    expect(lines).toContain(person.mex.id);
    for (const file of stored) expect(readFileSync(file.path, "utf8")).toBe(file.raw);
  }, 60_000);

  it("still lists a person edit of the same follow id", () => {
    const { options, personal } = repo();
    const template = ".github/pull_request_template.md";
    const followId = producerEntryId("code-facts", `follow\n${template}\nCHANGELOG.md`);
    const edited: KnowledgeEntry = {
      mex: {
        id: followId, kind: "rule", scope: ["**"], evidence: "person",
        source: { type: "person", ref: "mex edit 2026-12-01T00:00:00.000Z", quote: "Update CHANGELOG.md for user-facing API changes." },
        one_line: "Update CHANGELOG.md for user-facing API changes.",
        when: [{ type: "file", match: "literal", pattern: "CHANGELOG.md" }],
        checks: [], status: "active", created: "2026-06-01",
      },
      text: "Update CHANGELOG.md for user-facing API changes.",
    };
    expect(isUnsupportedInference(edited)).toBe(false);
    personal(edited);
    const report = patternReport(options, new Date("2026-11-19T12:00:00Z"));
    expect(report.silent.map(row => row.id)).toEqual([followId]);
  }, 60_000);
});
