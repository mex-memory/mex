import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setGlobalEnabled } from "../../../controls/index.js";
import * as record from "../../../record/index.js";
import { openRecord, type RecordWriter } from "../../../record/index.js";
import { VERSION } from "../../../version.js";
import { startMachineHub, type RunningMachineHub } from "../serve.js";
import { candidatePorts, mintBootstrap, readBound, type HubMode } from "../state.js";

const NOW = Date.parse("2026-11-24T00:00:00.000Z");

describe("startMachineHub", () => {
  let home: string;
  let writer: RecordWriter;
  let occupant: Server | undefined;
  const hubs: RunningMachineHub[] = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "mex-hub-serve-"));
    writer = openRecord({ home, cache: home, isNetwork: () => false });
    occupant = undefined;
  });

  afterEach(async () => {
    vi.useRealTimers();
    try {
      const closing = hubs.splice(0).map((hub) => hub.close());
      const server = occupant;
      if (server?.listening) {
        closing.push(new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        }));
      }
      await Promise.all(closing);
    } finally {
      writer?.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  async function start(port: number, mode: HubMode = "terminal") {
    const hub = await startMachineHub({ home, cache: home, assetRoot: null, port, mode, env: {}, now: () => NOW });
    hubs.push(hub);
    return hub;
  }

  it("A1 chooses a fallback port, leaves its occupant alone, and publishes the bound address", async () => {
    occupant = createServer((socket) => socket.destroy());
    occupant.listen(0, "127.0.0.1");
    await once(occupant, "listening");
    const address = occupant.address();
    if (!address || typeof address === "string") throw new Error("Expected an occupied TCP port.");

    const hub = await start(address.port, "background");
    expect(hub.preferred).toBe(address.port);
    expect(hub.port).not.toBe(address.port);
    expect(candidatePorts(address.port).slice(1)).toContain(hub.port);
    expect(occupant.listening).toBe(true);
    expect(occupant.address()).toEqual(address);
    expect(readBound(writer)).toEqual({
      port: hub.port,
      pid: process.pid,
      version: VERSION,
      homeId: hub.homeId,
      mode: "background",
      at: new Date(NOW).toISOString(),
      portMove: { from: address.port, reason: "other-program" },
    });

    await hub.close();
    expect(readBound(writer)).toBeUndefined();
    expect(occupant.listening).toBe(true);
  });

  it("publishes just one same-home listener when terminal fallback races a background start", async () => {
    const pending = await Promise.allSettled([start(0, "terminal"), start(0, "background")]);
    const winner = pending.find(result => result.status === "fulfilled");
    expect(pending.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(winner?.value.origin).toBe(`http://127.0.0.1:${readBound(writer)?.port}`);
    expect(pending.find(result => result.status === "rejected")?.reason.constructor.name).toBe("MachineHubAlreadyRunning");
  });

  it("keeps a terminal listener when MEX is turned off everywhere and stops it after an uninstall", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const hub = await start(0);
    setGlobalEnabled(writer, false);
    await vi.advanceTimersByTimeAsync(500);
    expect(hub.stopped.aborted).toBe(false);
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background','uninstalled','true')").run();
    await vi.advanceTimersByTimeAsync(500);
    expect(hub.stopped.aborted).toBe(true);
    expect(readBound(writer)).toBeUndefined();
  });

  it("only reopens the record for its uninstall check after the record changes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const hub = await start(0);
    const opens = vi.spyOn(record, "openRecordReadOnly");
    await vi.advanceTimersByTimeAsync(500);
    const first = opens.mock.calls.length;
    expect(first).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opens.mock.calls.length).toBe(first);
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('global','test.touch','1')").run();
    await vi.advanceTimersByTimeAsync(500);
    expect(opens.mock.calls.length).toBe(first + 1);
    expect(hub.stopped.aborted).toBe(false);
  });

  it("keeps bookmarks signed in after restarting the Hub at the same home", async () => {
    const first = await start(0);
    const token = mintBootstrap(writer, NOW);
    const bootstrap = await fetch(first.origin + "/api/v1/session/bootstrap", {
      method: "POST",
      headers: { origin: first.origin, "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ token }),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    expect(bootstrap.status).toBe(201);
    const cookie = bootstrap.headers.get("set-cookie")?.split(";", 1)[0];
    if (!cookie) throw new Error("Bootstrap did not return a session cookie.");
    const session = await bootstrap.json() as { csrfToken: string; expiresAt: string };

    await first.close();
    const restarted = await start(0);
    expect(restarted.homeId).toBe(first.homeId);
    const response = await fetch(restarted.origin + "/api/v1/session", {
      headers: { cookie, connection: "close" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(session);
  });
});
