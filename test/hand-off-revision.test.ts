import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AGENT_VARIABLES, CI_VARIABLES } from "../src/repo-start/caller.js";

// Every call is a separate run of the built CLI, in one checkout with its own home.
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const childTimeoutMs = 20_000;
const BRANCH = "feat/billing";
const HANDOFF = ".mex/handoffs/feat-billing.md";
const REVISION = /^sha256:[a-f0-9]{64}$/u;

let base: string, user: string, repo: string, file: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  if (!existsSync(cli)) throw new Error("dist/cli.js is missing — run `npm run build` first.");
});

function isolatedEnv(): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = { ...process.env };
  const dropped = new Set<string>([...AGENT_VARIABLES, ...CI_VARIABLES, "NODE_OPTIONS", "NODE_COMPILE_CACHE"]);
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
    MEX_TELEMETRY: "0",
    MEX_INSTALL_AUTO: "0",
    MEX_SETUP_BACKGROUND_AGENTS: "0",
    NO_COLOR: "1",
  });
}

function git(...args: string[]): void {
  execFileSync("git", ["-C", repo, "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "commit.gpgsign=false", ...args], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: childTimeoutMs, windowsHide: true,
  });
}

function handoff(...args: string[]) {
  const result = spawnSync(process.execPath, [cli, "handoff", ...args], {
    cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: childTimeoutMs, windowsHide: true,
  });
  if (result.error || result.signal || result.status === null) {
    throw new Error(`mex handoff ${args.join(" ")} did not exit normally\nerror: ${result.error?.message ?? "none"}\nstderr:\n${result.stderr ?? ""}`);
  }
  return { status: result.status, stdout: result.stdout, output: result.stdout + result.stderr };
}

function ok(...args: string[]) {
  const result = handoff(...args, "--json");
  expect(result.status, result.output).toBe(0);
  return JSON.parse(result.stdout);
}

function preview(...args: string[]): { revision: string; content: string; replaces: boolean; wouldRemove: boolean } {
  const body = ok(...args, "--dry-run");
  expect(body.revision).toMatch(REVISION);
  return body;
}

function expectRefused(code: string, ...args: string[]): void {
  const result = handoff(...args, "--json");
  expect(result.status, result.output).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({ ok: false, error: { code, message: expect.stringContaining("--expect") } });
}

/** A handoff of this same branch, put there outside the CLI. */
function put(note: string): Buffer {
  mkdirSync(dirname(file), { recursive: true });
  const bytes = Buffer.from(["---", "mex: handoff", "version: 1", `branch: "${BRANCH}"`, 'from: "Fixture"', "created: 2026-11-15", "---",
    `Fixture handed off ${BRANCH}:`, `- From Fixture: ${note}`, ""].join("\n"));
  writeFileSync(file, bytes);
  return bytes;
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-handoff-revision-")));
  user = join(base, "user");
  repo = join(base, "repo");
  file = join(repo, ...HANDOFF.split("/"));
  mkdirSync(user);
  mkdirSync(repo);
  env = isolatedEnv();
  git("init", "-q", "-b", BRANCH);
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  writeFileSync(join(repo, "README.md"), "# Billing\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("mex handoff --expect", { timeout: 90_000 }, () => {
  it("refuses a stale close and accepts the refreshed revision", () => {
    put("check the rounding");
    const first = preview("done");
    expect(first.wouldRemove).toBe(true);

    const edited = put("the refund total changed since then");
    expectRefused("STALE_HANDOFF", "done", "--expect", first.revision);
    expectRefused("INVALID_INPUT", "done", "--expect", "not-a-revision");
    expect(readFileSync(file)).toEqual(edited);
    expect(readdirSync(dirname(file))).toEqual(["feat-billing.md"]);

    const shown = handoff("done", "--dry-run");
    expect(shown.status, shown.output).toBe(0);
    const fresh = /--expect (\S+)/u.exec(shown.stdout)?.[1] ?? "";
    expect(fresh).toMatch(REVISION);
    expect(fresh).not.toBe(first.revision);

    expect(ok("done", "--expect", fresh)).toEqual({ ok: true, branch: BRANCH, path: HANDOFF, removed: true, tracked: false });
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a changed message and writes the unchanged one", () => {
    const planned = preview("check the rounding");
    expect(planned.replaces).toBe(false);

    expectRefused("STALE_HANDOFF", "skip the rounding", "--yes", "--expect", planned.revision);
    // A write revision never authorizes a close.
    expectRefused("STALE_HANDOFF", "done", "--expect", planned.revision);
    expect(existsSync(join(repo, ".mex"))).toBe(false);

    expect(ok("check the rounding", "--yes", "--expect", planned.revision)).toMatchObject({ ok: true, written: true, path: HANDOFF });
    expect(readFileSync(file, "utf8")).toBe(planned.content);
  });

  it("refuses to replace a handoff created after a preview of its absence", () => {
    const shown = handoff("check the rounding", "--dry-run");
    expect(shown.status, shown.output).toBe(0);
    const revision = /--expect (\S+)/u.exec(shown.stdout)?.[1] ?? "";
    expect(revision).toMatch(REVISION);

    const raced = put("someone else wrote this first");
    expectRefused("STALE_HANDOFF", "check the rounding", "--yes", "--expect", revision);
    expect(readFileSync(file)).toEqual(raced);
    expect(readdirSync(dirname(file))).toEqual(["feat-billing.md"]);
  });
});
