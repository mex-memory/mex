/**
 * The first screen a new person sees: the header before slow work, no hooks when setup
 * stops, and the words on an empty folder, a rerun, and a stopped question.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, expect, it } from "vitest";
import { SetupStopped } from "../deeper-steps.js";
import { clearEarlyHeader, drawEarlyHeader } from "../early-header.js";
import { runRepoStart } from "../command.js";
import { finishWork } from "../finish.js";
import { setupCheckpoint, setupChildren, setupForPath } from "../setup-job-state.js";
import { screenMode } from "../screen.js";
import { openRecord } from "../../record/index.js";
import { enqueueJob } from "../../record/jobs.js";
import "../../record/job-kinds.js";

const temps: string[] = [];
afterEach(() => { clearEarlyHeader(); for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
}

const KEPT = ["MEX_HOME", "HOME", "USERPROFILE", "LOCALAPPDATA", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME", "MEX_TELEMETRY", "MEX_OFFLINE", "MEX_BACKGROUND", "MEX_INSTALL_AUTO"] as const;

function isolate(home: string): NodeJS.ProcessEnv {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const entry = join(home, "cli.js");
  writeFileSync(entry, "// fixture\n");
  return {
    ...process.env,
    MEX_HOME: join(home, "mex"),
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, "local"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    CODEX_HOME: join(home, "codex"),
    COPILOT_HOME: join(home, "copilot"),
    Path: bin,
    PATH: bin,
    PATHEXT: ".EXE;.CMD;.BAT",
    MEX_TEST_CLI_ENTRY: entry,
    MEX_TELEMETRY: "0",
    MEX_OFFLINE: "1",
    MEX_BACKGROUND: "0",
    MEX_INSTALL_AUTO: "1",
  };
}

/** Point MEX's home at the temp directory. PATH stays so git still runs. */
async function withHome<T>(home: string, run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const env = isolate(home);
  const previous = Object.fromEntries(KEPT.map(key => [key, process.env[key]]));
  for (const key of KEPT) process.env[key] = env[key];
  try { return await run(env); }
  finally {
    for (const key of KEPT) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

it("draws the header before hook installation", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-header-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  writeFileSync(join(root, "readme.txt"), "hi\n"); git(root, "add", "."); git(root, "commit", "-qm", "init");
  await withHome(home, async env => {
    const stamps: number[] = [];
    const lines: string[] = [];
    const started = performance.now();
    await runRepoStart({
      cwd: root, caller: "script", install: true, wait: false,
      env: { ...env, MEX_TEST_HOOK_DELAY_MS: "400" },
      write: line => { stamps.push(performance.now() - started); lines.push(line); },
    });
    expect(stamps[0]).toBeLessThan(250);
    expect(lines[0]).toContain("MEX");
  });
});

it("writes no hooks when setup refuses the home folder or the person says no", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-no-hooks-")); temps.push(home);
  await withHome(home, async env => {
    mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
    writeFileSync(join(env.Path!, "claude.exe"), "fixture");
    const lines: string[] = [];
    await runRepoStart({ cwd: home, home, caller: "script", install: true, wait: false, env, columns: 120, write: line => lines.push(line) });
    expect(lines.join("\n")).toContain("doesn't turn on");
    expect(lines.every(line => line.length <= 120)).toBe(true);
    expect(lines.some(line => line.includes("every"))).toBe(true);
    expect(existsSync(join(env.CLAUDE_CONFIG_DIR!, "settings.json"))).toBe(false);
    const folder = join(home, "plain"); mkdirSync(folder);
    await runRepoStart({
      cwd: folder, home, caller: "person", install: true, wait: false, env,
      ask: async () => false, write: () => undefined,
    });
    expect(existsSync(join(env.CLAUDE_CONFIG_DIR!, "settings.json"))).toBe(false);
    expect(readdirSync(env.CLAUDE_CONFIG_DIR!).some(name => name.includes("hook"))).toBe(false);
  });
});

it("does not call a settled rule conflict a disagreement on the next run", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-settled-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "settled", scripts: { test: "vitest" } }));
  writeFileSync(join(root, "CLAUDE.md"), "# Rules\n\n## Testing\n\nRun `pnpm test` before a push.\n");
  writeFileSync(join(root, "AGENTS.md"), "# Rules\n\n## Testing\n\nRun `npm test` before a push.\n");
  git(root, "add", "."); git(root, "commit", "-qm", "init");
  await withHome(home, async env => {
    await runRepoStart({ cwd: root, caller: "script", install: false, wait: false, env, answer: async () => "1", write: () => undefined });
    const lines: string[] = [];
    await runRepoStart({ cwd: root, caller: "script", install: false, wait: false, env, answer: async () => "skip", write: line => lines.push(line) });
    expect(lines.join("\n")).not.toMatch(/disagree/iu);
  });
});

it("says there is nothing to analyse in one line after the first time", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-remote-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  writeFileSync(join(root, "readme.txt"), "hi\n");   git(root, "add", "."); git(root, "commit", "-qm", "init");
  await withHome(home, async env => {
  const first: string[] = [];
  await runRepoStart({ cwd: root, caller: "script", install: false, wait: false, env, columns: 60, write: line => first.push(line) });
  const opening = first.join("\n");
  expect(opening).toContain("Nothing was spent.");
  expect(first.every(line => line.length <= 60)).toBe(true);
  expect(first.some(line => line.includes("reviews"))).toBe(true);
  const second: string[] = [];
  await runRepoStart({ cwd: root, caller: "script", install: false, wait: false, env, write: line => second.push(line) });
  const again = second.join("\n");
  expect(again).toContain("still nothing to analyse");
  expect(again).not.toContain("Nothing was spent.");
  });
});

it("does not print the finished screen when a question is stopped", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-stop-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "stop", scripts: { test: "vitest" } }));
  writeFileSync(join(root, "CLAUDE.md"), "# Rules\n\n## Testing\n\nRun `pnpm test` before a push.\n");
  writeFileSync(join(root, "AGENTS.md"), "# Rules\n\n## Testing\n\nRun `npm test` before a push.\n");
  git(root, "add", "."); git(root, "commit", "-qm", "init");
  await withHome(home, async env => {
    const lines: string[] = [];
    const result = await runRepoStart({
      cwd: root, caller: "person", install: false, wait: false, env,
      answer: async () => { throw new SetupStopped(); },
      write: line => lines.push(line),
    });
    expect(result.exitCode).toBe(130);
    const text = lines.join("\n");
    expect(text).not.toContain("You're set");
    expect(text).not.toContain("From now on");
  });
});

it("agrees on the next step when no agent is installed, and still hooks an agent that has only its settings", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-agents-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  writeFileSync(join(root, "readme.txt"), "hi\n"); git(root, "add", "."); git(root, "commit", "-qm", "init");
  const stdout = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const stdin = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
  try {
    await withHome(home, async env => {
    const run = async () => {
      const lines: string[] = [];
      await runRepoStart({ cwd: root, caller: "person", install: true, wait: false, env, answer: async () => "skip", write: line => lines.push(line) });
      return lines.join("\n").replace(/\x1b\[[0-9;]*m/gu, "");
    };
    // Nothing installed: one next step, and nothing that promises an agent.
    const none = await run();
    expect(none).toContain("no supported agent found");
    expect(none).not.toContain("hooks installed");
    expect(none).not.toContain("You're set");
    expect(none).not.toContain("trust MEX");
    expect(none).not.toContain("From now on, in Claude Code");
    // Only the settings folder (the VS Code extension or the desktop app): hooks still go in.
    mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
    const settingsOnly = await run();
    expect(settingsOnly).not.toContain("no supported agent found");
    expect(settingsOnly).toContain("Claude Code");
    });
  } finally {
    if (stdout) Object.defineProperty(process.stdout, "isTTY", stdout);
    else Reflect.deleteProperty(process.stdout, "isTTY");
    if (stdin) Object.defineProperty(process.stdin, "isTTY", stdin);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  }
});

it("finishes the foreground setup job after waiting for its children with background work off", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-foreground-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  writeFileSync(join(root, "index.ts"), "export const value = 1;\n");
  git(root, "add", "."); git(root, "commit", "-qm", "init");
  await withHome(home, async env => {
    const result = await runRepoStart({ cwd: root, caller: "agent", install: false, freeOnly: true, env, write: () => {} });
    expect(result.exitCode).toBe(0);
    const writer = openRecord();
    try {
      const setup = setupForPath(writer, writer.checkout(root)!.path)!;
      expect(setup).toMatchObject({ state: "done", owner: null });
      const checkpoint = setupCheckpoint(setup);
      expect(checkpoint.repoId).toBe(result.projectId);
      expect(setupChildren(writer, checkpoint).map(job => job.kind)).toContain("file-index");
    } finally { writer.close(); }
  });
});

it("does not map an empty folder or an empty git history", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-empty-")); temps.push(home);
  const repo = join(home, "empty-repo"); mkdirSync(repo); git(repo, "init", "-q");
  const folder = join(home, "empty-folder"); mkdirSync(folder);
  await withHome(home, async env => {
    const repoLines: string[] = [];
    const mapped = await runRepoStart({ cwd: repo, caller: "script", install: false, env, write: line => repoLines.push(line) });
    const repoText = repoLines.join("\n");
    expect(repoText).toContain("nothing to map yet");
    expect(repoText).not.toContain("Code map built");
    expect(mapped.exitCode).toBe(0);
    const folderLines: string[] = [];
    await runRepoStart({ cwd: folder, caller: "script", install: false, folder: true, env, write: line => folderLines.push(line) });
    const text = folderLines.join("\n");
    expect(text).toContain("not your code");
    expect(text).toContain("this folder");
    expect(text).not.toContain("1 file indexed");
    expect(text).not.toContain("added to your agents' rule files");
    expect(text).not.toMatch(/\bthis repo\b/u);
  });
});

it.each(["failed", "missing", "all skipped"] as const)("leaves the code map queued with a %s index", async state => {
  const home = mkdtempSync(join(tmpdir(), "mex-index-failed-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  if (state === "all skipped") writeFileSync(join(root, "logo.png"), Buffer.from([0, 0x89, 0x50, 0x4e, 0x47]));
  await withHome(home, async () => {
    const writer = openRecord({ projectPath: root });
    try {
      const checkout = writer.checkout(root)!;
      const projectId = checkout.project_id;
      const index = state === "missing" ? undefined : enqueueJob(writer, { kind: "file-index", projectId, params: { checkout: root } }).job;
      const graph = enqueueJob(writer, { kind: "graph-build", projectId, params: { checkout: root } }).job;
      if (state === "failed") writer.db.prepare("UPDATE jobs SET state='failed', reason=? WHERE id=?").run("Indexing failed", index!.id);
      const result = await finishWork({
        writer, projectId, jobs: [
          ...(index ? [{ id: index.id, kind: "file-index" as const }] : []),
          { id: graph.id, kind: "graph-build", smallOnly: true },
        ],
        capMs: 5_000, live: false, mode: screenMode({ stdoutTTY: false }),
      });
      if (state === "failed") expect(result.findings[0]?.text).toBe("The file index didn't finish: Indexing failed (`mex jobs`)");
      if (state === "all skipped") expect(result.findings[0]?.text).toContain("Indexed 0 of 1 files");
      expect(result.findings.at(-1)).toEqual({ state: "attention", text: "Code map: queued. Background work is off. Run `mex jobs run` to build it." });
      expect(writer.db.prepare("SELECT state FROM jobs WHERE id=?").get(graph.id)).toMatchObject({ state: "queued" });
    } finally { writer.close(); }
  });
});

it("draws the header once before the command continues, and skips it when setup is not starting", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-early-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  writeFileSync(join(root, "readme.txt"), "hi\n"); git(root, "add", "."); git(root, "commit", "-qm", "init");
  const plain = join(home, "plain"); mkdirSync(plain);
  await withHome(home, async env => {
    const early: string[] = [];
    expect(drawEarlyHeader({ argv: [], cwd: root, env, stdoutTTY: false, stdinTTY: false, write: line => early.push(line) })).toBe(true);
    expect(early).toEqual(["MEX - repo"]);
    const rest: string[] = [];
    await runRepoStart({ cwd: root, caller: "script", install: false, wait: false, env, write: line => rest.push(line) });
    expect(rest.some(line => line.startsWith("MEX"))).toBe(false);
    expect(drawEarlyHeader({ argv: ["install"], cwd: root, env, write: () => { throw new Error("wrote"); } })).toBe(false);
    const skipped: string[] = [];
    expect(drawEarlyHeader({ argv: [], cwd: plain, env, write: line => skipped.push(line) })).toBe(false);
    expect(drawEarlyHeader({ argv: [], cwd: home, env, write: line => skipped.push(line) })).toBe(false);
    expect(skipped).toEqual([]);
  });
});

it("does not say defaults were added to agents' instructions when only Codex's session start carries them", async () => {
  const home = mkdtempSync(join(tmpdir(), "mex-defaults-line-")); temps.push(home);
  const root = join(home, "repo"); mkdirSync(root); git(root, "init", "-q");
  // The repo's own AGENTS.md is the person's, so no rule file can be written for Codex or for Claude Code.
  writeFileSync(join(root, "AGENTS.md"), "# Our rules\nUse the release lane.\n"); git(root, "add", "."); git(root, "commit", "-qm", "init");
  await withHome(home, async env => {
    for (const name of ["claude", "codex"]) {
      const file = join(env.Path!, name + (process.platform === "win32" ? ".exe" : ""));
      writeFileSync(file, "fixture", { mode: 0o755 });
    }
    // Setup with hooks skipped: no agent list, so only the repo's own signs say which agents are in use.
    const lines: string[] = [];
    await runRepoStart({ cwd: root, caller: "script", install: false, wait: false, env, write: line => lines.push(line) });
    const text = lines.join("\n");
    expect(text).toContain("Defaults:");
    expect(text).not.toContain("added to your agents' instructions");
    expect(text).toContain("given to Codex when a session starts");
    expect(text).toContain("not available for Claude Code");
    expect(existsSync(join(root, ".claude"))).toBe(false);
  });
});
