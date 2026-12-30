import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeHandoff, draftHandoff, handoffPath, handoffSlug, writeHandoff } from "../handoff.js";
import { runHandoff, type HandoffOptions } from "../handoff-cli.js";
import { realPath } from "../../record/project.js";

// Each handoff call starts several Git processes, which are slow on Windows.
// Tests stay short and every one gets a copy of a repository built once.

const BRANCH = "feat/billing";
const PATH = ".mex/handoffs/feat-billing.md";
const OTHER = "fix/refunds";
const OTHER_PATH = ".mex/handoffs/fix-refunds.md";
const NOW = new Date("2026-11-15T12:00:00Z");

let template: string, head: string;
let root: string, repo: string, home: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
const options = () => ({ projectPath: repo, home, isNetwork: () => false });
const at = (path = PATH) => join(repo, path);
const draft = (line = "check the tax rounding") => draftHandoff({ line, now: NOW }, options());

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
  root = mkdtempSync(join(tmpdir(), "mex-handoff-")); repo = join(root, "Repo"); home = join(root, "user", ".mex");
  cpSync(template, repo, { recursive: true }); mkdirSync(home, { recursive: true });
  // runHandoff takes no home; MEX_HOME is the base above .mex, so this resolves to `home`.
  vi.stubEnv("MEX_HOME", join(root, "user"));
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

/** A handoff in the v1 shape `mex handoff` has always written. */
function v1(branch = BRANCH, note = "start with the tax rounding"): string {
  return [
    "---", "mex: handoff", "version: 1", `branch: ${JSON.stringify(branch)}`, 'from: "Alex"', "created: 2026-11-15", "---",
    `Alex handed off ${branch}:`,
    `- Branch: ${branch} (at ${head})`,
    `- From Alex: ${note}`, "",
  ].join("\n");
}
const crlf = (text: string) => text.replace(/\n/gu, "\r\n");
const folder = () => mkdirSync(at(".mex/handoffs"), { recursive: true });
function put(content: string | Buffer, path = PATH): Buffer {
  folder();
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  writeFileSync(at(path), bytes);
  return bytes;
}
function track(path = PATH): void { git(repo, "add", path); git(repo, "commit", "-m", "Hand off"); }
function expectBytes(bytes: Buffer, file = at()): void {
  expect(existsSync(file)).toBe(true);
  expect(readFileSync(file).equals(bytes)).toBe(true);
}
const refused = (code: string | RegExp) => expect.objectContaining({ code: typeof code === "string" ? code : expect.stringMatching(code) });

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
/** Everything a handoff command could write: the working tree, Git state and the record home. */
const state = () => ({ tree: files(repo), home: files(home), refs: files(at(".git/refs")), head: readFileSync(at(".git/HEAD"), "utf8") });

async function cli(words: string[], opts: HandoffOptions = {}): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
  try {
    const code = await runHandoff(words, { projectPath: repo, ...opts });
    return { code, out: lines.join("\n") };
  } finally { log.mockRestore(); }
}
async function preview(opts: HandoffOptions = {}): Promise<unknown> {
  const { code, out } = await cli(["done"], { ...opts, dryRun: true, json: true });
  expect(code).toBe(0);
  return JSON.parse(out);
}
const planned = (wouldRemove: boolean, tracked: boolean, branch = BRANCH, path = PATH) => ({ dryRun: true, removed: false, wouldRemove, tracked, path, branch });

describe("handoff success paths", () => {
  it("keeps the legacy file names", () => {
    expect(handoffSlug("feat/billing")).toBe("feat-billing");
    expect(handoffSlug("feat-billing")).toBe("feat-billing");
    expect(handoffSlug("user/ünï code//x")).toBe("user-n-code-x");
    expect(handoffSlug("..hidden.")).toBe("hidden");
    expect(handoffSlug("///")).toBe("branch");
    expect(handoffSlug("a".repeat(120))).toBe("a".repeat(100));
    expect(handoffPath(BRANCH)).toBe(PATH);
  });

  it("drafts and writes with the same results as before", () => {
    const made = draftHandoff({ line: "check the tax rounding", to: "Sam", now: NOW }, options());
    const content = [
      "---", "mex: handoff", "version: 1", 'branch: "feat/billing"', 'from: "Alex"', 'to: "Sam"', "created: 2026-11-15", "---",
      "Alex handed off feat/billing to Sam:",
      `- Branch: feat/billing (at ${head})`,
      "- From Alex: check the tax rounding", "",
    ].join("\n");
    expect(made).toEqual({ branch: BRANCH, path: PATH, root: realPath(repo), content, replaces: false, held: [], uncommitted: [] });
    expect(writeHandoff(made)).toBe(join(made.root, PATH));
    expect(readFileSync(at(), "utf8")).toBe(content);
  });

  it("closes with the same results as before", () => {
    put(v1());
    expect(closeHandoff(options())).toEqual({ branch: BRANCH, path: PATH, removed: true, tracked: false });
    expect(existsSync(at())).toBe(false);
    expect(closeHandoff(options())).toEqual({ branch: BRANCH, path: PATH, removed: false, tracked: false });
  });

  it("still closes for real from the command line, as JSON", async () => {
    put(v1());
    const closed = await cli(["done"], { json: true });
    expect(closed.code).toBe(0);
    expect(JSON.parse(closed.out)).toEqual({ ok: true, branch: BRANCH, path: PATH, removed: true, tracked: false });
    expect(existsSync(at())).toBe(false);
  });

  it("still closes for real from the command line, in words", async () => {
    put(v1()); track();
    expect(await cli(["done"])).toEqual({ code: 0, out: `Closed the handoff for ${BRANCH}: removed ${PATH}. Commit the deletion with your next commit.` });
    expect(existsSync(at())).toBe(false);
    expect(await cli(["done"])).toEqual({ code: 0, out: `No handoff for ${BRANCH} here.` });
  });
});

describe("mex handoff done --dry-run", () => {
  it("reports an untracked handoff and leaves it", async () => {
    put(v1());
    const before = state();
    expect(await preview()).toMatchObject(planned(true, false));
    expect(state()).toEqual(before);
  });

  it("reports a tracked handoff and leaves it", async () => {
    put(v1()); track();
    const before = state();
    expect(await preview()).toMatchObject(planned(true, true));
    expect(state()).toEqual(before);
  });

  it("reports an absent handoff and creates nothing", async () => {
    const before = state();
    expect(await preview()).toMatchObject(planned(false, false));
    expect(state()).toEqual(before);
    expect(existsSync(at(".mex"))).toBe(false);
  });

  it("stays a preview when --yes is given too", async () => {
    put(v1());
    const before = state();
    expect(await preview({ yes: true })).toMatchObject(planned(true, false));
    expect(state()).toEqual(before);
  });

  it("says what it would remove in plain words", async () => {
    put(v1());
    const before = state();
    const { code, out } = await cli(["done"], { dryRun: true });
    expect(code).toBe(0);
    expect(out).toContain("Would remove");
    expect(out).toContain(PATH);
    expect(state()).toEqual(before);
  });

  it("previews the branch named with --branch", async () => {
    put(v1()); put(v1(OTHER), OTHER_PATH); track(OTHER_PATH);
    const before = state();
    expect(await preview({ branch: OTHER })).toMatchObject(planned(true, true, OTHER, OTHER_PATH));
    expect(state()).toEqual(before);
  });

  it("writes nothing when a new handoff is only drafted", async () => {
    const before = state();
    draft();
    expect((await cli(["check", "rounding"], { dryRun: true, yes: true, json: true })).code).toBe(0);
    expect(state()).toEqual(before);
  });
});

describe("--branch", () => {
  it("closes only the named branch's handoff", () => {
    const mine = put(v1()); put(v1(OTHER), OTHER_PATH);
    expect(closeHandoff(options(), OTHER)).toEqual({ branch: OTHER, path: OTHER_PATH, removed: true, tracked: false });
    expect(existsSync(at(OTHER_PATH))).toBe(false);
    expectBytes(mine);
  });

  // The repository moved from main to feat/billing, so Git would expand @{-1} to main.
  it.each([
    ["an empty name", ""],
    ["the previous checkout @{-1}", "@{-1}"],
    ["two dots", "feat..billing"],
    ["a space", "feat billing"],
    ["a leading dash", "-billing"],
  ])("refuses %s", async (_label, branch) => {
    put(v1()); put(v1("main"), handoffPath("main"));
    // A file claiming the invalid name, so only a check of the name itself refuses it.
    put(v1(branch || "branch"), handoffPath(branch));
    const before = state();
    expect(() => closeHandoff(options(), branch)).toThrow(refused("INVALID_INPUT"));
    await expect(cli(["done"], { branch, dryRun: true, json: true })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(state()).toEqual(before);
  });

  it("is refused when creating a handoff", async () => {
    const before = state();
    await expect(cli(["check", "rounding"], { branch: OTHER, yes: true, json: true })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(cli(["check", "rounding"], { branch: OTHER, dryRun: true, json: true })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(state()).toEqual(before);
  });
});

const TRUNK = "release-billing-".repeat(6) + "next"; // 100 characters
const ALIASES: Array<[label: string, current: string, owner: string, slug: string]> = [
  ["a slash and a dash", BRANCH, "feat-billing", "feat-billing"],
  ["a shared long trunk", `${TRUNK}-one`, `${TRUNK}-two`, TRUNK],
  ["different Unicode letters", "feat/über-tax", "feat/äber-tax", "feat-ber-tax"],
];

describe("a handoff owned by another branch", () => {
  const enter = (current: string) => { if (current !== BRANCH) git(repo, "checkout", "-b", current); };

  it.each(ALIASES)("refuses creation over %s", (_label, current, owner, slug) => {
    expect(handoffSlug(current)).toBe(slug);
    expect(handoffSlug(owner)).toBe(slug);
    enter(current);
    const path = `.mex/handoffs/${slug}.md`;
    const bytes = put(v1(owner), path);
    expect(() => draft()).toThrow(refused("HANDOFF_COLLISION"));
    expectBytes(bytes, at(path));
  });

  it("refuses to write a draft made before the other handoff appeared", () => {
    folder();
    const early = draft();
    const bytes = put(v1("feat-billing"));
    expect(() => writeHandoff(early)).toThrow(refused("HANDOFF_COLLISION"));
    expectBytes(bytes);
  });

  it.each(ALIASES)("refuses completion over %s", (_label, current, owner, slug) => {
    enter(current);
    const path = `.mex/handoffs/${slug}.md`;
    const bytes = put(v1(owner), path);
    expect(() => closeHandoff(options())).toThrow(refused("HANDOFF_COLLISION"));
    expectBytes(bytes, at(path));
  });

  it.each(ALIASES.slice(1))("still drafts for the owner of %s", (_label, current, _owner, slug) => {
    enter(current);
    const path = `.mex/handoffs/${slug}.md`;
    put(v1(current), path);
    expect(draft()).toMatchObject({ branch: current, path, replaces: true });
  });

  it("refuses a collision in previews too", async () => {
    const bytes = put(v1("feat-billing"));
    await expect(cli(["done"], { dryRun: true, json: true })).rejects.toMatchObject({ code: "HANDOFF_COLLISION" });
    await expect(cli(["check", "rounding"], { dryRun: true, json: true })).rejects.toMatchObject({ code: "HANDOFF_COLLISION" });
    expectBytes(bytes);
  });

  it("refuses a collision when the branch is named", () => {
    const bytes = put(v1());
    expect(() => closeHandoff(options(), "feat-billing")).toThrow(refused("HANDOFF_COLLISION"));
    expectBytes(bytes);
  });
});

const OWNER_LINE = `branch: ${JSON.stringify(BRANCH)}`;
const INVALID: Array<[label: string, code: string | RegExp, make: () => Buffer]> = [
  ["no front matter", "INVALID_HANDOFF", () => Buffer.from("Just some notes about billing.\n")],
  ["unterminated front matter", "INVALID_HANDOFF", () => Buffer.from(v1().replace("2026-11-15\n---\n", "2026-11-15\n"))],
  ["another kind of file", "INVALID_HANDOFF", () => Buffer.from(v1().replace("mex: handoff", "mex: note"))],
  ["a duplicate branch", "INVALID_HANDOFF", () => Buffer.from(v1().replace(OWNER_LINE, `${OWNER_LINE}\n${OWNER_LINE}`))],
  ["another version", "INVALID_HANDOFF", () => Buffer.from(v1().replace("version: 1", "version: 2"))],
  // One byte over the 16 KiB the hook reads (native/capture/handoff.go maxHandoffFile).
  ["too many bytes", /^(?:ENTRY_TOO_LARGE|INVALID_HANDOFF)$/u, () => { const text = v1(); return Buffer.from(text + "x".repeat((16 << 10) + 1 - Buffer.byteLength(text))); }],
  ["invalid UTF-8", /^(?:INVALID_ENTRY|INVALID_HANDOFF)$/u, () => Buffer.concat([Buffer.from(v1()), Buffer.from("- From Alex: "), Buffer.from([0xc3, 0x28, 0xff]), Buffer.from("\n")])],
];

describe("an invalid handoff file", () => {
  it.each(INVALID)("is neither replaced nor closed with %s", (_label, code, make) => {
    const bytes = put(make());
    expect(() => draft()).toThrow(refused(code));
    expectBytes(bytes);
    expect(() => closeHandoff(options())).toThrow(refused(code));
    expectBytes(bytes);
  });
});

describe("a v1 handoff with CRLF line endings", () => {
  it("can be replaced by its owner", () => {
    const bytes = put(crlf(v1()));
    const made = draft("now check the refund total");
    expect(made).toMatchObject({ branch: BRANCH, path: PATH, replaces: true });
    expectBytes(bytes);
    writeHandoff(made);
    expect(readFileSync(at(), "utf8")).toBe(made.content);
  });

  it("can be closed by naming its branch", () => {
    git(repo, "checkout", OTHER);
    put(crlf(v1()));
    expect(closeHandoff(options(), BRANCH)).toEqual({ branch: BRANCH, path: PATH, removed: true, tracked: false });
    expect(existsSync(at())).toBe(false);
  });
});

describe("the checked-out branch", () => {
  it("refuses a draft made before a switch to another branch", () => {
    const made = draft();
    git(repo, "checkout", OTHER);
    expect(() => writeHandoff(made)).toThrow(refused("STALE_HANDOFF"));
    expect(existsSync(at())).toBe(false);
    expect(existsSync(at(OTHER_PATH))).toBe(false);
  });

  it("keeps its name for a draft when a tag has the same name", () => {
    git(repo, "tag", BRANCH);
    const made = draft();
    expect(made).toMatchObject({ branch: BRANCH, path: PATH });
    expect(made.content).toContain(`${OWNER_LINE}\n`);
    writeHandoff(made);
    expect(readFileSync(at(), "utf8")).toBe(made.content);
  });

  it("keeps its name when closing and a tag has the same name", async () => {
    git(repo, "tag", BRANCH);
    put(v1());
    expect(await preview()).toMatchObject(planned(true, false));
    expect(closeHandoff(options())).toEqual({ branch: BRANCH, path: PATH, removed: true, tracked: false });
  });
});

describe("a stale draft", () => {
  it("is refused after the same owner edited the handoff", () => {
    put(v1());
    const made = draft();
    expect(made.replaces).toBe(true);
    const edited = put(v1(BRANCH, "the refund total changed since then"));
    expect(() => writeHandoff(made)).toThrow(refused("STALE_HANDOFF"));
    expectBytes(edited);
  });

  it("is refused after another draft created the first handoff", () => {
    folder();
    const first = draft("check the tax rounding"), second = draft("look at the refund total");
    writeHandoff(first);
    expect(() => writeHandoff(second)).toThrow(refused("STALE_HANDOFF"));
    expect(readFileSync(at(), "utf8")).toBe(first.content);
  });

  it("is refused after the file was replaced with the same bytes", () => {
    const bytes = put(v1());
    utimesSync(at(), NOW, NOW);
    const made = draft();
    // Keep the original alive so the replacement cannot reuse its file identity.
    renameSync(at(), join(root, "original.md"));
    writeFileSync(at(), bytes);
    expect(() => writeHandoff(made)).toThrow(refused("STALE_HANDOFF"));
    expectBytes(bytes);
  });
});

describe("a linked handoff folder", () => {
  /** Links `linked` to a folder outside the repo; returns where handoffs would land, or undefined. */
  function link(linked: string): string | undefined {
    const outside = join(root, "outside");
    const target = linked === ".mex" ? join(outside, "handoffs") : outside;
    mkdirSync(target, { recursive: true });
    if (linked !== ".mex") mkdirSync(at(".mex"), { recursive: true });
    try { symlinkSync(outside, at(linked), process.platform === "win32" ? "junction" : "dir"); } catch { return undefined; }
    return target;
  }
  function unlink(linked: string): void { try { unlinkSync(at(linked)); } catch { /* already gone */ } }

  for (const linked of [".mex/handoffs", ".mex"]) {
    it(`refuses to write through ${linked}`, ctx => {
      const made = draft();
      const target = link(linked);
      if (!target) return ctx.skip("directory links are unavailable here");
      try {
        expect(() => draft()).toThrow(refused("UNSAFE_PATH"));
        expect(() => writeHandoff(made)).toThrow(refused("UNSAFE_PATH"));
        expect(readdirSync(target)).toEqual([]);
      } finally { unlink(linked); }
    });

    it(`refuses to close through ${linked}`, async ctx => {
      const target = link(linked);
      if (!target) return ctx.skip("directory links are unavailable here");
      try {
        const file = join(target, "feat-billing.md"), bytes = Buffer.from(v1());
        writeFileSync(file, bytes);
        expect(() => closeHandoff(options())).toThrow(refused("UNSAFE_PATH"));
        await expect(cli(["done"], { dryRun: true, json: true })).rejects.toMatchObject({ code: "UNSAFE_PATH" });
        expectBytes(bytes, file);
      } finally { unlink(linked); }
    });
  }
});
