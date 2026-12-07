import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { knowledgeProject } from "../../knowledge/context.js";
import { runRepoStart } from "../../repo-start/command.js";
import { turnOnRepository } from "../../repo-start/turn-on.js";
import { resetGitPace } from "../../git-run.js";
import { openRecord, openRecordReadOnly, projectIdentity } from "../index.js";
import { longPathLimitSentence } from "../git-checkout.js";
import { realPath, repositoryRoot, shortHash, unresolvedSentence, type GitRunner } from "../project.js";

const roots: string[] = [];
afterEach(() => {
  resetGitPace();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "mex-identity-"));
  roots.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
  encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
}).trim();
function init(path: string): void {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: path, windowsHide: true });
  git(path, "config", "user.name", "Fixture");
  git(path, "config", "user.email", "fixture.invalid");
}
function commit(path: string, message: string): void {
  git(path, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", message);
}
const timedOut = () => Object.assign(new Error("timed out"), { code: "ETIMEDOUT", signal: "SIGTERM" as const, status: null });

function history(behavior: "timeout" | "refused" | "unborn" | "shallow" | "missing") {
  const calls: { args: string; timeout?: number }[] = [];
  const run: GitRunner = (directory, args, timeoutMs) => {
    calls.push({ args: args.join(" "), timeout: timeoutMs });
    if (behavior === "missing") throw Object.assign(new Error("no"), { status: 128, signal: null, stderr: "fatal: not a git repository: this folder\n" });
    if (args[0] === "rev-parse" && args.includes("--is-inside-work-tree")) {
      return ["true", directory, ".git/info/exclude", behavior === "shallow" ? "true" : "false", ".git"].join("\n");
    }
    if (args[0] === "rev-parse") return behavior === "shallow" ? `${directory}\ntrue` : `${directory}\nfalse`;
    if (args[0] === "rev-list") {
      if (behavior === "timeout") throw timedOut();
      if (behavior === "shallow") throw new Error("a shallow repo must not walk history");
      const line = behavior === "refused"
        ? "fatal: detected dubious ownership in repository at 'C:/Keep/This Path'"
        : "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.";
      throw Object.assign(new Error(line), { status: 128, signal: null, stderr: `warning: extra\n${line}\nTo add an exception\n` });
    }
    if (args[0] === "symbolic-ref") return "refs/heads/main";
    if (args[0] === "for-each-ref") return behavior === "unborn" ? "" : "refs/heads/main";
    if (args[0] === "worktree") return "";
    throw new Error(args.join(" "));
  };
  return { calls, run };
}

describe("project identity when git does not finish", () => {
  it("does not invent a folder id when the root lookup times out, and does not look for an unborn branch", () => {
    const dir = temp();
    const { calls, run } = history("timeout");
    const found = projectIdentity(dir, run);
    expect(found.kind).toBe("unknown");
    expect(found.reason).toBe("unanswered");
    expect(found).not.toHaveProperty("id");
    expect(JSON.stringify(found)).not.toMatch(/"f-|"g-/u);
    expect(calls.map(call => call.args)).toEqual([
      "rev-parse --show-toplevel --is-shallow-repository",
      "rev-list --max-parents=0 HEAD",
    ]);
    expect(calls[0]?.timeout).toBe(1500);
    expect(calls[1]?.timeout).toBe(10_000);
    expect(calls.some(call => call.args.startsWith("symbolic-ref"))).toBe(false);
  });

  it("quotes git's fatal line and does not store that as a folder id", () => {
    const dir = temp();
    const { calls, run } = history("refused");
    const found = projectIdentity(dir, run);
    expect(found.kind).toBe("unknown");
    expect(found.reason).toBe("refused");
    expect(found.detail).toBe("fatal: detected dubious ownership in repository at 'C:/Keep/This Path'");
    expect(found.detail).not.toContain("To add an exception");
    expect(found.detail).not.toContain("c:/keep/this path");
    expect(found).not.toHaveProperty("id");
    expect(calls.some(call => call.args.startsWith("symbolic-ref"))).toBe(false);
  });

  it("does not give a folder id when git says the path is too long", () => {
    for (const stderr of [
      "fatal: Filename too long\n",
      "fatal: Invalid path 'C:/src/checkout': Filename too long\n",
      "fatal: cannot change to 'C:/src/checkout': Filename too long\n",
    ]) {
      const dir = temp();
      const run: GitRunner = () => { throw Object.assign(new Error(stderr), { status: 128, signal: null, stderr }); };
      const found = projectIdentity(dir, run);
      expect(found.kind).toBe("unknown");
      expect(found).not.toHaveProperty("id");
      expect(found.kind).not.toBe("folder");
      expect(unresolvedSentence(found, "record it")).toBe(longPathLimitSentence(realPath(dir).length));
      expect(unresolvedSentence(found, "record it")).not.toContain("Git said");
    }
  });

  it("still uses a folder id when git says this is not a work tree", () => {
    const dir = temp();
    const { calls, run } = history("missing");
    const found = projectIdentity(dir, run);
    expect(found.kind).toBe("folder");
    expect(found.provisional).toBeUndefined();
    expect(found.id).toBe(`f-${shortHash(realPath(dir))}`);
    expect(calls).toHaveLength(1);
  });

  it("keeps the provisional folder id for a shallow clone and an unborn branch", () => {
    const shallowDir = temp();
    const shallow = history("shallow");
    const shallowId = projectIdentity(shallowDir, shallow.run);
    expect(shallowId).toMatchObject({ kind: "folder", provisional: "shallow", id: `f-${shortHash(realPath(shallowDir))}` });
    expect(shallow.calls.some(call => call.args.startsWith("rev-list"))).toBe(false);

    const unbornDir = temp();
    const unborn = history("unborn");
    const unbornId = projectIdentity(unbornDir, unborn.run);
    expect(unbornId).toMatchObject({ kind: "folder", provisional: "unborn", id: `f-${shortHash(realPath(unbornDir))}` });
    expect(unbornId.kind).not.toBe("unknown");
  });

  it("uses the real id when the first root lookup does not answer and the second does", () => {
    const dir = temp();
    const root = "a".repeat(40);
    let parses = 0;
    const calls: number[] = [];
    const run: GitRunner = (directory, args, timeoutMs) => {
      calls.push(timeoutMs ?? 0);
      if (args[0] === "rev-parse") {
        parses += 1;
        if (parses === 1) throw timedOut();
        return `${directory}\nfalse`;
      }
      if (args[0] === "rev-list") return root;
      throw new Error(args.join(" "));
    };
    const found = projectIdentity(dir, run);
    expect(found).toMatchObject({ kind: "git", id: `g-${shortHash(root)}`, rootPath: realPath(dir) });
    expect(calls.slice(0, 2)).toEqual([1500, 10_000]);
    expect(calls[2]).toBe(10_000);
  });

  it("does not walk history when a timeout, a signal, or a failed start never answers", () => {
    for (const fail of [
      timedOut(),
      Object.assign(new Error("killed"), { signal: "SIGKILL" as const, status: null }),
      Object.assign(new Error("spawn git EPERM"), { code: "EPERM", status: null, signal: null }),
    ]) {
      const dir = temp();
      const calls: string[] = [];
      const run: GitRunner = (_directory, args) => {
        calls.push(args[0] ?? "");
        throw fail;
      };
      const found = projectIdentity(dir, run);
      expect(found.kind).toBe("unknown");
      expect(found.reason).toBe("unanswered");
      expect(found).not.toHaveProperty("id");
      expect(calls).toEqual(["rev-parse", "rev-parse"]);
    }
  });

  it("does not look again when git refuses the root lookup", () => {
    const dir = temp();
    const calls: string[] = [];
    const run: GitRunner = (_directory, args) => {
      calls.push(args.join(" "));
      throw Object.assign(new Error("refused"), { status: 128, signal: null, stderr: "fatal: detected dubious ownership in repository at '/keep'\n" });
    };
    const found = projectIdentity(dir, run);
    expect(found.reason).toBe("refused");
    expect(found.detail).toBe("fatal: detected dubious ownership in repository at '/keep'");
    expect(calls).toHaveLength(1);
  });

  it("does not treat a slow root lookup as the folder itself", () => {
    const dir = temp();
    mkdirSync(join(dir, "sub"));
    const calls: number[] = [];
    const slow: GitRunner = (_directory, _args, timeoutMs) => { calls.push(timeoutMs ?? 0); throw timedOut(); };
    expect(() => repositoryRoot(join(dir, "sub"), slow)).toThrow(/didn't use this folder as the repo/u);
    expect(calls).toEqual([1500, 10_000]);
    let parses = 0;
    const recovered: GitRunner = (_directory, _args, timeoutMs) => {
      calls.push(timeoutMs ?? 0);
      parses += 1;
      if (parses === 1) throw timedOut();
      return dir;
    };
    calls.length = 0;
    expect(repositoryRoot(join(dir, "sub"), recovered)).toBe(realPath(dir));
    const quiet: GitRunner = () => { calls.push(0); throw Object.assign(new Error("no"), { status: 128, signal: null, stderr: "fatal: not a git repository: this folder\n" }); };
    calls.length = 0;
    expect(repositoryRoot(dir, quiet)).toBe(realPath(dir));
    expect(calls).toEqual([0]);
  });

  it("does not write a project row when the history walk does not finish", () => {
    const home = temp();
    const dir = temp();
    const { run } = history("timeout");
    let message = "";
    let opened: ReturnType<typeof openRecord> | undefined;
    try { opened = openRecord({ home, projectPath: dir, git: run, isNetwork: () => false }); }
    catch (error) { message = error instanceof Error ? error.message : ""; }
    finally { opened?.close(); }
    expect(message).toMatch(/Git didn't finish reading this repo's history, so MEX didn't record it/u);
    expect(message).not.toMatch(/isn't a git repo|folder id|f-/u);
    const reader = openRecordReadOnly({ home, isNetwork: () => false });
    try {
      expect(reader?.all("SELECT id FROM projects")).toEqual([]);
      expect(reader?.all("SELECT path FROM checkouts")).toEqual([]);
    } finally { reader?.close(); }
  });

  it("keeps a provisional id when a later lookup does not finish", () => {
    const home = temp();
    const dir = temp();
    const first = history("shallow");
    const opened = openRecord({ home, projectPath: dir, git: first.run, isNetwork: () => false });
    const stored = opened.checkout(dir)!;
    opened.close();
    const again = openRecord({ home, projectPath: dir, git: history("timeout").run, isNetwork: () => false });
    try {
      expect(again.checkout(dir)).toMatchObject({ project_id: stored.project_id, provisional: "shallow" });
      expect(again.db.prepare("SELECT count(*) n FROM projects").get()).toEqual({ n: 1 });
    } finally { again.close(); }
  });

  it("does not register a checkout when turning a repo on if the history walk does not finish", () => {
    const home = temp();
    const dir = temp();
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      expect(() => turnOnRepository(writer, dir, history("timeout").run)).toThrow(/didn't turn it on/u);
      expect(writer.db.prepare("SELECT id FROM projects").all()).toEqual([]);
    } finally { writer.close(); }
  });

  it("tells setup the history was not read, and turns nothing on", async () => {
    const home = temp();
    const dir = temp();
    vi.stubEnv("MEX_HOME", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const { calls, run } = history("timeout");
    const lines: string[] = [];
    const result = await runRepoStart({
      cwd: dir, home, git: run, caller: "script", install: false, env: { ...process.env, MEX_HOME: home, HOME: home, USERPROFILE: home },
      write: line => lines.push(line),
    });
    const text = lines.join("\n");
    expect(result).toMatchObject({ exitCode: 1, turnedOn: false });
    expect(text).toContain("Git didn't finish reading this repo's history, so MEX didn't turn it on. Run `mex` again.");
    expect(text).not.toContain("Git didn't answer");
    expect(text).not.toContain("isn't a git repo");
    expect(calls.some(call => call.args.startsWith("rev-list"))).toBe(true);
    expect(calls.filter(call => call.args.startsWith("rev-list")).map(call => call.timeout)).toEqual([10_000]);
    const reader = openRecordReadOnly({ home: join(home, ".mex"), isNetwork: () => false });
    try { expect(reader?.all("SELECT id FROM projects") ?? []).toEqual([]); }
    finally { reader?.close(); }
    expect(existsSync(join(dir, ".mex"))).toBe(false);
  });

  it("does not save a note under a guessed id when the history walk does not finish", () => {
    const home = temp();
    const dir = temp();
    expect(() => knowledgeProject({ projectPath: dir, home, isNetwork: () => false, git: history("timeout").run }))
      .toThrow(/Git didn't finish reading this repo's history, so MEX didn't save that note/u);
    const reader = openRecordReadOnly({ home, isNetwork: () => false });
    try { expect(reader?.all("SELECT id FROM projects") ?? []).toEqual([]); }
    finally { reader?.close(); }
  });
});

describe("project identity with real git", () => {
  it("stays the same id after another commit", () => {
    const repo = join(temp(), "repo");
    init(repo);
    commit(repo, "root");
    const first = projectIdentity(repo);
    expect(first).toEqual(projectIdentity(repo));
    const root = git(repo, "rev-list", "--max-parents=0", "HEAD").split(/\s+/u).sort()[0]!;
    expect(first).toMatchObject({ kind: "git", id: `g-${shortHash(root)}` });
    commit(repo, "second");
    expect(projectIdentity(repo).id).toBe(first.id);
  });

  it("keeps a shallow clone and an unborn branch on provisional folder ids", () => {
    const root = temp();
    const repo = join(root, "repo");
    init(repo);
    commit(repo, "root");
    const shallow = join(root, "shallow");
    execFileSync("git", ["clone", "--depth", "1", "--quiet", `file:///${repo.replaceAll("\\", "/")}`, shallow], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const shallowId = projectIdentity(shallow);
    expect(shallowId).toMatchObject({ kind: "folder", provisional: "shallow" });
    expect(shallowId.id.startsWith("f-")).toBe(true);
    expect(shallowId.id).not.toBe(projectIdentity(repo).id);

    const unborn = join(root, "unborn");
    init(unborn);
    const unbornId = projectIdentity(unborn);
    expect(unbornId).toMatchObject({ kind: "folder", provisional: "unborn" });
    expect(unbornId.id.startsWith("f-")).toBe(true);
    expect(unbornId.id).not.toBe(projectIdentity(repo).id);
  });
});
