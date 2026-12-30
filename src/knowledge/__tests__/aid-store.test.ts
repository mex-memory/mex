import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openRecordReadOnly } from "../../record/index.js";
import { knowledgeProject } from "../context.js";
import { serializeEntry, type KnowledgeEntry } from "../entry.js";
import { producerEntryId } from "../producers.js";
import { note } from "../store.js";
import { changeAid, refreshAids } from "../aid-store.js";
import { expand } from "../store.js";
import { applyEnrich, planEnrich, runEnrich } from "../enrich.js";
import { isUnsupportedInference } from "../unsupported.js";
import type { AidRanker } from "../aids.js";

let root: string, repo: string, home: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mex-aids-")); repo = join(root, "repo"); home = join(root, "user", ".mex");
  mkdirSync(repo);
  git(repo, "init", "-b", "main"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.test");
  writeFileSync(join(repo, "README.md"), "# Fixture\n"); git(repo, "add", "README.md"); git(repo, "commit", "-m", "Initial fixture");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const options = () => ({ projectPath: repo, home, isNetwork: () => false });
/** Ranks a query to the entries whose one line or alias shares its first word; the gate sends the top one. */
const byFirstWord: AidRanker = (entries, queries) => new Map(queries.map(q => {
  const word = q.text.split(" ")[0].toLowerCase();
  return [q.id, entries.filter(e => e.mex.one_line.toLowerCase().includes(word) || (e.mex.aliases ?? []).some(a => a.toLowerCase().startsWith(word))).map((e, i) => ({ id: e.mex.id, score: 1 / (i + 1), sent: i === 0 }))];
}));
const hash = `sha256:${"a".repeat(64)}`;
const template = ".github/pull_request_template.md";
const generated = "out/api.ts";
const followId = producerEntryId("code-facts", `follow\n${template}\nCHANGELOG.md`);
const historyId = producerEntryId("code-facts", `generated\nhistory\n${generated}`);
const changesetId = producerEntryId("code-facts", "follow\nchangeset");

function follow(over: Partial<KnowledgeEntry["mex"]> = {}, text = "LEGACY_TEMPLATE_FOLLOW_TEXT update CHANGELOG.md from the pull request template."): KnowledgeEntry {
  return {
    mex: {
      id: followId, kind: "procedure", scope: ["**"],
      source: { type: "docs", ref: template, producer: "code-facts" }, evidence: "mined",
      one_line: "LEGACY_TEMPLATE_FOLLOW this pull request must update the changelog",
      when: [{ type: "file", match: "literal", pattern: "CHANGELOG.md" }],
      checks: [{ kind: "quote", role: "complete", files: {}, saw: { hash },
        target: { file: template, exact: "Update CHANGELOG.md", prefix: "", suffix: "" } }],
      status: "active", created: "2026-11-15", ...over,
    },
    text,
  };
}

function history(over: Partial<KnowledgeEntry["mex"]> = {}, text = "LEGACY_HISTORY_PITFALL_TEXT out/api.ts is generated from history."): KnowledgeEntry {
  return {
    mex: {
      id: historyId, kind: "pitfall", scope: [generated],
      source: { type: "mined", ref: generated, producer: "code-facts" }, evidence: "mined",
      one_line: "LEGACY_HISTORY_PITFALL out/api.ts is generated from history",
      checks: [{ kind: "source", role: "complete", files: {}, saw: { hash }, target: { file: generated } }],
      status: "active", created: "2026-11-15", ...over,
    },
    text,
  };
}

function changeset(): KnowledgeEntry {
  return {
    mex: {
      id: changesetId, kind: "procedure", scope: ["packages/**"], evidence: "mined",
      source: { type: "config", ref: ".changeset/config.json", producer: "code-facts" },
      one_line: "This repo adds a changeset for changes there",
      when: [{ type: "file", match: "literal", pattern: ".changeset/*.md" }],
      checks: [{ kind: "source", role: "complete", files: {}, saw: { hash }, target: { file: ".changeset/config.json" } }],
      status: "active", created: "2026-11-15",
    },
    text: "Changes under the packages need a changeset.",
  };
}

function writePersonal(entry: KnowledgeEntry): string {
  const project = knowledgeProject(options());
  const path = join(home, "projects", project.projectId, "notes", `${entry.mex.id}.md`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeEntry(entry));
  return path;
}

describe("mex alias and mex ask on a personal note", () => {
  it("keeps a filtered alias, records every verdict, and removes by hand", () => {
    const saved = note({ text: "Webhook retries back off, because providers rate-limit." }, options());
    note({ text: "Deploys run from the release branch, because main is protected." }, options());
    const id = saved.entry.mex.id;
    const kept = changeAid({ id, kind: "alias", op: "add", text: "webhook storm" }, options(), undefined, byFirstWord);
    expect(kept).toMatchObject({ level: "personal", changed: true, verdict: { kept: true } });
    expect(kept.entry.mex.aliases).toEqual(["webhook storm"]);
    const dropped = changeAid({ id, kind: "ask", op: "add", text: "deploys keep failing, why?" }, options(), undefined, byFirstWord);
    expect(dropped).toMatchObject({ changed: false, verdict: { kept: false } });
    const reader = openRecordReadOnly(options())!;
    try {
      expect(reader.all<{ text: string; kept: number; source: string }>("SELECT text,kept,source FROM aid_verdicts ORDER BY text"))
        .toEqual([{ text: "deploys keep failing, why?", kept: 0, source: "hand" }, { text: "webhook storm", kept: 1, source: "hand" }]);
    } finally { reader.close(); }
    const removed = changeAid({ id, kind: "alias", op: "remove", text: "Webhook Storm" }, options(), undefined, byFirstWord);
    expect(removed.entry.mex.aliases).toBeUndefined();
    expect(() => changeAid({ id, kind: "alias", op: "remove", text: "missing" }, options(), undefined, byFirstWord)).toThrow(/no such alias/u);
  });
});

describe("mex entries enrich", () => {
  it("plans at $0, makes one call, previews only filtered aids, and writes exactly the preview", async () => {
    const a = note({ text: "Webhook retries back off, because providers rate-limit." }, options()).entry.mex.id;
    const b = note({ text: "Deploys run from the release branch, because main is protected." }, options()).entry.mex.id;
    const plan = planEnrich(options());
    expect(plan.entries.map(e => e.id).sort()).toEqual([a, b].sort());
    let calls = 0;
    const preview = await runEnrich(options(), async prompt => {
      calls++;
      expect(prompt).toContain("doesn't know the entry exists");
      return `Here you go: {"entries":[{"id":"${a}","aliases":["webhook 429s","deploys wrong"],"asks":["webhook retries keep failing?"]},{"id":"mx_unknown","aliases":["x"]}]}`;
    }, byFirstWord);
    expect(calls).toBe(1);
    expect(preview.changes).toEqual([expect.objectContaining({ id: a, aliases: ["webhook 429s"], asks: ["webhook retries keep failing?"] })]);
    expect(preview.verdicts.find(v => v.text === "deploys wrong")).toMatchObject({ kept: false, top: b });
    expect(() => applyEnrich(options(), "wrong")).toThrow(/revision/u);
    const done = applyEnrich(options(), preview.revision);
    expect(done).toEqual({ written: [a], stale: [] });
    expect(planEnrich(options()).entries.map(e => e.id)).toEqual([b]);
    expect(() => applyEnrich(options(), preview.revision)).toThrow(/--run first/u);
  });

  it("leaves old follow and history producer ids out of the dry list and the stub model prompt", async () => {
    const kept = note({ text: "Keep the changelog with every user-facing change, including generated history notes a person wrote." }, options()).entry.mex.id;
    const followPath = writePersonal(follow());
    const historyPath = writePersonal(history());
    writePersonal(changeset());
    const before = { follow: readFileSync(followPath), history: readFileSync(historyPath) };
    expect(followId).toMatch(/^mx_fact[a-f0-9]{32}$/u);
    expect(historyId).toMatch(/^mx_fact[a-f0-9]{32}$/u);
    expect(isUnsupportedInference(follow())).toBe(true);
    expect(isUnsupportedInference(history())).toBe(true);
    expect(isUnsupportedInference(changeset())).toBe(false);
    const plan = planEnrich(options());
    expect(plan.entries.map(e => e.id).sort()).toEqual([changesetId, kept].sort());
    expect(plan.entries.map(e => e.id)).not.toContain(followId);
    expect(plan.entries.map(e => e.id)).not.toContain(historyId);
    let prompt = "";
    const preview = await runEnrich(options(), async text => {
      prompt = text;
      return `{"entries":[{"id":"${kept}","aliases":["user-facing changelog"],"asks":["when should I update the changelog?"]},{"id":"${changesetId}","aliases":["package changeset"],"asks":["do packages need a changeset?"]},{"id":"${followId}","aliases":["template changelog"]},{"id":"${historyId}","aliases":["generated api"]}]}`;
    }, byFirstWord);
    expect(prompt).toContain(kept);
    expect(prompt).toContain(changesetId);
    expect(prompt).not.toContain(followId);
    expect(prompt).not.toContain(historyId);
    expect(prompt).not.toContain("LEGACY_TEMPLATE_FOLLOW");
    expect(prompt).not.toContain("LEGACY_HISTORY_PITFALL");
    expect(preview.plan.entries.map(e => e.id).sort()).toEqual([changesetId, kept].sort());
    expect(preview.changes.map(c => c.id)).not.toContain(followId);
    expect(preview.changes.map(c => c.id)).not.toContain(historyId);
    expect(readFileSync(followPath)).toEqual(before.follow);
    expect(readFileSync(historyPath)).toEqual(before.history);
    expect(expand(followId, options()).entry.mex.id).toBe(followId);
    expect(expand(historyId, options()).entry.mex.id).toBe(historyId);
    expect(() => changeAid({ id: followId, kind: "alias", op: "remove", text: "missing" }, options(), undefined, byFirstWord)).toThrow(/no such alias/u);
  });

  it("still lists a person edit of the same follow id and a note that only mentions history in prose", async () => {
    const edited = follow({
      source: { type: "person", ref: "mex edit 2026-12-01T00:00:00.000Z", quote: "Update CHANGELOG.md for user-facing API changes." },
      evidence: "person", checks: [], when: undefined,
      one_line: "Update CHANGELOG.md for user-facing API changes.",
    }, "Update CHANGELOG.md for user-facing API changes.");
    writePersonal(edited);
    const prose = note({ text: "Do not edit generated history files by hand, because the generator owns them." }, options()).entry.mex.id;
    expect(isUnsupportedInference(edited)).toBe(false);
    expect(planEnrich(options()).entries.map(e => e.id).sort()).toEqual([followId, prose].sort());
    let prompt = "";
    await runEnrich(options(), async text => { prompt = text; return '{"entries":[]}'; }, byFirstWord);
    expect(prompt).toContain(followId);
    expect(prompt).toContain(prose);
    expect(prompt).toContain("Update CHANGELOG.md for user-facing API changes.");
  });
});

describe("rerunning the filter when the corpus changes", () => {
  it("drops a personal alias that a new entry now owns, once, and leaves an unchanged corpus alone", () => {
    const id = note({ text: "Webhook retries back off, because providers rate-limit." }, options()).entry.mex.id;
    expect(changeAid({ id, kind: "alias", op: "add", text: "release storm" }, options(), undefined, byFirstWord).changed).toBe(true);
    expect(refreshAids(options(), byFirstWord)).toEqual({ checked: 1, changed: [], review: [] });
    expect(refreshAids(options(), byFirstWord)).toEqual({ checked: 0, changed: [], review: [] });
    note({ text: "Release builds run nightly, because the registry rate-limits." }, options());
    expect(refreshAids(options(), byFirstWord)).toEqual({ checked: 1, changed: [id], review: [] });
    expect(expand(id, options()).entry.mex.aliases).toBeUndefined();
  });

  it("does not rewrite unsupported follow or history bytes when the corpus changes", () => {
    const id = note({ text: "Webhook retries back off, because providers rate-limit." }, options()).entry.mex.id;
    expect(changeAid({ id, kind: "alias", op: "add", text: "webhook storm" }, options(), undefined, byFirstWord).changed).toBe(true);
    const followPath = writePersonal(follow({ aliases: ["release storm"] }));
    const historyPath = writePersonal(history({ aliases: ["generated api"] }));
    const before = { follow: readFileSync(followPath), history: readFileSync(historyPath) };
    note({ text: "Release builds run nightly, because the registry rate-limits." }, options());
    expect(refreshAids(options(), byFirstWord)).toEqual({ checked: 1, changed: [], review: [] });
    expect(readFileSync(followPath)).toEqual(before.follow);
    expect(readFileSync(historyPath)).toEqual(before.history);
    expect(expand(id, options()).entry.mex.aliases).toEqual(["webhook storm"]);
    expect(expand(followId, options()).entry.mex.aliases).toEqual(["release storm"]);
    expect(expand(historyId, options()).entry.mex.aliases).toEqual(["generated api"]);
  });
});

describe("proposed decisions in the personal store", () => {
  it("can be expanded and retired, but not edited", async () => {
    const { edit, forget } = await import("../mutations.js");
    const id = note({ text: "Dates use date-fns.", kind: "decision", commit: { sha: "a".repeat(40) } }, options()).entry.mex.id;
    expect(expand(id, options()).entry.mex.status).toBe("proposed");
    expect(() => edit(id, { text: "Dates use luxon." }, options())).toThrow();
    expect(forget(id, "wrong commit", options()).id).toBe(id);
  });
});
