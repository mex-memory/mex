import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureBackground, queueJob, runBackground } from "../../record/background.js";
import type { BackgroundProcess } from "../../record/background-stop.js";
import { openRecord } from "../../record/index.js";
import { registerJobKind } from "../../record/jobs.js";
import { cliEntryPath } from "../../hooks/shim/launcher.js";
import { ensureExcludeBlock, REPO_START_BLOCK, REPO_START_LINES } from "../../repo-start/exclude.js";
import { runUninstall } from "../cli.js";
import { installAgents, uninstallAgents } from "../index.js";

// These fixtures exercise shutdown in a temporary home with no Git repository.
vi.mock("../files.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../files.js")>(),
  assertUntracked: () => {},
  prepareUntracked: () => {},
}));

// The real lookup shells out, and the real tree stop would signal a live pid.
vi.mock("../../record/process-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../record/process-identity.js")>();
  return {
    ...actual,
    identifyProcess: async (): Promise<import("../../record/process-identity.js").ProcessIdentity> => ({ kind: "unknown" }),
    endProcessTree(pid: number) { process.kill(pid, "SIGKILL"); },
  };
});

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

const OTHER = 45199;
const unnamed = (pid: number) =>
  `Process ${pid} is still running, and MEX couldn't confirm it is the background process. Stop that process if it is MEX, then run mex uninstall again.`;
const slowCheck = (pid: number) =>
  `MEX couldn't check process ${pid} (the check took too long). Stop that process if it is MEX, then run mex uninstall again.`;

function journaledExclude() {
  const made = fixture();
  const file = join(made.base, "exclude");
  const before = Buffer.from("# original\n");
  writeFileSync(file, before);
  const writer = openRecord({ home: made.home, isNetwork: () => false });
  ensureExcludeBlock(writer, file, REPO_START_BLOCK, REPO_START_LINES);
  writer.close();
  return { ...made, file, before, during: readFileSync(file) };
}

function openHome(home: string) {
  return openRecord({ home, isNetwork: () => false });
}

function ageHeartbeat(home: string): void {
  const writer = openHome(home);
  writer.db.prepare("UPDATE background SET heartbeat_at=? WHERE id=1").run(new Date(Date.now() - 60_000).toISOString());
  writer.close();
}

function uninstalledFlag(home: string): string | undefined {
  const writer = openHome(home);
  try { return writer.setting("background", "uninstalled"); }
  finally { writer.close(); }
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
  const { home, record, file, before, during } = journaledExclude();
  ageHeartbeat(home);
  const child = fakeProcess();
  const result = await uninstallAgents({ home, purge: true, backgroundProcess: child });
  expect(result.conflicts).toEqual([unnamed(PID)]);
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(existsSync(record)).toBe(true);
  expect(uninstalledFlag(home)).not.toBe("true");
  expect(readFileSync(file)).toEqual(during);
  expect(readFileSync(file)).not.toEqual(before);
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

it("restores when the recorded pid has already exited, even if it still answers a signal", async () => {
  const { home, file, before } = journaledExclude();
  const child = fakeProcess();
  child.identify = async () => ({ kind: "gone" });
  expect(await uninstallAgents({ home, backgroundProcess: child })).toMatchObject({ conflicts: [] });
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(readFileSync(file)).toEqual(before);
});

it("does not kill a helper that exits during the wait while the pid still looks alive", async () => {
  const { home, file, before } = journaledExclude();
  let calls = 0;
  const child = fakeProcess();
  child.identify = async () => (++calls === 1 ? { kind: "mex", name: "node.exe" } : { kind: "gone" });
  expect(await uninstallAgents({ home, backgroundProcess: child })).toMatchObject({ conflicts: [] });
  expect(calls).toBe(2);
  expect(child.now()).toBe(3_000);
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(readFileSync(file)).toEqual(before);
});

it("stops MEX's own helper after a stale heartbeat and restores the exclude file", async () => {
  const { home, file, before } = journaledExclude();
  ageHeartbeat(home);
  const child = fakeProcess();
  child.identify = async () => ({ kind: "mex", name: "node.exe" });
  expect(await uninstallAgents({ home, backgroundProcess: child })).toMatchObject({ conflicts: [] });
  expect(child.signal).toHaveBeenCalledWith(PID, "SIGKILL");
  expect(readFileSync(file)).toEqual(before);
  expect(uninstalledFlag(home)).toBe("true");
  expect(ensureBackground({ home, force: true })).toEqual({ started: false, reason: "disabled" });
});

it("does not kill a reused pid and still restores", async () => {
  const { home, file, before } = journaledExclude();
  const child = fakeProcess();
  child.identify = async () => ({ kind: "other", name: "notepad.exe" });
  expect(await uninstallAgents({ home, backgroundProcess: child })).toMatchObject({ conflicts: [] });
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(readFileSync(file)).toEqual(before);
});

it("names the process that is still running and does not restore", async () => {
  const { home, file, before, during } = journaledExclude();
  const child = fakeProcess();
  child.identify = async () => ({ kind: "mex", name: "node.exe" });
  child.stopTree = () => {};
  const result = await uninstallAgents({ home, backgroundProcess: child });
  expect(result.conflicts).toEqual([
    `MEX's background process is still running (process ${PID}, node.exe). End it, then run mex uninstall again.`,
  ]);
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(readFileSync(file)).toEqual(during);
  expect(readFileSync(file)).not.toEqual(before);
});

it("says when the check timed out and changes nothing", async () => {
  const { home, file, during } = journaledExclude();
  ageHeartbeat(home);
  const child = fakeProcess();
  child.identify = async () => ({ kind: "unknown", reason: "timeout" });
  const result = await uninstallAgents({ home, purge: true, backgroundProcess: child });
  expect(result.conflicts).toEqual([slowCheck(PID)]);
  expect(result.purged).toBe(false);
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(uninstalledFlag(home)).not.toBe("true");
  expect(readFileSync(file)).toEqual(during);
});

it("refuses before any change when a running job's process cannot be named", async () => {
  const { home, file, during } = journaledExclude();
  const writer = openHome(home);
  writer.db.prepare("INSERT INTO jobs(id,kind,state,owner,created_at,updated_at) VALUES('job-hold','graph-build','running',?,datetime('now'),datetime('now'))")
    .run(`foreground:${OTHER}:abcd1234`);
  writer.close();
  const child = fakeProcess();
  child.identify = async (pid) => pid === OTHER
    ? { kind: "unknown", reason: "timeout" }
    : { kind: "mex", name: "node.exe" };
  const result = await uninstallAgents({ home, backgroundProcess: child });
  expect(result.conflicts).toEqual([slowCheck(OTHER)]);
  expect(child.signal).not.toHaveBeenCalledWith(PID, "SIGKILL");
  expect(child.signal).not.toHaveBeenCalledWith(OTHER, "SIGKILL");
  expect(uninstalledFlag(home)).not.toBe("true");
  expect(readFileSync(file)).toEqual(during);
});

it("stops a running MEX job when the helper is already gone", async () => {
  const { home, file, before } = journaledExclude();
  const writer = openHome(home);
  writer.db.prepare("UPDATE background SET owner=NULL,pid=NULL,heartbeat_at=NULL,request=NULL WHERE id=1").run();
  writer.db.prepare("INSERT INTO jobs(id,kind,state,owner,created_at,updated_at) VALUES('job-map','graph-build','running',?,datetime('now'),datetime('now'))")
    .run(`foreground:${OTHER}:abcd1234`);
  writer.close();
  let now = 0;
  const alive = new Set([OTHER]);
  const killed: number[] = [];
  const child: BackgroundProcess = {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    signal(pid, signal) {
      if (!alive.has(pid)) throw error("ESRCH");
      if (signal === "SIGKILL") { alive.delete(pid); killed.push(pid); }
    },
    identify: async () => ({ kind: "mex", name: "node.exe" }),
  };
  expect(await uninstallAgents({ home, backgroundProcess: child })).toMatchObject({ conflicts: [] });
  expect(killed).toEqual([OTHER]);
  expect(killed).not.toContain(PID);
  expect(readFileSync(file)).toEqual(before);
});

it("does not signal this uninstall process", async () => {
  const { home, file, before } = journaledExclude();
  const writer = openHome(home);
  writer.db.prepare("UPDATE background SET owner=?,pid=? WHERE id=1").run(`background:${process.pid}:12345678`, process.pid);
  writer.close();
  const signals: Array<[number, 0 | "SIGKILL"]> = [];
  const child: BackgroundProcess = {
    now: () => 0,
    sleep: async () => {},
    signal(pid, signal) { signals.push([pid, signal]); },
    identify: async () => ({ kind: "mex", name: "node.exe" }),
  };
  expect(await uninstallAgents({ home, backgroundProcess: child })).toMatchObject({ conflicts: [] });
  expect(signals).toEqual([]);
  expect(readFileSync(file)).toEqual(before);
});

it("stops every helper for this home and leaves another home's helper running", async () => {
  const { home, file, before, during } = journaledExclude();
  const entry = cliEntryPath() ?? "";
  const otherHome = `${home}-other`;
  const otherInstall = join(dirname(entry), "other-cli.js");
  const candidate = join(dirname(entry), "graph-candidate.js");
  const line = (script: string, owner: string) => `"${process.execPath}" "${script}" __background "${owner}"`;
  const stopped: number[] = [];
  let now = 0;
  const alive = new Set([PID, 46001, 46007]);
  const child: BackgroundProcess = {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    signal(pid, signal) {
      if (!alive.has(pid)) throw error("ESRCH");
      if (signal === "SIGKILL") alive.delete(pid);
    },
    stopTree(pid) {
      expect(readFileSync(file)).toEqual(during);
      stopped.push(pid);
      alive.delete(pid);
    },
    identify: async () => ({ kind: "mex", name: "node.exe" }),
    listOwned: async () => ({
      ok: true,
      processes: [
        { pid: PID, command: line(entry, home) },
        { pid: 46001, command: line(entry, home) },
        { pid: 46002, command: line(entry, otherHome) },
        { pid: 46003, command: line(otherInstall, home) },
        { pid: 46004, command: "C:\\Windows\\notepad.exe" },
        { pid: process.pid, command: line(entry, home) },
        { pid: 46006, command: `"${process.execPath}" "${candidate}"` },
        { pid: 46007, command: `"${process.execPath}" "${candidate}" __background "${home}"` },
      ],
    }),
  };
  expect(await uninstallAgents({ home, backgroundProcess: child })).toMatchObject({ conflicts: [] });
  expect(stopped).toContain(46001);
  expect(stopped).toContain(46007);
  expect(stopped).toContain(PID);
  expect(stopped).not.toContain(46002);
  expect(stopped).not.toContain(46003);
  expect(stopped).not.toContain(46004);
  expect(stopped).not.toContain(46006);
  expect(stopped).not.toContain(process.pid);
  expect(readFileSync(file)).toEqual(before);
});

it("changes nothing when the process list does not answer", async () => {
  const { home, file, during } = journaledExclude();
  const child = fakeProcess();
  child.listOwned = async () => ({ ok: false, reason: "timeout" });
  const result = await uninstallAgents({ home, purge: true, backgroundProcess: child });
  expect(result.conflicts).toEqual([
    "MEX couldn't list background processes (the check took too long). Stop them if they are still running, then run mex uninstall again.",
  ]);
  expect(result.purged).toBe(false);
  expect(child.signal).not.toHaveBeenCalled();
  expect(uninstalledFlag(home)).not.toBe("true");
  expect(readFileSync(file)).toEqual(during);
});

it("a dry run does not stop the helper or change the exclude file", async () => {
  const { base, home, file, during } = journaledExclude();
  vi.stubEnv("MEX_HOME", base);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await runUninstall({ dryRun: true });
  expect(readFileSync(file)).toEqual(during);
  expect(uninstalledFlag(home)).not.toBe("true");
});
