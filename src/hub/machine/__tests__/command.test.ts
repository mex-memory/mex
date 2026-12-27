import { getEventListeners, once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRecord } from "../../../record/index.js";
import type { BrowserLaunch } from "../../browser.js";
import { frontDoor } from "../../front-door.js";
import { BACKGROUND_WAIT_MS, findLiveHub, launchMachineHub, runMachineHub, waitForHub, type MachineHubCommandOptions } from "../command.js";
import { startMachineHub, type RunningMachineHub } from "../serve.js";

const TERMINAL_MESSAGE = "Running from this terminal";

describe("runMachineHub", () => {
  let home: string;
  let controller: AbortController;
  let command: ReturnType<typeof launch> | undefined;
  let existingHub: RunningMachineHub | undefined;
  let occupant: Server | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "mex-hub-command-"));
    controller = new AbortController();
    command = undefined;
    existingHub = undefined;
    occupant = undefined;
    vi.stubEnv("MEX_OFF", undefined);
    vi.stubEnv("MEX_BACKGROUND", undefined);
    storePreferredPort(41940);
  });

  afterEach(async () => {
    try {
      if (command) {
        await command.ready;
        if (controller.signal.aborted && getEventListeners(controller.signal, "abort").length > 0) {
          // Release a listener that was registered after the pre-aborted signal fired.
          controller.signal.dispatchEvent(new Event("abort"));
        } else {
          controller.abort();
        }
        await command.finished;
      }
    } finally {
      try {
        const server = occupant;
        const closing = [existingHub?.close()];
        if (server?.listening) {
          closing.push(new Promise<void>((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
          }));
        }
        await Promise.all(closing);
      } finally {
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  function storePreferredPort(port: number): void {
    const writer = openRecord({ home, cache: home, isNetwork: () => false });
    try {
      writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES('hub','port',?)").run(String(port));
    } finally {
      writer.close();
    }
  }

  function launch(overrides: Pick<MachineHubCommandOptions, "env" | "foreground"> = {}) {
    let announceTerminal!: (stage: "terminal") => void;
    const terminalReady = new Promise<"terminal">((resolve) => { announceTerminal = resolve; });
    const out = vi.fn((line: string) => {
      if (line.startsWith(TERMINAL_MESSAGE)) announceTerminal("terminal");
    });
    const open = vi.fn<(_url: string) => BrowserLaunch>(() => "opened");
    const ensure = vi.fn(() => {});
    const finished = runMachineHub({
      home, cache: home, openBrowser: true, ensure, waitMs: 300, signal: controller.signal,
      env: {}, out, open, ...overrides,
      door: frontDoor({ env: overrides.env ?? {}, platform: "darwin", stdinTTY: true, stdoutTTY: true }),
    });
    const ready = Promise.race([terminalReady, finished.then(() => "returned" as const)]);
    const run = { ready, finished, open, ensure, lines: () => out.mock.calls.map(([line]) => line) };
    command = run;
    return run;
  }

  function printedLink(lines: readonly string[]): URL {
    const link = lines.join("\n").match(/http:\/\/127\.0\.0\.1:\d+\/[^\s]*#token=[^\s]+/u)?.[0];
    if (!link) throw new Error("The command did not print a loopback sign-in link.");
    return new URL(link);
  }

  it("A5 falls back to the terminal if the background does not start, then stops on abort", async () => {
    const run = launch();
    expect(await run.ready).toBe("terminal");

    expect(run.ensure.mock.calls).toEqual([[expect.objectContaining({ home, force: true })]]);
    const lines = run.lines();
    expect(lines.join("\n")).toContain(TERMINAL_MESSAGE);
    const link = printedLink(lines);
    expect(link.hash).toMatch(/^#token=[A-Za-z0-9_-]{43}$/);
    expect(run.open.mock.calls).toEqual([[link.href]]);

    controller.abort();
    await run.finished;
  });

  it("without a terminal, waits for a background process that is slower than the terminal budget", async () => {
    let started: Promise<RunningMachineHub> | undefined;
    const ensure = vi.fn(() => {
      started = new Promise(resolve => setTimeout(resolve, BACKGROUND_WAIT_MS + 500))
        .then(() => startMachineHub({ home, cache: home, port: 0, assetRoot: null, mode: "background", env: {} }));
    });
    const launched = await launchMachineHub({ home, cache: home, env: {}, ensure, noTerminalServer: true });
    existingHub = await started;
    expect(launched).toMatchObject({ mode: "background", port: existingHub!.port });
    expect(launched.terminal).toBeUndefined();
  }, 15_000);

  it("prints an SSH forwarding command and does not open a browser over SSH", async () => {
    const run = launch({ foreground: true, env: { SSH_CONNECTION: "1 2 3 4" } });
    expect(await run.ready).toBe("terminal");

    const lines = run.lines();
    const { port } = printedLink(lines);
    expect(lines.join("\n")).toContain("ssh -L " + port + ":127.0.0.1:" + port + " <server>");
    expect(run.open).not.toHaveBeenCalled();
  });

  it("reuses a live Hub for this home and returns without a stop signal", async () => {
    existingHub = await startMachineHub({ home, cache: home, port: 0, assetRoot: null, mode: "background", env: {} });
    storePreferredPort(existingHub.port);

    const run = launch();
    expect(await run.ready).toBe("returned");
    await run.finished;

    const lines = run.lines();
    expect(lines).toContain("  " + existingHub.origin + "/");
    expect(lines.join("\n")).not.toContain(TERMINAL_MESSAGE);
    expect(run.ensure).not.toHaveBeenCalled();
    expect(controller.signal.aborted).toBe(false);
  });

  it("A1 reports the new port when the stored preferred port is occupied", async () => {
    occupant = createServer((socket) => socket.destroy());
    occupant.listen(0, "127.0.0.1");
    await once(occupant, "listening");
    const address = occupant.address();
    if (!address || typeof address === "string") throw new Error("Expected an occupied TCP port.");
    storePreferredPort(address.port);

    const run = launch({ foreground: true });
    expect(await run.ready).toBe("terminal");

    const lines = run.lines();
    const { port } = printedLink(lines);
    expect(Number(port)).not.toBe(address.port);
    expect(lines.join("\n")).toContain("MEX moved to :" + port + " because :" + address.port + " is in use by another program.");
    expect(occupant.listening).toBe(true);
    expect(occupant.address()).toEqual(address);
  });

  it("A4 identifies another home on an explicit port and keeps both sign-in links isolated", async () => {
    const other = join(home, "other-home");
    existingHub = await startMachineHub({ home: other, cache: home, port: 0, assetRoot: null, mode: "background" });
    const launch = await launchMachineHub({ home, cache: home, port: existingHub.port, env: {} });
    try {
      expect(launch).toMatchObject({
        home: { path: realpathSync(home), isDefault: false }, mode: "terminal",
        portMove: { from: existingHub.port, reason: "other-home" },
      });
      expect(launch.port).not.toBe(existingHub.port);
      expect(launch.terminal?.homeId).not.toBe(existingHub.homeId);
      expect(launch.origin).toBe(`http://127.0.0.1:${launch.port}`);
      const link = new URL(launch.buildSignInLink("/setup?repo=test#folder=%2Ftmp%2Fexample&token=ignored"));
      expect(link.pathname + link.search).toBe("/setup?repo=test");
      expect(() => launch.buildSignInLink("//elsewhere.example/")).toThrow();
      const fragment = new URLSearchParams(link.hash.slice(1));
      expect(fragment.getAll("token")).toEqual([expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u)]);
      expect(fragment.get("folder")).toBe("/tmp/example");
      const token = fragment.get("token");
      const exchange = (origin: string) => fetch(origin + "/api/v1/session/bootstrap", {
        method: "POST",
        headers: { origin, "content-type": "application/json", connection: "close" },
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(5_000),
      });
      expect((await exchange(existingHub.origin)).status).toBe(401);
      expect((await exchange(launch.origin)).status).toBe(201);
    } finally { await launch.terminal?.close(); }
  });

  it.each(["MEX_OFF=1", "MEX_BACKGROUND=0", "mex off --all"])("opens from the terminal with %s and starts nothing in the background", async (how) => {
    const [name, value] = how.split("=");
    if (!value) {
      const writer = openRecord({ home, cache: home });
      try { writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('global','enabled','false')").run(); } finally { writer.close(); }
    }
    const ensure = vi.fn();
    const opened = await launchMachineHub({ home, cache: home, env: value ? { [name!]: value } : {}, ensure });
    try {
      expect(opened.mode).toBe("terminal");
      expect(ensure).not.toHaveBeenCalled();
      // Longer than one pass of the check that closes the page after an uninstall.
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(opened.terminal!.stopped.aborted).toBe(false);
    } finally { await opened.terminal?.close(); }
  });

  it("says how to come back after an uninstall", async () => {
    const writer = openRecord({ home, cache: home });
    try { writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background','uninstalled','true')").run(); } finally { writer.close(); }
    await expect(launchMachineHub({ home, cache: home, env: {} })).rejects.toThrow("MEX was uninstalled. Run `mex install`");
  });

  it("observes a missing dashboard address without initializing the home", async () => {
    const absent = join(home, "absent");
    await expect(findLiveHub({ home: absent, cache: home }, "unknown")).resolves.toBeUndefined();
    expect(existsSync(absent)).toBe(false);
  });

  it("prints a sign-in link that can be exchanged exactly once at the running Hub", async () => {
    const run = launch({ foreground: true });
    expect(await run.ready).toBe("terminal");
    const link = printedLink(run.lines());
    const token = new URLSearchParams(link.hash.slice(1)).get("token");
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const exchange = () => fetch(new URL("/api/v1/session/bootstrap", link), {
      method: "POST",
      headers: { origin: link.origin, "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ token }),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    const first = await exchange();
    expect(first.status).toBe(201);
    expect(first.headers.get("set-cookie")).toBeTruthy();
    expect(await first.json()).toMatchObject({ csrfToken: expect.any(String) });

    const replay = await exchange();
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ code: "UNAUTHORIZED" });
  });

  // Regression: A stop signal that aborts before terminal startup leaves the command waiting for another event.
  it("honors a stop signal that has already aborted", async () => {
    controller.abort();
    const run = launch({ foreground: true });
    await run.ready;

    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    await run.finished;
  });
});

it("bounds the entire background wait including probes and polling pauses", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  try {
    const failedProbe = vi.fn((timeout: number) =>
      new Promise<undefined>((resolve) => setTimeout(resolve, timeout, undefined)));
    const start = performance.now();
    const result = waitForHub(BACKGROUND_WAIT_MS, failedProbe);
    await vi.runAllTimersAsync();
    expect(await result).toBeUndefined();
    expect(performance.now() - start).toBe(BACKGROUND_WAIT_MS);
    expect(failedProbe.mock.calls.map(([timeout]) => timeout)).toEqual([300, 300, 300, 300, 300, 250]);
  } finally { vi.useRealTimers(); }
});

it("stops polling when the terminal fallback is ready during a probe", async () => {
  const fallback = new AbortController();
  const find = vi.fn(async () => {
    fallback.abort();
    return undefined;
  });
  expect(await waitForHub(BACKGROUND_WAIT_MS, find, fallback.signal)).toBeUndefined();
  expect(find).toHaveBeenCalledTimes(1);
});
