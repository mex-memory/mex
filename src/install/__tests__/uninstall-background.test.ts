import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureBackground, runBackground } from "../../record/background.js";
import type { BackgroundProcess } from "../../record/background-stop.js";
import { openRecord } from "../../record/index.js";
import { registerJobKind } from "../../record/jobs.js";
import { queueJob } from "../../record/background.js";
import { runUninstall } from "../cli.js";
import { installAgents, uninstallAgents } from "../index.js";

// These fixtures exercise shutdown in a temporary home with no Git repository.
vi.mock("../files.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../files.js")>(),
  assertUntracked: () => {},
}));

const temps: string[] = [];
const PID = 45123;
const error = (code: string) => Object.assign(new Error(code), { code });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "mex-uninstall-background-"));
  temps.push(base);
  const home = join(base, ".mex");
  const writer = openRecord({ home, isNetwork: () => false });
  writer.db.prepare("UPDATE background SET owner=?,pid=?,heartbeat_at=? WHERE id=1")
    .run(`background:${PID}:12345678`, PID, new Date().toISOString());
  const record = writer.location.record;
  writer.close();
  return { base, home, record };
}

function fakeProcess(wait: () => void = () => {}): BackgroundProcess & { exit(): void } {
  let now = 0;
  let alive = true;
  return {
    exit: () => { alive = false; },
    now: () => now,
    sleep: async (ms) => { now += ms; wait(); },
    signal: vi.fn((pid, signal) => {
      expect(pid).toBe(PID);
      if (!alive) throw error("ESRCH");
      if (signal === "SIGKILL") alive = false;
    }),
  };
}

it("asks the lease owner to exit and waits for both lease release and process exit before purge", async () => {
  const { home, record } = fixture();
  let waits = 0;
  const child = fakeProcess(() => {
    expect(existsSync(record)).toBe(true);
    const writer = openRecord({ home });
    try {
      if (++waits === 1) {
        expect(writer.db.prepare("SELECT request FROM background WHERE id=1").get()?.request).toBe("exit");
        writer.db.exec("UPDATE background SET owner=NULL,pid=NULL,request=NULL WHERE id=1");
      } else child.exit();
    } finally { writer.close(); }
  });
  expect(await uninstallAgents({ home, purge: true, backgroundProcess: child })).toMatchObject({ conflicts: [], purged: true });
  expect(waits).toBe(2);
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(existsSync(home)).toBe(false);
  expect(ensureBackground({ home, force: true })).toEqual({ started: false, reason: "disabled" });
  expect(await runBackground({ home })).toBe("disabled");
  expect(existsSync(home)).toBe(false);
});

it("kills only the recorded PID after the grace period, then clears the dead lease", async () => {
  const { home } = fixture();
  const child = fakeProcess();
  expect(await uninstallAgents({ home, backgroundProcess: child })).toMatchObject({ conflicts: [], purged: false });
  expect(child.now()).toBe(3_000);
  expect(child.signal).toHaveBeenCalledWith(PID, "SIGKILL");
  expect(vi.mocked(child.signal).mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[PID, "SIGKILL"]]);
  const writer = openRecord({ home });
  try {
    expect(writer.db.prepare("SELECT owner,pid,request FROM background WHERE id=1").get())
      .toMatchObject({ owner: null, pid: null, request: null });
  } finally { writer.close(); }
  expect(ensureBackground({ home, force: true })).toEqual({ started: false, reason: "disabled" });
  expect(await runBackground({ home })).toBe("disabled");
});

it("refuses to kill a live PID from an old lease with no current heartbeat", async () => {
  const { home, record } = fixture();
  const writer = openRecord({ home });
  writer.db.prepare("UPDATE background SET heartbeat_at=? WHERE id=1").run(new Date(Date.now() - 60_000).toISOString());
  writer.close();
  const child = fakeProcess();
  const result = await uninstallAgents({ home, purge: true, backgroundProcess: child });
  expect(result.conflicts).toEqual([expect.stringContaining("Cannot verify the background process")]);
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(existsSync(record)).toBe(true);
});

it("allows background work again after installing", async () => {
  const { base, home } = fixture();
  const child = fakeProcess();
  child.exit();
  await uninstallAgents({ home, backgroundProcess: child });
  const entry = join(base, "cli.js");
  const fallback = join(base, "hook.cjs");
  const settings = join(base, ".claude", "settings.json");
  const original = Buffer.from('{\r\n  "env": {"FIXTURE": "preserved"}\r\n}\r\n');
  mkdirSync(join(base, ".claude"));
  writeFileSync(entry, "");
  writeFileSync(fallback, "");
  writeFileSync(settings, original);
  const result = await installAgents({ home, userHome: base, cwd: base, entry, fallbackFile: fallback,
    available: (agent) => agent === "claude-code", nativeBinary: null, env: {} });
  expect(result.agents).toEqual(["claude-code"]);
  expect(ensureBackground({ home, force: false })).toEqual({ started: false, reason: "no-work" });
  expect(readFileSync(settings)).not.toEqual(original);
  expect((await uninstallAgents({ home })).conflicts).toEqual([]);
  expect(readFileSync(settings)).toEqual(original);
});

it("keeps the data and reports a stop failure when the process cannot be killed", async () => {
  const { base, record } = fixture();
  vi.stubEnv("MEX_HOME", base);
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    expect(pid).toBe(PID);
    if (signal === "SIGKILL") throw error("EPERM");
    return true;
  });
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = runUninstall({ purge: true });
  await vi.advanceTimersByTimeAsync(3_000);
  await result;
  expect(out.mock.calls.flat().join("\n")).not.toContain("MEX is off");
  expect(err.mock.calls.flat().join("\n")).toContain("Check permissions and retry uninstall.");
  expect(process.exitCode).toBe(1);
  expect(existsSync(record)).toBe(true);
});

it("interrupts an active batch before it can publish a result", async () => {
  const { home } = fixture();
  vi.stubEnv("MEX_TELEMETRY", "0");
  const writer = openRecord({ home });
  const beforePublish = vi.fn();
  registerJobKind({
    name: "test-uninstall-batch", label: "Test work", scope: "machine", sideEffects: "none",
    async runBatch({ signal }) {
      writer.db.exec("INSERT INTO settings(scope,key,value) VALUES('background','uninstalled','true')");
      await new Promise(resolve => setTimeout(resolve, 250));
      signal?.throwIfAborted();
      beforePublish();
      return { checkpoint: null, done: true };
    },
  });
  try {
    writer.db.exec("UPDATE background SET owner=NULL,pid=NULL WHERE id=1");
    const { job } = queueJob(writer, { kind: "test-uninstall-batch" });
    expect(await runBackground({ home })).toBe("disabled");
    expect(beforePublish).not.toHaveBeenCalled();
    expect(writer.db.prepare("SELECT state,owner,batch FROM jobs WHERE id=?").get(job.id))
      .toMatchObject({ state: "queued", owner: null, batch: 0 });
    expect(writer.db.prepare("SELECT owner,pid FROM background WHERE id=1").get()).toMatchObject({ owner: null, pid: null });
  } finally { writer.close(); }
});
