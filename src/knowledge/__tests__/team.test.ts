import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAids } from "../aids.js";
import { teamEditRevision, teamRetireRevision } from "../edit-revision.js";
import { prepareTeamWrite, applyTeamWrite, teamEntries } from "../team.js";
import { expand, note, recall } from "../store.js";
import { parseEntry, serializeEntry, type KnowledgeEntry } from "../entry.js";
import { KNOWLEDGE_PRIORITY } from "../labels.js";

let root: string, repo: string, home: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe", timeout: 5000 });
const options = () => ({ projectPath: repo, home, isNetwork: () => false });
const fact = (id: string, text = "Fixtures are reproducible because their inputs are fixed."): KnowledgeEntry => ({
  mex: { id, kind: "rule", scope: ["**"], source: { type: "person", ref: "person typed this fact", quote: text }, evidence: "person", one_line: text, checks: [], status: "active", created: "2026-11-14" }, text,
});
const save = (entry: KnowledgeEntry) => { const preview = prepareTeamWrite(entry, options(), entry.mex.source.quote); return applyTeamWrite(preview, preview.revision, options(), entry.mex.source.quote); };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mex-team-entries-")); repo = join(root, "repo"); home = join(root, "home"); mkdirSync(repo);
  git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node test.js" } }));
  git("add", "package.json"); git("commit", "-m", "Fixture");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("team entry storage", () => {
  it("previews without creating storage, then publishes only the reviewed file", () => {
    const entry = fact("mx_team001"), preview = prepareTeamWrite(entry, options(), entry.text);
    expect(preview.diff).toContain("new file mode");
    expect(existsSync(join(repo, ".mex"))).toBe(false); expect(existsSync(home)).toBe(false);
    expect(() => applyTeamWrite(preview, "wrong", options(), entry.text)).toThrow(/preview/i);
    expect(existsSync(join(repo, ".mex"))).toBe(false);
    expect(applyTeamWrite(preview, preview.revision, options(), entry.text).level).toBe("team");
    expect(expand(entry.mex.id, options())).toMatchObject({ level: "team", label: "[team, from a person]", entry });
    expect(existsSync(home)).toBe(false);
    expect(git("diff", "--cached", "--name-only")).toBe("");
  });
  it("merges two independent branch additions without conflicts", () => {
    git("checkout", "-b", "one"); save(fact("mx_branch1")); git("add", ".mex/learned"); git("commit", "-m", "One entry");
    git("checkout", "main"); git("checkout", "-b", "two"); save(fact("mx_branch2")); git("add", ".mex/learned"); git("commit", "-m", "Another entry");
    git("checkout", "one"); git("merge", "--no-edit", "two");
    expect(recall("fixtures", options()).entries.map(item => item.id).sort()).toEqual(["mx_branch1", "mx_branch2"]);
    expect(existsSync(home)).toBe(false);
  });
  it("marks branch-only entries until their exact bytes reach the default branch", () => {
    save(fact("mx_team001"));
    expect(recall("fixtures", options()).entries[0].branch).toBe("branch");
    git("add", ".mex/learned"); git("commit", "-m", "Shared entry");
    expect(recall("fixtures", options()).entries[0].branch).toBe("default");
    save(fact("mx_team001", "Fixtures now use another seed because inputs changed."));
    expect(recall("fixtures", options()).entries[0].branch).toBe("branch");
  });
  it("keeps personal notes ahead of team entries and exposes the full precedence order", () => {
    save(fact("mx_team001"));
    const personal = note({ text: "Fixtures are personal because the person supplied them." }, options(), new Date("2020-01-01"));
    expect(recall("fixtures", options()).entries.map(item => item.id)).toEqual([personal.entry.mex.id, "mx_team001"]);
    expect(KNOWLEDGE_PRIORITY).toEqual(["current-request", "personal", "repo-instructions", "team", "hint"]);
  });
  it("keeps a team retirement and its reason in the original entry file", () => {
    const original = save(fact("mx_team001")).entry;
    const retired = { reason: "The rule changed.", by: "mex forget", at: "2026-11-14" };
    const preview = prepareTeamWrite({ ...original, mex: { ...original.mex, status: "retired", retired } }, options());
    applyTeamWrite(preview, preview.revision, options());
    const entry = parseEntry(readFileSync(join(repo, ".mex/learned/mx_team001.md"), "utf8"));
    expect(entry.mex).toMatchObject({ status: "retired", retired });
    expect(recall("fixtures", options()).entries).toEqual([]);
    expect(() => expand(original.mex.id, options())).toThrow(/No active/);
    expect(() => prepareTeamWrite(original, options(), original.text)).toThrow(/retired/);
  });
  it("applies a team edit at the previewed instant and does not write a later clock", () => {
    const original = save(fact("mx_team001")).entry;
    const file = join(repo, ".mex/learned/mx_team001.md");
    const correction = "Fixtures use recorded data because seeds alone are insufficient.";
    const input = { text: correction };
    const at = new Date("2026-12-03T21:20:00.000Z");
    const later = new Date("2026-12-04T08:00:00.000Z");
    const preview = teamEditRevision(original, input, options(), undefined, at);
    expect(preview.token).toBe(`${at.toISOString()}~${preview.preview.revision}`);
    expect(teamEditRevision(original, input, options(), undefined, later).preview.revision).not.toBe(preview.preview.revision);
    const before = readFileSync(file, "utf8");
    expect(() => teamEditRevision(original, input, options(), preview.preview.revision, later)).toThrow(/preview/i);
    const tampered = preview.token.replace(at.toISOString(), later.toISOString());
    expect(() => teamEditRevision(original, input, options(), tampered, later)).toThrow(/preview/i);
    expect(() => teamEditRevision(original, { text: "A different correction that must not land." }, options(), preview.token, later)).toThrow(/preview/i);
    expect(readFileSync(file, "utf8")).toBe(before);
    const applied = teamEditRevision(original, input, options(), preview.token, later);
    const saved = applyTeamWrite(applied.preview, applied.preview.revision, options(), correction);
    expect(saved.entry.mex.source.ref).toBe(`mex edit ${at.toISOString()}`);
    expect(readFileSync(file, "utf8")).toContain(`mex edit ${at.toISOString()}`);
    expect(readFileSync(file, "utf8")).not.toContain(`mex edit ${later.toISOString()}`);
  });
  it.each(["forget", "wrong"] as const)("retires a team entry on the previewed day after the clock crosses midnight (%s)", action => {
    const original = save(fact("mx_team001")).entry;
    const file = join(repo, ".mex/learned/mx_team001.md");
    const reason = "The rule no longer applies.";
    const at = new Date("2026-12-07T23:30:00.000Z");
    const later = new Date("2026-12-08T00:30:00.000Z");
    const preview = teamRetireRevision(original, reason, action, options(), undefined, at);
    expect(preview.token).toBe(`${at.toISOString()}~${preview.preview.revision}`);
    expect(preview.preview.after).toContain("2026-12-07");
    expect(teamRetireRevision(original, reason, action, options(), undefined, later).preview.revision).not.toBe(preview.preview.revision);
    const before = readFileSync(file, "utf8");
    expect(() => teamRetireRevision(original, reason, action, options(), preview.preview.revision, later)).toThrow(/preview/i);
    const tampered = preview.token.replace(at.toISOString(), later.toISOString());
    expect(() => teamRetireRevision(original, reason, action, options(), tampered, later)).toThrow(/preview/i);
    expect(() => teamRetireRevision(original, "A different reason.", action, options(), preview.token, later)).toThrow(/preview/i);
    expect(readFileSync(file, "utf8")).toBe(before);
    const applied = teamRetireRevision(original, reason, action, options(), preview.token, later);
    const saved = applyTeamWrite(applied.preview, applied.preview.revision, options());
    expect(saved.entry.mex.retired).toEqual({ reason, by: `mex ${action}`, at: "2026-12-07" });
    const written = readFileSync(file, "utf8");
    expect(written).toContain("2026-12-07");
    expect(written).not.toContain("2026-12-08");
  });
  it("keeps a team alias revision free of the clock", () => {
    const aided = withAids(save(fact("mx_team001")).entry, ["fixed seeds"], []);
    const morning = prepareTeamWrite(aided, options());
    expect(prepareTeamWrite(aided, options()).revision).toBe(morning.revision);
    expect(morning.after).toContain("fixed seeds");
    expect(morning.after).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/u);
  });
  it("refuses stale bytes and altered proposals instead of replacing a newer edit", () => {
    const original = save(fact("mx_team001")).entry;
    const next = fact("mx_team001", "Fixtures have stable seeds because failures must reproduce.");
    const preview = prepareTeamWrite(next, options(), next.text);
    expect(() => applyTeamWrite({ ...preview, after: serializeEntry(fact("mx_team001", "A different proposal.")) }, preview.revision, options(), "A different proposal.")).toThrow(/preview/i);
    const newer = fact("mx_team001", "Fixtures use recorded data because seeds are insufficient."); save(newer);
    expect(() => applyTeamWrite(preview, preview.revision, options(), next.text)).toThrow(/preview/i);
    expect(expand(original.mex.id, options()).entry.text).toBe(newer.text);
  });
  it("reads kind folders but refuses duplicate ids and redirected storage", () => {
    const entry = fact("mx_team001"); mkdirSync(join(repo, ".mex/learned/rule"), { recursive: true });
    writeFileSync(join(repo, ".mex/learned/rule/mx_team001.md"), serializeEntry(entry));
    expect(expand(entry.mex.id, options()).level).toBe("team");
    writeFileSync(join(repo, ".mex/learned/mx_team001.md"), serializeEntry(entry));
    expect(() => recall("fixtures", options())).toThrow(/more than one/);
    rmSync(join(repo, ".mex"), { recursive: true }); const outside = join(root, "outside"); mkdirSync(outside);
    symlinkSync(outside, join(repo, ".mex"), "junction");
    expect(() => recall("fixtures", options())).toThrow(/redirected/);
  });
  it("accepts actual repository CI evidence but refuses unconfirmed observations", () => {
    mkdirSync(join(repo, ".github/workflows"), { recursive: true });
    writeFileSync(join(repo, ".github/workflows/test.yml"), "jobs:\n  test:\n    steps:\n      - run: npm test\n");
    const entry = fact("mx_ci00001", "Tests run with `npm test` because CI uses the same script.");
    entry.mex.source = { type: "ci", ref: ".github/workflows/test.yml" }; entry.mex.evidence = "ci";
    expect(save(entry).label).toBe("[team, from CI]");
    entry.mex.id = "mx_hint001"; entry.mex.source = { type: "agent-memory", ref: "memory" }; entry.mex.evidence = "observed";
    expect(() => save(entry)).toThrow(/Unconfirmed/);
  });
  it("rechecks hand-edited files and withholds secrets without printing their contents", () => {
    save(fact("mx_team001"));
    const entry = fact("mx_team001", "A synthetic credential ghp_" + "x".repeat(36));
    writeFileSync(join(repo, ".mex/learned/mx_team001.md"), serializeEntry(entry));
    expect(teamEntries(options())).toEqual({ entries: [], withheld: 1 });
    expect(recall("credential", options())).toEqual({ entries: [], truncated: false, withheld: 1, ranking: { engine: "legacy", reason: "native-binary-unavailable" } });
    expect(() => expand(entry.mex.id, options())).toThrow(/possible secret/);
    expect(() => prepareTeamWrite(fact(entry.mex.id), options(), fact(entry.mex.id).text)).toThrow(/possible secret/);
  });
});
