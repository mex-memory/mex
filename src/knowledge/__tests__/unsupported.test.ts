import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildIndex } from "../../file-index/build.js";
import { literalPattern } from "../../file-index/classify.js";
import { indexDirectory, writePatterns } from "../../file-index/store.js";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { recordLocation } from "../../record/location.js";
import { withholdUnsupportedBrief, type BriefPreview } from "../brief.js";
import { formatCheck, runCheck } from "../check.js";
import { knowledgeProject } from "../context.js";
import { serializeEntry, type KnowledgeEntry } from "../entry.js";
import { selectNative } from "../native-select.js";
import { producerEntryId } from "../producers.js";
import { agentEntryVerdict, expand, recall } from "../store.js";
import { isUnsupportedInference, UNSUPPORTED_INFERENCE_REASON } from "../unsupported.js";

const hash = `sha256:${"a".repeat(64)}`;
const template = ".github/pull_request_template.md";
const generated = "out/api.ts";
const followKey = `follow\n${template}\nCHANGELOG.md`;
const historyKey = `generated\nhistory\n${generated}`;
const followId = producerEntryId("code-facts", followKey);
const historyId = producerEntryId("code-facts", historyKey);

let root: string, repo: string, home: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const options = () => ({ projectPath: repo, home, isNetwork: () => false });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mex-unsupported-"));
  repo = join(root, "repo"); home = join(root, "home");
  mkdirSync(repo);
  git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
  writeFileSync(join(repo, "README.md"), "# Fixture\n");
  git("add", "README.md"); git("commit", "-m", "Initial fixture");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function follow(over: Partial<KnowledgeEntry["mex"]> = {}, text = "The pull request template says to update `CHANGELOG.md` in the same turn."): KnowledgeEntry {
  return {
    mex: {
      id: followId, kind: "procedure", scope: ["**"],
      source: { type: "docs", ref: template, producer: "code-facts" }, evidence: "mined",
      one_line: "This pull request must update the changelog",
      when: [{ type: "file", match: "literal", pattern: "CHANGELOG.md" }],
      checks: [{ kind: "quote", role: "complete", files: {}, saw: { hash },
        target: { file: template, exact: "Update CHANGELOG.md", prefix: "", suffix: "" } }],
      status: "active", created: "2026-11-15", ...over,
    },
    text,
  };
}

function history(over: Partial<KnowledgeEntry["mex"]> = {}, text = "`out/api.ts` is generated from `proto/api.proto`; edit that and regenerate."): KnowledgeEntry {
  return {
    mex: {
      id: historyId, kind: "pitfall", scope: [generated],
      source: { type: "mined", ref: generated, producer: "code-facts" }, evidence: "mined",
      one_line: "`out/api.ts` is generated from `proto/api.proto`; edit that and regenerate.",
      checks: [
        { kind: "source", role: "complete", files: {}, saw: { hash }, target: { file: generated } },
        { kind: "source", role: "supporting", files: {}, saw: { hash }, target: { file: "proto/api.proto" } },
      ],
      status: "active", created: "2026-11-15", ...over,
    },
    text,
  };
}

function writeTeam(entry: KnowledgeEntry): string {
  const path = join(repo, ".mex", "learned", `${entry.mex.id}.md`);
  mkdirSync(dirname(path), { recursive: true });
  const raw = serializeEntry(entry);
  writeFileSync(path, raw);
  return path;
}

function writePersonal(entry: KnowledgeEntry): string {
  const project = knowledgeProject(options());
  const path = join(home, "projects", project.projectId, "notes", `${entry.mex.id}.md`);
  mkdirSync(dirname(path), { recursive: true });
  const raw = serializeEntry(entry);
  writeFileSync(path, raw);
  return path;
}

function followWithAnti(over: Partial<KnowledgeEntry["mex"]> = {}): KnowledgeEntry {
  return follow({
    when: [
      { type: "anti", match: "literal", pattern: "TODO" },
      { type: "file", match: "literal", pattern: "CHANGELOG.md" },
    ],
    ...over,
  });
}

function supportedTodoRule(): KnowledgeEntry {
  return {
    mex: {
      id: "mx_notodo001", kind: "rule", scope: ["src/**"],
      source: { type: "person", ref: "mex note 2026-11-16", quote: "Do not leave TODO comments in src." },
      evidence: "person", one_line: "Do not leave TODO comments in src.",
      when: [{ type: "anti", match: "literal", pattern: "TODO" }],
      checks: [], status: "active", created: "2026-11-16",
    },
    text: "Do not leave TODO comments in src.",
  };
}

function cacheHeld(ids: string[]): void {
  cacheVerdicts(ids.map(id => ({ id, verdict: "held" })));
}

function cacheVerdicts(rows: Array<{ id: string; verdict: string }>): void {
  const project = knowledgeProject(options());
  const hooks = recordLocation({ home }).hooks;
  mkdirSync(dirname(hooks), { recursive: true });
  const db = new DatabaseSync(hooks);
  db.exec("CREATE TABLE verdicts(project_id TEXT, checkout TEXT, entry_id TEXT, verdict TEXT, inputs_hash TEXT, checked_at TEXT, PRIMARY KEY(project_id,checkout,entry_id))");
  const put = db.prepare("INSERT INTO verdicts VALUES(?,?,?,?,'x','2026-11-20T10:00:00Z')");
  for (const row of rows) put.run(project.projectId, project.root, row.id, row.verdict);
  db.close();
}

describe("unsupported automatic code-fact identity", () => {
  it("tells a person they can inspect a withheld note by id", () => {
    expect(UNSUPPORTED_INFERENCE_REASON).toBe("Withheld. This automatic code-fact is not a supported inference. A person can still inspect it by id.");
    expect(UNSUPPORTED_INFERENCE_REASON).not.toMatch(/\bedit\b/u);
  });

  it("uses the code-facts producer id: mx_fact plus 32 lowercase SHA-256 hex characters", () => {
    expect(followId).toMatch(/^mx_fact[a-f0-9]{32}$/u);
    expect(historyId).toMatch(/^mx_fact[a-f0-9]{32}$/u);
    expect(producerEntryId("code-facts", followKey)).toBe(followId);
    expect(producerEntryId("code-facts", historyKey)).toBe(historyId);
  });

  it("matches the old follow and history keys, including a shared copy with no producer", () => {
    expect(isUnsupportedInference(follow())).toBe(true);
    expect(isUnsupportedInference(history())).toBe(true);
    const sharedFollow = follow(); delete sharedFollow.mex.source.producer;
    const sharedHistory = history(); delete sharedHistory.mex.source.producer;
    expect(isUnsupportedInference(sharedFollow)).toBe(true);
    expect(isUnsupportedInference(sharedHistory)).toBe(true);
  });

  it("keeps near-miss identities, person edits, changeset config, markers, decisions and notes", () => {
    expect(isUnsupportedInference(follow({ id: producerEntryId("code-facts", `${followKey}-near`) }))).toBe(false);
    expect(isUnsupportedInference(history({ id: producerEntryId("code-facts", `${historyKey}.bak`) }))).toBe(false);
    expect(isUnsupportedInference(follow({ when: [{ type: "file", match: "literal", pattern: "docs/**" }] }))).toBe(false);
    expect(isUnsupportedInference(follow({ source: { type: "docs", ref: "CONTRIBUTING.md", producer: "code-facts" } }))).toBe(false);
    expect(isUnsupportedInference(history({ source: { type: "mined", ref: "out/other.ts", producer: "code-facts" } }))).toBe(false);
    expect(isUnsupportedInference(follow({ evidence: "docs" }))).toBe(false);
    expect(isUnsupportedInference(follow({
      when: [{ type: "anti", match: "literal", pattern: "TODO" }, { type: "file", match: "literal", pattern: "CHANGELOG.md" }],
    }))).toBe(true);
    expect(isUnsupportedInference(follow({
      when: [{ type: "file", match: "literal", pattern: "docs/**" }, { type: "file", match: "literal", pattern: "CHANGELOG.md" }],
    }))).toBe(true);
    expect(isUnsupportedInference(follow({ kind: "rule" }))).toBe(false);
    expect(isUnsupportedInference(follow({ kind: "pitfall" }))).toBe(false);
    expect(isUnsupportedInference(history({ kind: "procedure" }))).toBe(false);
    expect(isUnsupportedInference(follow({ evidence: "person" }))).toBe(false);
    expect(isUnsupportedInference(follow({
      source: { type: "person", ref: "mex edit 2026-12-01T00:00:00.000Z", quote: "Update the changelog when the public API changes." },
      evidence: "person", checks: [], when: undefined,
    }, "Update the changelog when the public API changes."))).toBe(false);
    expect(isUnsupportedInference(follow({
      id: producerEntryId("code-facts", "follow\nchangeset"),
      source: { type: "config", ref: ".changeset/config.json", producer: "code-facts" },
      when: [{ type: "file", match: "literal", pattern: ".changeset/*.md" }],
      one_line: "This repo adds a changeset for changes there",
    }, "Changes under the packages need a changeset."))).toBe(false);
    expect(isUnsupportedInference(history({
      id: producerEntryId("code-facts", `generated\nmarker\n${generated}`),
      source: { type: "mined", ref: generated, producer: "code-facts" },
    }, "`out/api.ts` is generated (it carries a \"DO NOT EDIT\" header)."))).toBe(false);
    expect(isUnsupportedInference(history({
      id: producerEntryId("code-facts", "generated\ngitattributes\n*.snap"),
      source: { type: "mined", ref: ".gitattributes", producer: "code-facts" },
      scope: ["**/*.snap"],
    }))).toBe(false);
    expect(isUnsupportedInference(follow({
      id: "mx_decisionchangelog01", kind: "decision",
      source: { type: "person", ref: "mex note 2026-11-15", quote: "Keep CHANGELOG.md for user-facing changes." },
      evidence: "person", when: undefined, checks: [],
    }, "Keep CHANGELOG.md for user-facing changes."))).toBe(false);
    expect(isUnsupportedInference(follow({
      id: "mx_notehistory01", kind: "rule",
      source: { type: "person", ref: "mex note 2026-11-15", quote: "Do not edit generated history files by hand." },
      evidence: "person", when: undefined, checks: [],
    }, "Do not edit generated history files by hand."))).toBe(false);
    expect(isUnsupportedInference(follow({ source: { type: "docs", ref: template, producer: "learn-deeper" } }))).toBe(false);
    expect(isUnsupportedInference(follow({ when: undefined }))).toBe(false);
  });
});

describe("read-time withholding", () => {
  it("withholds held cached follow and history entries on check without the native binary", () => {
    const kept = follow({
      id: producerEntryId("code-facts", "follow\nchangeset"),
      source: { type: "config", ref: ".changeset/config.json" },
      when: [{ type: "file", match: "literal", pattern: ".changeset/*.md" }],
      one_line: "This repo adds a changeset for changes there",
      checks: [{ kind: "source", role: "complete", files: {}, saw: { hash }, target: { file: ".changeset/config.json" } }],
    }, "Changes under the packages need a changeset.");
    delete kept.mex.source.producer;
    const followPath = writeTeam((() => { const entry = follow(); delete entry.mex.source.producer; return entry; })());
    const historyPath = writeTeam((() => { const entry = history(); delete entry.mex.source.producer; return entry; })());
    writeTeam(kept);
    git("add", ".mex/learned"); git("commit", "-m", "stored facts");
    cacheHeld([followId, historyId, kept.mex.id]);
    const before = { follow: readFileSync(followPath), history: readFileSync(historyPath), head: git("rev-parse", "HEAD").trim() };
    const report = runCheck({ ...options(), binary: null });
    expect(report.source).toBe("cache");
    expect(report.entries.find(item => item.id === followId)).toMatchObject({ verdict: "broken", conflict: UNSUPPORTED_INFERENCE_REASON });
    expect(report.entries.find(item => item.id === historyId)).toMatchObject({ verdict: "broken", conflict: UNSUPPORTED_INFERENCE_REASON });
    expect(report.entries.find(item => item.id === kept.mex.id)?.verdict).toBe("held");
    expect(report.ok).toBe(true);
    expect(formatCheck(report, repo)).toContain(UNSUPPORTED_INFERENCE_REASON);
    expect(formatCheck(report, repo)).toContain(followId);
    expect(formatCheck(report, repo)).not.toContain(follow().mex.one_line);
    expect(formatCheck(report, repo)).not.toContain(history().mex.one_line);
    expect(JSON.stringify(report)).not.toContain(follow().mex.one_line);
    expect(readFileSync(followPath)).toEqual(before.follow);
    expect(readFileSync(historyPath)).toEqual(before.history);
    expect(git("rev-parse", "HEAD").trim()).toBe(before.head);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("withholds a held cached follow that also has an extra anti trigger, and keeps independent checks", () => {
    const kept = follow({
      id: producerEntryId("code-facts", "follow\nchangeset"),
      source: { type: "config", ref: ".changeset/config.json" },
      when: [{ type: "file", match: "literal", pattern: ".changeset/*.md" }],
      one_line: "This repo adds a changeset for changes there",
      checks: [{ kind: "source", role: "complete", files: {}, saw: { hash }, target: { file: ".changeset/config.json" } }],
    }, "Changes under the packages need a changeset.");
    const personal = follow({
      id: "mx_keepchangelog1", kind: "rule",
      source: { type: "person", ref: "mex note 2026-11-16", quote: "Keep the changelog with every user-facing change." },
      evidence: "person", when: undefined, checks: [], one_line: "Keep the changelog with every user-facing change.",
    }, "Keep the changelog with every user-facing change.");
    const stale = follow({
      id: "mx_staleapi0001", kind: "fact",
      source: { type: "person", ref: "mex note 2026-11-16", quote: "The API uses date-fns." },
      evidence: "person", when: undefined, checks: [], one_line: "The API uses date-fns.",
    }, "The API uses date-fns.");
    const entry = followWithAnti();
    expect(isUnsupportedInference(entry)).toBe(true);
    expect(entry.mex.id).toBe(followId);
    writeTeam(entry);
    writeTeam(kept);
    writeTeam(stale);
    writePersonal(personal);
    cacheVerdicts([
      { id: followId, verdict: "held" },
      { id: kept.mex.id, verdict: "held" },
      { id: personal.mex.id, verdict: "held" },
      { id: stale.mex.id, verdict: "broken" },
    ]);
    const report = runCheck({ ...options(), binary: null });
    const withheld = report.entries.find(item => item.id === followId);
    expect(report.source).toBe("cache");
    expect(withheld).toMatchObject({ verdict: "broken", conflict: UNSUPPORTED_INFERENCE_REASON, one_line: "", checks: [] });
    expect(report.entries.find(item => item.id === kept.mex.id)?.verdict).toBe("held");
    expect(report.entries.find(item => item.id === personal.mex.id)?.verdict).toBe("held");
    expect(report.entries.find(item => item.id === stale.mex.id)?.verdict).toBe("broken");
    expect(report.findings.filter(finding => finding.proven).map(finding => finding.id)).toEqual([stale.mex.id]);
    expect(report.ok).toBe(false);
    const printed = formatCheck(report, repo);
    expect(printed).toContain(followId);
    expect(printed).toContain(UNSUPPORTED_INFERENCE_REASON);
    expect(printed).not.toContain(entry.mex.one_line);
    expect(printed).not.toContain("Update CHANGELOG.md");
    expect(JSON.stringify(report)).not.toContain(entry.mex.one_line);
    expect(expand(followId, options()).entry.mex.one_line).toBe(entry.mex.one_line);
    expect(expand(followId, options()).entry.mex.when).toEqual(entry.mex.when);
  });

  it("does not count an unsupported follow anti trigger in full conformance", async () => {
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "app.ts"), "const todo = 'TODO';\n");
    const entry = followWithAnti();
    const rule = supportedTodoRule();
    writeTeam(entry);
    writeTeam(rule);
    git("add", "."); git("commit", "-m", "todo in src");
    const project = knowledgeProject(options());
    writePatterns(indexDirectory(project.location.directory, project.projectId), [literalPattern("TODO")]);
    await buildIndex({ root: repo, projectId: project.projectId, recordDirectory: project.location.directory, workers: 0 });
    const report = runCheck({ ...options(), binary: null });
    const notes = report.findings.filter(finding => finding.kind === "conformance");
    expect(report.entries.find(item => item.id === followId)).toMatchObject({ verdict: "broken", conflict: UNSUPPORTED_INFERENCE_REASON, one_line: "" });
    expect(notes.map(finding => finding.id)).toEqual([rule.mex.id]);
    expect(notes[0]?.message).toContain(`"TODO" occurs`);
    expect(notes.every(finding => finding.id !== followId)).toBe(true);
    expect(report.ok).toBe(true);
  }, 60_000);

  it("still withholds when cached checks are missing or incomplete", () => {
    writeTeam(follow({ checks: [] }));
    writeTeam(history({ checks: [] }));
    const report = runCheck({ ...options(), binary: null });
    expect(report.source).toBe("none");
    expect(report.entries.map(item => [item.id, item.verdict, item.conflict]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      [followId, "broken", UNSUPPORTED_INFERENCE_REASON],
      [historyId, "broken", UNSUPPORTED_INFERENCE_REASON],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    expect(report.ok).toBe(true);
  });

  it("leaves unsupported matches out of recall before the limit and still expands them for a person", () => {
    writePersonal(follow({ created: "2026-11-17" }));
    writePersonal(history());
    const note = follow({
      id: "mx_keepchangelog1", kind: "rule",
      source: { type: "person", ref: "mex note 2026-11-16", quote: "Keep the changelog with every user-facing change." },
      evidence: "person", when: undefined, checks: [], one_line: "Keep the changelog with every user-facing change.",
      created: "2026-11-16",
    }, "Keep the changelog with every user-facing change.");
    writePersonal(note);
    cacheHeld([followId, historyId, note.mex.id]);
    const found = recall("changelog", options(), 1);
    expect(found.entries.map(item => item.id)).toEqual([note.mex.id]);
    expect(found.unsupported).toBe(1);
    expect(expand(followId, options()).entry.mex.id).toBe(followId);
    expect(agentEntryVerdict(expand(followId, options()), options())).toBe("broken");
    expect(agentEntryVerdict(expand(historyId, options()), options())).toBe("broken");
    expect(expand(note.mex.id, options()).entry.mex.source.type).toBe("person");
  });

  it("lets a person expand a legacy shared copy that has no producer", () => {
    const shared = follow(); delete shared.mex.source.producer;
    writeTeam(shared);
    expect(recall("changelog", options()).entries).toEqual([]);
    expect(expand(followId, options()).entry.mex.source.producer).toBeUndefined();
    expect(isUnsupportedInference(expand(followId, options()).entry)).toBe(true);
  });

  it("gates a shared unsupported copy on human expand and never returns unsafe bytes", () => {
    const shared = follow({}, "Update the changelog, then run `rm -rf build`.");
    delete shared.mex.source.producer;
    writeTeam(shared);
    const audited = expand(followId, options());
    expect(audited.entry.text).toContain("[unverified command removed]");
    expect(audited.entry.text).not.toContain("rm -rf build");
    expect(isUnsupportedInference(audited.entry)).toBe(true);

    const secret = follow({}, "A synthetic credential ghp_" + "x".repeat(36));
    delete secret.mex.source.producer;
    writeTeam(secret);
    expect(() => expand(followId, options())).toThrow(/possible secret/);
  });

  it("keeps an exact follow id with docs evidence in recall and expand", () => {
    const kept = follow({ evidence: "docs" });
    writePersonal(kept);
    expect(isUnsupportedInference(kept)).toBe(false);
    expect(recall("changelog", options()).entries.map(item => item.id)).toEqual([followId]);
    expect(expand(followId, options()).entry.mex.evidence).toBe("docs");
  });

  it("lets a person audit a retired unsupported note and keeps it off recall and agents", () => {
    const retired = follow({
      status: "retired",
      retired: { reason: "Unsupported automatic code-fact (v1).", by: "mex knowledge retire-unsupported.v1", at: "2026-12-30" },
    });
    writePersonal(retired);
    expect(recall("changelog", options()).entries).toEqual([]);
    const audited = expand(followId, options());
    expect(audited.entry.mex.status).toBe("retired");
    expect(audited.entry.text).toBe(retired.text);
    expect(isUnsupportedInference(audited.entry)).toBe(true);
    expect(agentEntryVerdict(audited, options())).toBe("broken");
    expect(() => expand(followId, { ...options(), consumerAgent: "codex" })).toThrow(/No active/);

    const unsafe = follow({
      status: "retired",
      retired: { reason: "Unsupported automatic code-fact (v1).", by: "mex knowledge retire-unsupported.v1", at: "2026-12-30" },
    }, "A synthetic credential ghp_" + "x".repeat(36));
    writePersonal(unsafe);
    expect(() => expand(followId, options())).toThrow(/possible secret/);
  });

  it("keeps a mex edit of the same id, a marker pitfall, and a same-target decision in recall", () => {
    const edited = follow({
      source: { type: "person", ref: "mex edit 2026-12-01T00:00:00.000Z", quote: "Update CHANGELOG.md for user-facing API changes." },
      evidence: "person", checks: [], when: undefined,
      one_line: "Update CHANGELOG.md for user-facing API changes.",
    }, "Update CHANGELOG.md for user-facing API changes.");
    const marker = history({
      id: producerEntryId("code-facts", `generated\nmarker\n${generated}`),
      one_line: "`out/api.ts` is generated; don't edit it by hand.",
    }, "`out/api.ts` is generated; don't edit it by hand.");
    const decision = history({
      id: "mx_decisionapi0001", kind: "decision",
      source: { type: "person", ref: "mex note 2026-11-16", quote: "Keep out/api.ts generated from the proto file." },
      evidence: "person", checks: [],
      one_line: "Keep out/api.ts generated from the proto file.",
    }, "Keep out/api.ts generated from the proto file.");
    writePersonal(edited); writePersonal(marker); writePersonal(decision);
    expect(recall("changelog", options()).entries.map(item => item.id)).toEqual([followId]);
    expect(recall("generated", options()).entries.map(item => item.id).sort()).toEqual([decision.mex.id, marker.mex.id].sort());
    expect(isUnsupportedInference(expand(followId, options()).entry)).toBe(false);
  });

  it("drops unsupported brief items and leaves stored bytes unchanged", () => {
    const followPath = writeTeam(follow());
    const note = follow({
      id: "mx_keepchangelog1", kind: "rule",
      source: { type: "person", ref: "mex note 2026-11-16", quote: "Keep the changelog with every user-facing change." },
      evidence: "person", when: undefined, checks: [], one_line: "Keep the changelog with every user-facing change.",
    }, "Keep the changelog with every user-facing change.");
    writeTeam(note);
    const before = readFileSync(followPath);
    const preview: BriefPreview = {
      ok: true, token_bound: 40,
      text: `[mex start-preview]\nPriority: current request\n${follow().mex.one_line} (${followId})\n${note.mex.one_line} (${note.mex.id})`,
      items: [
        { id: followId, line: follow().mex.one_line, level: "team", verdict: "held", tokens: 12 },
        { id: note.mex.id, line: note.mex.one_line, level: "team", verdict: "held", tokens: 10 },
      ],
      coverage: { files: [{ path: "CHANGELOG.md", agents: ["codex"], scope: ["**"], ids: [followId, note.mex.id], hash }] },
    };
    const filtered = withholdUnsupportedBrief(preview, knowledgeProject(options()));
    expect(filtered.items.map(item => item.id)).toEqual([note.mex.id]);
    expect(filtered.text).not.toContain(followId);
    expect(filtered.text).toContain(note.mex.id);
    expect(filtered.coverage.files[0]?.ids).toEqual([note.mex.id]);
    expect(readFileSync(followPath)).toEqual(before);
  });

  it("keeps unsupported automatic facts out of native rule selection", () => {
    const { selected, skipped } = selectNative([
      { level: "team", entry: follow() },
    ], new Map([[`team/${followId}`, "held"]]));
    expect(selected).toEqual([]);
    expect(skipped).toEqual([{ id: followId, reason: "unsupported automatic code-fact" }]);
  });
});

const nativeCheck = process.env.MEX_TEST_REAL_HOOK_BINARY === "1" && spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
describe.skipIf(!nativeCheck)("native check withholding", () => {
  let binary: string, binDir: string;
  beforeAll(async () => {
    binDir = mkdtempSync(join(tmpdir(), "mex-unsupported-bin-"));
    binary = await behaviorHookBinary(binDir);
  }, 300_000);
  afterAll(() => { if (binDir) rmSync(binDir, { recursive: true, force: true }); });

  it("withholds a native held follow entry and leaves stored bytes unchanged", () => {
    mkdirSync(join(repo, ".github"), { recursive: true });
    writeFileSync(join(repo, template), "Update CHANGELOG.md\n");
    mkdirSync(join(repo, "out"), { recursive: true });
    writeFileSync(join(repo, generated), "package api\n");
    const followPath = writeTeam(follow());
    writeTeam(history());
    git("add", ".mex/learned", ".github", "out"); git("commit", "-m", "stored facts");
    const before = { follow: readFileSync(followPath), head: git("rev-parse", "HEAD").trim() };
    const report = runCheck({ ...options(), binary });
    expect(report.source).toBe("native");
    expect(report.entries.find(item => item.id === followId)).toMatchObject({ verdict: "broken", conflict: UNSUPPORTED_INFERENCE_REASON });
    expect(report.entries.find(item => item.id === historyId)).toMatchObject({ verdict: "broken", conflict: UNSUPPORTED_INFERENCE_REASON });
    expect(report.ok).toBe(true);
    expect(formatCheck(report, repo)).not.toContain(follow().mex.one_line);
    expect(JSON.stringify(report.entries.find(item => item.id === followId))).not.toContain(follow().mex.one_line);
    expect(readFileSync(followPath)).toEqual(before.follow);
    expect(git("rev-parse", "HEAD").trim()).toBe(before.head);
  });

  it("does not fail --diff when an old follow-up with an extra anti trigger sees that pattern added", () => {
    mkdirSync(join(repo, ".github"), { recursive: true });
    writeFileSync(join(repo, template), "Update CHANGELOG.md\n");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "app.ts"), "export const ready = true;\n");
    const entry = followWithAnti();
    expect(isUnsupportedInference(entry)).toBe(true);
    expect(entry.mex.id).toBe(producerEntryId("code-facts", followKey));
    writeTeam(entry);
    git("add", ".mex/learned", ".github", "src"); git("commit", "-m", "stored follow-up");
    git("checkout", "-b", "todo");
    writeFileSync(join(repo, "src", "app.ts"), "export const ready = true;\nconst todo = 'TODO';\n");
    git("add", "src/app.ts"); git("commit", "-m", "add TODO");
    const report = runCheck({ ...options(), binary, diff: "HEAD~1" });
    expect(report.source).toBe("native");
    expect(report.entries.find(item => item.id === followId)).toMatchObject({ verdict: "broken", conflict: UNSUPPORTED_INFERENCE_REASON, one_line: "", checks: [] });
    expect(report.findings.filter(finding => finding.proven)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(formatCheck(report, repo)).toContain(followId);
    expect(formatCheck(report, repo)).not.toContain(entry.mex.one_line);
    expect(expand(followId, options()).entry.mex.one_line).toBe(entry.mex.one_line);
  });

  it("still fails --diff when a supported team rule names the added anti pattern", () => {
    mkdirSync(join(repo, ".github"), { recursive: true });
    writeFileSync(join(repo, template), "Update CHANGELOG.md\n");
    mkdirSync(join(repo, "src"));
    mkdirSync(join(repo, ".changeset"));
    writeFileSync(join(repo, "src", "app.ts"), "export const ready = true;\n");
    writeFileSync(join(repo, ".changeset", "config.json"), "{}\n");
    const entry = followWithAnti();
    const rule = supportedTodoRule();
    const kept = follow({
      id: producerEntryId("code-facts", "follow\nchangeset"),
      source: { type: "config", ref: ".changeset/config.json", producer: "code-facts" },
      when: [{ type: "file", match: "literal", pattern: ".changeset/*.md" }],
      one_line: "This repo adds a changeset for changes there",
      checks: [{ kind: "source", role: "complete", files: {}, saw: { hash }, target: { file: ".changeset/config.json" } }],
    }, "Changes under the packages need a changeset.");
    writeTeam(entry);
    writeTeam(rule);
    writeTeam(kept);
    git("add", ".mex/learned", ".github", ".changeset", "src"); git("commit", "-m", "stored rules");
    git("checkout", "-b", "todo");
    writeFileSync(join(repo, "src", "app.ts"), "export const ready = true;\nconst todo = 'TODO';\n");
    git("add", "src/app.ts"); git("commit", "-m", "add TODO");
    const report = runCheck({ ...options(), binary, diff: "HEAD~1" });
    expect(report.entries.find(item => item.id === followId)).toMatchObject({ verdict: "broken", conflict: UNSUPPORTED_INFERENCE_REASON, one_line: "" });
    expect(report.findings.filter(finding => finding.proven).map(finding => finding.id)).toEqual([rule.mex.id]);
    expect(report.findings.filter(finding => finding.proven).map(finding => finding.message)).toEqual([
      `src/app.ts adds "TODO", which "${rule.mex.one_line}" rules out`,
    ]);
    expect(report.ok).toBe(false);
    expect(isUnsupportedInference(kept)).toBe(false);
  });
});
