import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRecord, openRecordReadOnly, projectIdentity } from "../../record/index.js";
import { note, recall, expand } from "../store.js";
import { edit, finishLearnedReview, forget, replacePersonalFields, restoreDropped, wrong } from "../mutations.js";
import { KEPT_PREFIX, readKept } from "../state.js";
import { parseEntry, serializeEntry, type KnowledgeEntry } from "../entry.js";

let root: string, repo: string, home: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe", timeout: 5000 });
const options = () => ({ home, projectPath: repo, isNetwork: () => false });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mex-note-mutations-")); repo = join(root, "repo"); home = join(root, "home"); mkdirSync(repo);
  git(repo, "init", "-b", "main"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.test");
  writeFileSync(join(repo, "README.md"), "# Fixture\n"); git(repo, "add", "README.md"); git(repo, "commit", "-m", "Fixture");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const entryPath = (id: string) => join(home, "projects", projectIdentity(repo).id, "notes", `${id}.md`);

describe("explicit personal note changes", () => {
  it("keeps identity, scope and creation date while replacing the human claim and dropping obsolete checks", () => {
    const saved = note({ text: "Tests use fixtures for reproducibility.", scope: ["test/**"] }, options(), new Date("2026-11-01"));
    const id = saved.entry.mex.id;
    saved.entry.mex.checks = [{ kind: "source", role: "supporting", target: { file: "README.md" }, saw: { hash: `sha256:${"a".repeat(64)}` }, files: {} }];
    saved.entry.mex.when = [{ type: "required", match: "literal", pattern: "fixtures" }];
    writeFileSync(entryPath(id), serializeEntry(saved.entry));
    const changed = edit(id, { text: "Tests use seeded fixtures because randomness is reproducible." }, options(), new Date("2026-11-14"));
    expect(changed.entry.mex).toMatchObject({ id, created: "2026-11-01", scope: ["test/**"], checks: [], evidence: "person", source: { quote: changed.entry.text } });
    expect(changed.entry.mex).not.toHaveProperty("when");
    expect(expand(id, options()).entry).toEqual(changed.entry);
    expect(recall("seeded", options()).entries[0].id).toBe(id);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("pins a check repair to the active personal note, project and exact opened bytes", () => {
    const { entry } = note({ text: "Endpoint test inputs are deterministic." }, options());
    const id = entry.mex.id, path = entryPath(id), raw = readFileSync(path, "utf8");
    const projectId = projectIdentity(repo).id, revision = createHash("sha256").update(raw).digest("hex");
    const change = (note: KnowledgeEntry) => ({ ...note, mex: { ...note.mex, checks: [
      { kind: "scope" as const, role: "supporting" as const, target: { glob: "README.md" }, saw: { count: 1 }, files: {} },
    ] } });
    expect(() => replacePersonalFields(id, change, options(), raw, { projectId: "other", revision })).toThrow(expect.objectContaining({ code: "STALE_ENTRY" }));
    expect(() => replacePersonalFields(id, change, options(), raw, { projectId, revision: "0".repeat(64) })).toThrow(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    expect(readFileSync(path, "utf8")).toBe(raw);
    const pending = serializeEntry({ ...entry, mex: { ...entry.mex, status: "proposed" } });
    writeFileSync(path, pending);
    expect(() => replacePersonalFields(id, change, options(), pending, {
      projectId, revision: createHash("sha256").update(pending).digest("hex"),
    })).toThrow(expect.objectContaining({ code: "RETIRED_ENTRY" }));
    expect(readFileSync(path, "utf8")).toBe(pending);
    writeFileSync(path, raw);
    expect(replacePersonalFields(id, change, options(), raw, { projectId, revision }).entry).toEqual(change(entry));
    expect(parseEntry(readFileSync(path, "utf8"))).toEqual(change(entry));
  });

  it("compares the editor's opened bytes while holding the writer lock", () => {
    const saved = note({ text: "Tests use golden files." }, options());
    const id = saved.entry.mex.id;
    const path = entryPath(id);
    const opened = readFileSync(path);
    const revision = createHash("sha256").update(opened).digest("hex");
    const changed = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), opened]);
    writeFileSync(path, changed);
    const input = { text: "Tests use small golden files." };
    expect(() => edit(id, input, options(), new Date(), revision)).toThrow(expect.objectContaining({ code: "REVISION_CONFLICT" }));
    expect(readFileSync(path)).toEqual(changed);
    expect(edit(id, input, options(), new Date(), createHash("sha256").update(changed).digest("hex")).entry.text).toBe(input.text);
  });

  it("never revives a forgotten id even if its old active file is restored, across worktrees and clones", () => {
    const saved = note({ text: "Old fixture behavior remains only until it is forgotten." }, options());
    const id = saved.entry.mex.id, original = readFileSync(entryPath(id), "utf8");
    const worktree = join(root, "worktree"), clone = join(root, "clone");
    git(repo, "worktree", "add", "-b", "other", worktree);
    const bundle = join(root, "fixture.bundle");
    git(repo, "bundle", "create", bundle, "--all");
    execFileSync("git", ["clone", bundle, clone], { stdio: "pipe", timeout: 5000 });
    expect(forget(id, "The behavior changed.", options(), new Date("2026-11-14"))).toMatchObject({ id, retired: { reason: "The behavior changed.", by: "mex forget", at: "2026-11-14" } });
    writeFileSync(entryPath(id), original);
    for (const projectPath of [repo, worktree, clone]) {
      expect(recall("fixture", { ...options(), projectPath }).entries).toEqual([]);
      expect(() => expand(id, { ...options(), projectPath })).toThrow(/No active/);
      expect(() => edit(id, { text: "Restored." }, { ...options(), projectPath })).toThrow();
    }
    const reader = openRecordReadOnly(options())!;
    expect(reader.setting(projectIdentity(repo).id, `knowledge.retired.${id}`)).toContain("The behavior changed."); reader.close();
    // Runtime suppression lives in the local record, never in the entry contract.
    expect(parseEntry(readFileSync(entryPath(id), "utf8"))).toEqual(saved.entry);
    expect(() => note({ text: saved.entry.text }, options())).toThrow(/entry you retired/);
  });

  it("records wrong as an explicit retirement without evaluating or delivering the claim", () => {
    const saved = note({ text: "An incorrect claim." }, options());
    expect(wrong(saved.entry.mex.id, "Contradicted by current behavior.", options()).retired.by).toBe("mex wrong");
    expect(recall("incorrect", options()).entries).toEqual([]);
  });

  it("validates edits and retirement reasons before changing bytes or creating state", () => {
    expect(() => edit("mx_absent1", { text: "A fact." }, options())).toThrow();
    expect(() => forget("../outside", "Bad id.", options())).toThrow();
    expect(existsSync(home)).toBe(false);
    const saved = note({ text: "A fact with its reason." }, options());
    const before = readFileSync(entryPath(saved.entry.mex.id), "utf8");
    expect(() => edit(saved.entry.mex.id, { text: " " }, options())).toThrow();
    expect(() => forget(saved.entry.mex.id, "", options())).toThrow();
    expect(() => forget(saved.entry.mex.id, "gh\u200bp_" + "x".repeat(36), options())).toThrow(/possible secret/);
    expect(readFileSync(entryPath(saved.entry.mex.id), "utf8")).toBe(before);
    expect(expand(saved.entry.mex.id, options()).entry).toEqual(saved.entry);
  });
});

describe("dropped trials", () => {
  const trialText = "Prefer the stable request fixture in decoder tests.";
  function seedTrial(id = "mx_trialitem1") {
    note({ text: "Registers the project." }, options());
    const value: KnowledgeEntry = { text: trialText, mex: { id, kind: "rule", scope: ["**"], one_line: trialText, checks: [], status: "active",
      created: "2026-12-01", evidence: "review", source: { type: "review", ref: "https://github.com/acme/api/pull/32", producer: "learn-deeper",
        label: "Learned, trial. From code review", quote: "Prefer the stable request fixture." } } };
    writeFileSync(entryPath(id), serializeEntry(value));
    const project = projectIdentity(repo).id;
    const writer = openRecord(options());
    try {
      writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(project, "learning.deep.trial." + id, "trial");
      writer.db.prepare("INSERT INTO learning_observations(project_id,id,at,payload,norm_id) VALUES(?,?,?,?,?)")
        .run(project, "obs1", "2026-12-01T00:00:00.000Z", "{}", id);
    } finally { writer.close(); }
    return { id, project, raw: serializeEntry(value) };
  }
  const setting = (project: string, key: string) => {
    const reader = openRecordReadOnly(options())!;
    try { return reader.setting(project, key); } finally { reader.close(); }
  };
  const observation = (project: string) => {
    const reader = openRecordReadOnly(options())!;
    try { return reader.get<{ forgotten: number }>("SELECT forgotten FROM learning_observations WHERE project_id=? AND id='obs1'", project)?.forgotten; }
    finally { reader.close(); }
  };

  it("J6: keeps a dropped trial whole and restores it exactly, with its trial state and evidence", () => {
    const { id, project, raw } = seedTrial();
    finishLearnedReview("run-1", project, [{ id, raw, decision: "drop", support: 1 }], options(), new Date("2026-12-10"));
    expect(parseEntry(readFileSync(entryPath(id), "utf8")).mex.status).toBe("retired");
    expect(readKept(setting(project, KEPT_PREFIX + id))).toEqual({ one_line: trialText, kind: "rule", trial: true, raw });
    expect(observation(project)).toBe(1);
    expect(recall("decoder", options()).entries.map(item => item.id)).not.toContain(id);

    restoreDropped(id, options());
    expect(readFileSync(entryPath(id), "utf8")).toBe(raw);
    expect(setting(project, "knowledge.retired." + id)).toBeUndefined();
    expect(setting(project, KEPT_PREFIX + id)).toBeUndefined();
    expect(setting(project, "learning.deep.refused." + id)).toBeUndefined();
    expect(setting(project, "learning.deep.trial." + id)).toBe("trial");
    expect(observation(project)).toBe(0);
    // A second restore finds nothing to bring back.
    expect(() => restoreDropped(id, options())).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  });

  it("J6: a trial forgotten by the person can be restored, one marked wrong can't, and a plain note keeps only its line", () => {
    const { id, project } = seedTrial();
    forget(id, "Not useful here.", options(), new Date("2026-12-10"));
    expect(readKept(setting(project, KEPT_PREFIX + id))?.trial).toBe(true);
    restoreDropped(id, options());
    wrong(id, "The fixture moved.", options(), new Date("2026-12-11"));
    expect(() => restoreDropped(id, options())).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    const plain = note({ text: "A plain personal note." }, options());
    forget(plain.entry.mex.id, "Done with it.", options());
    expect(readKept(setting(project, KEPT_PREFIX + plain.entry.mex.id))).toEqual({ one_line: "A plain personal note.", kind: plain.entry.mex.kind });
    expect(() => restoreDropped(plain.entry.mex.id, options())).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  });

  it("J6: refuses a kept copy that doesn't match what was dropped, and changes nothing", () => {
    const { id, project, raw } = seedTrial();
    finishLearnedReview("run-1", project, [{ id, raw, decision: "drop", support: 1 }], options(), new Date("2026-12-10"));
    const writer = openRecord(options());
    try {
      writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
        .run(JSON.stringify({ one_line: "x", kind: "rule", trial: true, raw: raw.replaceAll("stable", "flaky") }), project, KEPT_PREFIX + id);
    } finally { writer.close(); }
    const before = readFileSync(entryPath(id), "utf8");
    expect(() => restoreDropped(id, options())).toThrow(expect.objectContaining({ code: "INVALID_STATE" }));
    expect(readFileSync(entryPath(id), "utf8")).toBe(before);
    expect(setting(project, "knowledge.retired." + id)).toBeDefined();
  });
});
