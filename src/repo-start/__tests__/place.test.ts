import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitMissSentence } from "../../git-run.js";
import { longPathLimitSentence } from "../../record/git-checkout.js";
import { absolutePath, realPath } from "../../record/project.js";
import { runRepoStart } from "../command.js";
import { drawEarlyHeader } from "../early-header.js";
import { classifyPlace, displayPath, type PlaceGit } from "../place.js";

const temps: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

function scratch(): { cwd: string; home: string } {
  const base = realPath(mkdtempSync(join(tmpdir(), "mex-place-")));
  temps.push(base);
  const cwd = join(base, "cwd");
  const home = join(base, "home");
  mkdirSync(cwd);
  mkdirSync(home);
  return { cwd, home };
}

function gitFail(fields: { code?: string; status?: number | null; signal?: NodeJS.Signals | null; stderr?: string; stdout?: string }): Error {
  return Object.assign(new Error(fields.stderr ?? fields.code ?? "git failed"), fields);
}
const timeout = () => gitFail({ code: "ETIMEDOUT", status: null, signal: "SIGTERM" });
const spawned = () => gitFail({ code: "EPERM", status: null, signal: null });
const missing = () => gitFail({ code: "ENOENT", status: null, signal: null });
const stopped = () => gitFail({ status: null, signal: "SIGKILL" });
const notRepo = () => gitFail({ status: 128, signal: null, stderr: "fatal: not a git repository (or any of the parent directories): .git\n" });
const notWorkTree = () => gitFail({ status: 128, signal: null, stdout: "false\n", stderr: "fatal: this operation must be run in a work tree\n" });
const OWNERSHIP_LINE = "fatal: detected dubious ownership in repository at 'C:/Keep/This Path'";
const ownership = () => gitFail({
  status: 128, signal: null,
  stderr: `warning: extra\n${OWNERSHIP_LINE}\nTo add an exception for this directory, call:\n\tgit config --global --add safe.directory C:/Keep/This Path\nfatal: second\n`,
});

function recorded(body: (call: number) => string): { git: PlaceGit; calls: number[] } {
  const calls: number[] = [];
  const git: PlaceGit = (_directory, _args, timeoutMs) => {
    calls.push(timeoutMs ?? 0);
    return body(calls.length);
  };
  return { git, calls };
}

function tree(dir: string): string {
  return ["true", dir, ".git/info/exclude", "false", ".git"].join("\n");
}

describe("classifyPlace", () => {
  it("reads a work tree from one git answer", () => {
    const { cwd, home } = scratch();
    const { git, calls } = recorded(() => tree(cwd));
    const root = realPath(cwd);
    expect(classifyPlace(cwd, { home, git })).toEqual({
      kind: "git", root, shallow: false,
      excludeFile: absolutePath(resolve(root, ".git/info/exclude")),
      commonDir: absolutePath(resolve(root, ".git")),
    });
    expect(calls).toEqual([1500]);
  });

  it("keeps a folder when git says this is not a work tree, and does not ask again", () => {
    const { cwd, home } = scratch();
    for (const fail of [notRepo, notWorkTree]) {
      const { git, calls } = recorded(() => { throw fail(); });
      expect(classifyPlace(cwd, { home, git })).toEqual({ kind: "folder", root: realPath(cwd) });
      expect(calls).toEqual([1500]);
    }
    const outside = () => "false\n\n\n\n";
    const { git, calls } = recorded(outside);
    expect(classifyPlace(cwd, { home, git })).toEqual({ kind: "folder", root: realPath(cwd) });
    expect(calls).toEqual([1500]);
  });

  it("treats a missing git program as a folder, so mex --folder can still turn it on", () => {
    const { cwd, home } = scratch();
    const { git, calls } = recorded(() => { throw missing(); });
    expect(classifyPlace(cwd, { home, git })).toEqual({ kind: "folder", root: realPath(cwd) });
    expect(calls).toEqual([1500]);
  });

  it("retries once when git does not answer, then uses the work tree", () => {
    const { cwd, home } = scratch();
    for (const fail of [timeout, spawned, stopped]) {
      const { git, calls } = recorded(call => { if (call === 1) throw fail(); return tree(cwd); });
      expect(classifyPlace(cwd, { home, git }).kind).toBe("git");
      expect(calls).toEqual([1500, 10_000]);
    }
  });

  it("stays unanswered when git times out, fails to start, or is stopped", () => {
    const { cwd, home } = scratch();
    for (const fail of [timeout, spawned, stopped]) {
      const { git, calls } = recorded(() => { throw fail(); });
      expect(classifyPlace(cwd, { home, git })).toEqual({ kind: "unanswered", root: realPath(cwd) });
      expect(calls).toEqual([1500, 10_000]);
    }
  });

  it("quotes git's first fatal line and does not look again", () => {
    const { cwd, home } = scratch();
    const { git, calls } = recorded(() => { throw ownership(); });
    const place = classifyPlace(cwd, { home, git });
    expect(place).toEqual({ kind: "git-error", root: realPath(cwd), detail: OWNERSHIP_LINE });
    expect(calls).toEqual([1500]);
    if (place.kind === "git-error") {
      expect(place.detail).not.toContain("To add an exception");
      expect(place.detail).not.toContain("fatal: second");
      expect(place.detail).not.toContain("c:/keep/this path");
    }
    const quiet = recorded(() => { throw gitFail({ status: 1, signal: null, stderr: "" }); });
    expect(classifyPlace(cwd, { home, git: quiet.git })).toEqual({
      kind: "git-error", root: realPath(cwd), detail: "Git exited with an error.",
    });
    expect(quiet.calls).toEqual([1500]);
  });

  it("refuses the home folder without asking git", () => {
    const { cwd } = scratch();
    const { git, calls } = recorded(() => { throw timeout(); });
    expect(classifyPlace(cwd, { home: cwd, git })).toMatchObject({ kind: "refused", reason: "home" });
    expect(calls).toEqual([]);
  });

  it("says a real folder is not a repo", () => {
    const { cwd, home } = scratch();
    expect(classifyPlace(cwd, { home })).toEqual({ kind: "folder", root: realPath(cwd) });
  });
});

describe("setup when git does not answer", () => {
  function isolate(home: string): NodeJS.ProcessEnv {
    vi.stubEnv("MEX_HOME", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("MEX_INSTALL_AUTO", "0");
    return { ...process.env, MEX_HOME: home, HOME: home, USERPROFILE: home, MEX_INSTALL_AUTO: "0" };
  }

  it("tells you git did not answer, and does not turn anything on", async () => {
    const { cwd, home } = scratch();
    const env = isolate(home);
    const lines: string[] = [];
    const { git } = recorded(() => { throw timeout(); });
    const result = await runRepoStart({
      cwd, home, git, folder: true, caller: "script", install: false, env, write: line => lines.push(line),
    });
    const text = lines.join("\n");
    expect(result).toMatchObject({ exitCode: 1, turnedOn: false, place: "unanswered" });
    expect(text).toContain(`Git didn't answer for ${displayPath(realPath(cwd))}, so MEX didn't change anything here. Run \`mex\` again.`);
    expect(text).not.toContain("isn't a git repo");
    expect(existsSync(join(home, ".mex"))).toBe(false);
    expect(existsSync(join(cwd, ".mex"))).toBe(false);
  });

  it("still tells you how to turn a real non-repo folder on", async () => {
    const { cwd, home } = scratch();
    const env = isolate(home);
    const lines: string[] = [];
    const result = await runRepoStart({ cwd, home, caller: "script", install: false, env, write: line => lines.push(line) });
    const text = lines.join("\n");
    expect(result).toMatchObject({ exitCode: 0, turnedOn: false, place: "folder", folderQuestion: true });
    expect(text).toContain(`${displayPath(realPath(cwd))} isn't a git repo, so MEX didn't turn it on. To turn it on for this folder, run: mex --folder`);
    expect(text).not.toContain("Git didn't answer");
    expect(existsSync(join(cwd, ".mex"))).toBe(false);
  });

  it("keeps the folder message when git is not installed", async () => {
    const { cwd, home } = scratch();
    const env = isolate(home);
    const lines: string[] = [];
    const { git, calls } = recorded(() => { throw missing(); });
    const result = await runRepoStart({ cwd, home, git, caller: "script", install: false, env, write: line => lines.push(line) });
    expect(result).toMatchObject({ exitCode: 0, turnedOn: false, place: "folder" });
    expect(lines.join("\n")).toContain("isn't a git repo");
    expect(lines.join("\n")).not.toContain("Git didn't answer");
    expect(calls).toEqual([1500]);
  });

  it("tells you what git said, and does not turn anything on", async () => {
    const { cwd, home } = scratch();
    const env = isolate(home);
    const lines: string[] = [];
    const { git, calls } = recorded(() => { throw ownership(); });
    const result = await runRepoStart({
      cwd, home, git, folder: true, caller: "script", install: false, env, write: line => lines.push(line),
    });
    const text = lines.join("\n");
    expect(result).toMatchObject({ exitCode: 1, turnedOn: false, place: "git-error" });
    expect(text).toBe(`Git said "${OWNERSHIP_LINE}". MEX didn't change anything here. Fix that, then run \`mex\` again.`);
    expect(text).not.toContain("Git didn't answer");
    expect(text).not.toContain("isn't a git repo");
    expect(text).not.toContain("To add an exception");
    expect(text).not.toContain("c:/keep/this path");
    expect(calls).toEqual([1500]);
    expect(existsSync(join(home, ".mex"))).toBe(false);
    expect(existsSync(join(cwd, ".mex"))).toBe(false);
  });

  it("does not draw the header when git refuses, even with --folder", () => {
    const { cwd, home } = scratch();
    const seen: number[] = [];
    const git: PlaceGit = (_directory, _args, timeoutMs) => { seen.push(timeoutMs ?? 0); throw ownership(); };
    expect(drawEarlyHeader({ argv: ["--folder"], cwd, env: { HOME: home }, git, write: () => { throw new Error("wrote"); } })).toBe(false);
    expect(seen).toEqual([1500]);
  });

  it("does not draw the header when git does not answer, even with --folder", () => {
    const { cwd, home } = scratch();
    const seen: number[] = [];
    const git: PlaceGit = (_directory, _args, timeoutMs) => { seen.push(timeoutMs ?? 0); throw timeout(); };
    expect(drawEarlyHeader({ argv: ["--folder"], cwd, env: { HOME: home }, git, write: () => { throw new Error("wrote"); } })).toBe(false);
    expect(seen).toEqual([1500]);
  });
});

const PATH_LIMIT = [
  "fatal: Filename too long\n",
  "fatal: Invalid path 'C:/src/checkout': Filename too long\n",
  "fatal: cannot change to 'C:/src/checkout': Filename too long\n",
];

describe("setup when git cannot use the path", () => {
  function isolate(home: string): NodeJS.ProcessEnv {
    vi.stubEnv("MEX_HOME", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("MEX_INSTALL_AUTO", "0");
    return { ...process.env, MEX_HOME: home, HOME: home, USERPROFILE: home, MEX_INSTALL_AUTO: "0" };
  }

  it("names the limit when the folder itself is past 260 characters", () => {
    expect(longPathLimitSentence(312)).toBe("Git can't work in this folder: its path is 312 characters, past the Windows limit of 260. Move the checkout to a shorter path, such as C:\\src\\<name>, and run `mex` again.");
    expect(longPathLimitSentence(260)).toContain("its path is 260 characters, past the Windows limit of 260");
    expect(longPathLimitSentence(259)).toBe("Git can't work in this folder: a path is past the Windows limit of 260 characters. Move the checkout to a shorter path, such as C:\\src\\<name>, and run `mex` again.");
    expect(gitMissSentence({ kind: "exit", status: 128, stdout: "", stderr: "fatal: Filename too long\n" }, "list the files")).toBe(longPathLimitSentence(0));
    expect(gitMissSentence({ kind: "exit", status: 128, stdout: "", stderr: "fatal: not a git repository\n" }, "list the files")).toMatch(/Git said "fatal: not a git repository"/);
  });

  it("says the path is too long, changes nothing, and does not call it a folder", async () => {
    for (const stderr of PATH_LIMIT) {
      const { cwd, home } = scratch();
      const env = isolate(home);
      const lines: string[] = [];
      const { git, calls } = recorded(() => { throw gitFail({ status: 128, signal: null, stderr }); });
      const result = await runRepoStart({
        cwd, home, git, folder: true, caller: "script", install: false, env, write: line => lines.push(line),
      });
      const text = lines.join("\n");
      const root = realPath(cwd);
      expect(result).toMatchObject({ exitCode: 1, turnedOn: false, place: "path-too-long" });
      expect(text).toBe(longPathLimitSentence(root.length));
      expect(text).not.toContain("isn't a git repo");
      expect(text).not.toContain("Git said");
      expect(text).not.toContain("Git didn't answer");
      expect(text).not.toContain("not tracked");
      expect(text).not.toContain("folder without Git");
      expect(calls).toEqual([1500]);
      expect(existsSync(join(home, ".mex"))).toBe(false);
      expect(existsSync(join(cwd, ".mex"))).toBe(false);
      expect(drawEarlyHeader({
        argv: ["--folder"], cwd, env: { HOME: home }, git, write: () => { throw new Error("wrote"); },
      })).toBe(false);
    }
  });

  it("still treats a folder that is not a repository as a folder", async () => {
    const { cwd, home } = scratch();
    const env = isolate(home);
    const lines: string[] = [];
    const { git } = recorded(() => { throw notRepo(); });
    const result = await runRepoStart({ cwd, home, git, caller: "script", install: false, env, write: line => lines.push(line) });
    expect(result).toMatchObject({ exitCode: 0, turnedOn: false, place: "folder" });
    expect(lines.join("\n")).toContain("isn't a git repo");
    expect(lines.join("\n")).not.toContain("Windows limit");
  });
});

describe("git's own refusal in a real repository", () => {
  function isolate(home: string): NodeJS.ProcessEnv {
    vi.stubEnv("MEX_HOME", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("MEX_INSTALL_AUTO", "0");
    return { ...process.env, MEX_HOME: home, HOME: home, USERPROFILE: home, MEX_INSTALL_AUTO: "0" };
  }

  it("quotes the fatal line git printed and does not turn the repo on", async () => {
    const { cwd, home } = scratch();
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd, windowsHide: true });
    execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "root"], { windowsHide: true });
    writeFileSync(join(home, "gitconfig"), "");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, "gitconfig"));
    vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
    const env = isolate(home);
    let stderr = "";
    try {
      execFileSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-path", "info/exclude", "--is-shallow-repository", "--git-common-dir"], {
        encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 1500,
      });
    } catch (error) {
      stderr = String((error as { stderr?: unknown }).stderr ?? "");
    }
    const fatal = stderr.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith("fatal:"));
    expect(fatal).toMatch(/^fatal: detected dubious ownership in repository at '/);
    expect(classifyPlace(cwd, { home })).toMatchObject({ kind: "git-error", detail: fatal });
    const lines: string[] = [];
    const result = await runRepoStart({
      cwd, home, folder: true, caller: "script", install: false, env, write: line => lines.push(line),
    });
    const text = lines.join("\n");
    expect(result).toMatchObject({ exitCode: 1, turnedOn: false, place: "git-error" });
    expect(text).toContain(`Git said "${fatal}".`);
    expect(text).toContain("Fix that, then run `mex` again.");
    expect(text).not.toMatch(/again\.\./u);
    expect(text).not.toContain("Git didn't answer");
    expect(text).not.toContain("isn't a git repo");
    expect(existsSync(join(cwd, ".mex"))).toBe(false);
    expect(existsSync(join(home, ".mex"))).toBe(false);
  });
});
