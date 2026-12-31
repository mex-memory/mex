import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFingerprint } from "../src/graph/fingerprint.js";
import { graphTemporary, publishGraph, verifiedGraphLocation } from "../src/graph/storage.js";
import { launcherFile } from "../src/hooks/shim/launcher.js";
import { AGENT_VARIABLES, CI_VARIABLES } from "../src/repo-start/caller.js";

// The built CLI is required: only a `.js` entry rewrites the launcher, and only
// the real entry point shows the first-run notice.
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const childTimeoutMs = 20_000;

// Telemetry stays on and stderr looks like a terminal, so a preview that reached
// the global hooks would write the notice, usage counts or the daily review.
const preload = "data:text/javascript," + encodeURIComponent(`
  import https from 'node:https'; import http from 'node:http'; import child from 'node:child_process';
  import { writeFileSync } from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
  const deny = () => { throw new Error('Unexpected network'); };
  https.request = deny; http.request = deny; globalThis.fetch = deny;
  const spawn = child.spawn;
  child.spawn = (command, args, options) => {
    if (Array.isArray(args) && args.includes('__background')) {
      writeFileSync(process.env.PREVIEW_TEST_BACKGROUND, 'attempted');
      throw new Error('Unexpected background start');
    }
    return spawn(command, args, options);
  };
  syncBuiltinESMExports();
  Object.defineProperty(process.stderr, 'isTTY', { value: true });
`);

const BRANCH = "feat/billing";
const HANDOFF = ".mex/handoffs/feat-billing.md";
const SENTINEL = Buffer.from('{ "version": 1, "node": "sentinel-node", "entry": "sentinel/cli.js" }\r\n');

let base: string, user: string, home: string, repo: string, launcher: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  if (!existsSync(cli)) throw new Error("dist/cli.js is missing — run `npm run build` first.");
});

function write(path: string, value: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function isolatedEnv(): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = { ...process.env };
  const dropped = new Set<string>([...AGENT_VARIABLES, ...CI_VARIABLES, "DO_NOT_TRACK", "NODE_OPTIONS", "NODE_COMPILE_CACHE"]);
  for (const key of Object.keys(isolated)) {
    const name = key.toUpperCase();
    if (dropped.has(name) || name.startsWith("MEX_") || name.startsWith("GIT_")) delete isolated[key];
  }
  return Object.assign(isolated, {
    HOME: user,
    USERPROFILE: user,
    MEX_HOME: user,
    CLAUDE_CONFIG_DIR: join(user, ".claude"),
    CODEX_HOME: join(user, ".codex"),
    COPILOT_HOME: join(user, ".copilot"),
    LOCALAPPDATA: join(base, "local"),
    APPDATA: join(base, "roaming"),
    XDG_CACHE_HOME: join(base, "cache"),
    XDG_CONFIG_HOME: join(base, "config"),
    XDG_DATA_HOME: join(base, "data"),
    XDG_STATE_HOME: join(base, "state"),
    GIT_CEILING_DIRECTORIES: base,
    GIT_CONFIG_GLOBAL: join(base, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    NODE_DISABLE_COMPILE_CACHE: "1",
    MEX_TELEMETRY: "1",
    MEX_INSTALL_AUTO: "0",
    MEX_SETUP_BACKGROUND_AGENTS: "0",
    PREVIEW_TEST_BACKGROUND: join(base, "background-attempt"),
    NO_COLOR: "1",
  });
}

function git(...args: string[]): string {
  return execFileSync("git", ["-C", repo, "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "commit.gpgsign=false", ...args], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: childTimeoutMs, windowsHide: true,
  });
}

function mex(...args: string[]) {
  const result = spawnSync(process.execPath, ["--import", preload, cli, ...args], {
    cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: childTimeoutMs, windowsHide: true,
  });
  if (result.error || result.signal || result.status === null) {
    throw new Error(`mex ${args.join(" ")} did not exit normally\nerror: ${result.error?.message ?? "none"}\nsignal: ${result.signal ?? "none"}\nstderr:\n${result.stderr ?? ""}`);
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
}

/** Every directory and file byte under the fixture: repo, Git state and homes. */
function snapshotTree(root = base): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (rel.endsWith(".git/objects/maintenance.lock")) continue;
      if (lstatSync(path).isDirectory()) {
        out[`${rel}/`] = "dir";
        visit(path, rel);
      } else out[rel] = readFileSync(path).toString("base64");
    }
  };
  visit(root, "");
  return out;
}

/** An existing launcher that differs from this CLI, plus a waiting-jobs marker. */
function seedUpkeep(): void {
  write(launcher, SENTINEL);
  write(join(home, "jobs-pending"), "");
}

function expectPreviewUnchanged(args: string[], status = 0) {
  const before = snapshotTree();
  const result = mex(...args);
  expect(result.status, result.output).toBe(status);
  expect(snapshotTree(), `mex ${args.join(" ")} changed files`).toEqual(before);
  expect(result.stderr).not.toMatch(/MEX (collects|sends)/u);
  return result;
}

function scaffold(config?: string): string {
  const root = join(repo, ".mex");
  write(join(root, "ROUTER.md"), "# Router\n\nEntry point for the scaffold.\n");
  if (config !== undefined) write(join(root, "config.json"), config);
  return root;
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-preview-readonly-")));
  user = join(base, "user");
  home = join(user, ".mex");
  repo = join(base, "repo");
  launcher = launcherFile(home);
  mkdirSync(user);
  mkdirSync(repo);
  env = isolatedEnv();
  git("init", "-q", "-b", BRANCH);
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  write(join(repo, "README.md"), "# Billing\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  git("status", "--porcelain");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("CLI previews write nothing", { timeout: 90_000 }, () => {
  it("creates no handoff and no MEX home on handoff --dry-run", () => {
    const preview = expectPreviewUnchanged(["handoff", "check the rounding", "--dry-run", "--json"]);
    expect(JSON.parse(preview.stdout)).toMatchObject({ ok: true, written: false, branch: BRANCH, path: HANDOFF });
    const confirmed = expectPreviewUnchanged(["--no-open", "handoff", "check the rounding", "--yes", "--dry-run"]);
    expect(confirmed.stdout).toContain(HANDOFF);
    expect(existsSync(join(repo, ".mex"))).toBe(false);
    expect(existsSync(home)).toBe(false);
  });

  it("leaves an existing handoff and launcher byte-identical on handoff done --dry-run", () => {
    seedUpkeep();
    // The real writer makes the fixture, and shows that ordinary runs still keep the launcher current.
    const written = mex("handoff", "check the rounding", "--yes");
    expect(written.status, written.output).toBe(0);
    expect(readFileSync(launcher).equals(SENTINEL)).toBe(false);
    seedUpkeep();
    const file = join(repo, ...HANDOFF.split("/"));
    const original = readFileSync(file);

    const preview = expectPreviewUnchanged(["handoff", "done", "--dry-run"]);
    expect(preview.stdout).toContain(HANDOFF);
    const confirmed = expectPreviewUnchanged(["handoff", "done", "--branch", BRANCH, "--yes", "--dry-run", "--json"]);
    expect(JSON.parse(confirmed.stdout)).toMatchObject({ ok: true, dryRun: true, removed: false, branch: BRANCH, path: HANDOFF });
    expect(readFileSync(file)).toEqual(original);
    expect(readFileSync(launcher)).toEqual(SENTINEL);

    const closed = mex("handoff", "done");
    expect(closed.status, closed.output).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(launcher).equals(SENTINEL)).toBe(false);
  });

  it("explains the handoff options in its help", () => {
    const help = mex("handoff", "--help");
    expect(help.status, help.output).toBe(0);
    const text = help.stdout.replace(/\s+/gu, " ");
    expect(text).toContain("Leave a branch handoff for a teammate");
    expect(text).toContain("--branch works only with `mex handoff done`");
    expect(text).toContain("--dry-run is a pure preview");
    expect(text).toContain("only when that file identifies the same branch");
  });

  it("previews graph ground without minting a scaffold identity", () => {
    seedUpkeep();
    const root = scaffold();
    const missing = expectPreviewUnchanged(["graph", "ground", "--dry-run"], 1);
    expect(missing.stderr).toContain("Code graph unavailable");

    // The preview only checks that a graph is published.
    const location = verifiedGraphLocation(repo, { home, isNetwork: () => false });
    const temporary = graphTemporary(location);
    writeFileSync(temporary, "fixture graph");
    publishGraph(location, temporary, { head: null, files: 0, nodes: 0, edges: 0, build: {} });

    const preview = expectPreviewUnchanged(["--no-open", "graph", "ground", "--dry-run"]);
    expect(preview.stdout).toContain("You are retro-grounding an existing populated mex scaffold");
    expect(existsSync(join(root, "config.json"))).toBe(false);
    expect(existsSync(join(home, "config.json"))).toBe(false);
    expect(readFileSync(launcher)).toEqual(SENTINEL);
  });

  it("previews graph compact-fingerprints without writing, and still applies for real", () => {
    seedUpkeep();
    const root = scaffold('{"aiTools":[]}\n');
    const value = createFingerprint(["FunctionKeyword", "Identifier", "OpenParenToken", "CloseParenToken"], [`function:${"a".repeat(32)}`]);
    const legacy = `mh:64:${Buffer.from(JSON.stringify(value), "utf8").toString("hex")}`;
    const document = join(root, "context", "architecture.md");
    write(document, `---\nname: architecture\ngrounds_to:\n  - node: "function:${"1".repeat(32)}"\n    fingerprint: ${legacy}\n---\n\n# Architecture\n`);

    const preview = expectPreviewUnchanged(["graph", "compact-fingerprints", "--dry-run"]);
    expect(preview.stdout).toContain("Would re-encode 1 fingerprint in 1 file");
    const json = expectPreviewUnchanged(["graph", "--json", "compact-fingerprints", "--dry-run"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ dryRun: true, compacted: 1 });
    expect(readFileSync(launcher)).toEqual(SENTINEL);

    const applied = mex("graph", "compact-fingerprints");
    expect(applied.status, applied.output).toBe(0);
    expect(readFileSync(document, "utf8")).toContain("fingerprint: mh2:");
    expect(JSON.parse(readFileSync(join(root, "config.json"), "utf8")).scaffold_id).toEqual(expect.any(String));
    expect(readFileSync(launcher).equals(SENTINEL)).toBe(false);
  });

  it("reports a missing or incomplete scaffold on graph previews", () => {
    for (const command of ["ground", "compact-fingerprints"]) {
      const missing = expectPreviewUnchanged(["graph", command, "--dry-run"], 1);
      expect(missing.stderr).toContain("No .mex/ scaffold found.");
    }
    mkdirSync(join(repo, ".mex"));
    const incomplete = expectPreviewUnchanged(["graph", "compact-fingerprints", "--dry-run"], 1);
    expect(incomplete.stderr).toContain("Scaffold directory exists but looks incomplete.");
    expect(existsSync(home)).toBe(false);
  });

  it("refuses learn --review --dry-run before opening a writer", () => {
    for (const args of [["learn", "--review", "--dry-run"], ["learn", "--dry-run", "--review"]]) {
      const refused = expectPreviewUnchanged(args, 1);
      expect(refused.stderr).toContain("Use --review without --dry-run.");
      expect(refused.stdout).toBe("");
    }
    expect(existsSync(home)).toBe(false);

    seedUpkeep();
    expectPreviewUnchanged(["learn", "--review", "--dry-run"], 1);
    expect(readFileSync(launcher)).toEqual(SENTINEL);
  });

  it("refuses other learn options that write when combined with --dry-run", () => {
    expect(expectPreviewUnchanged(["learn", "--raise-ceiling", "--dry-run"], 1).stderr).toContain("Use --raise-ceiling by itself");
    expect(expectPreviewUnchanged(["learn", "--agent", "codex", "--dry-run"], 1).stderr).toContain("Set the agent without --dry-run");
    // Compatible options still reach the ordinary preview path.
    expect(expectPreviewUnchanged(["learn", "--no-weekly", "--model-setup", "mixed", "--dry-run"], 1).stderr).toContain("register this repo first");
    expect(existsSync(home)).toBe(false);
  });
});

describe("a --dry-run taken as an option value", { timeout: 60_000 }, () => {
  const REFUSAL = "Refused to run: --dry-run was read as the value of";

  function expectRefused(args: string[], flag: string): string {
    const refused = expectPreviewUnchanged(args, 1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain(`${REFUSAL} ${flag},`);
    expect(refused.stderr.split(REFUSAL)).toHaveLength(2);
    return refused.stderr;
  }

  function expectRefusedJson(args: string[], flag: string): string {
    const refused = expectPreviewUnchanged(args, 1);
    expect(refused.stderr).not.toContain(REFUSAL);
    const body = JSON.parse(refused.stdout);
    expect(body).toEqual({ ok: false, error: { code: "INVALID_OPTION", message: expect.stringContaining(`${REFUSAL} ${flag},`) } });
    return body.error.message;
  }

  it("refuses handoff --to --dry-run --yes --json and creates nothing", () => {
    const message = expectRefusedJson(["handoff", "--to", "--dry-run", "--yes", "--json"], "--to");
    expect(message).toContain("`mex handoff` would run for real");
    expect(message).toContain("Nothing was changed.");
    expect(existsSync(join(repo, ".mex"))).toBe(false);
    expect(existsSync(home)).toBe(false);
  });

  it("leaves an existing handoff and launcher alone", () => {
    const written = mex("handoff", "check the rounding", "--yes");
    expect(written.status, written.output).toBe(0);
    seedUpkeep();
    expectRefused(["handoff", "replace the rounding", "--to", "--dry-run", "--yes"], "--to");
    expectRefusedJson(["--no-open", "handoff", "done", "--branch", "--dry-run", "--json"], "--branch");
    expect(readFileSync(launcher)).toEqual(SENTINEL);
  });

  it.each([
    { flag: "--one-line", args: ["note", "Fixtures keep tests reproducible.", "--one-line", "--dry-run"] },
    { flag: "--one-line", args: ["edit", "mx_absent1", "Fixtures use seeded input.", "--one-line", "--dry-run"] },
    { flag: "--root", args: ["graph", "--root", "--dry-run", "compact-fingerprints"] },
  ])("refuses $args as JSON", ({ flag, args }) => {
    seedUpkeep();
    expectRefusedJson([...args, "--json"], flag);
  });

  it.each([
    { flag: "--scope", args: ["note", "Fixtures keep tests reproducible.", "--scope", "--dry-run"] },
    { flag: "--expect", args: ["edit", "mx_absent1", "Fixtures use seeded input.", "--apply", "--expect", "--dry-run"] },
    // check would otherwise show the first-run notice and record telemetry.
    { flag: "--diff", args: ["check", "--diff", "--dry-run"] },
  ])("refuses $args in plain text", ({ flag, args }) => {
    seedUpkeep();
    expect(expectRefused(args, flag)).toContain("has no --dry-run option");
  });

  it.each([
    { flag: "--branch", args: ["handoff", "done", "--branch", "--", "--branch", "--dry-run", "--branch", BRANCH, "--json"] },
    { flag: "--to", args: ["handoff", "--to", "--", "--to", "--dry-run", "--yes", "--json"] },
    // One surviving literal does not excuse another --dry-run taken as a value.
    { flag: "--to", args: ["handoff", "--to", "--", "--to", "--dry-run", "--yes", "--json", "--", "--dry-run"] },
  ])("refuses $args after a -- taken as a value", ({ flag, args }) => {
    seedUpkeep();
    expectRefusedJson(args, flag);
  });

  it("refuses a repeated --branch", () => {
    seedUpkeep();
    const repeated = ["handoff", "done", "--branch", "feat/other", `--branch=${BRANCH}`];
    for (const extra of [[], ["--dry-run"]]) {
      const body = JSON.parse(expectPreviewUnchanged([...repeated, ...extra, "--json"], 1).stdout);
      expect(body).toEqual({ ok: false, error: { code: "INVALID_OPTION", message: expect.stringContaining("--branch was given more than once") } });
    }
    expect(expectPreviewUnchanged(repeated, 1).stderr).toContain("--branch was given more than once");
  });

  it("keeps a --json after -- literal when refusing", () => {
    expectRefused(["handoff", "--to", "--dry-run", "--yes", "--", "--json"], "--to");
    expect(existsSync(home)).toBe(false);
  });

  it.each(["--agent", "--model-setup"])("refuses learn %s --dry-run", (flag) => {
    seedUpkeep();
    expect(expectRefused(["learn", flag, "--dry-run"], flag)).toContain("`mex learn` would run for real");
  });

  it("still previews an explicit --dry-run beside option values", () => {
    seedUpkeep();
    const spaced = JSON.parse(expectPreviewUnchanged(["handoff", "check the rounding", "--to", "sam", "--dry-run", "--yes", "--json"]).stdout);
    expect(spaced).toMatchObject({ ok: true, written: false, branch: BRANCH, path: HANDOFF });
    expect(spaced.content).toContain('to: "sam"');
    const joined = JSON.parse(expectPreviewUnchanged(["handoff", "--to=sam", "--yes", "--dry-run", "--json", "--", "--dry-run"]).stdout);
    expect(joined).toMatchObject({ ok: true, written: false, branch: BRANCH, path: HANDOFF });
    expect(joined.content).toContain("- From Fixture: --dry-run");
  });

  it("still previews handoff done and learn with joined option values", () => {
    const closed = expectPreviewUnchanged(["handoff", "done", `--branch=${BRANCH}`, "--dry-run", "--json"]);
    expect(JSON.parse(closed.stdout)).toMatchObject({ ok: true, dryRun: true, removed: false, branch: BRANCH });
    const learn = expectPreviewUnchanged(["learn", "--model-setup=mixed", "--no-weekly", "--dry-run"], 1);
    expect(learn.stderr).toContain("register this repo first");
    expect(learn.stderr).not.toContain(REFUSAL);
  });

  it("passes --dry-run after -- through as literal text", () => {
    seedUpkeep();
    const written = mex("handoff", "--yes", "--json", "--", "--dry-run");
    expect(written.status, written.output).toBe(0);
    expect(JSON.parse(written.stdout)).toMatchObject({ ok: true, written: true, path: HANDOFF });
    expect(readFileSync(join(repo, ...HANDOFF.split("/")), "utf8")).toContain("- From Fixture: --dry-run");
    expect(readFileSync(launcher).equals(SENTINEL)).toBe(false);
  });

  it("passes every --dry-run after -- through beside an option value", () => {
    const written = mex("handoff", "--to", "sam", "--yes", "--json", "--", "--dry-run", "--dry-run");
    expect(written.status, written.output).toBe(0);
    expect(JSON.parse(written.stdout)).toMatchObject({ ok: true, written: true, path: HANDOFF });
    expect(readFileSync(join(repo, ...HANDOFF.split("/")), "utf8")).toContain("- From Fixture: --dry-run --dry-run");
  });

  it("passes --to=--dry-run through as a literal value", () => {
    seedUpkeep();
    const written = mex("handoff", "check the rounding", "--to=--dry-run", "--yes", "--json");
    expect(written.status, written.output).toBe(0);
    expect(JSON.parse(written.stdout)).toMatchObject({ ok: true, written: true, path: HANDOFF });
    expect(readFileSync(join(repo, ...HANDOFF.split("/")), "utf8")).toContain('to: "--dry-run"');
    expect(readFileSync(launcher).equals(SENTINEL)).toBe(false);
  });
});
