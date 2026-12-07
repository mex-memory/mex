import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as agents from "../../model-runner/agents.js";
import { setCheckoutEnabled } from "../../controls/index.js";
import * as launcher from "../../hooks/shim/launcher.js";
import { openRecord } from "../../record/index.js";
import { offerLearning } from "../offer.js";

const recorded = vi.hoisted(() => {
  const gitWords = (args: readonly unknown[]) => {
    const list = args.map(String);
    return list[0] === "-C" ? list.slice(2) : list;
  };
  return { calls: [] as { args: string[]; timeout?: number }[], gitWords };
});

vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = (file: unknown, args?: unknown, options?: unknown, callback?: unknown) => {
    if (typeof file !== "string" || !Array.isArray(args) || typeof options !== "object" || options === null || typeof callback !== "function") {
      return Reflect.apply(real.execFile, real, [file, args, options, callback]);
    }
    const timeout = "timeout" in options ? Number(options.timeout) : undefined;
    recorded.calls.push({ args: args.map(String), timeout });
    const done = callback as (error: NodeJS.ErrnoException | null, stdout: string, stderr: string) => void;
    const words = recorded.gitWords(args);
    if (file === "git" && words[0] === "remote" && words[1] === "get-url") {
      let settled = false;
      const finish = (error: NodeJS.ErrnoException | null, stdout = "", stderr = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(slow);
        clearTimeout(kill);
        done(error, stdout, stderr);
      };
      const slow = setTimeout(() => finish(null, "https://github.com/example/memory.git\n"), 3_000);
      const kill = setTimeout(() => {
        finish(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM", code: "ETIMEDOUT" }));
      }, timeout ?? 2_500);
      return { stdin: { on() { /* no input */ }, end() { /* command takes no stdin */ } }, kill() { finish(Object.assign(new Error("killed"), { killed: true })); } };
    }
    return Reflect.apply(real.execFile, real, [file, args, options, callback]);
  };
  const spawn: typeof real.spawn = (file: string, args?: unknown, options?: unknown) => {
    if (Array.isArray(args) && typeof options === "object" && options && "timeout" in options) {
      recorded.calls.push({ args: args.map(String), timeout: Number(options.timeout) });
    }
    return Reflect.apply(real.spawn, real, [file, args, options]);
  };
  return { ...real, execFile, spawn };
});

let root: string, projectId: string, base: string;

beforeEach(() => {
  recorded.calls.length = 0;
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-slow-remote-")));
  root = join(base, "repo");
  mkdirSync(root);
  vi.stubEnv("MEX_HOME", base);
  vi.stubEnv("MEX_OFF", "");
  vi.stubEnv("MEX_BACKGROUND", "0");
  vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS", "0");
  vi.stubEnv("GH_TOKEN", "forge-fixture");
  vi.stubEnv("GITLAB_TOKEN", "forge-fixture");
  vi.stubEnv("MEX_HOOK_BINARY", process.execPath);
  const detect = agents.detectAgents;
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, process.platform === "win32" ? "codex.cmd" : "codex"), "", { mode: 0o755 });
  vi.spyOn(agents, "detectAgents").mockImplementation(options => detect({ ...options, userHome: base, env: { PATH: bin } }));
  vi.spyOn(launcher, "writeLauncher").mockReturnValue(false);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "https://api.github.com/repos/example/memory") return Response.json({ full_name: "example/memory", private: false });
    if (String(url).includes("/issues?")) return Response.json([]);
    if (url === "https://api.github.com/graphql") return Response.json({ data: {} });
    throw new Error(`Unexpected forge request ${url}`);
  }));
  execFileSync("git", ["init", "-qb", "main"], { cwd: root });
  writeFileSync(join(root, "CONTRIBUTING.md"), "# Development\n\nYou must run tests before releasing.\n");
  execFileSync("git", ["add", "CONTRIBUTING.md"], { cwd: root });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Add contributor guide"], { cwd: root });
  const writer = openRecord({ isNetwork: () => false, projectPath: root });
  try {
    const checkout = setCheckoutEnabled(writer, root, true);
    root = checkout.path;
    projectId = checkout.project_id;
  } finally { writer.close(); }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("still offers deep analysis when git remote get-url takes longer than a file read", async () => {
  const confirm = vi.fn(async () => false);
  await offerLearning({ root, projectId, write: () => {}, interactive: true, explicit: true, confirm });
  expect(confirm).toHaveBeenCalled();
  const timeouts = (command: string) => recorded.calls.filter(call => recorded.gitWords(call.args)[0] === command).map(call => call.timeout ?? 0);
  expect(timeouts("remote").some(value => value >= 30_000)).toBe(true);
  expect(timeouts("rev-parse").some(value => value >= 30_000)).toBe(true);
  expect(timeouts("ls-tree").some(value => value >= 30_000)).toBe(true);
  const blobs = timeouts("cat-file");
  expect(blobs.length).toBeGreaterThan(0);
  expect(blobs.every(value => value <= 10_000)).toBe(true);
}, 20_000);
