import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, cpSync, existsSync, fstatSync, futimesSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { constants as os, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { closeHandoff, draftHandoff, handoffPath, writeHandoff } from "../handoff.js";
import { KnowledgeError } from "../contract.js";
import { absolutePath, realPath } from "../../record/project.js";

// Wrappers around the real calls. A test arms one to act at an exact step.
type Move = (from: string, to: string, real: () => void) => void;
const race = vi.hoisted(() => ({
  link: undefined as Move | undefined,
  rename: undefined as Move | undefined,
  remove: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const move = (kind: "link" | "rename", call: typeof actual.linkSync): typeof actual.linkSync => (from, to) => {
    const hook = race[kind];
    if (hook) hook(String(from), String(to), () => call(from, to));
    else call(from, to);
  };
  return {
    ...actual,
    linkSync: move("link", actual.linkSync),
    renameSync: move("rename", actual.renameSync),
    unlinkSync: ((path: Parameters<typeof actual.unlinkSync>[0]) => { race.remove?.(String(path)); actual.unlinkSync(path); }) as typeof actual.unlinkSync,
    rmSync: ((path: Parameters<typeof actual.rmSync>[0], opts?: Parameters<typeof actual.rmSync>[1]) => { race.remove?.(String(path)); actual.rmSync(path, opts); }) as typeof actual.rmSync,
  };
});

// Each handoff call starts several Git processes, which are slow on Windows.
// Tests stay short and every one gets a copy of a repository built once.

const BRANCH = "feat/billing";
const ALIAS = "feat-billing"; // another branch with the same file name
const DIR = ".mex/handoffs";
const PATH = `${DIR}/feat-billing.md`;
const OTHER = "fix/refunds";
const OTHER_PATH = `${DIR}/fix-refunds.md`;
const LOCK = ".handoff.lock";
const NOW = new Date("2026-11-15T12:00:00Z");

let template: string, head: string;
let root: string, repo: string, home: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
const options = (projectPath = repo) => ({ projectPath, home, isNetwork: () => false });
const at = (path = PATH) => join(repo, path);
const lock = () => at(`${DIR}/${LOCK}`);
const draft = (line = "check the tax rounding", projectPath = repo) => draftHandoff({ line, now: NOW }, options(projectPath));

beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "mex-handoff-template-"));
  git(template, "init", "-b", "main");
  appendFileSync(join(template, ".git", "config"), "[user]\n\tname = Alex\n\temail = alex@example.test\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n\tlogallrefupdates = true\n\tlongpaths = true\n");
  writeFileSync(join(template, "README.md"), "# Billing\n"); git(template, "add", "README.md"); git(template, "commit", "-m", "init");
  git(template, "branch", OTHER);
  git(template, "checkout", "-b", BRANCH);
  head = git(template, "rev-parse", "--short", "HEAD").trim();
});
afterAll(() => rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  // Resolve the fixture root so the paths MEX uses compare equal on Windows and macOS.
  root = realPath(mkdtempSync(join(tmpdir(), "mex-handoff-"))); repo = join(root, "repo"); home = join(root, "user", ".mex");
  cpSync(template, repo, { recursive: true }); mkdirSync(home, { recursive: true });
});
afterEach(() => { disarm(); rmSync(root, { recursive: true, force: true }); });

function disarm(): void { race.link = race.rename = race.remove = undefined; }

/** A handoff in the v1 shape `mex handoff` has always written. */
function v1(branch = BRANCH, note = "start with the tax rounding"): string {
  return [
    "---", "mex: handoff", "version: 1", `branch: ${JSON.stringify(branch)}`, 'from: "Alex"', "created: 2026-11-15", "---",
    `Alex handed off ${branch}:`,
    `- Branch: ${branch} (at ${head})`,
    `- From Alex: ${note}`, "",
  ].join("\n");
}
function put(content: string | Buffer, path = PATH, checkout = repo): Buffer {
  mkdirSync(join(checkout, DIR), { recursive: true });
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  writeFileSync(join(checkout, path), bytes);
  return bytes;
}
function track(path = PATH): void { git(repo, "add", path); git(repo, "commit", "-m", "Hand off"); }
function expectBytes(bytes: Buffer, file = at()): void {
  expect(existsSync(file)).toBe(true);
  expect(readFileSync(file).equals(bytes)).toBe(true);
}

function files(dir: string, prefix = "", found: Record<string, string> = {}): Record<string, string> {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (dir === repo && entry.name === ".git") continue;
    const name = prefix + entry.name, full = join(dir, entry.name);
    if (entry.isDirectory()) { found[`${name}/`] = ""; files(full, `${name}/`, found); }
    else found[name] = readFileSync(full).toString("base64");
  }
  return found;
}
/** Everything a refused handoff command must leave alone. */
const state = () => ({ tree: files(repo), home: files(home), index: git(repo, "ls-files", "--stage"), head: readFileSync(at(".git/HEAD"), "utf8") });
/** Files inside the lock folder that hold exactly these bytes. */
const held = (bytes: Buffer) => Object.entries(files(lock())).filter(([name, body]) => !name.endsWith("/") && body === bytes.toString("base64")).map(([name]) => join(lock(), name));

/** Runs `action` and disarms every wrapper, whatever happened. */
function caught(action: () => unknown): unknown {
  try { action(); } catch (error) { return error; } finally { disarm(); }
  return undefined;
}
/** The refusal MEX gave. A Git or record failure is not one. */
function refused(error: unknown): KnowledgeError {
  expect(error).toBeInstanceOf(KnowledgeError);
  const known = error as KnowledgeError;
  expect(["GIT_SLOW", "GIT_FAILED", "RECORD_UNAVAILABLE"]).not.toContain(known.code);
  return known;
}
const refusal = (action: () => unknown) => refused(caught(action));
/** The message names the kept lock and says what to do about it. */
function expectLockAdvice(error: KnowledgeError): void {
  expect(error.message).toContain(LOCK);
  expect(error.message.replaceAll(root, "")).toMatch(/inspect|recover|restore|remove|move|delete|clean|clear|review|resolve|check|look|save|preserve|copy|retry|again/iu);
}

const same = (a: string, b: string) => absolutePath(a) === absolutePath(b);
const inside = (path: string, dir: string) => absolutePath(path).startsWith(absolutePath(dir) + sep);
const isClaim = (from: string) => same(from, at());
const isPublish = (content: string) => (from: string, to: string) => same(to, at()) && existsSync(from) && readFileSync(from, "utf8") === content;

/** Act once, just before or just after the first matching call. Returns a check that it happened. */
function once(kind: "link" | "rename", when: "before" | "after", match: (from: string, to: string) => boolean, act: () => void): () => void {
  let fired = false, broken: unknown;
  // A failure here is reported afterwards, so MEX cannot swallow it.
  const run = () => { fired = true; try { act(); } catch (error) { broken = error; } };
  race[kind] = (from, to, real) => {
    if (fired || !match(from, to)) return real();
    if (when === "before") run();
    real();
    if (when === "after") run();
  };
  return () => { expect(broken).toBeUndefined(); expect(fired).toBe(true); };
}

describe("races while a handoff is written", () => {
  it("keeps an edit made through an open descriptor right after publication", () => {
    put(v1());
    utimesSync(at(), NOW, NOW);
    const made = draft();
    // Same length as the original, with a later time.
    const edited = Buffer.from(v1(BRANCH, "begin with the tax rounding"));
    const fd = openSync(at(), "r+");
    try {
      const old = fstatSync(fd, { bigint: true });
      const isOld = (path: string) => {
        const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        return !!stat && stat.dev === old.dev && stat.ino === old.ino;
      };
      const removed: string[] = [];
      race.remove = path => { if (isOld(path) || same(path, lock())) removed.push(path); };
      const done = once("link", "after", isPublish(made.content), () => {
        writeSync(fd, edited, 0, edited.length, 0);
        const later = new Date(NOW.getTime() + 60_000);
        futimesSync(fd, later, later);
      });
      const error = caught(() => writeHandoff(made));
      done();
      expect(removed).toEqual([]);
      expect(held(edited).filter(isOld)).toHaveLength(1);
      expect(refused(error).message).toContain(LOCK);
    } finally { closeSync(fd); }
  });

  it.each(["ENOTSUP", "EPERM"] as const)("leaves the original in place when hard links fail with %s", code => {
    const bytes = put(v1());
    const made = draft();
    let attempts = 0;
    race.link = (from, to, real) => {
      if (!inside(from, repo) && !inside(to, repo)) return real();
      attempts++;
      throw Object.assign(new Error(`${code}: hard links are not supported, link '${from}' -> '${to}'`),
        { code, errno: -os.errno[code], syscall: "link", path: from, dest: to });
    };
    const error = caught(() => writeHandoff(made));
    expect(attempts).toBeGreaterThan(0);
    expect(error).toBeInstanceOf(Error);
    expectBytes(bytes);
  });

  it("keeps both files and an actionable lock when a competitor creates the target after the claim", () => {
    const bytes = put(v1());
    const made = draft();
    // A valid handoff of the same owner, so only the kept lock stops a retry.
    const rival = Buffer.from(v1(BRANCH, "a competitor wrote this meanwhile"));
    const done = once("link", "before", isPublish(made.content), () => {
      if (!held(bytes).length) throw new Error("the original was not claimed before publication");
      writeFileSync(at(), rival, { flag: "wx" });
    });
    const error = caught(() => writeHandoff(made));
    done();
    refused(error);
    expectBytes(rival);
    expect(held(bytes)).not.toHaveLength(0);

    const before = files(repo);
    expectLockAdvice(refusal(() => writeHandoff(made)));
    expectLockAdvice(refusal(() => draft()));
    expect(files(repo)).toEqual(before);
  });

  it.each<[label: string, prepare: () => () => unknown, foreign: () => Buffer]>([
    ["replacing", () => { const made = draft(); return () => writeHandoff(made); }, () => Buffer.from(v1(ALIAS))],
    ["closing", () => () => closeHandoff(options()), () => Buffer.from("Someone else's notes about billing.\r\n")],
  ])("recovers foreign bytes written just before the claim when %s", (_label, prepare, foreign) => {
    put(v1());
    utimesSync(at(), NOW, NOW);
    const action = prepare();
    const bytes = foreign();
    // In place and with the old time, so the file keeps its identity.
    const done = once("rename", "before", isClaim, () => { writeFileSync(at(), bytes); utimesSync(at(), NOW, NOW); });
    const error = caught(action);
    done();
    const known = refused(error);
    if (existsSync(at())) expectBytes(bytes);
    else {
      expect(held(bytes)).not.toHaveLength(0);
      expect(known.message).toContain(LOCK);
    }
  });
});

describe("a handoff in the Git index", () => {
  it("is neither replaced nor closed when the staged version has another owner", () => {
    put(v1(ALIAS));
    git(repo, "add", PATH);
    put(v1(BRANCH));
    const before = state();
    refusal(() => draft());
    refusal(() => closeHandoff(options()));
    expect(state()).toEqual(before);
  });

  it("is judged by its own staged blob when a Git replace ref hides another owner", () => {
    put(v1(ALIAS));
    git(repo, "add", PATH);
    const foreign = git(repo, "rev-parse", `:${PATH}`).trim();
    const bytes = put(v1(BRANCH));
    const correct = git(repo, "hash-object", "-w", "--", PATH).trim();
    git(repo, "replace", foreign, correct);
    const before = state();
    expect(refusal(() => writeHandoff(draft())).code).toBe("HANDOFF_COLLISION");
    expectBytes(bytes);
    expect(state()).toEqual(before);
  });

  it("is not recreated after a manual deletion, and closing it does nothing", () => {
    put(v1()); track();
    unlinkSync(at());
    const before = state();
    refusal(() => writeHandoff(draft()));
    expect(state()).toEqual(before);
    expect(closeHandoff(options())).toEqual({ branch: BRANCH, path: PATH, removed: false, tracked: true });
    expect(state()).toEqual(before);
  });
});

describe("a linked worktree", () => {
  function worktree(branch = ALIAS): string {
    const linked = join(root, "linked");
    // Start from main so the new checkout inherits no handoff.
    git(repo, "worktree", "add", "-q", "-b", branch, linked, "main");
    return linked;
  }

  it("keeps its own handoff when its branch shares a file name with the main checkout's", () => {
    expect(handoffPath(ALIAS)).toBe(PATH);
    const mine = put(v1()); track();
    const linked = worktree();
    const made = draft("look at the refund total", linked);
    expect(made).toMatchObject({ branch: ALIAS, path: PATH, root: realPath(linked), replaces: false });
    expect(writeHandoff(made)).toBe(join(made.root, PATH));
    expectBytes(Buffer.from(made.content), join(linked, PATH));
    expectBytes(mine);
    expect(closeHandoff(options(linked))).toEqual({ branch: ALIAS, path: PATH, removed: true, tracked: false });
    expect(existsSync(join(linked, PATH))).toBe(false);
    expectBytes(mine);
  });

  it("applies a named branch only inside the checkout it is run from", () => {
    const linked = worktree();
    const mine = put(v1()), other = put(v1(OTHER), OTHER_PATH);
    put(v1(OTHER, "only in the linked checkout"), OTHER_PATH, linked);

    expect(closeHandoff(options(linked), OTHER)).toEqual({ branch: OTHER, path: OTHER_PATH, removed: true, tracked: false });
    expect(existsSync(join(linked, OTHER_PATH))).toBe(false);
    expectBytes(other, at(OTHER_PATH));

    expect(closeHandoff(options(linked), BRANCH)).toEqual({ branch: BRANCH, path: PATH, removed: false, tracked: false });
    expectBytes(mine);

    const theirs = put(v1(ALIAS), PATH, linked);
    expect(refusal(() => closeHandoff(options(), ALIAS)).code).toBe("HANDOFF_COLLISION");
    expectBytes(mine);
    expectBytes(theirs, join(linked, PATH));
  });
});
