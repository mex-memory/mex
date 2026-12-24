// I1: an uninstall from a page that the background process serves ends that process by itself.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runBackground } from "../../../record/background.js";
import { backgroundUninstalled } from "../../../record/background-stop.js";
import { openRecord, type RecordWriter } from "../../../record/index.js";
import { HubSessions } from "../security.js";
import { keepHubOpen, readBound } from "../state.js";

let base: string | undefined;
let writer: RecordWriter | undefined;
afterEach(() => {
  try { writer?.close(); } catch { /* closed */ }
  vi.unstubAllEnvs();
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  base = writer = undefined;
});

async function until(ready: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

it("I1: the background process stops by itself after an uninstall from the page it serves", async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-uninstall-exit-")));
  for (const [name, value] of Object.entries({
    HOME: base, USERPROFILE: base, MEX_HOME: base, CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex"),
    MEX_SETUP_BACKGROUND_AGENTS: "0",
  })) vi.stubEnv(name, value);
  const home = join(base, ".mex");
  writer = openRecord({ home, isNetwork: () => false });
  keepHubOpen(writer, Date.now() + 60_000);
  const background = runBackground({ home, settings: { pollMs: 10, idleMs: 60_000 }, memory: () => 0 });
  const stopped = background.then(reason => ({ reason, at: Date.now() }));
  await until(() => readBound(writer!)?.mode === "background", 15_000);
  const { port } = readBound(writer)!;
  const origin = `http://127.0.0.1:${port}`;
  const sessions = new HubSessions(writer.location.home);
  const signed = sessions.create();
  const response = await fetch(origin + "/api/v1/settings/uninstall", {
    method: "POST", body: JSON.stringify({ purge: false }), signal: AbortSignal.timeout(30_000),
    headers: {
      "content-type": "application/json", origin, "sec-fetch-site": "same-origin", cookie: `${sessions.cookieName}=${signed.cookie}`,
      "x-mex-csrf": signed.session.csrfToken, "idempotency-key": randomUUID(),
    },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const answered = Date.now();
  expect(backgroundUninstalled(writer)).toBe(true);
  const { reason, at } = await stopped;
  expect(reason).toBe("disabled");
  expect(at - answered).toBeLessThan(5_000);
  expect(readBound(writer)).toBeUndefined();
}, 60_000);

it("I2: delete all data from a page the background serves: the process stops, then deletes the folder", async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-uninstall-purge-")));
  for (const [name, value] of Object.entries({
    HOME: base, USERPROFILE: base, MEX_HOME: base, CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex"),
    MEX_SETUP_BACKGROUND_AGENTS: "0",
  })) vi.stubEnv(name, value);
  const home = join(base, ".mex");
  writer = openRecord({ home, isNetwork: () => false });
  keepHubOpen(writer, Date.now() + 60_000);
  const sessions = new HubSessions(writer.location.home);
  const signed = sessions.create();
  const recordHome = writer.location.home;
  const background = runBackground({ home, settings: { pollMs: 10, idleMs: 60_000 }, memory: () => 0 });
  await until(() => readBound(writer!)?.mode === "background", 15_000);
  const { port } = readBound(writer)!;
  // The page's own writer would hold the database open; only the background keeps it from here.
  writer.close();
  writer = undefined;
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(origin + "/api/v1/settings/uninstall", {
    method: "POST", body: JSON.stringify({ purge: true, typed: "delete" }), signal: AbortSignal.timeout(30_000),
    headers: {
      "content-type": "application/json", origin, "sec-fetch-site": "same-origin", cookie: `${sessions.cookieName}=${signed.cookie}`,
      "x-mex-csrf": signed.session.csrfToken, "idempotency-key": randomUUID(),
    },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ removed: true, purged: true });
  expect(await background).toBe("home-missing");
  expect(existsSync(recordHome)).toBe(false);
}, 60_000);
