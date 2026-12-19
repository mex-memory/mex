import { cliEntryPath } from "../../hooks/shim/launcher.js";
import { openRecord, openRecordReadOnly } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { backgroundUninstalled } from "../../record/background-stop.js";
import {
  backgroundAllowed, backgroundSettings, ensureBackground as ensureLaunched, readBackgroundLease, type EnsureOptions, type EnsureResult,
} from "../../record/background-lease.js";
import { identifyBackgroundHelper } from "../../record/process-identity.js";
import { displayPath } from "../../record/project.js";
import { VERSION } from "../../version.js";
import { openDashboardBrowser, type BrowserLaunch } from "../browser.js";
import { dashboardNotRunningLine, frontDoor, frontDoorLines, launchPermissionMessage, outsideSandboxLine, type FrontDoor } from "../front-door.js";
import type { RunningMachineHub } from "./serve.js";
import {
  clearBoundForPid, ensureHomeId, isDefaultHome, keepHubOpen, LAUNCH_KEEPALIVE_MS, mintBootstrap,
  preferredPort, probeHello, readBound, type BoundHub, type HubMode, type PortMove,
} from "./state.js";

/**
 * `mex hub`: find this home's Hub (or ask the background process to start it), mint a
 * one-time sign-in link, print it, and open the browser when that makes sense. Falls back
 * to serving from this terminal if the background process cannot answer in time.
 */

/** Leaves about a second of the 3-second target for the command, the page and a terminal fallback. */
export const BACKGROUND_WAIT_MS = 2_000;
/**
 * Run by an agent or a script there is no terminal to fall back to, so giving up early only fails.
 * A cold background process can take over 3 s to answer on Windows.
 */
export const NO_TERMINAL_WAIT_MS = 10_000;
const POLL_MS = 50;

/** The dashboard always asks with `force`, so the job runner's full "is work waiting" check never runs here. */
function ensureBackground(options: EnsureOptions): EnsureResult {
  return ensureLaunched({ ...options, force: true }, () => true);
}
const IDENTITY_WAIT_MS = 900;

export interface MachineHubLaunchOptions extends LocationOptions {
  readonly port?: number;
  /** Serve from this terminal without asking the background process. */
  readonly foreground?: boolean;
  /** Without a terminal nobody can stop a dashboard served from this process, so never start one. */
  readonly noTerminalServer?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly entry?: string;
  /** Test seams. */
  readonly ensure?: (options: EnsureOptions) => EnsureResult | void;
  readonly waitMs?: number;
}

export interface MachineHubCommandOptions extends MachineHubLaunchOptions {
  readonly openBrowser: boolean;
  readonly door?: FrontDoor;
  readonly cwd?: string;
  readonly firstAgentRepo?: string;
  readonly terminalSetup?: boolean;
  readonly out?: (line: string) => void;
  readonly open?: (url: string) => BrowserLaunch | Promise<BrowserLaunch>;
  readonly signal?: AbortSignal;
}

export interface FoundHub {
  readonly port: number;
  readonly mode: HubMode;
  readonly portMove?: PortMove;
}

export interface MachineHubLaunch extends FoundHub {
  readonly origin: string;
  readonly home: { readonly path: string; readonly isDefault: boolean };
  readonly replacement?: "stopped" | "older-version";
  readonly terminal?: RunningMachineHub;
  /** Build a URL for a dashboard path using this launch's single-use token. */
  buildSignInLink(path?: string): string;
}

/** The dashboard is not running and this process may not serve it. */
export class MachineHubNotRunning extends Error {
  constructor() { super(dashboardNotRunningLine()); this.name = "MachineHubNotRunning"; }
}

export async function launchMachineHub(options: MachineHubLaunchOptions = {}): Promise<MachineHubLaunch> {
  const env = options.env ?? process.env;
  const location: LocationOptions = { home: options.home, cache: options.cache, isNetwork: options.isNetwork };
  const writer = openRecord(location);
  let home: string, homeId: string, preferred: number, token: string, bound: BoundHub | undefined, allowed: boolean;
  try {
    if (backgroundUninstalled(writer)) throw new Error("MEX was uninstalled. Run `mex install` to bring it back.");
    // With MEX off nothing runs in the background, but a person can still open the dashboard from this terminal.
    allowed = backgroundAllowed(writer, env);
    home = writer.location.home;
    homeId = ensureHomeId(writer);
    preferred = options.port ?? preferredPort(writer);
    keepHubOpen(writer, Date.now() + LAUNCH_KEEPALIVE_MS);
    token = mintBootstrap(writer);
    bound = readBound(writer);
  } finally {
    writer.close();
  }

  const start = performance.now();
  const hello = bound?.homeId === homeId ? await probeHello(bound.port) : undefined;
  let found = matchingHub(bound, hello, homeId);
  let terminal: RunningMachineHub | undefined;
  let replacement: MachineHubLaunch["replacement"];
  if (!found && allowed && !options.foreground && options.port === undefined) {
    const stale = await recoverStoppedHelper(location, home, homeId, bound, hello, options.entry);
    if (stale === "recovered") replacement = "stopped";
    if (stale !== "unknown") {
      const handover = bound?.mode === "background" && hello?.homeId === homeId && hello.version === bound.version
        && bound.version !== VERSION ? { pid: bound.pid, version: bound.version } : undefined;
      const result = (options.ensure ?? ensureBackground)({
        ...location, force: true, env: options.env, entry: options.entry, handover,
      });
      if (result === undefined || result.started || result.reason === "starting" || result.reason === "running") {
        const budget = options.waitMs ?? (options.noTerminalServer ? NO_TERMINAL_WAIT_MS : BACKGROUND_WAIT_MS);
        const remaining = budget - (performance.now() - start);
        const probe = (timeout: number) => findLiveHub(location, homeId, timeout);
        found = await waitForHub(remaining, probe);
        if (!found && !options.noTerminalServer && options.waitMs === undefined) {
          // On a cold start the helper may become ready while the fallback server
          // modules are loading. Use it immediately, without delaying fallback.
          const loading = new AbortController();
          try {
            found = await Promise.race([
              import("./serve.js").then(() => undefined),
              waitForHub(BACKGROUND_WAIT_MS, probe, loading.signal),
            ]);
          } finally {
            loading.abort();
          }
        }
      }
      if (found?.mode === "background" && !replacement && (handover || (result?.started && result.replacing))) {
        replacement = "older-version";
      }
    }
  }
  if (!found && options.noTerminalServer && !options.foreground) throw new MachineHubNotRunning();
  if (!found) {
    // The import is already cached when a slow background launch fell back here.
    const { MachineHubAlreadyRunning, startMachineHub } = await import("./serve.js");
    try {
      terminal = await startMachineHub({ ...location, mode: "terminal", port: preferred, env });
      found = { port: terminal.port, mode: "terminal", ...(terminal.portMove ? { portMove: terminal.portMove } : {}) };
    } catch (error) {
      if (!(error instanceof MachineHubAlreadyRunning)) throw error;
      found = await findLiveHub(location, homeId);
      if (!found) throw error;
    }
  }

  const origin = `http://127.0.0.1:${found.port}`;
  return {
    ...found, origin, home: { path: displayPath(home), isDefault: isDefaultHome(home, env) },
    ...(replacement ? { replacement } : {}), ...(terminal ? { terminal } : {}),
    buildSignInLink(path = "/") {
      const url = new URL(path, origin);
      if (url.origin !== origin) throw new Error("A MEX sign-in link must stay on the dashboard.");
      const fragment = new URLSearchParams(url.hash.slice(1));
      fragment.delete("token");
      url.hash = new URLSearchParams([["token", token], ...fragment]).toString();
      return url.href;
    },
  };
}

export async function runMachineHub(options: MachineHubCommandOptions): Promise<number> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((line: string) => console.log(line));
  const door = options.door ?? frontDoor({ env });
  // Load the setup readers while the background process is starting. Home remains available
  // if the repo reader or its dependencies cannot load.
  const landing = import("../landing.js").catch(() => undefined);
  let backgroundFailed = false;
  let launch: MachineHubLaunch;
  try {
    launch = await launchMachineHub({
      ...options,
      ensure: settings => {
        const result = (options.ensure ?? ensureBackground)(settings);
        backgroundFailed = result?.started === false && result.reason === "failed";
        return result;
      },
    });
  } catch (error) {
    if (error instanceof MachineHubNotRunning) {
      out(error.message);
      return 0;
    }
    const message = launchPermissionMessage(error);
    if (!message) throw error;
    out(message);
    out(outsideSandboxLine());
    return 1;
  }

  const { terminal } = launch;
  try {
    let path = "/";
    // An unavailable repo view can still be reached from the dashboard's Home.
    try { path = (await landing)?.readLanding({ ...options, home: launch.home.path }, options.cwd ?? process.cwd(), env, options.firstAgentRepo).path ?? "/"; }
    catch { /* Keep Home available for diagnosis. */ }
    const link = launch.buildSignInLink(path);
    const open = options.open ?? ((url: string) => openDashboardBrowser(url, { env, wsl: door.wsl }));
    const browser = options.openBrowser && door.caller !== "script" && door.connection === "local" && !options.signal?.aborted
      ? await open(link) : undefined;
    for (const line of frontDoorLines(launch, door, link, { browser, terminalSetup: options.terminalSetup, backgroundFailed })) out(line);
    if (terminal) {
      await untilStopped(options.signal ? AbortSignal.any([terminal.stopped, options.signal]) : terminal.stopped);
    }
    return 0;
  } finally {
    await terminal?.close();
  }
}

/** A Hub this home published that answers the handshake with the same home and version. */
export async function findLiveHub(location: LocationOptions, homeId: string, timeoutMs = 300): Promise<FoundHub | undefined> {
  const reader = openRecordReadOnly(location);
  let bound;
  try { bound = reader && readBound(reader); } finally { reader?.close(); }
  if (!bound || bound.homeId !== homeId || bound.version !== VERSION) return undefined;
  return matchingHub(bound, await probeHello(bound.port, timeoutMs), homeId);
}

function matchingHub(bound: BoundHub | undefined, hello: Awaited<ReturnType<typeof probeHello>>, homeId: string): FoundHub | undefined {
  if (!bound || bound.version !== VERSION || bound.homeId !== homeId || hello?.homeId !== homeId
    || hello.version !== VERSION || hello.mode !== bound.mode) return undefined;
  return { port: bound.port, mode: hello.mode, ...(bound.portMove ? { portMove: bound.portMove } : {}) };
}

/** Every probe and pause shares the same startup deadline. */
export async function waitForHub(
  waitMs: number, find: (timeoutMs: number) => Promise<FoundHub | undefined>, signal?: AbortSignal,
): Promise<FoundHub | undefined> {
  const deadline = performance.now() + waitMs;
  for (let left = waitMs; left > 0 && !signal?.aborted; left = deadline - performance.now()) {
    const found = await find(Math.min(300, left));
    if (found || signal?.aborted) return found;
    const pause = Math.min(POLL_MS, deadline - performance.now());
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return undefined;
}

async function recoverStoppedHelper(location: LocationOptions, home: string, homeId: string, bound: BoundHub | undefined,
  hello: Awaited<ReturnType<typeof probeHello>>, entry?: string,
): Promise<"recovered" | "unknown" | undefined> {
  const reader = openRecordReadOnly(location);
  if (!reader) return;
  let held;
  try {
    const row = readBackgroundLease(reader);
    if (!row?.owner || !row.pid || (row.heartbeat_at && Date.now() - Date.parse(row.heartbeat_at) < backgroundSettings(reader).leaseMs)) return;
    if (hello?.homeId === homeId && hello.version === bound?.version) return;
    held = row;
  } finally {
    reader.close();
  }
  const pid = held.pid!;
  const identity = await identifyBackgroundHelper(pid, home, cliEntryPath(entry) ?? "", IDENTITY_WAIT_MS);
  if (identity === "unknown" || (identity === "mex" && (bound?.mode !== "background" || bound.pid !== pid || bound.homeId !== homeId))) return "unknown";

  const writer = openRecord({ ...location, existingOnly: true });
  try {
    writer.db.exec("BEGIN IMMEDIATE");
    const result = writer.db.prepare(`UPDATE background SET owner=NULL,pid=NULL,heartbeat_at=NULL,request=NULL,spawned_at=NULL
      WHERE id=1 AND owner=? AND pid=? AND heartbeat_at IS ?`).run(held.owner, pid, held.heartbeat_at);
    if (result.changes) {
      if (identity === "mex") {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      clearBoundForPid(writer, pid, "background");
    }
    writer.db.exec("COMMIT");
    return result.changes ? "recovered" : undefined;
  } catch {
    try { writer.db.exec("ROLLBACK"); } catch { /* the row was already released */ }
    return "unknown";
  } finally { writer.close(); }
}

function untilStopped(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
    signal?.addEventListener("abort", done, { once: true });
  });
}
