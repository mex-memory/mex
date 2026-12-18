import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { openRecord, openRecordReadOnly } from "../src/record/index.js";
import { enqueueJob } from "../src/record/jobs.js";
import "../src/repo-start/setup-job.js";
import { realPath } from "../src/record/project.js";
import { AGENT_VARIABLES, CI_VARIABLES } from "../src/repo-start/caller.js";
import { writeFactFile } from "../src/repo-start/facts.js";
import { startMachineHub } from "../src/hub/machine/serve.js";
import { readRepoSetup } from "../src/hub/machine/setup-snapshot.js";
import { recordLocation } from "../src/record/location.js";

const cli = resolve("dist/cli.js");
const fakeBrowser = [
  "#!/bin/sh",
  "for arg do last=$arg; done",
  'printf "%s\\n" "$last" >> "$MEX_TEST_BROWSER_LOG"',
  'exit "${MEX_TEST_BROWSER_STATUS:-0}"',
  "",
].join("\n");
// Every case runs the built CLI through real setup, about 8 s each on Windows with nothing else
// running. The default 15 s left no room when the machine was busy, and a test cut off while its CLI
// still ran left the temp folder locked. A CLI run still stops at CLI_TIMEOUT_MS with its output.
vi.setConfig({ testTimeout: 90_000 });
const CLI_TIMEOUT_MS = 30_000;
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function newFixture() {
  const base = realPath(mkdtempSync(join(tmpdir(), "mex-front-door-")));
  // Windows refuses to remove a folder a process still has open, so every CLI this fixture starts is
  // stopped first (cleanup runs in reverse), and removal retries while Windows releases the handles.
  cleanup.push(() => rmSync(base, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(base, ".mex"), bin = join(base, "bin"), root = join(base, "repo");
  mkdirSync(bin);
  mkdirSync(root);
  const browserLog = join(base, "browser.log");
  const browser = join(bin, "launch.cjs"), preload = join(base, "preload.mjs");
  writeFileSync(browser, `
    const { appendFileSync } = require("node:fs");
    appendFileSync(process.env.MEX_TEST_BROWSER_LOG, process.argv.at(-1) + "\\n");
    process.exit(Number(process.env.MEX_TEST_BROWSER_STATUS || 0));
  `);
  for (const launcher of ["open", "xdg-open", "rundll32.exe"]) {
    writeFileSync(join(bin, launcher), fakeBrowser, { mode: 0o755 });
  }
  // Only terminal presence is simulated. Spawn the real built CLI and real PATH
  // launcher. On native Windows the fake launcher runs via Node instead of a shell.
  writeFileSync(preload, `
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    if (process.env.MEX_TEST_TTY === "1") {
      for (const stream of [process.stdin, process.stdout, process.stderr]) {
        Object.defineProperty(stream, "isTTY", { value: true });
      }
    }
    const nativeWindows = process.platform === "win32";
    // Only the platform the launch decisions read is simulated. process.platform stays real, so the
    // database and file checks keep this machine's rules (Windows has no POSIX file modes).
    if (process.env.MEX_TEST_PLATFORM) {
      const simulated = process.env.MEX_TEST_PLATFORM;
      os.platform = () => simulated;
    }
    const spawn = child.spawn;
    child.spawn = function (command, args, options) {
      if (process.env.MEX_TEST_DENY_SPAWN && args.includes("__background")) {
        throw Object.assign(new Error("spawn denied"), { code: "EPERM", syscall: "spawn" });
      }
      if (nativeWindows && ["open", "xdg-open", "rundll32.exe", "wslview"].includes(path.basename(command))) {
        return spawn(process.execPath, [process.env.MEX_TEST_BROWSER, ...args], options);
      }
      return spawn(command, args, options);
    };
    const realpathSync = fs.realpathSync;
    const deniedPath = (target) => process.env.MEX_TEST_DENY_REALPATH
      && path.resolve(String(target)).toLowerCase() === path.resolve(process.env.MEX_TEST_DENY_REALPATH).toLowerCase();
    const denyRealpath = (target) => Object.assign(new Error("EPERM: operation not permitted, realpath '" + target + "'"),
      { code: "EPERM", syscall: "realpath", path: String(target) });
    fs.realpathSync = Object.assign(function (target, options) {
      if (deniedPath(target)) throw denyRealpath(target);
      return realpathSync(target, options);
    }, { native(target, options) {
      if (deniedPath(target)) throw denyRealpath(target);
      return realpathSync.native(target, options);
    } });
    const mkdirSync = fs.mkdirSync;
    fs.mkdirSync = function (directory, options) {
      if (directory === process.env.MEX_TEST_DENY_WRITE) {
        throw Object.assign(new Error("mkdir denied"), { code: "EACCES", syscall: "mkdir" });
      }
      return mkdirSync(directory, options);
    };
    syncBuiltinESMExports();
  `);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: base, USERPROFILE: base, MEX_HOME: base, CLAUDE_CONFIG_DIR: base, CODEX_HOME: base,
    XDG_CACHE_HOME: base, LOCALAPPDATA: base, APPDATA: base, NODE_COMPILE_CACHE: join(base, "node-cache"),
    MEX_BACKGROUND: "0", MEX_OFFLINE: "1", MEX_INSTALL_AUTO: "0", MEX_TELEMETRY: "0",
    MEX_TEST_BROWSER: browser, MEX_TEST_BROWSER_LOG: browserLog,
    MEX_TEST_TTY: "1", NO_COLOR: "1", FORCE_COLOR: "0", TERM: "dumb", DISPLAY: ":0",
    PATH: [bin, process.env.PATH].join(delimiter),
  };
  for (const key of [...AGENT_VARIABLES, ...CI_VARIABLES, "SSH_CONNECTION", "SSH_TTY", "SSH_CLIENT", "CODESPACES",
    "VSCODE_REMOTE_NAME", "VSCODE_REMOTE_CONTAINERS_SESSION", "WSL_DISTRO_NAME", "WSL_INTEROP", "WAYLAND_DISPLAY", "TERM_PROGRAM", "MEX_OFF"]) {
    delete env[key];
  }

  function gitRepo(cwd = root) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env, windowsHide: true, stdio: "pipe" });
    git("init", "-q");
    writeFileSync(join(cwd, "README.md"), "# demo\n");
    git("add", "README.md");
    git("-c", "user.name=Tester", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
  }

  async function run(args: string[] = [], options: { cwd?: string; env?: NodeJS.ProcessEnv; stopAfter?: string } = {}) {
    const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, cli, ...args], {
      cwd: options.cwd ?? root, env: { ...env, ...options.env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "close");
    cleanup.push(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      await exited;
    });
    let stdout = "", stderr = "", stopped = false;
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      if (options.stopAfter && stdout.includes(options.stopAfter) && !stopped) {
        stopped = true;
        child.kill("SIGINT");
      }
    });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), CLI_TIMEOUT_MS);
    try {
      const [code, signal] = await exited;
      if (signal === "SIGKILL") throw new Error(`CLI timed out: ${stdout}\n${stderr}`);
      return { code, signal, stdout: stdout.replaceAll("\r\n", "\n"), stderr: stderr.replaceAll("\r\n", "\n") };
    } finally { clearTimeout(timeout); }
  }

  async function ui(value = "browser") {
    const result = await run(["config", "set", "ui", value]);
    expect(result.code, result.stderr).toBe(0);
  }

  function seed(caller: "agent" | "person") {
    const record = openRecord({ home, projectPath: root, isNetwork: () => false });
    try {
      const id = record.checkout(root)!.project_id;
      writeFactFile(record.location, id, "setup.json", { version: 1, last_run: new Date().toISOString(), checkout: root, caller });
      return id;
    } finally { record.close(); }
  }

  async function serve(port = 0) {
    const server = await startMachineHub({ home, port, mode: "background", env, assetRoot: null });
    cleanup.push(() => server.close());
    return server;
  }

  function count(table: "projects" | "checkouts" | "jobs") {
    const reader = openRecordReadOnly({ home });
    try { return reader?.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)?.n ?? 0; }
    finally { reader?.close(); }
  }

  function browserLinks(): URL[] {
    return existsSync(browserLog) ? readFileSync(browserLog, "utf8").trim().split("\n").map(line => new URL(line)) : [];
  }

  return { base, bin, home, root, gitRepo, seed, serve, run, ui, count, browserLinks, env };
}

function link(output: string): URL {
  const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/[^\s]*#token=[a-z\d_-]{43}[^\s]*/iu);
  expect(match, output).not.toBeNull();
  const url = new URL(match![0]);
  expect(url.searchParams.has("token")).toBe(false);
  expect(new URLSearchParams(url.hash.slice(1)).get("token")).toMatch(/^[a-z\d_-]{43}$/iu);
  return url;
}

it("D1 forwards the actual listening port over SSH after terminal setup", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  const occupant = createServer(socket => socket.destroy());
  occupant.listen(0, "127.0.0.1");
  await once(occupant, "listening");
  cleanup.push(() => new Promise<void>(done => { occupant.close(() => done()); }));
  const port = (occupant.address() as { port: number }).port;
  const server = await f.serve(port);
  const result = await f.run([], { env: { SSH_CONNECTION: "1 2 3 4", HOSTNAME: "devbox", USER: "you" } });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("MEX - repo\n");
  expect(result.stdout).toContain(`MEX moved to :${server.port} because :${port} is in use`);
  const tunnel = `ssh -L ${server.port}:127.0.0.1:${server.port} you@devbox`;
  expect(result.stdout).toContain(tunnel);
  expect(result.stdout.indexOf(tunnel)).toBeLessThan(result.stdout.indexOf(link(result.stdout).href));
  expect(f.browserLinks()).toEqual([]);
});

it("U1 a person's mex after an uninstall that kept the data puts MEX back and opens the dashboard", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  const install = await f.run(["install"]);
  expect(install.code, install.stderr).toBe(0);
  expect(readFileSync(join(f.base, "settings.json"), "utf8")).toContain("mex-hook");
  const removed = await f.run(["uninstall"]);
  expect(removed.code, removed.stderr).toBe(0);
  expect(existsSync(join(f.base, "settings.json")) && readFileSync(join(f.base, "settings.json"), "utf8").includes("mex-hook")).toBe(false);
  const agent = await f.run([], { env: { CLAUDECODE: "1" } });
  expect(agent.stdout + agent.stderr).toContain("MEX was uninstalled. Run `mex install` to bring it back.");
  const server = await f.serve();
  const result = await f.run(["hub", "--no-open"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("MEX installation:");
  expect(link(result.stdout).origin).toBe(server.origin);
  expect(readFileSync(join(f.base, "settings.json"), "utf8")).toContain("mex-hook");
  const reader = openRecordReadOnly({ home: f.home })!;
  try { expect(reader.setting("background", "uninstalled")).toBeUndefined(); } finally { reader.close(); }
});

it("D2 prints a plain loopback URL ending in slash for VS Code Remote", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  const server = await f.serve();
  const result = await f.run([], { env: { SSH_TTY: "/dev/pts/1", TERM_PROGRAM: "vscode" } });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(`MEX is ready at ${server.origin}/\n`);
  expect(link(result.stdout).origin).toBe(server.origin);
  expect(result.stdout).not.toContain("ssh -L");
  expect(f.browserLinks()).toEqual([]);
});

it("D5 uses a detectable Windows launcher in WSL and otherwise prints the link", async () => {
  const f = newFixture();
  await f.ui();
  const server = await f.serve();
  mkdirSync(join(f.root, "win-launchers"));
  const wsl = { MEX_TEST_PLATFORM: "linux", WSL_DISTRO_NAME: "Debian", PATH: "win-launchers", DISPLAY: "" };
  const missing = await f.run(["hub"], { env: wsl });
  expect(missing.code, missing.stderr).toBe(0);
  expect(link(missing.stdout).origin).toBe(server.origin);
  expect(f.browserLinks()).toEqual([]);

  writeFileSync(join(f.root, "win-launchers", "wslview"), fakeBrowser, { mode: 0o755 });
  const available = await f.run(["hub"], { env: wsl });
  expect(available.code, available.stderr).toBe(0);
  expect(available.stdout).toContain("MEX opened in your browser");
  // The launcher writes its link on its own time.
  await vi.waitFor(() => expect(f.browserLinks().map(url => url.href)).toEqual([link(available.stdout).href]), { timeout: 5_000 });
});

it("D6 can set up in the terminal and obtain a sign-in link without a display", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  await f.serve();
  const result = await f.run(["setup", "--terminal", "--no-wait"], { env: { MEX_TEST_PLATFORM: "linux", DISPLAY: "" } });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("MEX - repo");
  expect(result.stdout).toMatch(/See everything in your dashboard.*\nhttp:\/\/127\.0\.0\.1:/u);
  link(result.stdout);
  expect(f.browserLinks()).toEqual([]);
});

it("Q1 opens Intro and leaves the current repo unregistered", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  const result = await f.run([], { stopAfter: "Press Ctrl+C to stop." });
  expect(result.stdout, result.stderr).toMatch(/^● MEX opened in your browser\n/u);
  const url = link(result.stdout);
  expect(url.pathname).toBe("/");
  expect(f.browserLinks().map(opened => opened.href)).toEqual([url.href]);
  expect(new URLSearchParams(url.hash.slice(1)).has("folder")).toBe(false);
  expect(f.count("projects")).toBe(0);
});

it("Q2 opens the registered repo from a subfolder and its Setup page when unfinished", async () => {
  const f = newFixture();
  f.gitRepo();
  const subfolder = join(f.root, "src");
  mkdirSync(subfolder);
  await f.ui();
  await f.serve();
  const id = f.seed("script");
  const complete = await f.run([], { cwd: subfolder });
  expect(complete.code, complete.stderr).toBe(0);
  expect(link(complete.stdout).pathname).toBe(`/repos/${id}`);

  f.seed("person");
  const unfinished = await f.run(["setup"], { cwd: subfolder });
  expect(unfinished.code, unfinished.stderr).toBe(0);
  expect(link(unfinished.stdout).pathname).toBe(`/repos/${id}/setup`);
  f.seed("agent");
  const agentSetup = await f.run([], { cwd: subfolder });
  expect(agentSetup.code, agentSetup.stderr).toBe(0);
  expect(link(agentSetup.stdout).pathname).toBe(`/repos/${id}/setup`);
  expect(f.browserLinks().map(url => url.pathname)).toEqual([`/repos/${id}`, `/repos/${id}/setup`, `/repos/${id}/setup`]);
});

it("Q2 opens live Quick setup before the queued checkout is registered", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  await f.serve();
  const writer = openRecord({ home: f.home });
  try {
    enqueueJob(writer, { kind: "repo-setup", manual: true,
      params: { path: realPath(f.root), source: "browser", caller: "person", git: true, install: false } });
  } finally { writer.close(); }
  const result = await f.run();
  expect(result.code, result.stderr).toBe(0);
  expect(link(result.stdout).pathname).toBe("/setup/quick");
  expect(f.count("projects")).toBe(0);
});

it("Q3 encodes an unregistered folder in the fragment and omits home and drive roots", async () => {
  const f = newFixture();
  f.gitRepo();
  f.seed("agent");
  const folder = join(f.root, "new & owned");
  mkdirSync(folder);
  f.gitRepo(folder);
  await f.ui();
  await f.serve();
  for (const [cwd, expected] of [[folder, realPath(folder)], [f.base, null], [resolve(f.base, "/"), null]] as const) {
    const result = await f.run([], { cwd });
    expect(result.code, result.stderr).toBe(0);
    const url = link(result.stdout);
    expect(url.pathname).toBe("/");
    expect(new URLSearchParams(url.hash.slice(1)).get("folder")).toBe(expected);
  }
  expect(f.count("checkouts")).toBe(1);
  expect(f.browserLinks()).toHaveLength(3);
});

const original = `MEX - repo
ok No test or build commands found in config
ok Indexed 1 file
ok Git history (1 commit): no files change together often enough yet
ok Code map built: 0 files, 0 definitions
Deep analysis: needs a GitHub or GitLab remote
Deep analysis learns your team's rules from pull-request reviews and discussions, PR descriptions, reverted fixes and contributor docs.
  - no GitHub or GitLab remote, so no pull requests or reviews
  - 1 commit, so no reverted fixes
Once it's on GitHub or GitLab with some history, run \`mex learn\`. Nothing was spent.
Saved notes reach new sessions; mex note "<fact>" adds one.
Done in <elapsed> s - $0
`;

// One case per test: each starts the CLI twice, and two cases in one test ran past its time limit.
it.each([["without a TTY", { MEX_TEST_TTY: "0" }], ["in CI", { CI: "true" }]])("Q4 keeps the original terminal output %s even with browser mode", async (_, env) => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  const result = await f.run([], { env });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout.replace(/Done in \d+(?:\.\d+)? s/u, "Done in <elapsed> s")).toBe(original);
  expect(f.browserLinks()).toEqual([]);
});

it.each([["on headless Linux", { MEX_TEST_PLATFORM: "linux", DISPLAY: "" }], ["in Codespaces", { CODESPACES: "true" }]])("Q5 keeps browsers closed and forwards the URL %s", async (_, env) => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  await f.serve();
  const result = await f.run([], { env });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("MEX - repo");
  link(result.stdout);
  expect(f.browserLinks()).toEqual([]);
});

it("Q6 lets a local agent set up for free, opens Setup once and keeps the credential out of agent output", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  await f.serve();
  const paid = join(f.base, "paid-started");
  const env = { CODEX_THREAD_ID: "agent", MEX_TEST_TTY: "0", MEX_TEST_FAKE_OFFER: paid };
  const first = await f.run(["--no-wait"], { env });
  expect(first.code, first.stderr).toBe(0);
  expect(first.stdout).toContain("Opened MEX setup in the person's browser");
  expect(first.stdout).toContain("don't click for them");
  expect(first.stdout).not.toContain("#token=");
  expect(f.count("checkouts")).toBe(1);
  expect(f.browserLinks()).toHaveLength(1);
  expect(f.browserLinks()[0]!.pathname).toMatch(/^\/repos\/[gf]-[a-f\d]{24}\/setup$/u);
  // M2: the agent's free setup leaves the Deep analysis offer for the person, on Setup and Home.
  const repoId = f.browserLinks()[0]!.pathname.split("/")[2]!;
  const setupReader = openRecordReadOnly({ home: f.home })!;
  try {
    const repo = readRepoSetup(setupReader, undefined, recordLocation({ home: f.home, create: false }), repoId, Date.now(), f.env);
    expect(repo?.learnDeeper).toBeUndefined();
    expect(repo?.offerRevision).toBeTruthy();
  } finally { setupReader.close(); }

  const second = await f.run(["setup", "--no-wait"], { env });
  expect(second.code, second.stderr).toBe(0);
  link(second.stdout);
  expect(f.browserLinks()).toHaveLength(1);
  expect(existsSync(paid)).toBe(false);
  const reader = openRecordReadOnly({ home: f.home })!;
  try {
    expect(reader.get("SELECT id FROM jobs WHERE kind='learn-deeper'")).toBeUndefined();
    // --no-wait leaves the existing setup job to check the saved notes once
    // these three reads finish. A second start must not duplicate any work.
    const manual = reader.all<{ id: string; kind: string; state: string; checkpoint: string }>(
      "SELECT jobs.id,kind,state,checkpoint FROM jobs JOIN settings ON settings.key=jobs.id WHERE settings.scope='manual-job'");
    expect(manual.map(row => row.kind).sort()).toEqual(["code-facts", "file-index", "graph-build", "repo-setup"]);
    const setup = manual.find(row => row.kind === "repo-setup")!;
    expect(setup.state).toBe("queued");
    const checkpoint = JSON.parse(setup.checkpoint);
    expect(checkpoint.next).toBe("children");
    expect(checkpoint.jobs.map(({ id }: { id: string }) => id).sort())
      .toEqual(manual.filter(row => row !== setup).map(row => row.id).sort());
  } finally { reader.close(); }
});

it("Q7 prints only the tunnel and credential for a remote non-TTY agent", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  const server = await f.serve();
  const result = await f.run([], { env: { CLAUDECODE: "1", MEX_TEST_TTY: "0", SSH_CLIENT: "1 2 3", HOSTNAME: "devbox", USER: "you" } });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe(`ssh -L ${server.port}:127.0.0.1:${server.port} you@devbox\n${link(result.stdout).href}\n`);
  expect(result.stderr).toBe("");
  expect(f.browserLinks()).toEqual([]);
  expect(f.count("checkouts")).toBe(0);
});

it("Q8 gives the sign-in link and outside-sandbox command after an immediate browser failure", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  await f.serve();
  const result = await f.run([], { env: { CLAUDECODE: "1", MEX_TEST_BROWSER_STATUS: "1" } });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("MEX couldn’t open a browser here.");
  expect(result.stdout).toContain("Run `mex` in a terminal outside the sandbox.");
  expect(link(result.stdout).href).toBe(f.browserLinks()[0]!.href);
});

it("Q8 explains a home the sandbox won't let MEX read, when no saved setting picks the dashboard", async () => {
  const f = newFixture();
  f.gitRepo();
  const result = await f.run([], { env: { CODEX_THREAD_ID: "agent", MEX_TEST_DENY_REALPATH: f.base } });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("MEX couldn’t write to its home folder here.\nRun `mex` in a terminal outside the sandbox.\n");
  expect(result.stderr).not.toContain("EPERM");
});

it("Q8 explains a refused home write without exposing an error stack", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  const result = await f.run([], { env: { CODEX_THREAD_ID: "agent", MEX_TEST_DENY_WRITE: f.home } });
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("MEX couldn’t write to its home folder here.\nRun `mex` in a terminal outside the sandbox.\n");
  expect(f.browserLinks()).toEqual([]);
});

it("Q8 keeps the foreground link after a refused background process start", async () => {
  const f = newFixture();
  await f.ui();
  const result = await f.run(["hub", "--no-open"], {
    env: { MEX_BACKGROUND: "", MEX_TEST_DENY_SPAWN: "1" }, stopAfter: "Press Ctrl+C to stop.",
  });
  expect(result.stdout, result.stderr).toContain("MEX couldn’t start its background process here.");
  expect(result.stdout).toContain("Run `mex` in a terminal outside the sandbox.");
  expect(result.stdout).toContain("Running from this terminal.");
  link(result.stdout);
  expect(f.browserLinks()).toEqual([]);
});

it("Q9 both terminal flags keep the browser preference and show a dashboard link", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  await f.serve();
  for (const args of [["--terminal", "--no-wait"], ["setup", "--terminal", "--no-wait"]]) {
    const result = await f.run(args);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("MEX - repo");
    expect(result.stdout).toContain("or just type mex");
    link(result.stdout);
    expect((await f.run(["config", "get", "ui"])).stdout).toBe("browser\n");
  }
  expect(f.browserLinks()).toEqual([]);

  await f.ui("terminal");
  const saved = await f.run(["--no-wait"]);
  expect(saved.code, saved.stderr).toBe(0);
  expect(saved.stdout).toContain("MEX - repo");
  expect(saved.stdout).not.toContain("#token=");
  expect(f.browserLinks()).toEqual([]);
});

it("Q11 serves the page within 3 seconds of typing mex", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.ui();
  f.seed("person");
  const started = performance.now();
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(f.base, "preload.mjs")).href, cli], {
    cwd: f.root, env: f.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  cleanup.push(async () => {
    if (child.exitCode === null) { const closed = once(child, "close"); child.kill("SIGKILL"); await closed; }
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  const url = await new Promise<URL>((done, fail) => {
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => fail(new Error("No link after 10 s: " + stdout + stderr)), 10_000);
    child.stdout.on("data", chunk => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+/u);
      if (match) { clearTimeout(timer); done(new URL(match[0])); }
    });
  });
  const page = await fetch(new URL("/", url));
  const html = await page.text();
  const elapsed = performance.now() - started;
  expect(page.status).toBe(200);
  expect(html).toMatch(/<div id="root">/u);
  expect(elapsed, `page served after ${Math.round(elapsed)} ms`).toBeLessThan(3_000);
});

it("Q10 keeps hub hidden and opens the dashboard even with terminal selected", async () => {
  const f = newFixture();
  await f.ui("terminal");
  await f.serve();
  const help = await f.run(["--help"]);
  expect(help.stdout).not.toMatch(/^\s+hub\s/mu);
  const result = await f.run(["hub"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("MEX opened in your browser");
  expect(f.browserLinks().map(url => url.href)).toEqual([link(result.stdout).href]);
});

it("Q10 opens the dashboard, not the 0.8 Hub, for a repo with a ROUTER file", async () => {
  const f = newFixture();
  f.gitRepo();
  mkdirSync(join(f.root, ".mex"));
  writeFileSync(join(f.root, ".mex", "ROUTER.md"), "# 0.8 router\n");
  await f.ui();
  await f.serve();
  const result = await f.run(["hub", "--no-open"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout + result.stderr).not.toMatch(/0\.8 Hub|Project Hub|setup wizard/u);
  link(result.stdout);
  expect(f.browserLinks()).toEqual([]);
});

it("bare mex opens the dashboard by default, and a script keeps the terminal output", async () => {
  const f = newFixture();
  f.gitRepo();
  await f.serve();
  const opened = await f.run([]);
  expect(opened.code, opened.stderr).toBe(0);
  expect(opened.stdout).toMatch(/^● MEX opened in your browser\n/u);
  expect(f.browserLinks().map(url => url.href)).toEqual([link(opened.stdout).href]);
  expect((await f.run(["config", "get", "ui"])).stdout).toBe("browser\n");

  const script = await f.run([], { env: { MEX_TEST_TTY: "0" } });
  expect(script.code, script.stderr).toBe(0);
  expect(script.stdout.replace(/Done in \d+(?:\.\d+)? s/u, "Done in <elapsed> s")).toBe(original);
  expect(script.stderr).toBe("");
  expect(f.browserLinks()).toHaveLength(1);
});
