import { execFileSync } from "node:child_process";
import { truncateSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shareRepo } from "../../knowledge/__tests__/share-fixtures.js";
import { knowledgeProject } from "../../knowledge/context.js";
import { parseEntry } from "../../knowledge/entry.js";
import { oldAssets } from "../local-plan.js";
import { digest } from "../safe-files.js";
import { stampEditRevision } from "../../knowledge/edit-revision.js";
import { localDateStamp } from "../../shared/local-date.js";
import { prepareUpgrade } from "../plan.js";
import { completedUpgrade, discardUpgrade, finishUpgrade, pendingUpgrade, runUpgrade, type UpgradeStep } from "../run.js";
import { legacyPending } from "../marker.js";
import { teamEntries } from "../../knowledge/team.js";
import { UPGRADE_TEAM_NOTICE } from "../team-notice.js";

const now = new Date("2026-11-15T12:00:00Z");
const ID = "mx_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const stockSetup = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../templates/SETUP.md"), "utf8");
function put(root: string, path: string, text: string | Buffer) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
function fixture() {
  const f = shareRepo(), root = realpathSync(f.root);
  put(root, ".mex/context/cache.md", `---\nmex:\n  id: ${ID}\n  type: fact\n  status: promoted\n  grounds_to:\n    - node: function:12345678abcdefab\n      fingerprint: mh2:64:Original_CASE\n      bodyHash: historical-body\n---\n# Cache\nThe cache retains a code fact from the original documentation.\n`);
  put(root, "AGENTS.md", "Human prefix.\n<!-- mex-agent:skills:start -->\nOld wiki instructions.\n<!-- mex-agent:skills:end -->\nHuman suffix.\n");
  put(root, ".mex/ROUTER.md", "# Router\nHuman navigation remains.\n");
  put(root, ".mex/SETUP.md", stockSetup);
  put(root, ".mex/inbox/pending.md", "A proposal is still pending.\n");
  put(root, ".mex/relays/open.md", "A Relay is still open.\n");
  f.git("add", "."); f.git("commit", "-qm", "legacy scaffold");
  put(root, ".mex/events/decisions.jsonl", JSON.stringify({ kind: "decision", message: "Keep the shared pool open.", timestamp: "2026-10-03T10:00:00Z", cwd: "/private/source" }) + "\n");
  put(root, ".mex/wiki.db", Buffer.from([0, 1, 2, 255]));
  const options = { projectPath: root };
  return { ...f, root, options };
}
afterEach(() => { vi.unstubAllEnvs(); process.exitCode = 0; });

describe("reviewed legacy upgrade", () => {
  it("previews exact tracked and local changes without creating machine state", () => {
    const f = fixture(), before = f.git("status", "--porcelain=v1");
    const p = prepareUpgrade(f.options, now);
    expect(p.ready).toBe(true);
    expect(p.diff).toContain("deleted file mode");
    expect(p.tracked.find(c => c.path === ".mex/SETUP.md")?.after).toBeNull();
    const entity = p.tracked.find(c => c.path.endsWith(`${ID.toLowerCase()}.md`))!;
    expect(parseEntry(entity.after!).mex.checks.at(-1)).toMatchObject({ kind: "legacy-grounding", saw: { fingerprint: "mh2:64:Original_CASE", bodyHash: "historical-body" }, files: {} });
    expect(parseEntry(p.personal[0].after!).mex.checks).toEqual([]);
    expect(p.personal[0].after).not.toContain("/private/source");
    expect(p.retained).toEqual(expect.arrayContaining([".mex/inbox/pending.md", ".mex/relays/open.md", ".mex/ROUTER.md", ".mex/events/decisions.jsonl"]));
    expect(f.git("status", "--porcelain=v1")).toBe(before);
    expect(existsSync(p.home)).toBe(false);
    expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
    expect(prepareUpgrade(f.options, now).revision).toBe(p.revision);
  });

  it("applies the previewed upgrade day after the clock crosses midnight", async () => {
    const f = fixture();
    // Local midnight, so the branch day changes in every timezone. A fixed UTC pair is the same local day east of UTC.
    const at = new Date(2026, 11, 7, 23, 30, 0, 0);
    let later = new Date(2026, 11, 8, 0, 30, 0, 0);
    if (at.toISOString().slice(0, 10) === later.toISOString().slice(0, 10)) later = new Date(later.getTime() + 86_400_000);
    const previewDay = localDateStamp(at);
    const driftedDay = localDateStamp(later);
    expect(previewDay).not.toBe(driftedDay);
    const plan = prepareUpgrade(f.options, at);
    const drifted = prepareUpgrade(f.options, later);
    expect(plan.branch).toBe(`mex/upgrade-${previewDay}`);
    expect(drifted.branch).toBe(`mex/upgrade-${driftedDay}`);
    expect(drifted.revision).not.toBe(plan.revision);
    const token = stampEditRevision(at, plan.revision);
    const flipped = token.slice(0, -1) + (token.endsWith("a") ? "b" : "a");
    await expect(runUpgrade(f.options, flipped, { now: later })).rejects.toThrow(/preview/i);
    expect(f.git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/")).toBe("");
    const result = await runUpgrade(f.options, token, { now: later });
    expect(result.branch).toBe(`mex/upgrade-${previewDay}`);
    expect(result.branch).not.toBe(`mex/upgrade-${driftedDay}`);
    const learned = plan.tracked.find(change => change.path.endsWith(`${ID.toLowerCase()}.md`));
    expect(learned?.path).toBeTruthy();
    const text = f.git("show", `${result.branch}:${learned!.path}`);
    const created = at.toISOString().slice(0, 10);
    expect(parseEntry(text).mex.created).toBe(created);
    expect(parseEntry(text).mex.created).not.toBe(later.toISOString().slice(0, 10));
    expect(text).not.toContain(later.toISOString().slice(0, 10));
    expect(f.git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/")).not.toContain(driftedDay);
  // Each prepareUpgrade builds a scratch worktree, and this case does that
  // twice before apply builds it again. One preview plus apply has taken
  // about a minute on this machine.
  }, 180_000);

  it("never executes repository checkout or commit hooks while preparing the upgrade", async () => {
    const f = fixture();
    for (const name of ["post-checkout", "pre-commit", "post-commit"]) {
      const path = `.git/hooks/${name}`;
      put(f.root, path, "#!/bin/sh\nprintf touched > hook-ran\nexit 99\n"); chmodSync(join(f.root, path), 0o755);
    }
    const p = prepareUpgrade(f.options, now);
    const result = await runUpgrade(f.options, p.revision, { now });
    expect(result.commit).toBeTruthy();
    expect(existsSync(join(f.root, "hook-ran"))).toBe(false);
    expect(f.git("ls-tree", "--name-only", result.branch, "--", "hook-ran")).toBe("");
  });

  it("applies local imports immediately and commits tracked output separately, preserving staged work", async () => {
    const f = fixture();
    put(f.root, "README.md", "An unrelated staged edit.\n"); f.git("add", "README.md");
    const staged = f.git("diff", "--cached"), head = f.git("rev-parse", "HEAD");
    const p = prepareUpgrade(f.options, now), result = await runUpgrade(f.options, p.revision, { now });
    expect(f.git("rev-parse", "HEAD")).toBe(head);
    expect(f.git("diff", "--cached")).toBe(staged);
    expect(readFileSync(join(f.root, ".mex/SETUP.md"), "utf8")).toBe(stockSetup);
    expect(existsSync(join(f.root, ".mex/wiki.db"))).toBe(false);
    expect(existsSync(join(f.root, ".mex/events/decisions.jsonl"))).toBe(true);
    expect(result.personal).toBe(1);
    const project = knowledgeProject(f.options);
    const note = readFileSync(join(project.location.home, "projects", project.projectId, "notes", p.personal[0].path), "utf8");
    expect(parseEntry(note).mex.checks).toEqual([]);
    expect(f.git("show", `${result.branch}:AGENTS.md`)).toContain("mex recall");
    expect(f.git("show", `${result.branch}:.mex/context/cache.md`)).toContain("historical-body");
    expect(f.git("diff", "--name-only", head, result.branch)).not.toContain("README.md");
    expect(completedUpgrade(f.options)).toEqual(result);
    expect(pendingUpgrade(f.options)).toBeUndefined();
    await expect(runUpgrade(f.options, p.revision, { now })).rejects.toMatchObject({ code: "UPGRADE_DONE" });
  });

  it.each([
    { autocrlf: "true", eol: "\n", bom: "" },
    { autocrlf: "input", eol: "\r\n", bom: "\uFEFF" },
  ])("preserves reviewed bytes across Git line-ending conversion ($autocrlf)", async ({ autocrlf, eol, bom }) => {
    const f = fixture();
    f.git("config", "core.autocrlf", autocrlf); f.git("config", "core.safecrlf", "false");
    put(f.root, "AGENTS.md", bom + readFileSync(join(f.root, "AGENTS.md"), "utf8").replace(/\n/gu, eol));
    f.git("add", "AGENTS.md"); f.git("commit", "--allow-empty", "-qm", "reviewed instruction encoding");
    const original = readFileSync(join(f.root, "AGENTS.md"), "utf8");
    const p = prepareUpgrade(f.options, now);
    const instructions = p.tracked.find(c => c.path === "AGENTS.md")!;
    expect(instructions.before).toBe(original);
    expect(instructions.after!.startsWith(`${bom}Human prefix.${eol}`)).toBe(true);
    expect(instructions.after!.endsWith(`${eol}Human suffix.${eol}`)).toBe(true);
    expect(prepareUpgrade(f.options, now).revision).toBe(p.revision);
    const done = await runUpgrade(f.options, p.revision, { now });
    expect(readFileSync(join(f.root, "AGENTS.md"), "utf8")).toBe(original);
    const committed = execFileSync("git", ["-C", f.root, "show", `${done.branch}:AGENTS.md`], { encoding: "utf8" });
    expect(committed).toBe(instructions.after!.replace(/\r\n/gu, "\n"));
  });

  it("rejects an original source's line-ending edit after preview even when Git considers it clean", async () => {
    const f = fixture();
    f.git("config", "core.autocrlf", "true"); f.git("config", "core.safecrlf", "false");
    const p = prepareUpgrade(f.options, now), path = ".mex/context/cache.md";
    put(f.root, path, readFileSync(join(f.root, path), "utf8").replace(/\n/gu, "\r\n"));
    expect(f.git("diff", "--name-only", "HEAD", "--", path)).toBe("");
    await expect(runUpgrade(f.options, p.revision, { now })).rejects.toMatchObject({ code: "STALE_PREVIEW" });
    expect(existsSync(p.home)).toBe(false);
  });

  it.each(["worktree", "written"] as const)("keeps a byte-only human edit after the %s checkpoint", async stopAfter => {
    const f = fixture();
    f.git("config", "core.autocrlf", "true"); f.git("config", "core.safecrlf", "false");
    const p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    const project = knowledgeProject(f.options), dir = join(project.location.home, "projects", project.projectId);
    const state = JSON.parse(readFileSync(join(dir, "upgrade.json"), "utf8")) as { worktree: string };
    const path = join(state.worktree, "AGENTS.md"), edited = readFileSync(path, "utf8").replace(/\n/gu, "\r\n");
    writeFileSync(path, edited);
    await expect(finishUpgrade(f.options)).rejects.toMatchObject({ code: "STALE_PREVIEW" });
    await expect(discardUpgrade(f.options)).rejects.toMatchObject({ code: "UPGRADE_CHANGED" });
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  it.each(["source", "base", "destination", "local"])("rejects a stale %s before any upgrade write", async change => {
    const f = fixture(), p = prepareUpgrade(f.options, now);
    if (change === "source") put(f.root, ".mex/context/cache.md", "A changed source.\n");
    if (change === "base") { put(f.root, "other.md", "Another commit.\n"); f.git("add", "other.md"); f.git("commit", "-qm", "advance"); }
    if (change === "destination") put(f.root, `.mex/learned/${ID.toLowerCase()}.md`, "User output.\n");
    if (change === "local") put(f.root, ".mex/wiki.db", Buffer.from([1, 2, 3]));
    await expect(runUpgrade(f.options, p.revision, { now })).rejects.toBeDefined();
    expect(existsSync(p.home)).toBe(false);
    expect(existsSync(join(f.root, ".mex/wiki.db"))).toBe(true);
  });

  it.each<UpgradeStep>(["started", "local", "worktree", "written", "committed"])("resumes exact output after stopping at %s", async stopAfter => {
    const f = fixture(), p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    expect(pendingUpgrade(f.options)?.step).toBe(stopAfter);
    const result = await finishUpgrade(f.options);
    expect(result.files).toEqual(p.tracked.map(c => c.path));
    expect(f.git("show", `${result.branch}:.mex/learned/${ID.toLowerCase()}.md`)).toContain("Original_CASE");
    expect(pendingUpgrade(f.options)).toBeUndefined();
    expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
  });

  it("asks for a Git identity before changing anything", async () => {
    const f = fixture(), p = prepareUpgrade(f.options, now), before = f.git("status", "--porcelain=v1");
    const isolated = join(f.root, "..", "no-identity");
    mkdirSync(isolated, { recursive: true });
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(isolated, "gitconfig"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("HOME", isolated); vi.stubEnv("USERPROFILE", isolated); vi.stubEnv("XDG_CONFIG_HOME", isolated);
    vi.stubEnv("GIT_AUTHOR_NAME", ""); vi.stubEnv("GIT_COMMITTER_NAME", ""); vi.stubEnv("EMAIL", "");
    f.git("config", "--unset-all", "user.name"); f.git("config", "--unset-all", "user.email");
    await expect(runUpgrade(f.options, p.revision, { now })).rejects.toMatchObject({ code: "GIT_IDENTITY" });
    expect(pendingUpgrade(f.options)).toBeUndefined();
    expect(f.git("status", "--porcelain=v1")).toBe(before);
  });

  it("finishes after a checkout that failed once it had created the branch", async () => {
    const f = fixture(), p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter: "local" })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    // What `git worktree add -b` leaves when the checkout itself fails (for
    // example a path too long for Windows): the branch, but no worktree.
    f.git("branch", p.branch, p.base);
    const result = await finishUpgrade(f.options);
    expect(result.files).toEqual(p.tracked.map(c => c.path));
    expect(f.git("rev-parse", `${result.branch}^`)).toBe(p.base);
  });

  it("keeps a leftover upgrade branch that no longer points at the base", async () => {
    const f = fixture(), p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter: "local" })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    const moved = f.git("commit-tree", `${p.base}^{tree}`, "-p", p.base, "-m", "someone else's work");
    f.git("branch", p.branch, moved);
    await expect(finishUpgrade(f.options)).rejects.toMatchObject({ code: "UPGRADE_CHANGED" });
    expect(f.git("rev-parse", `refs/heads/${p.branch}`)).toBe(moved);
    expect(pendingUpgrade(f.options)?.step).toBe("local");
  });

  it("keeps edited recovery output and refuses links or unrelated work during discard", async () => {
    const f = fixture(), p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter: "written" })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    const project = knowledgeProject(f.options), dir = join(project.location.home, "projects", project.projectId);
    const state = JSON.parse(readFileSync(join(dir, "upgrade.json"), "utf8")) as { worktree: string };
    put(state.worktree, "unrelated.txt", "Keep me.\n");
    await expect(discardUpgrade(f.options)).rejects.toMatchObject({ code: "UPGRADE_CHANGED" });
    expect(readFileSync(join(state.worktree, "unrelated.txt"), "utf8")).toBe("Keep me.\n");
    expect(pendingUpgrade(f.options)?.step).toBe("written");
  });

  it("discards only its pending tracked output and keeps completed local imports", async () => {
    const f = fixture(), p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter: "written" })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    expect(await discardUpgrade(f.options)).toEqual({ branch: p.branch, branchKept: false, localKept: true });
    expect(existsSync(join(f.root, ".mex/wiki.db"))).toBe(false);
    expect(pendingUpgrade(f.options)).toBeUndefined();
    expect(f.git("branch", "--list", p.branch)).toBe("");
  });

  it.each([false, true])("checks a commit made before the checkpoint was recorded (unrelated output: %s)", async extra => {
    const f = fixture();
    const p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter: "written" })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    const project = knowledgeProject(f.options), dir = join(project.location.home, "projects", project.projectId);
    const state = JSON.parse(readFileSync(join(dir, "upgrade.json"), "utf8")) as { worktree: string };
    const git = (...args: string[]) => execFileSync("git", ["-C", state.worktree, ...args], { encoding: "utf8" }).trim();
    if (extra) put(state.worktree, "unrelated.txt", "A human commit.\n");
    git("add", "--force", "--", ...p.tracked.map(c => c.path), ...extra ? ["unrelated.txt"] : []);
    git("commit", "-qm", "commit before checkpoint");
    const commit = git("rev-parse", "HEAD");
    if (extra) { await expect(finishUpgrade(f.options)).rejects.toMatchObject({ code: "UPGRADE_CHANGED" }); expect(existsSync(state.worktree)).toBe(true); }
    else expect((await finishUpgrade(f.options)).commit).toBe(commit);
  // Apply prepares again, so a commit made after the preview is still checked.
  // Alone on Windows the exact-commit case is about 11s and the unrelated-file
  // case about 10s: one preview is about 3s, the second preview plus the stop
  // at "written" is about 6s, and the finish is about 2s. That time is git
  // process starts (about 70ms, about twenty per preview), not a wait or a
  // retry. The same exact-commit case passed 15s while other tests ran.
  }, 60_000);

  it("never replaces a human edit to its pending output", async () => {
    const f = fixture(), p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, stopAfter: "written" })).rejects.toMatchObject({ code: "UPGRADE_STOPPED" });
    const project = knowledgeProject(f.options), dir = join(project.location.home, "projects", project.projectId);
    const state = JSON.parse(readFileSync(join(dir, "upgrade.json"), "utf8")) as { worktree: string };
    const path = p.tracked.find(c => c.path.includes("/learned/"))!.path;
    put(state.worktree, path, "Human correction.\n");
    await expect(finishUpgrade(f.options)).rejects.toBeDefined();
    await expect(discardUpgrade(f.options)).rejects.toMatchObject({ code: "UPGRADE_CHANGED" });
    expect(readFileSync(join(state.worktree, path), "utf8")).toBe("Human correction.\n");
  });

  it("starts from an unpushed 0.8 setup commit, not the default branch it is ahead of", async () => {
    const f = fixture(), remote = join(f.root, "..", "ahead.git");
    execFileSync("git", ["init", "--quiet", "--bare", remote]);
    f.git("remote", "add", "origin", remote); f.git("push", "--quiet", "origin", "HEAD~1:refs/heads/main");
    f.git("fetch", "--quiet", "origin"); f.git("remote", "set-head", "origin", "main");
    const head = f.git("rev-parse", "HEAD");
    const p = prepareUpgrade(f.options, now);
    expect(p.issues.filter(i => i.blocking)).toEqual([]);
    expect(p).toMatchObject({ ready: true, base: head, baseName: "origin/main" });
    const result = await runUpgrade(f.options, p.revision, { now });
    expect(f.git("rev-parse", `${result.branch}^`)).toBe(head);
    expect(execFileSync("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname)"]).toString().trim()).toBe("refs/heads/main");
  });

  it("starts from a checkout that is behind its default branch", () => {
    const f = fixture(), head = f.git("rev-parse", "HEAD");
    put(f.root, ".mex/context/cache.md", "# Cache\nA teammate rewrote this upstream.\n");
    f.git("commit", "-qam", "upstream change"); f.git("update-ref", "refs/remotes/origin/main", "HEAD");
    f.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"); f.git("reset", "-q", "--hard", head);
    const p = prepareUpgrade(f.options, now);
    expect(p).toMatchObject({ ready: true, base: head });
    expect(p.tracked.find(c => c.path.endsWith(`${ID.toLowerCase()}.md`))?.after).toContain("Original_CASE");
  });

  it("carries an uncommitted 0.8 edit onto the branch and leaves the checkout as it was", async () => {
    const f = fixture(), path = ".mex/context/cache.md", original = readFileSync(join(f.root, path), "utf8");
    const edited = original.replace("original documentation", "edited documentation");
    put(f.root, path, edited);
    // An instruction file the upgrade rewrites, with an uncommitted edit of its own.
    put(f.root, "AGENTS.md", readFileSync(join(f.root, "AGENTS.md"), "utf8").replace("Human suffix.", "Human suffix, edited."));
    const status = f.git("status", "--porcelain=v1");
    const p = prepareUpgrade(f.options, now);
    expect(p.ready).toBe(true);
    expect([...p.carried].sort()).toEqual([path, "AGENTS.md"].sort());
    expect(p.tracked.find(c => c.path === path)).toMatchObject({ after: edited });
    expect(p.tracked.find(c => c.path === path)?.before?.replace(/\r\n/gu, "\n")).toBe(original);
    const result = await runUpgrade(f.options, p.revision, { now });
    expect(f.git("show", `${result.branch}:${path}`)).toContain("edited documentation");
    expect(f.git("show", `${result.branch}:.mex/learned/${ID.toLowerCase()}.md`)).toContain("edited documentation");
    expect(readFileSync(join(f.root, path), "utf8")).toBe(edited);
    expect(f.git("status", "--porcelain=v1")).toBe(status.split("\n").filter(line => !line.includes("wiki.db")).join("\n"));
    // The one step the apply prints, then the branch merges here with the edit in it.
    expect(result.carried?.sort()).toEqual([path, "AGENTS.md"].sort());
    f.git("checkout", "--", ...result.carried!); f.git("merge", "--quiet", "--ff-only", result.branch);
    expect(readFileSync(join(f.root, path), "utf8").replace(/\r\n/gu, "\n")).toBe(edited);
    expect(readFileSync(join(f.root, "AGENTS.md"), "utf8")).toContain("Human suffix, edited.");
  });

  it.each([
    { tracked: true, label: "tracked" },
    { tracked: false, label: "untracked" },
  ])("keeps a customized $label SETUP.md and does not carry its dirty copy", async ({ tracked }) => {
    const f = fixture(), custom = `${stockSetup.replace(/\r\n/gu, "\n")}Human setup note.\n`;
    if (!tracked) { f.git("rm", "-q", ".mex/SETUP.md"); f.git("commit", "-qm", "drop stock setup"); }
    put(f.root, ".mex/SETUP.md", custom);
    if (tracked) { f.git("add", ".mex/SETUP.md"); f.git("commit", "-qm", "custom setup"); }
    const dirty = `${custom}Later local note.\n`;
    if (tracked) put(f.root, ".mex/SETUP.md", dirty);
    const kept = tracked ? dirty : custom;
    const p = prepareUpgrade(f.options, now);
    expect(p.ready).toBe(true);
    expect(p.tracked.find(c => c.path === ".mex/SETUP.md")).toBeUndefined();
    expect(p.local.find(c => c.path === ".mex/SETUP.md")).toBeUndefined();
    expect(p.issues).toContainEqual({ code: "OBSOLETE_DOCUMENT_REVIEW", path: ".mex/SETUP.md", blocking: false });
    expect(p.retained).toContain(".mex/SETUP.md");
    expect(p.carried).not.toContain(".mex/SETUP.md");
    const result = await runUpgrade(f.options, p.revision, { now });
    expect(readFileSync(join(f.root, ".mex/SETUP.md"), "utf8")).toBe(kept);
    expect(f.git("ls-tree", "--name-only", result.branch, "--", ".mex/SETUP.md")).toBe(tracked ? ".mex/SETUP.md" : "");
    if (tracked) expect(f.git("rev-parse", `${result.branch}:.mex/SETUP.md`)).toBe(f.git("rev-parse", "HEAD:.mex/SETUP.md"));
  });

  it("never deletes a committed custom SETUP.md when the checkout is dirty with the stock template", async () => {
    const f = fixture(), custom = `${stockSetup.replace(/\r\n/gu, "\n")}Human setup note.\n`;
    put(f.root, ".mex/SETUP.md", custom);
    f.git("add", ".mex/SETUP.md"); f.git("commit", "-qm", "custom setup");
    put(f.root, ".mex/SETUP.md", stockSetup);
    const p = prepareUpgrade(f.options, now);
    expect(p.ready).toBe(true);
    expect(p.tracked.find(c => c.path === ".mex/SETUP.md")).toBeUndefined();
    expect(p.local.find(c => c.path === ".mex/SETUP.md")).toBeUndefined();
    expect(p.retained).toContain(".mex/SETUP.md");
    expect(p.carried).not.toContain(".mex/SETUP.md");
    const result = await runUpgrade(f.options, p.revision, { now });
    expect(readFileSync(join(f.root, ".mex/SETUP.md"), "utf8")).toBe(stockSetup);
    expect(f.git("ls-tree", "--name-only", result.branch, "--", ".mex/SETUP.md")).toBe(".mex/SETUP.md");
    expect(f.git("rev-parse", `${result.branch}:.mex/SETUP.md`)).toBe(f.git("rev-parse", "HEAD:.mex/SETUP.md"));
  });

  it("builds the 0.9 config on 0.8's untracked one and clears the local copy so the merged branch pulls cleanly", async () => {
    const f = fixture(), old = '{\n  "scaffold_id": "kept-id",\n  "origin": null\n}\n';
    put(f.root, ".mex/config.json", old);
    const p = prepareUpgrade(f.options, now);
    expect(p.issues.filter(i => i.blocking)).toEqual([]);
    expect(p.local).toContainEqual({ path: ".mex/config.json", before: old, after: null });
    const result = await runUpgrade(f.options, p.revision, { now });
    expect(JSON.parse(f.git("show", `${result.branch}:.mex/config.json`))).toMatchObject({ scaffold_id: "kept-id", upgrade: { from: "0.8" } });
    expect(existsSync(join(f.root, ".mex/config.json"))).toBe(false);
    f.git("merge", "--quiet", "--ff-only", result.branch);
  });

  it.each([
    { label: "untracked", stage: false, tracked: false },
    { label: "staged", stage: true, tracked: false },
    { label: "dirty tracked", stage: false, tracked: true },
  ])("blocks a $label .mex/config.json that holds a secret before the review branch", async ({ stage, tracked }) => {
    const f = fixture(), dummy = "DUMMY_UPGRADE_CONFIG_SECRET";
    const secret = `{\n  "scaffold_id": "kept-id",\n  "api_key": "${dummy}",\n  "origin": null\n}\n`;
    if (tracked) {
      put(f.root, ".mex/config.json", '{\n  "scaffold_id": "kept-id",\n  "origin": null\n}\n');
      f.git("add", ".mex/config.json"); f.git("commit", "-qm", "tracked config");
    }
    put(f.root, ".mex/config.json", secret);
    if (stage) f.git("add", ".mex/config.json");
    const p = prepareUpgrade(f.options, now);
    expect(p.ready).toBe(false);
    expect(p.issues).toContainEqual({ code: "CONFIG_SECRET", path: ".mex/config.json", blocking: true });
    const dumped = JSON.stringify(p);
    expect(dumped).not.toContain(dummy);
    expect(p.diff).not.toContain(dummy);
    expect(p.tracked.some(change => change.path === ".mex/config.json")).toBe(false);
    expect(p.local.some(change => change.path === ".mex/config.json")).toBe(false);
    await expect(runUpgrade(f.options, p.revision, { now })).rejects.toMatchObject({ code: "STALE_PREVIEW" });
    expect(readFileSync(join(f.root, ".mex/config.json"), "utf8")).toBe(secret);
    expect(existsSync(p.home)).toBe(false);
    expect(f.git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/")).toBe("");
    expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
  });

  it("keeps malformed config as invalid JSON rather than a secret finding", () => {
    const f = fixture();
    put(f.root, ".mex/config.json", "{not json");
    const p = prepareUpgrade(f.options, now);
    expect(p.ready).toBe(false);
    expect(p.issues.map(issue => issue.code)).toContain("LEGACY_INVALID_CONFIG");
    expect(p.issues.map(issue => issue.code)).not.toContain("CONFIG_SECRET");
    expect(readFileSync(join(f.root, ".mex/config.json"), "utf8")).toBe("{not json");
  });

  it("treats every checkout of the merged upgrade branch as a 0.9 repo", async () => {
    const f = fixture();
    expect(legacyPending(f.root)).toBe(true);
    const p = prepareUpgrade(f.options, now), result = await runUpgrade(f.options, p.revision, { now });
    f.git("merge", "--quiet", "--ff-only", result.branch);
    const fresh = join(f.root, "..", "teammate");
    execFileSync("git", ["clone", "--quiet", f.root, fresh]);
    vi.stubEnv("MEX_HOME", join(f.root, "..", "teammate-home"));
    expect(legacyPending(fresh)).toBe(false);
    const again = prepareUpgrade({ projectPath: fresh }, new Date("2026-11-20T12:00:00Z"));
    expect(again).toMatchObject({ upgraded: true, ready: true, tracked: [], personal: [], entries: [] });
    await expect(runUpgrade({ projectPath: fresh }, again.revision, { now: new Date("2026-11-20T12:00:00Z") })).rejects.toMatchObject({ code: "UPGRADE_NOTHING" });
  });

  it("keeps the team's written commands as they are and checks the ones the repo defines", async () => {
    const f = fixture();
    put(f.root, "package.json", JSON.stringify({ name: "app", scripts: { test: "vitest --run" } }));
    const pattern = ".mex/patterns/database-ops.md";
    put(f.root, pattern, "# Database ops\n\n## Task: Enable RLS\n1. Enable RLS: `alter table public.<table> enable row level security;`\n"
      + "2. Run the tests with `bun run test` or `npx vitest --run`.\n3. CI runs `npm test`.\n\n```sql\ncreate unique index idx_t_c on public.t(c);\n```\n");
    f.git("add", "package.json", pattern); f.git("commit", "-qm", "team patterns");
    const p = prepareUpgrade(f.options, now);
    expect(p.ready).toBe(true);
    expect(p.diff).not.toContain("unverified");
    expect(p.issues.map(i => i.code)).not.toContain("ENTRY_TEXT_CHANGED");
    const change = p.tracked.find(c => c.path.startsWith(".mex/learned/") && c.after?.includes(pattern))!;
    const entry = parseEntry(change.after!);
    for (const words of ["`alter table public.<table> enable row level security;`", "`bun run test` or `npx vitest --run`", "create unique index idx_t_c on public.t(c);"]) expect(entry.text).toContain(words);
    // Only commands the whole checkout defines get a check; SQL and npx get none.
    expect(entry.mex.checks.filter(c => c.kind === "command").map(c => c.target)).toEqual([
      { run: "bun run test", file: "package.json", pointer: "/scripts/test" },
      { run: "npm test", file: "package.json", pointer: "/scripts/test" },
    ]);
    const result = await runUpgrade(f.options, p.revision, { now });
    // git grep exits 1 when nothing on the branch matches.
    expect(() => f.git("grep", "-q", "unverified", result.branch)).toThrow();
    // A teammate on the merged branch reads the same words.
    f.git("merge", "--quiet", "--ff-only", result.branch);
    const team = teamEntries(f.options).entries.find(e => e.entry.mex.id === entry.mex.id)!;
    expect(team.entry.text).toBe(entry.text);
    expect(team.entry.mex.checks.filter(c => c.kind === "command")).toHaveLength(2);
  });

  it("lists an imported entry whose text it had to change", () => {
    const f = fixture();
    put(f.root, ".mex/context/notes.md", "# Notes\n\n## Builds\nThe build​ cache lives in dist.\n");
    f.git("add", ".mex/context/notes.md"); f.git("commit", "-qm", "hidden character");
    const p = prepareUpgrade(f.options, now);
    expect(p.issues).toContainEqual({ code: "ENTRY_TEXT_CHANGED", path: ".mex/context/notes.md" });
  });

  it("reads neither nested repositories nor what the person keeps out of Git in a tracked scaffold", () => {
    const f = fixture(), copy = readFileSync(join(f.root, ".mex/context/cache.md"), "utf8");
    put(f.root, ".mex/surface/publication-worktree/.git", "gitdir: elsewhere\n");
    put(f.root, ".mex/surface/publication-worktree/.mex/context/cache.md", copy);
    put(f.root, ".mex/scratch/.mex/context/cache.md", copy);
    put(f.root, ".mex/runs/report.md", "# Report\nAn agent's scratch report.\n");
    put(f.root, ".gitignore", ".mex/runs/\n"); f.git("add", ".gitignore"); f.git("commit", "-qm", "ignore scratch");
    const p = prepareUpgrade(f.options, now);
    expect(p.issues.filter(i => i.blocking)).toEqual([]);
    expect(Object.keys(p.sources).filter(path => /surface|scratch|runs/u.test(path))).toEqual([]);
  });

  it("removes only an unchanged managed skill and reports user edits", () => {
    const f = fixture(), path = ".agents/skills/mex-inbox";
    put(f.root, `${path}/SKILL.md`, "Managed instructions.\n");
    put(f.root, `${path}/.mex-managed.json`, JSON.stringify({ schemaVersion: 1, owner: "mex-agent", skill: "mex-inbox", files: { "SKILL.md": digest("Managed instructions.\n") } }));
    expect(oldAssets(f.root).skills).toHaveLength(2);
    put(f.root, `${path}/SKILL.md`, "A human edit.\n");
    expect(oldAssets(f.root).skills).toEqual([]);
    expect(oldAssets(f.root).issues).toContainEqual({ code: "SKILL_REVIEW", path });
  });

  it("sizes a large graph and its sidecars without reading them", () => {
    const f = fixture();
    const path = ".mex/graph.db", size = 65 * 1024 * 1024;
    put(f.root, path, "");
    truncateSync(join(f.root, path), size);
    put(f.root, path + "-wal", "wal");
    put(f.root, path + "-shm", "shm");
    const caches = oldAssets(f.root).caches.filter(cache => cache.path.startsWith(path));
    expect(caches.map(cache => [cache.path, cache.bytes])).toEqual([[path, size], [path + "-wal", 3], [path + "-shm", 3]]);
  });

  it("refuses a cache symlink without reading or deleting its target", () => {
    const f = fixture();
    // The companion cache is absent, so it can be replaced by a redirect.
    symlinkSync(join(f.root, "README.md"), join(f.root, ".mex/wiki.db-wal"));
    const assets = oldAssets(f.root);
    expect(assets.issues).toContainEqual({ code: "CACHE_REVIEW", path: ".mex/wiki.db-wal" });
    expect(assets.caches.map(c => c.path)).not.toContain(".mex/wiki.db-wal");
  });

  it.each([false, true])("uses the PR boundary only with explicit --pr (%s)", async pr => {
    const f = fixture(), remote = join(f.root, "..", "remote.git");
    execFileSync("git", ["init", "--quiet", "--bare", remote]);
    f.git("remote", "add", "origin", remote); f.git("push", "--quiet", "origin", "main");
    const p = prepareUpgrade(f.options, now), calls: string[][] = [];
    const gh = (_root: string, args: string[]) => { calls.push(args); if (args[1] === "view") throw new Error("No PR yet"); return "https://example.test/pull/1"; };
    const result = await runUpgrade(f.options, p.revision, { now, pr, gh });
    const refs = execFileSync("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname)"]).toString();
    expect(refs.includes(p.branch)).toBe(pr);
    expect(calls.length).toBe(pr ? 2 : 0);
    expect(result.pr).toBe(pr ? "https://example.test/pull/1" : undefined);
    const message = f.git("log", "-1", "--format=%B", result.branch);
    expect(message.startsWith("Upgrade MEX knowledge from 0.8\n\n")).toBe(true);
    expect(message).toContain(UPGRADE_TEAM_NOTICE);
    if (pr) {
      expect(calls[1]).toEqual(expect.arrayContaining(["--base", "main", "--head", p.branch, "--title", "Upgrade MEX knowledge from 0.8"]));
      const body = calls[1]![calls[1]!.indexOf("--body") + 1]!;
      expect(body.startsWith("Imports preserved legacy knowledge")).toBe(true);
      expect(body).toContain(UPGRADE_TEAM_NOTICE);
    }
  });

  it("retries a failed PR creation from its recorded commit without importing again", async () => {
    const f = fixture(), remote = join(f.root, "..", "remote.git");
    execFileSync("git", ["init", "--quiet", "--bare", remote]);
    f.git("remote", "add", "origin", remote); f.git("push", "--quiet", "origin", "main");
    const p = prepareUpgrade(f.options, now);
    await expect(runUpgrade(f.options, p.revision, { now, pr: true, gh: () => { throw new Error("unavailable"); } })).rejects.toMatchObject({ code: "UPGRADE_PR" });
    expect(pendingUpgrade(f.options)?.step).toBe("committed");
    const commit = f.git("rev-parse", p.branch);
    const result = await finishUpgrade(f.options, { pr: true, gh: () => "https://example.test/pull/2" });
    expect(result.commit).toBe(commit); expect(result.pr).toBe("https://example.test/pull/2");
    expect(pendingUpgrade(f.options)).toBeUndefined();
  });
// A full preview is two scratch worktrees, about twenty git starts each.
// Alone those cases take about 10–13s. With the rest of this folder running,
// stopping at "local" was still going when the 15s default fired.
}, 60_000);
