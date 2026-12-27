import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dashboardNotRunningLine, frontDoor, frontDoorLines, landingPath, launchPermissionMessage, outsideSandboxLine, type FrontDoor } from "../front-door.js";
import type { SetupStatus } from "@mex/hub-contracts/machine";
import type { MachineHubLaunch } from "../machine/command.js";

describe("dashboard landing", () => {
  const cwd = "/work/a & b";
  const start = { cwd, canSetUpHere: true, hasRepos: true };
  const repo = { id: "g-repo", setup: { steps: [], questions: [] } };
  const page = "/repos/g-repo";

  it("offers only Home when there are no repos or setup is refused here", () => {
    expect(landingPath({ ...start, hasRepos: false })).toBe("/");
    expect(landingPath({ ...start, canSetUpHere: false, repo })).toBe("/");
    const folderHint = landingPath(start);
    expect(folderHint).toBe("/#folder=%2Fwork%2Fa+%26+b");
  });

  it.each(["queued", "running", "paused", "failed", "cancelled", "done"] as const)(
    "opens Home after local setup when optional Deep analysis is %s", state => {
      const step = { kind: "learn-deeper" as const, jobId: "run", label: "Deep analysis", scope: null, state,
        startedAt: "2026-12-18T00:00:00.000Z", finishedAt: null };
      const setup = { ...repo.setup, steps: [{ ...step, kind: "file-index" as const, state: "done" as const }, step] };
      expect(landingPath({ ...start, repo: { ...repo, setup } })).toBe(page);
    },
  );

  it("uses the dashboard's rule for unfinished setup", () => {
    expect(landingPath({ ...start, repo })).toBe(page);
    expect(landingPath({ ...start, repo: { ...repo, setup: null } })).toBe(page + "/setup");
    for (const change of [
      { offerRevision: "rev" },
      { learnDeeper: { state: "offered" } },
      { questions: [{ outcome: undefined }] },
      { steps: [{ kind: "graph-build", state: "running" }] },
      { steps: [{ kind: "file-index", state: "cancelled" }, { kind: "learn-deeper", state: "done" }] },
    ] as const) {
      const setup = { ...repo.setup, ...change } as SetupStatus;
      expect(landingPath({ ...start, repo: { ...repo, setup } })).toBe(page + "/setup");
      expect(landingPath({ ...start, repo: { ...repo, setup: { ...setup, missingCheckout: true } } })).toBe(page);
    }
  });
});

describe("dashboard caller", () => {
  const terminal = { stdinTTY: true, stdoutTTY: true, platform: "linux" as const };
  it.each([
    [{ DISPLAY: ":0" }, "person", "local", false],
    [{ WAYLAND_DISPLAY: "wayland-0" }, "person", "local", false],
    [{}, "person", "headless", false],
    [{ SSH_CONNECTION: "1 2 3 4", DISPLAY: ":0" }, "person", "ssh", false],
    [{ SSH_CLIENT: "1 2 3", TERM_PROGRAM: "vscode" }, "person", "forwarded", false],
    [{ VSCODE_REMOTE_NAME: "dev-container" }, "person", "forwarded", false],
    [{ CODESPACES: "true", DISPLAY: ":0" }, "person", "forwarded", false],
    [{ WSL_DISTRO_NAME: "Debian" }, "person", "local", true],
    [{ CI: "true", DISPLAY: ":0" }, "script", "local", false],
    [{ CLAUDECODE: "1", SSH_TTY: "/dev/pts/1" }, "agent", "ssh", false],
    [{ CODEX_THREAD_ID: "test", DISPLAY: ":0" }, "agent", "local", false],
  ] as const)("classifies %j", (env, caller, connection, wsl) => {
    expect(frontDoor({ ...terminal, env })).toMatchObject({ caller, connection, wsl });
  });
  it("uses both terminal streams and validates the target it prints", () => {
    expect(frontDoor({ ...terminal, stdoutTTY: false, env: {} }).caller).toBe("script");
    expect(frontDoor({ ...terminal, env: { SSH_TTY: "x", HOSTNAME: "devbox", USER: "you" } }).sshTarget).toBe("you@devbox");
    expect(frontDoor({ ...terminal, env: { SSH_TTY: "x", HOSTNAME: "devbox", USER: "bad;name" } }).sshTarget).toBe("devbox");
    expect(frontDoor({ ...terminal, env: { SSH_TTY: "x", HOSTNAME: "-invalid" } }).sshTarget).toBe("<server>");
  });
});

describe("plain terminal output", () => {
  const origin = "http://127.0.0.1:41917";
  // A sample link only. The CLI creates the live token for each invocation.
  const link = origin + "/#token=EXAMPLE_SIGN_IN_TOKEN";
  const launch: MachineHubLaunch = {
    port: 41917, origin, mode: "background", home: { path: "/home/you/.mex", isDefault: true }, buildSignInLink: () => link,
  };
  const local: FrontDoor = { caller: "person", connection: "local", wsl: false, sshTarget: "you@devbox" };
  const ssh: FrontDoor = { ...local, connection: "ssh" };
  const remote: FrontDoor = { ...local, connection: "forwarded" };
  const agent: FrontDoor = { ...local, caller: "agent" };
  const output = (door: FrontDoor, options?: Parameters<typeof frontDoorLines>[3], facts?: Partial<MachineHubLaunch>) =>
    frontDoorLines({ ...launch, ...facts }, door, link, options).join("\n");

  it.each([
    ["local browser", output(local, { browser: "opened" })],
    ["SSH", output(ssh)],
    ["editor forwarding and Codespaces", output(remote)],
    ["Linux without a display", output({ ...local, connection: "headless" })],
    ["WSL without Windows launcher", output({ ...local, wsl: true }, { browser: "unavailable" })],
    ["agent browser opened", output(agent, { browser: "opened" })],
    ["remote agent", output({ ...ssh, caller: "agent" })],
    ["agent browser refused", output(agent, { browser: "failed" })],
    ["end of terminal setup", output(local, { terminalSetup: true })],
    ["end of terminal setup run by an agent", output(agent, { terminalSetup: true })],
    ["explicit hub run from a script", output({ ...local, caller: "script" })],
    ["background restart and custom home", output(local, { browser: "opened" }, { replacement: "stopped", home: { path: "/work/mex-data", isDefault: false } })],
    ["background start failed, port moved and terminal fallback", output(local, { backgroundFailed: true }, {
      mode: "terminal", portMove: { from: 41916, reason: "other-program" }, terminal: {} as MachineHubLaunch["terminal"],
    })],
    ["home write refused", [launchPermissionMessage({ code: "EACCES", syscall: "mkdir" }), outsideSandboxLine()].join("\n")],
    ["listen refused", [launchPermissionMessage(new Error("bind failed", { cause: Object.assign(new Error(), { code: "EPERM", syscall: "listen" }) })), outsideSandboxLine()].join("\n")],
  ])("prints %s without colour", (_name, lines) => {
    expect(lines).toMatchSnapshot();
  });
});

describe("bare mex without a terminal", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "dist", "cli.js");
  let sandbox: string;
  beforeEach(() => { sandbox = mkdtempSync(join(tmpdir(), "mex-front-door-")); });
  afterEach(() => { rmSync(sandbox, { recursive: true, force: true }); });

  function run(args: string[], extra: NodeJS.ProcessEnv) {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    for (const name of ["MEX_HOME", "MEX_OFF", "CLAUDECODE", "CODEX_THREAD_ID", "CI", "GITHUB_ACTIONS", "AI_AGENT"]) delete env[name];
    // No agent, GitHub or terminal tools on the path, and the background process switched off.
    Object.assign(env, {
      HOME: sandbox, USERPROFILE: sandbox, CLAUDE_CONFIG_DIR: join(sandbox, ".claude"), CODEX_HOME: join(sandbox, ".codex"),
      PATH: dirname(process.execPath), MEX_BACKGROUND: "0", MEX_SETUP_BACKGROUND_AGENTS: "0", NO_COLOR: "1", ...extra,
    });
    return spawnSync(process.execPath, [cli, ...args], {
      cwd: sandbox, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input: "", timeout: 20_000, windowsHide: true,
    });
  }

  it.each([
    ["an agent runs bare mex", [], { CLAUDECODE: "1" }],
    ["a Codex agent runs bare mex", [], { CODEX_THREAD_ID: "test" }],
    ["an agent opens the dashboard by name", ["hub", "--no-open"], { CLAUDECODE: "1" }],
  ])("ends with one plain line when %s and the background process is off", (_name, args, env) => {
    const started = Date.now();
    const result = run(args, env);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.stdout.trim()).toBe(dashboardNotRunningLine());
    expect(result.stdout).not.toContain("#token=");
  }, 25_000);

  it("leaves explicit subcommands alone", () => {
    const result = run(["--version"], { CLAUDECODE: "1" });
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("dashboard");
  }, 25_000);
});
