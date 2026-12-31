import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseEntry, serializeEntry } from "../entry.js";
import * as checks from "../check.js";
import { KnowledgeError } from "../contract.js";
import { stampEditRevision } from "../edit-revision.js";
import { prepareShare } from "../share-plan.js";
import { pendingShare } from "../share.js";
import { excludeFile } from "../native-write.js";
import { rebuildNative } from "../native.js";
import { knowledgeProject } from "../context.js";
import { discardShare, finishShare, runShare } from "../share.js";
import { note } from "../store.js";
import { shareRepo } from "./share-fixtures.js";
import { saveShareState, type ShareState } from "../share-state.js";
import * as runner from "../../git-run.js";
import { localDateStamp } from "../../shared/local-date.js";

const now = new Date("2026-11-15T12:00:00Z");

/** A repo on main with a 0.8 config and Claude in use, you on a feature branch with work in progress. */
function setup() {
  const repo = shareRepo();
  const { root, git } = repo;
  mkdirSync(join(root, ".mex")); mkdirSync(join(root, ".claude"));
  writeFileSync(join(root, ".mex", "config.json"), JSON.stringify({ scaffold_id: "keep-me" }));
  writeFileSync(join(root, ".claude", "settings.json"), "{}\n");
  writeFileSync(join(root, "CLAUDE.md"), "# Ours\n\nRun the tests first.\n");
  git("add", "."); git("commit", "-qm", "setup");
  git("checkout", "-qb", "feature");
  writeFileSync(join(root, "work.txt"), "unsaved work\n");
  const saved = note({ text: "Use date-fns, not moment, because moment is unmaintained." }, { projectPath: root }).entry;
  return { ...repo, id: saved.mex.id };
}
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as KnowledgeError).code; } return "none"; };

describe("mex share", () => {
  it("shares the previewed day when the clock has crossed midnight", () => {
    const { root, git } = setup();
    const options = { projectPath: root };
    // Local midnight, so the branch day changes in every timezone. A fixed UTC pair is the same local day east of UTC.
    const at = new Date(2026, 11, 7, 23, 30, 0, 0);
    const later = new Date(2026, 11, 8, 0, 30, 0, 0);
    const previewDay = localDateStamp(at);
    const driftedDay = localDateStamp(later);
    expect(previewDay).not.toBe(driftedDay);
    const plan = prepareShare(options, { now: at });
    const drifted = prepareShare(options, { now: later });
    expect(plan.branch).toBe(`mex/share-${previewDay}`);
    expect(drifted.branch).toBe(`mex/share-${driftedDay}`);
    expect(drifted.revision).not.toBe(plan.revision);
    const token = stampEditRevision(at, plan.revision);
    const flipped = token.slice(0, -1) + (token.endsWith("a") ? "b" : "a");
    expect(code(() => runShare(options, flipped, { now: later }))).toBe("STALE_PREVIEW");
    expect(git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/")).toBe("");
    const result = runShare(options, token, { now: later });
    expect(result.branch).toBe(`mex/share-${previewDay}`);
    expect(git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/")).toBe(`mex/share-${previewDay}`);
    expect(git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/")).not.toContain(driftedDay);
  });
  it("shares a learned fix and checks without publishing its private source quote", () => {
    const { root, git } = shareRepo();
    const options = { projectPath: root };
    const project = knowledgeProject(options);
    const fixture = (name: string) => parseEntry(readFileSync(
      new URL(`../../../native/delivery/entries/testdata/learn-deeper/${name}.md`, import.meta.url), "utf8"));
    const entry = fixture("source-quote");
    entry.mex.fix = fixture("fix").mex.fix;
    entry.mex.when = fixture("fixture").mex.when;
    entry.mex.checks = ["fixture", "scope", "quote", "until", "pattern-expect"].flatMap(name => fixture(name).mex.checks);
    const notes = join(project.location.home, "projects", project.projectId, "notes");
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, `${entry.mex.id}.md`), serializeEntry(entry));
    const verdicts = vi.spyOn(checks, "currentVerdicts").mockReturnValue(new Map([[`personal/${entry.mex.id}`, "held"]]));
    try {
      const plan = prepareShare(options, { now });
      const result = runShare(options, plan.revision, { now });
      const shared = parseEntry(git("show", `${result.branch}:.mex/learned/${entry.mex.id}.md`));
      expect(shared.mex.source.quote).toBeUndefined();
      expect(shared.mex.fix).toEqual(entry.mex.fix);
      expect(shared.mex.checks).toEqual(entry.mex.checks);
      expect(parseEntry(readFileSync(join(notes, `${entry.mex.id}.md`), "utf8")).mex.source.quote).toBe(entry.mex.source.quote);
    } finally { verdicts.mockRestore(); }
  });

  it("recovers a kill after commit but before recording the committed step", () => {
    const { root, git } = setup();
    const plan = prepareShare({ projectPath: root }, { now });
    code(() => runShare({ projectPath: root }, plan.revision, { now, stopAfter: "committed" }));
    const state = pendingShare({ projectPath: root })!;
    const project = knowledgeProject({ projectPath: root });
    const committed = git("rev-parse", state.branch);
    saveShareState(join(project.location.home, "projects", project.projectId), { ...state, step: "written" });
    expect(finishShare({ projectPath: root }, { now }).commit).toBe(committed);
    expect(git("rev-list", "--count", `${state.base}..${state.branch}`)).toBe("1");
  });

  it("preserves ignored additions when cleaning up a committed share", () => {
    const { root } = setup();
    const plan = prepareShare({ projectPath: root }, { now });
    code(() => runShare({ projectPath: root }, plan.revision, { now, stopAfter: "committed" }));
    const state = pendingShare({ projectPath: root })!;
    writeFileSync(join(state.worktree, ".gitignore"), "private.txt\n");
    writeFileSync(join(state.worktree, "private.txt"), "keep this work\n");
    expect(code(() => discardShare({ projectPath: root }))).toBe("SHARE_CLEANUP");
    expect(readFileSync(join(state.worktree, "private.txt"), "utf8")).toBe("keep this work\n");
  });
  it("stages the exact outputs even when setup excludes .mex and local native files", () => {
    const {root,git,id}=setup();
    writeFileSync(excludeFile(root)!,"/.mex/*\n/.claude/rules/mex.md\n");
    const plan=prepareShare({projectPath:root},{now});
    const done=runShare({projectPath:root},plan.revision,{now});
    expect(git("show",`${done.branch}:.mex/learned/${id}.md`)).toContain("date-fns");
    expect(git("show",`${done.branch}:.claude/rules/mex.md`)).toContain(id);
    expect(git("status","--porcelain")).toContain("work.txt");
  });

  it("shares a scoped rule while keeping the original checkout's personal files ignored", () => {
    const { root, git } = shareRepo();
    mkdirSync(join(root, "src/models"), { recursive: true });
    writeFileSync(join(root, "src/models/schema.ts"), "export const version = 1;\n");
    writeFileSync(join(root, "AGENTS.md"), "# Repository instructions\n");
    git("add", "-A");
    git("commit", "-qm", "Add a model schema.");
    const projectPath = root;
    const text = "Keep generated models consistent with the schema.";
    note({ text, scope: ["src/models/**"] }, { projectPath });
    expect(rebuildNative({ projectPath }).written).toContain("src/models/AGENTS.md");
    expect(git("status", "--porcelain", "--untracked-files=all")).toBe("");

    const plan = prepareShare({ projectPath }, { now });
    const done = runShare({ projectPath }, plan.revision, { now });
    expect(git("show", `${done.branch}:src/models/AGENTS.md`)).toContain(text);
    expect(git("ls-tree", "-r", "--name-only", done.branch)).not.toContain(".gitignore");
    expect(git("status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("can discard its exact ignored outputs after a kill before staging", () => {
    const { root, git } = setup();
    writeFileSync(excludeFile(root)!, "/.mex/*\n/.claude/rules/mex.md\n");
    const plan = prepareShare({ projectPath: root }, { now });
    code(() => runShare({ projectPath: root }, plan.revision, { now, stopAfter: "written" }));
    expect(discardShare({ projectPath: root }).branchKept).toBe(false);
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
  });

  it("applies exactly a preview with --skip", () => {
    const {root,git}=setup();
    const extra=note({text:"Prefer small commits, because they review faster."},{projectPath:root}).entry;
    const plan=prepareShare({projectPath:root},{now,skip:[extra.mex.id]});
    const done=runShare({projectPath:root},plan.revision,{now,skip:[extra.mex.id]});
    expect(done.entries).not.toContain(extra.mex.id);
    expect(git("ls-tree","-r","--name-only",done.branch)).not.toContain(extra.mex.id);
  });

  it("never approves an edited personal note during interrupted recovery", () => {
    const {root,id}=setup();
    const plan=prepareShare({projectPath:root},{now});
    code(()=>runShare({projectPath:root},plan.revision,{now,stopAfter:"worktree"}));
    const project=knowledgeProject({projectPath:root});
    const path=join(project.location.home,"projects",project.projectId,"notes",`${id}.md`);
    writeFileSync(path,readFileSync(path,"utf8").replaceAll("date-fns","a different library"));
    expect(code(()=>finishShare({projectPath:root},{now}))).toBe("SHARE_LOST");
    expect(pendingShare({projectPath:root})).toBeDefined();
    discardShare({projectPath:root});
  });

  it("keeps a person's edit to a written share when finishing or discarding", () => {
    const {root}=setup();
    const plan=prepareShare({projectPath:root},{now});
    code(()=>runShare({projectPath:root},plan.revision,{now,stopAfter:"written"}));
    const state=pendingShare({projectPath:root})!;
    const file=join(state.worktree,".mex/config.json");
    writeFileSync(file,'{"person":"keep this edit"}\n');
    expect(code(()=>finishShare({projectPath:root},{now}))).toBe("SHARE_CHANGED");
    expect(code(()=>discardShare({projectPath:root}))).toBe("SHARE_CLEANUP");
    expect(readFileSync(file,"utf8")).toContain("keep this edit");
  });

  it("checks links before undoing any share output", () => {
    const {root}=setup();
    const plan=prepareShare({projectPath:root},{now});
    code(()=>runShare({projectPath:root},plan.revision,{now,stopAfter:"written"}));
    const state=pendingShare({projectPath:root})!;
    const external=join(root,"work.txt");
    try { symlinkSync(external,join(state.worktree,"linked.txt")); } catch { return; }
    const config=readFileSync(join(state.worktree,".mex/config.json"),"utf8");
    expect(code(()=>discardShare({projectPath:root}))).toBe("SHARE_LINK");
    expect(readFileSync(join(state.worktree,".mex/config.json"),"utf8")).toBe(config);
    expect(existsSync(external)).toBe(true);
  });
  it("commits to a new branch from main and leaves your branch alone", () => {
    const { root, git, id } = setup();
    const before = git("status", "--porcelain");
    const head = git("rev-parse", "HEAD");
    const plan = prepareShare({ projectPath: root }, { now });
    const result = runShare({ projectPath: root }, plan.revision, { now });

    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe(before);
    expect(readFileSync(join(root, "work.txt"), "utf8")).toBe("unsaved work\n");
    expect(git("worktree", "list").split("\n")).toHaveLength(1);

    expect(result.branch).toBe("mex/share-2026-11-15");
    expect(git("rev-parse", `${result.branch}~1`)).toBe(git("rev-parse", "main"));
    expect(result.files.sort()).toEqual([".claude/rules/mex.md", ".mex/config.json", `.mex/learned/${id}.md`, ".mex/native.json", ".mex/sources.json"]);
    expect(JSON.parse(git("show", `${result.branch}:.mex/config.json`))).toEqual({ scaffold_id: "keep-me", knowledge: { version: 1, shared: true } });
    const manifest = JSON.parse(git("show", `${result.branch}:.mex/sources.json`));
    expect(manifest.rule_files.map((f: { path: string }) => f.path)).toEqual(["CLAUDE.md"]);
    expect(manifest.learn_deeper).toEqual(plan.coverage);
    expect(git("show", `${result.branch}:.claude/rules/mex.md`)).toContain(id);
    // Nothing left to share now that main... still lacks it: the branch isn't merged.
    expect(code(() => runShare({ projectPath: root }, plan.revision, { now }))).toBe("STALE_PREVIEW");
  });

  it("a killed share can be finished", () => {
    const { root, git, id } = setup();
    const plan = prepareShare({ projectPath: root }, { now });
    expect(code(() => runShare({ projectPath: root }, plan.revision, { now, stopAfter: "written" }))).toBe("SHARE_STOPPED");
    expect(code(() => runShare({ projectPath: root }, plan.revision, { now }))).toBe("SHARE_IN_PROGRESS");
    const done = finishShare({ projectPath: root }, { now });
    expect(git("show", `${done.branch}:.mex/learned/${id}.md`)).toContain("date-fns");
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
  });

  it("a share killed before writing can be finished too", () => {
    const { root, git } = setup();
    const plan = prepareShare({ projectPath: root }, { now });
    code(() => runShare({ projectPath: root }, plan.revision, { now, stopAfter: "worktree" }));
    const done = finishShare({ projectPath: root }, { now });
    expect(git("log", "--oneline", "-1", done.branch)).toContain("Share team knowledge: 1 entry");
  });

  it("a killed share can be discarded: worktree gone, empty branch gone, nothing forced", () => {
    const { root, git } = setup();
    const plan = prepareShare({ projectPath: root }, { now });
    code(() => runShare({ projectPath: root }, plan.revision, { now, stopAfter: "written" }));
    const result = discardShare({ projectPath: root });
    expect(result).toEqual({ branch: "mex/share-2026-11-15", branchKept: false });
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
    expect(git("branch", "--list", "mex/*")).toBe("");
    expect(code(() => finishShare({ projectPath: root }))).toBe("SHARE_NONE");
  });

  it("a committed share that was killed keeps its branch when discarded", () => {
    const { root, git } = setup();
    const plan = prepareShare({ projectPath: root }, { now });
    code(() => runShare({ projectPath: root }, plan.revision, { now, stopAfter: "committed" }));
    expect(discardShare({ projectPath: root })).toEqual({ branch: "mex/share-2026-11-15", branchKept: true });
    expect(git("branch", "--list", "mex/*")).toContain("mex/share-2026-11-15");
  });
});

/** Stop a share as if killed at `stopAfter`, with Git bound to its pending worktree. */
function interrupted(repo: ReturnType<typeof shareRepo>, stopAfter: "worktree" | "written" | "committed") {
  const options = { projectPath: repo.root };
  const plan = prepareShare(options, { now });
  code(() => runShare(options, plan.revision, { now, stopAfter }));
  const state = pendingShare(options)!;
  expect(state?.step).toBe(stopAfter);
  const inWorktree = (...args: string[]) => repo.git("-C", state.worktree, ...args);
  // The fixture's git trims its output; staged blobs are compared byte for byte.
  const staged = (path: string) => execFileSync("git", ["-C", state.worktree, "cat-file", "blob", `:0:${path}`], { windowsHide: true });
  const file = (path: string) => join(state.worktree, ...path.split("/"));
  const outputs = () => Object.keys(state.files ?? {}).map(path => [path, existsSync(file(path)) ? readFileSync(file(path)) : null]);
  const recover = (action: "finish" | "discard") => {
    try {
      if (action === "finish") finishShare(options, { now });
      else discardShare(options);
      return "done";
    } catch { return "refused"; }
  };
  return { ...repo, options, state, inWorktree, staged, file, outputs, recover };
}

describe("a person's work in a pending share worktree", () => {
  it("refuses to finish over an unrelated staged file and leaves the share as it was", () => {
    const { git, options, state, inWorktree, staged, file, outputs, recover } = interrupted(setup(), "written");
    const bytes = Buffer.from("private notes, never for the team\n");
    writeFileSync(file("private.txt"), bytes);
    inWorktree("add", "--force", "--", "private.txt");
    expect(inWorktree("diff", "--cached", "--name-only")).toBe("private.txt");
    expect(staged("private.txt")).toEqual(bytes);
    const index = inWorktree("ls-files", "--stage");
    const written = outputs();

    const outcome = recover("finish");

    expect(git("log", "--all", "--format=%H", "--", "private.txt")).toBe("");
    expect(git("rev-parse", `refs/heads/${state.branch}`)).toBe(state.base);
    expect(outcome).toBe("refused");
    expect(pendingShare(options)).toEqual(state);
    expect(inWorktree("ls-files", "--stage")).toBe(index);
    expect(staged("private.txt")).toEqual(bytes);
    expect(readFileSync(file("private.txt"))).toEqual(bytes);
    expect(outputs()).toEqual(written);
  });

  it.each(["finish", "discard"] as const)("%s refuses when only the index holds an edit to a share output", action => {
    const { git, options, state, inWorktree, staged, file, outputs, recover } = interrupted(setup(), "written");
    const path = ".mex/config.json";
    expect(state.files?.[path]).toBeTruthy();
    const original = readFileSync(file(path));
    const originalBlob = inWorktree("hash-object", "--", path);
    const baseBlob = git("rev-parse", `${state.base}:${path}`);
    const bytes = Buffer.from(`${JSON.stringify({ ...JSON.parse(original.toString("utf8")), person: "keep this staged edit" })}\n`);
    writeFileSync(file(path), bytes);
    inWorktree("add", "--force", "--", path);
    const blob = inWorktree("hash-object", "--", path);
    // Only the working tree goes back to what the share wrote.
    writeFileSync(file(path), original);

    expect(blob).not.toBe(originalBlob);
    expect(blob).not.toBe(baseBlob);
    expect(inWorktree("rev-parse", `:0:${path}`)).toBe(blob);
    expect(inWorktree("diff", "--cached", "--name-only")).toBe(path);
    expect(inWorktree("diff", "--name-only", "--", path)).toBe(path);
    expect(staged(path)).toEqual(bytes);
    expect(readFileSync(file(path))).toEqual(original);
    const written = outputs();

    const outcome = recover(action);

    expect(existsSync(state.worktree)).toBe(true);
    expect(inWorktree("rev-parse", `:0:${path}`)).toBe(blob);
    expect(staged(path)).toEqual(bytes);
    expect(inWorktree("diff", "--cached", "--name-only", "--", path)).toBe(path);
    expect(readFileSync(file(path))).toEqual(original);
    expect(outputs()).toEqual(written);
    expect(git("rev-parse", `refs/heads/${state.branch}`)).toBe(state.base);
    expect(outcome).toBe("refused");
    expect(pendingShare(options)).toEqual(state);
  });

  it.each([
    ["finish", "ignored"], ["discard", "ignored"], ["finish", "untracked"], ["discard", "untracked"],
  ] as const)("%s keeps %s data put in the worktree before the share wrote anything", (action, kind) => {
    // The base has no .mex/config.json, so a person's copy there is outside Git.
    const repo = shareRepo();
    note({ text: "Use date-fns, not moment, because moment is unmaintained." }, { projectPath: repo.root });
    const { state, inWorktree, file, recover } = interrupted(repo, "worktree");
    const path = ".mex/config.json";
    expect(inWorktree("ls-files", "--", path)).toBe("");
    expect(existsSync(file(path))).toBe(false);
    if (kind === "ignored") {
      const exclude = excludeFile(repo.root)!;
      mkdirSync(dirname(exclude), { recursive: true });
      appendFileSync(exclude, `\n/${path}\n`);
    }
    mkdirSync(dirname(file(path)), { recursive: true });
    // Valid JSON with the person's own spacing, which a rewrite would lose.
    const bytes = Buffer.from('{ "person" : "keep this local config" }\n\n');
    writeFileSync(file(path), bytes);
    const visible = inWorktree("ls-files", "--others", "--exclude-standard", "--", path);
    const ignored = inWorktree("ls-files", "--others", "--ignored", "--exclude-standard", "--", path);
    expect([visible, ignored]).toEqual(kind === "ignored" ? ["", path] : [path, ""]);

    recover(action);

    expect(existsSync(state.worktree)).toBe(true);
    expect(existsSync(file(path))).toBe(true);
    expect(readFileSync(file(path))).toEqual(bytes);
  });

  it("finishes when an interrupted recovery already staged a removal", () => {
    const { git, options, state, inWorktree, file } = interrupted(setup(), "written");
    const path = ".mex/config.json";
    unlinkSync(file(path));
    saveShareState(dirname(state.worktree), { ...state, files: { ...state.files, [path]: null } });
    inWorktree("add", "--force", "--", path);
    expect(inWorktree("status", "--porcelain=v2", "--", path)).toMatch(/^1 D\. /u);

    const done = finishShare(options, { now });

    expect(done.files).toContain(path);
    expect(git("ls-tree", "--name-only", done.commit, "--", path)).toBe("");
    expect(pendingShare(options)).toBeUndefined();
  });
});

const executeGit = runner.runGit;
/** Watch the share's git calls. No push ever runs: each is recorded and refused. */
function watchGit<T>(fn: (pushes: string[][]) => T, around: (args: string[], run: () => runner.GitResult) => runner.GitResult = (_, run) => run()): T {
  const pushes: string[][] = [];
  const spy = vi.spyOn(runner, "runGit").mockImplementation(request => {
    if (request.args.includes("push")) {
      pushes.push(request.args);
      return { kind: "exit", status: 1, stdout: "", stderr: "push blocked in tests" };
    }
    return around(request.args, () => executeGit(request));
  });
  try { return fn(pushes); } finally { spy.mockRestore(); }
}

const record = (state: ShareState) => saveShareState(dirname(state.worktree), state);
/** The same record as an older MEX wrote it. */
const legacy = (state: ShareState): ShareState => ({ ...state, stagedTree: undefined, commit: undefined });
const isCommit = (args: string[]) => args.includes("commit") && args.includes("-m");

describe("the commit a share approved", () => {
  it("refuses an amended commit, keeps it for review and pushes nothing", () => {
    const { git, options, state, inWorktree, file } = interrupted(setup(), "committed");
    expect(state.expectedTree).toBeUndefined();
    expect(state.commit).toBe(inWorktree("rev-parse", "HEAD"));
    expect(state.stagedTree).toBe(inWorktree("rev-parse", "HEAD^{tree}"));
    writeFileSync(file("private.txt"), "private notes, never for the team\n");
    inWorktree("add", "--force", "--", "private.txt");
    inWorktree("commit", "-q", "--amend", "--no-edit");
    const amended = inWorktree("rev-parse", "HEAD");

    watchGit(pushes => {
      expect(code(() => finishShare(options, { now, pr: true }))).toBe("SHARE_CHANGED");
      expect(pushes).toEqual([]);
    });

    expect(pendingShare(options)).toEqual(state);
    expect(git("rev-parse", `refs/heads/${state.branch}`)).toBe(amended);
    expect(readFileSync(file("private.txt"), "utf8")).toBe("private notes, never for the team\n");
  });

  it.each(["kept", "removed"] as const)("accepts only the recorded commit when the worktree is %s", worktree => {
    const { git, options, state } = interrupted(setup(), "committed");
    const ref = `refs/heads/${state.branch}`;
    if (worktree === "removed") git("worktree", "remove", state.worktree);
    // Same tree and parent, another commit.
    const other = git("commit-tree", state.stagedTree!, "-p", state.base, "-m", "another commit");
    git("update-ref", ref, other);
    expect(code(() => finishShare(options, { now }))).toBe("SHARE_CHANGED");
    expect(pendingShare(options)).toEqual(state);
    expect(existsSync(state.worktree)).toBe(worktree === "kept");
    git("update-ref", ref, state.commit!);
    expect(finishShare(options, { now }).commit).toBe(state.commit);
  });

  it("pins the staged tree before committing and refuses a commit that differs", () => {
    const { root, git } = setup();
    const options = { projectPath: root };
    const plan = prepareShare(options, { now });
    const seen: { pinned?: ShareState; command?: string } = {};
    watchGit(pushes => {
      const outcome = code(() => runShare(options, plan.revision, { now, pr: true }));
      expect(outcome).toBe("SHARE_CHANGED");
      expect(pushes).toEqual([]);
    }, (args, run) => {
      if (isCommit(args)) {
        seen.command = args.join(" ");
        seen.pinned = pendingShare(options)!;
        writeFileSync(join(seen.pinned.worktree, "private.txt"), "slipped in\n");
        git("-C", seen.pinned.worktree, "add", "--force", "--", "private.txt");
      }
      return run();
    });
    // The CLI keeps the repository's hooks.
    expect(seen.command).toBeDefined();
    expect(seen.command).not.toContain("core.hooksPath");
    const pinned = seen.pinned!;
    expect(pinned.step).toBe("written");
    expect(pinned.stagedTree).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(pinned.commit).toBeUndefined();
    delete pinned.pid;
    expect(pendingShare(options)).toEqual(pinned);
    expect(existsSync(join(pinned.worktree, "private.txt"))).toBe(true);
    expect(code(() => finishShare(options, { now }))).toBe("SHARE_CHANGED");
  });

  it("recovers a commit that holds the pinned tree and records its SHA", () => {
    const { options, state } = interrupted(setup(), "committed");
    record({ ...state, step: "written", commit: undefined });
    expect(code(() => finishShare(options, { now, stopAfter: "committed" }))).toBe("SHARE_STOPPED");
    expect(pendingShare(options)).toEqual(state);
  });

  it.each(["cleanup", "push"] as const)("rechecks the branch before %s", moment => {
    const { git, options, state } = interrupted(setup(), "committed");
    const ref = `refs/heads/${state.branch}`;
    const other = git("commit-tree", state.stagedTree!, "-p", state.base, "-m", "another commit");
    watchGit(pushes => {
      expect(code(() => finishShare(options, { now, pr: true }))).toBe("SHARE_CHANGED");
      expect(pushes).toEqual([]);
    }, (args, run) => {
      const result = run();
      if (moment === "cleanup" ? args.includes("diff") && args.includes(state.commit!) : args.includes("worktree") && args.includes("remove"))
        git("update-ref", ref, other);
      return result;
    });
    expect(existsSync(state.worktree)).toBe(moment === "cleanup");
    expect(pendingShare(options)).toEqual(state);
  });

  it("pushes the approved commit itself", () => {
    const { options, state } = interrupted(setup(), "committed");
    watchGit(pushes => {
      expect(() => finishShare(options, { now, pr: true })).toThrow(/push blocked in tests/u);
      expect(pushes).toHaveLength(1);
      expect(pushes[0]).toContain(`${state.commit}:refs/heads/${state.branch}`);
      expect(pushes[0]).not.toContain(state.branch);
    });
    expect(pendingShare(options)).toEqual(state);
  });

  it("keeps the dashboard's reviewed tree and disabled hooks", () => {
    const { options, state, inWorktree } = interrupted(setup(), "written");
    for (const path of Object.keys(state.files!)) inWorktree("add", "--force", "--", path);
    const tree = inWorktree("write-tree");
    record({ ...state, expectedTree: tree });
    const commits: string[] = [];
    watchGit(() => expect(code(() => finishShare(options, { now, stopAfter: "committed" }))).toBe("SHARE_STOPPED"), (args, run) => {
      if (isCommit(args)) commits.push(args.join(" "));
      return run();
    });
    expect(commits).toHaveLength(1);
    expect(commits[0]).toContain("core.hooksPath=");
    const done = pendingShare(options)!;
    expect(done).toMatchObject({ expectedTree: tree, stagedTree: tree, commit: inWorktree("rev-parse", "HEAD") });
    record(legacy(done));
    expect(finishShare(options, { now }).commit).toBe(done.commit);
  });

  it.each(["kept", "removed"] as const)("recovers an older record only with proof of its content, worktree %s", worktree => {
    const { git, options, state, inWorktree, file } = interrupted(setup(), "committed");
    const ref = `refs/heads/${state.branch}`;
    const old = legacy(state);
    appendFileSync(file(".mex/config.json"), "\n");
    inWorktree("commit", "-q", "-a", "--amend", "--no-edit");
    const edited = inWorktree("rev-parse", "HEAD");
    writeFileSync(file("private.txt"), "private\n");
    inWorktree("add", "--force", "--", "private.txt");
    inWorktree("commit", "-q", "--amend", "--no-edit");
    const extra = inWorktree("rev-parse", "HEAD");
    if (worktree === "removed") git("worktree", "remove", state.worktree);
    const move = (sha: string) => worktree === "removed" ? git("update-ref", ref, sha) : inWorktree("reset", "-q", "--hard", sha);

    record(old);
    for (const sha of [extra, edited]) {
      move(sha);
      expect(code(() => finishShare(options, { now }))).toBe("SHARE_CHANGED");
      expect(pendingShare(options)).toEqual(old);
    }
    move(state.commit!);
    record({ ...old, files: undefined });
    expect(code(() => finishShare(options, { now }))).toBe("SHARE_CHANGED");
    expect(pendingShare(options)).toBeDefined();

    record(old);
    expect(finishShare(options, { now }).commit).toBe(state.commit);
  });
});
