import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { BackgroundHubHost } from "../src/hub/machine/host.js";
import { prewarmHubWorker } from "../src/hub/machine/prewarm.js";
import { keepHubOpen, mintBootstrap, readBound } from "../src/hub/machine/state.js";
import { openRecord } from "../src/record/index.js";

it.each([true, false])("loads the built worker without binding until the lease holder asks (wanted=%s)", async wanted => {
  const root = mkdtempSync(join(tmpdir(), "mex-hub-worker-"));
  const home = join(root, "home");
  const now = Date.now();
  const until = now + 60_000;
  const options = { home, cache: home, now, workerScript: resolve("dist/hub-worker.js") };
  const writer = openRecord({ home, cache: home, isNetwork: () => false });
  let host: BackgroundHubHost | undefined;
  try {
    expect(prewarmHubWorker(options)).toBeUndefined();
    keepHubOpen(writer, until);
    const prewarmed = prewarmHubWorker(options);
    if (!prewarmed) throw new Error("Expected a dashboard worker.");
    const messages: string[] = [];
    host = new BackgroundHubHost({ ...options, prewarmed, log: message => messages.push(message) });
    expect(await once(prewarmed.worker, "message")).toEqual([{ type: "loaded" }]);
    expect(readBound(writer)).toBeUndefined();
    const exited = once(prewarmed.worker, "exit");
    await host.tick(wanted ? new Date(until).toISOString() : null, now, 5_000);
    if (wanted) {
      expect(prewarmed.exited, messages.join("\n")).toBe(false);
      const bound = readBound(writer);
      expect(bound).toMatchObject({ mode: "background", pid: process.pid });
      // Serving the shell alone would miss a broken nested worker entry in the bundle.
      const repo = join(root, "shop");
      execFileSync("git", ["init", "-q", repo], { windowsHide: true });
      const origin = `http://127.0.0.1:${bound!.port}`;
      const headers = { origin, "content-type": "application/json", connection: "close" };
      const signed = await fetch(origin + "/api/v1/session/bootstrap", {
        method: "POST", headers, body: JSON.stringify({ token: mintBootstrap(writer) }),
      });
      expect(signed.status).toBe(201);
      const { csrfToken } = await signed.json() as { csrfToken: string };
      const cookie = signed.headers.get("set-cookie")!.split(";")[0]!;
      const check = await fetch(origin + "/api/v1/setup/check-path", {
        method: "POST", headers: { ...headers, cookie, "x-mex-csrf": csrfToken }, body: JSON.stringify({ path: repo }),
      });
      expect(await check.json()).toMatchObject({ folder: { name: "shop", git: true, canAdd: true } });
      await host.stop();
    }
    await exited;
    expect(readBound(writer)).toBeUndefined();
  } finally {
    await host?.stop();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
