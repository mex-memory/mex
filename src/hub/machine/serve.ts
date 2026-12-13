import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliEntryPath } from "../../hooks/shim/launcher.js";
import { backgroundUninstalled } from "../../record/background-stop.js";
import { openRecord, openRecordReadOnly } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { recordFilesStamp } from "./events.js";
import { VERSION } from "../../version.js";
import { startHubNodeServer, type RunningHubNodeServer } from "../node-server.js";
import { HubAssetManifest } from "../static/assets.js";
import { createMachineHubApp } from "./app.js";
import { HubSessions } from "./security.js";
import {
  candidatePorts, clearBound, ensureHomeId, preferredPort, probeHello, publishBound, readBound,
  type BoundHub, type HubMode, type PortMove,
} from "./state.js";

export interface StartMachineHubOptions extends LocationOptions {
  readonly mode: HubMode;
  /** Ask for this port first instead of the stored one (`mex hub --port`). */
  readonly port?: number;
  /** Built pages; defaults to `dist/hub` next to the CLI. `null` means API only (tests). */
  readonly assetRoot?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

export interface RunningMachineHub {
  readonly port: number;
  readonly preferred: number;
  readonly origin: string;
  readonly homeId: string;
  readonly home: string;
  readonly portMove?: PortMove;
  readonly stopped: AbortSignal;
  close(reason?: "updated"): Promise<void>;
}

export class MachineHubAlreadyRunning extends Error {}

/**
 * Bind this home's Hub on its port, or the next free one in its range, and publish the
 * address in record.db. Never touches a process that already holds a port.
 */
export async function startMachineHub(options: StartMachineHubOptions): Promise<RunningMachineHub> {
  const location: LocationOptions = { home: options.home, cache: options.cache, isNetwork: options.isNetwork };
  const writer = openRecord(location);
  let home: string, homeId: string, preferred: number, previous: BoundHub | undefined;
  try {
    home = writer.location.home;
    homeId = ensureHomeId(writer);
    preferred = options.port ?? preferredPort(writer);
    previous = readBound(writer);
  } finally {
    writer.close();
  }

  if (previous?.homeId === homeId && previous.version === VERSION) {
    const hello = await probeHello(previous.port);
    if (hello?.homeId === homeId && hello.version === VERSION) throw new MachineHubAlreadyRunning();
  }
  const sessions = new HubSessions(home, options.now);
  const assetRoot = options.assetRoot === undefined ? defaultAssetRoot() : options.assetRoot;
  const assets = assetRoot !== null && existsSync(assetRoot) ? new HubAssetManifest(assetRoot) : undefined;
  const agentEntry = cliEntryPath(fileURLToPath(new URL("./cli.js", import.meta.url)));
  const app = createMachineHubApp({ ...location, sessions, homeId, version: VERSION, mode: options.mode, assets, env: options.env, now: options.now, agentEntry });

  let server: RunningHubNodeServer | undefined;
  let lastError: unknown;
  let preferredError: unknown;
  try {
    for (const port of candidatePorts(preferred)) {
      try {
        server = await startHubNodeServer({ app, port });
        break;
      } catch (error) {
        lastError = error;
        if (port === preferred) preferredError = error;
        if (!portTaken(error)) throw error;
      }
    }
    if (!server) throw new Error(`MEX could not open a port near :${preferred}. Try \`mex hub --port <free port>\`.`, { cause: lastError });
  } catch (error) {
    app.close();
    throw error;
  }
  const running = server;
  let portMove: PortMove | undefined;
  if (preferred > 0 && running.port !== preferred) {
    const hello = await probeHello(preferred);
    const reason = hello && hello.homeId !== homeId ? "other-home"
      : hello && hello.version !== VERSION ? "previous-version"
      : portError(preferredError) === "EACCES" ? "unavailable" : "other-program";
    portMove = { from: preferred, reason };
  }
  const bound = {
    port: running.port, pid: process.pid, version: VERSION, homeId, mode: options.mode,
    at: new Date((options.now ?? Date.now)()).toISOString(), ...(portMove ? { portMove } : {}),
  };
  try {
    const publish = openRecord({ ...location, existingOnly: true });
    try {
      if (!publishBound(publish, bound, previous)) throw new MachineHubAlreadyRunning();
    } finally { publish.close(); }
  } catch (error) {
    app.close();
    await running.close();
    throw error;
  }

  const stopped = new AbortController();
  let closing: Promise<void> | undefined;
  // Only reopen the record when its files change: an uninstall writes to it.
  let recordStamp: string | undefined;
  const watch = options.mode === "terminal" ? setInterval(() => {
    try {
      if (existsSync(home)) {
        const stamp = recordFilesStamp(location);
        if (stamp !== undefined && stamp === recordStamp) return;
        recordStamp = stamp;
        const reader = openRecordReadOnly(location);
        try {
          if (!reader || reader.diagnostic) { recordStamp = undefined; return; }
          if (!backgroundUninstalled(reader)) return;
        } finally { reader?.close(); }
      }
      void close().catch(() => { /* already shutting down */ });
    } catch { recordStamp = undefined; /* retry if the record is busy */ }
  }, 500) : undefined;
  watch?.unref();

  function close(reason?: "updated"): Promise<void> {
    return closing ??= closeListener(reason).finally(() => stopped.abort());
  }
  async function closeListener(reason?: "updated"): Promise<void> {
    clearInterval(watch);
    app.close(reason);
    // Deleting the selected home while the listener is open should leave it absent.
    if (existsSync(home)) {
      try {
        const cleanup = openRecord({ ...location, existingOnly: true });
        try { clearBound(cleanup, bound.pid, bound.port); } finally { cleanup.close(); }
      } catch { /* the row is advisory: a reader checks the pid and the handshake */ }
    }
    await running.close();
  }
  return {
    port: running.port,
    preferred,
    origin: running.origin,
    homeId,
    home,
    ...(portMove ? { portMove } : {}),
    stopped: stopped.signal,
    close,
  };
}

/** The Hub's built pages ship as `dist/hub`, next to the CLI bundle. */
export function defaultAssetRoot(moduleUrl = import.meta.url): string {
  return join(dirname(fileURLToPath(moduleUrl)), "hub");
}

function portTaken(error: unknown): boolean {
  const code = portError(error);
  return code === "EADDRINUSE" || code === "EACCES";
}

function portError(error: unknown): string | undefined {
  return (error as { cause?: { code?: string } })?.cause?.code;
}
