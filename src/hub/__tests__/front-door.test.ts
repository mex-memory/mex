import { describe, expect, it } from "vitest";
import { frontDoor, frontDoorLines, landingPath, launchPermissionMessage, outsideSandboxLine, type FrontDoor } from "../front-door.js";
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

  it("uses the dashboard's rule for unfinished setup", () => {
    expect(landingPath({ ...start, repo })).toBe(page);
    expect(landingPath({ ...start, repo: { ...repo, setup: null } })).toBe(page + "/setup");
    for (const change of [
      { offerRevision: "rev" },
      { learnDeeper: { state: "offered" } },
      { questions: [{ outcome: undefined }] },
      { steps: [{ state: "running" }] },
    ] as const) {
      const setup = { ...repo.setup, ...change } as NonNullable<NonNullable<Parameters<typeof landingPath>[0]["repo"]>["setup"]>;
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
