import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "tsup";
import type { RecordWriter } from "../index.js";
import { setGlobalEnabled } from "../../controls/index.js";
import { MEMORY_HOLD_REASON, MEMORY_RESTART_LIMIT } from "../memory-restart.js";
import { waitForExit } from "../../__tests__/process-exit.js";
import { keepHubOpen, mintBootstrap, readBound } from "../../hub/machine/state.js";
import { VERSION } from "../../version.js";

/**
 * Real background processes, killed for real. The entry is bundled once into a temp
 * folder (with a package.json beside it, as in the installed package), so these tests
 * don't depend on dist/ being built.
 */
let bundle: string;
let ensureBundle: string;
let oldBundle: string;
let bundleRoot: string;
let mod: typeof import("../background.js");
let records: typeof import("../index.js");
let jobs: typeof import("../jobs.js");
let dashboard: typeof import("../../hub/machine/command.js");
const pids: number[] = [];
// The production launcher detaches and returns only a PID. On Windows keep
// the real child handles so teardown needn't start PowerShell to reopen them.
const children: ChildProcess[] = [];
const observeChild = (message: unknown) => { children.push((message as { process: ChildProcess }).process); };
let home: string, writer: RecordWriter;

const env = {
  MEX_JOBS_DEMO: "1", MEX_BACKGROUND_POLL_MS: "50", MEX_BACKGROUND_HEARTBEAT_MS: "100",
  MEX_BACKGROUND_LEASE_MS: "2000", MEX_BACKGROUND_TAKEOVER_MS: "8000",
};

beforeAll(async () => {
  // Inside the repo, so the bundle resolves packages it leaves external (the
  // file-index job kind brings parser packages in).
  mkdirSync(resolve("node_modules", ".cache"), { recursive: true });
  const root = mkdtempSync(resolve("node_modules", ".cache", "mex-bg-bundle-"));
  bundleRoot = root;
  writeFileSync(join(root, "package.json"), readFileSync(resolve("package.json")));
  const ensureSource = join(root, "ensure-main.ts");
  writeFileSync(ensureSource, [
    `import { ensureBackground } from ${JSON.stringify(resolve("src/record/background.ts"))};`,
    `const result = ensureBackground({ home: process.argv[2], entry: process.argv[3], args: [], force: true });`,
    `process.stdout.write(JSON.stringify(result));`,
  ].join("\n"));
  await build({
    entry: { entry: resolve("src/record/background-entry.ts"), ensure: ensureSource }, outDir: join(root, "dist"), format: ["esm"],
    platform: "node", target: "node22", splitting: false, sourcemap: false, dts: false, clean: false, silent: true, config: false,
  });
  bundle = join(root, "dist", "entry.js");
  const oldRoot = join(root, "old");
  mkdirSync(join(oldRoot, "dist"), { recursive: true });
  writeFileSync(join(oldRoot, "package.json"), JSON.stringify({ type: "module", version: "0.0.1-old" }));
  oldBundle = join(oldRoot, "dist", "entry.js");
  copyFileSync(bundle, oldBundle);
  ensureBundle = join(root, "dist", "ensure.js");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  // Registration of the demo kind reads MEX_JOBS_DEMO when the module loads.
  mod = await import("../background.js");
  records = await import("../index.js");
  jobs = await import("../jobs.js");
  dashboard = await import("../../hub/machine/command.js");
}, 120_000);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mex-bg-"));
  writer = records.openRecord({ home: join(home, "record"), isNetwork: () => false });
  if (process.platform === "win32") subscribe("child_process", observeChild);
});
const logText = () => {
  try { return readFileSync(join(writer.location.home, "background.log"), "utf8"); }
  catch { return ""; }
};
const startedPids = (text: string) => [...text.matchAll(/started pid (\d+)/g)].map(match => Number(match[1]));
async function stopHelpers(tracked: number[]) {
  const remaining = new Set(tracked);
  // Only fixture PIDs are ours. The log can also name a successor started
  // by another process, which still needs the PID-based wait.
  const owned = children.filter(child => child.pid !== undefined && remaining.delete(child.pid));
  const exits = owned.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
    child.kill("SIGKILL");
    await exited;
  });
  await Promise.all([...exits, waitForExit([...remaining], { kill: true })]);
}
afterEach(async () => {
  if (process.platform === "win32") unsubscribe("child_process", observeChild);
  const tracked = [...pids.splice(0), ...startedPids(logText())];
  // The test's own handles on record.db and its WAL go first.
  writer.close();
  // A killed helper keeps the home (its working folder) and the database open until it has fully exited.
  try { await stopHelpers(tracked); } finally { children.length = 0; }
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
afterAll(() => {
  vi.unstubAllEnvs();
  if (bundleRoot) rmSync(bundleRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until<T>(read: () => T, ok: (value: T) => boolean, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (ok(value)) return value;
    if (Date.now() > end) throw new Error(`Timed out; last value ${JSON.stringify(value)}`);
    await sleep(50);
  }
}
const lease = () => writer.db.prepare("SELECT * FROM background WHERE id=1").get() as { owner: string | null; pid: number | null; version: string | null; request: string | null };
const job = (id: string) => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as { state: string; batch: number; results: number; owner: string | null };
const resultRows = (id: string) => (writer.db.prepare("SELECT batch FROM job_results WHERE job_id=? ORDER BY batch").all(id) as Array<{ batch: number }>).map((row) => row.batch);
function start(extra: Record<string, string> = {}, force = true) {
  const result = mod.ensureBackground({ home: writer.location.home, entry: bundle, args: [], force, env: { ...process.env, ...extra } });
  if (result.started) pids.push(result.pid);
  return result;
}
function queueDemo(params: Record<string, unknown>) {
  const project = join(home, "repo"); mkdirSync(project, { recursive: true });
  const identity = records.projectIdentity(project);
  writer.register(identity);
  return mod.queueJob(writer, { kind: "demo", projectId: identity.id, params }).job;
}
const alive = (pid: number) => jobs.processAlive(pid);

describe("the background process, for real", () => {
  it("stops between batches when globally off and resumes the pending job after restart", async () => {
    const queued = queueDemo({ batches: 8, delayMs: 100 });
    const first = start(); expect(first.started).toBe(true);
    await until(() => job(queued.id).batch, batch => batch >= 1);
    setGlobalEnabled(writer, false);
    await until(() => lease().owner, owner => owner === null);
    const held = job(queued.id).batch;
    expect(job(queued.id).state).toBe("queued");
    expect(start()).toEqual({ started: false, reason: "disabled" });
    expect(job(queued.id).batch).toBe(held);
    setGlobalEnabled(writer, true);
    expect(start().started).toBe(true);
    await until(() => job(queued.id).state, state => state === "done");
    expect(resultRows(queued.id)).toEqual([...Array(8).keys()]);
  });
  it.skipIf(process.platform === "win32")("exits and leaves the selected home absent after it is deleted", async () => {
    const active = start();
    if (!active.started) throw new Error("The fixture daemon did not start.");
    await until(() => lease().pid, pid => pid === active.pid);
    rmSync(writer.location.home, { recursive: true });
    await until(() => alive(active.pid), running => !running);
    expect(existsSync(writer.location.home)).toBe(false);
  });

  it.each([1, 3, 5])("L3 killed hard during batch %i leaves no partial batch and redoes at most one", async (killAt) => {
    const trace = join(home, "trace.txt");
    const queued = queueDemo({ batches: 8, delayMs: 300, traceFile: trace });
    const first = start();
    expect(first.started).toBe(true);
    const pid = (first as { pid: number }).pid;
    await until(() => job(queued.id).batch, (batch) => batch >= killAt);
    // Inside the next batch's delay.
    await sleep(100);
    process.kill(pid, "SIGKILL");
    await until(() => alive(pid), (value) => !value);
    const afterKill = job(queued.id);
    expect(afterKill.state).toBe("running");
    expect(resultRows(queued.id)).toEqual([...Array(afterKill.batch).keys()]);
    expect(afterKill.results).toBe(afterKill.batch);

    const second = start();
    expect(second.started).toBe(true);
    await until(() => job(queued.id).state, (state) => state === "done");
    expect(resultRows(queued.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(job(queued.id).results).toBe(8);
    const runs = readFileSync(trace, "utf8").trim().split("\n").map(Number);
    expect(runs.length).toBeLessThanOrEqual(9);
    expect(new Set(runs)).toEqual(new Set([0, 1, 2, 3, 4, 5, 6, 7]));
  }, 60_000);

  it("ends with one process when two start at once", async () => {
    queueDemo({ batches: 3, delayMs: 200 });
    const children = [0, 1].map(() => spawn(process.execPath, [bundle], {
      env: { ...process.env, MEX_BACKGROUND: "1", MEX_RECORD_HOME: writer.location.home }, stdio: "ignore", windowsHide: true,
    }));
    children.forEach((child) => pids.push(child.pid!));
    const exits = children.map((child) => new Promise<number | null>((done) => child.on("exit", done)));
    const first = await Promise.race(exits);
    expect(first).toBe(0);
    const live = lease();
    expect(live.owner).not.toBeNull();
    expect(children.filter((child) => child.exitCode === null).map((child) => child.pid)).toEqual([live.pid]);
  }, 30_000);

  it("does not start a second helper while the same version is still alive", async () => {
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    if (sleeper.pid === undefined) throw new Error("sleeper did not start");
    const pid = sleeper.pid;
    pids.push(pid);
    const version = (await import("../../version.js")).VERSION;
    writer.db.prepare("UPDATE background SET owner=?,pid=?,version=?,heartbeat_at=?,request=NULL,spawned_at=NULL WHERE id=1")
      .run(`background:${pid}:held`, pid, version, new Date(Date.now() - 60_000).toISOString());
    queueDemo({ batches: 1, delayMs: 10 });
    expect(start()).toEqual({ started: false, reason: "running" });
    expect(mod.backgroundStatus(writer).running).toBe(true);
    const child = spawn(process.execPath, [bundle], {
      env: { ...process.env, MEX_BACKGROUND: "1", MEX_RECORD_HOME: writer.location.home }, stdio: "ignore", windowsHide: true,
    });
    pids.push(child.pid!);
    expect(await new Promise((done) => child.on("exit", done))).toBe(0);
    expect(lease().pid).toBe(pid);
    expect(alive(pid)).toBe(true);
    expect(startedPids(logText())).toEqual([]);
  }, 30_000);

  it("A2 replaces a stale helper pid that now belongs to another program", async () => {
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    if (sleeper.pid === undefined) throw new Error("sleeper did not start");
    const pid = sleeper.pid;
    pids.push(pid);
    const version = (await import("../../version.js")).VERSION;
    writer.db.prepare("UPDATE background SET owner=?,pid=?,version=?,heartbeat_at=?,request=NULL,spawned_at=NULL WHERE id=1")
      .run(`background:${pid}:held`, pid, version, new Date(Date.now() - 180_000).toISOString());
    const queued = queueDemo({ batches: 1, delayMs: 10 });
    const started = start();
    expect(started.started).toBe(true);
    await until(() => job(queued.id).state, (state) => state === "done");
    expect(alive(pid)).toBe(true);
    expect(lease().pid).not.toBe(pid);
  }, 60_000);

  it("keeps a stale helper when the live command is this home's", async () => {
    const entry = process.argv[1];
    if (!entry) throw new Error("this process has no entry path");
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", entry, "__background", writer.location.home], { stdio: "ignore", windowsHide: true });
    if (sleeper.pid === undefined) throw new Error("sleeper did not start");
    const pid = sleeper.pid;
    pids.push(pid);
    const version = (await import("../../version.js")).VERSION;
    writer.db.prepare("UPDATE background SET owner=?,pid=?,version=?,heartbeat_at=?,request=NULL,spawned_at=NULL WHERE id=1")
      .run(`background:${pid}:held`, pid, version, new Date(Date.now() - 180_000).toISOString());
    queueDemo({ batches: 1, delayMs: 10 });
    expect(start()).toEqual({ started: false, reason: "running" });
    expect(lease().pid).toBe(pid);
    expect(alive(pid)).toBe(true);
    expect(mod.backgroundStatus(writer).running).toBe(true);
    expect(startedPids(logText())).toEqual([]);
  }, 60_000);

  it("replaces a same-version helper that has already exited", async () => {
    writer.db.prepare("UPDATE background SET owner='background:999999:gone',pid=999999,version=?,heartbeat_at=?,request=NULL,spawned_at=NULL WHERE id=1")
      .run((await import("../../version.js")).VERSION, new Date(Date.now() - 60_000).toISOString());
    const queued = queueDemo({ batches: 1, delayMs: 10 });
    expect(start().started).toBe(true);
    await until(() => job(queued.id).state, (state) => state === "done");
  }, 30_000);

  it("starts one helper when two commands start it together", async () => {
    queueDemo({ batches: 2, delayMs: 50 });
    const run = () => spawn(process.execPath, [ensureBundle, writer.location.home, bundle], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: process.env,
    });
    const children = [run(), run()];
    children.forEach((child) => pids.push(child.pid!));
    const read = (child: ReturnType<typeof spawn>) => new Promise<string>((done, reject) => {
      let out = "";
      let err = "";
      child.stdout?.on("data", (chunk) => { out += chunk; });
      child.stderr?.on("data", (chunk) => { err += chunk; });
      child.on("exit", (code) => code === 0 ? done(out) : reject(new Error(err || out || `exit ${code}`)));
    });
    const results = (await Promise.all(children.map(read))).map((text) => JSON.parse(text) as { started: boolean; reason?: string });
    expect(results.filter((result) => result.started)).toHaveLength(1);
    expect(results.every((result) => result.started || result.reason === "starting" || result.reason === "running")).toBe(true);
    await until(() => startedPids(logText()), (pids) => pids.length === 1);
    expect(startedPids(logText())).toHaveLength(1);
  }, 30_000);

  it("puts this home on the helper command and leaves a caller-chosen argument list alone", async () => {
    const entry = join(home, "print.js");
    const marked = join(home, "marked.txt");
    const plain = join(home, "plain.txt");
    writeFileSync(entry, `require("node:fs").writeFileSync(process.env.OUT, JSON.stringify(process.argv));\n`);
    const markedRun = mod.ensureBackground({
      home: writer.location.home, entry, force: true, env: { ...process.env, OUT: marked },
    });
    expect(markedRun.started).toBe(true);
    if (markedRun.started) pids.push(markedRun.pid);
    await until(() => existsSync(marked), (value) => value);
    const markedArgv = JSON.parse(readFileSync(marked, "utf8")) as string[];
    expect(markedArgv.slice(-2)).toEqual(["__background", writer.location.home]);
    if (markedRun.started) await until(() => alive(markedRun.pid), (value) => !value);
    writer.db.prepare("UPDATE background SET owner=NULL,pid=NULL,heartbeat_at=NULL,request=NULL,spawned_at=NULL WHERE id=1").run();
    const plainRun = mod.ensureBackground({
      home: writer.location.home, entry, args: [], force: true, env: { ...process.env, OUT: plain },
    });
    expect(plainRun.started).toBe(true);
    if (plainRun.started) pids.push(plainRun.pid);
    await until(() => existsSync(plain), (value) => value);
    const plainArgv = JSON.parse(readFileSync(plain, "utf8")) as string[];
    expect(plainArgv).not.toContain("__background");
    expect(plainArgv).not.toContain(writer.location.home);
  }, 30_000);

  it("a second start while one is starting or running does nothing", async () => {
    queueDemo({ batches: 30, delayMs: 200 });
    expect(start().started).toBe(true);
    expect(start()).toEqual({ started: false, reason: "starting" });
    await until(lease, (row) => row.owner !== null);
    expect(start()).toEqual({ started: false, reason: "running" });
  }, 30_000);

  it("A3 hands over to a different version: the old one finishes its batch and exits, the job continues", async () => {
    const queued = queueDemo({ batches: 12, delayMs: 200 });
    const old = start() as { pid: number };
    await until(() => job(queued.id).batch, (batch) => batch >= 2);
    // Pretend the running process is an older MEX.
    writer.db.prepare("UPDATE background SET version='0.0.1-old' WHERE id=1").run();
    const next = start();
    expect(next).toMatchObject({ started: true, replacing: "0.0.1-old" });
    await until(() => alive(old.pid), (value) => !value);
    await until(lease, (row) => row.pid === (next as { pid: number }).pid);
    await until(() => job(queued.id).state, (state) => state === "done");
    expect(resultRows(queued.id)).toEqual([...Array(12).keys()]);
  }, 60_000);

  it("A3 publishes a new dashboard link and tells a connected tab when an older helper hands over", async () => {
    const location = { home: writer.location.home, entry: bundle, waitMs: 10_000 };
    const queued = queueDemo({ batches: 8, delayMs: 250 });
    const old = mod.ensureBackground({ ...location, entry: oldBundle, args: [], force: true });
    if (!old.started) throw new Error("Could not start the older fixture helper.");
    pids.push(old.pid);
    keepHubOpen(writer, Date.now() + 120_000);
    const bound = await until(() => readBound(writer), current => current?.version === "0.0.1-old");
    const oldOrigin = `http://127.0.0.1:${bound!.port}`;
    const token = mintBootstrap(writer);
    const signed = await fetch(oldOrigin + "/api/v1/session/bootstrap", {
      method: "POST", headers: { origin: oldOrigin, "content-type": "application/json" },
      body: JSON.stringify({ token }), signal: AbortSignal.timeout(10_000),
    });
    expect(signed.status).toBe(201);
    await signed.body?.cancel();
    const stream = await fetch(oldOrigin + "/api/v1/events", {
      headers: { cookie: signed.headers.get("set-cookie")!.split(";", 1)[0]! }, signal: AbortSignal.timeout(15_000),
    });
    expect(stream.status).toBe(200);
    const messages = stream.text();
    const launch = await dashboard.launchMachineHub({ ...location, ensure: () => start() });
    try {
      expect(launch).toMatchObject({ origin: oldOrigin, mode: "background", replacement: "older-version" });
      expect(await messages).toContain('event: lifecycle\ndata: {"state":"updated"}');
      const hello = await fetch(new URL("/api/v1/hello", launch.buildSignInLink()), { signal: AbortSignal.timeout(5_000) });
      expect(await hello.json()).toMatchObject({ version: VERSION });
      await until(() => alive(old.pid), running => !running);
      await until(() => job(queued.id).state, state => state === "done");
      expect(resultRows(queued.id)).toEqual([...Array(8).keys()]);
    } finally { await launch.terminal?.close(); }
  }, 30_000);

  it("A2 restarts a stopped dashboard from its old heartbeat and prints the new sign-in link", async () => {
    keepHubOpen(writer, Date.now() + 120_000);
    const old = start();
    if (!old.started) throw new Error("Could not start the fixture helper.");
    const bound = await until(() => readBound(writer), current => current?.pid === old.pid);
    await stopHelpers([old.pid]);
    writer.db.prepare("UPDATE background SET heartbeat_at=? WHERE id=1").run(new Date(Date.now() - 60_000).toISOString());
    expect(await fetch(`http://127.0.0.1:${bound!.port}/api/v1/hello`, { signal: AbortSignal.timeout(2_000) }).catch(() => undefined)).toBeUndefined();

    const lines: string[] = [];
    await dashboard.runMachineHub({
      home: writer.location.home, entry: bundle, waitMs: 10_000, ensure: () => start(),
      openBrowser: false, out: line => lines.push(line), signal: AbortSignal.abort(),
    });
    expect(lines).toContain("Restarted the MEX background process (the old one stopped responding)");
    expect(lines).toContainEqual(expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/#token=/u));
    expect(readBound(writer)).toMatchObject({ port: bound!.port, version: VERSION });
    expect(readBound(writer)?.pid).not.toBe(old.pid);
  }, 30_000);

  it("opens a detached dashboard with automatic work off and leaves automatic jobs queued", async () => {
    const queued = queueDemo({ batches: 1, delayMs: 10 });
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background','enabled','false')").run();
    expect(start()).toEqual({ started: false, reason: "disabled" });

    const launch = await dashboard.launchMachineHub({
      home: writer.location.home, entry: bundle, waitMs: 10_000, ensure: () => start(),
    });
    try {
      expect(launch.mode).toBe("background");
      expect(lease().pid).toEqual(expect.any(Number));
      expect(job(queued.id).state).toBe("queued");
    } finally { await launch.terminal?.close(); }
  }, 30_000);

  it("A2 takes over a stale lease from a dead process and leaves a live one alone", async () => {
    writer.db.prepare("UPDATE background SET owner='background:999999:gone',pid=999999,version='x',heartbeat_at=? WHERE id=1").run(new Date().toISOString());
    const queued = queueDemo({ batches: 2, delayMs: 50 });
    start();
    await until(() => job(queued.id).state, (state) => state === "done");

    writer.db.prepare("UPDATE background SET owner=?,pid=?,version=?,heartbeat_at=? WHERE id=1")
      .run(`background:${process.pid}:test`, process.pid, (await import("../../version.js")).VERSION, new Date().toISOString());
    const child = spawn(process.execPath, [bundle], { env: { ...process.env, MEX_BACKGROUND: "1", MEX_RECORD_HOME: writer.location.home }, stdio: "ignore", windowsHide: true });
    pids.push(child.pid!);
    expect(await new Promise((done) => child.on("exit", done))).toBe(0);
    expect(lease().owner).toBe(`background:${process.pid}:test`);
  }, 30_000);

  it("exits when idle and clears the pending marker", async () => {
    const queued = queueDemo({ batches: 1, delayMs: 10 });
    expect(existsSync(join(writer.location.home, "jobs-pending"))).toBe(true);
    const started = start({ MEX_BACKGROUND_IDLE_MS: "500" }) as { pid: number };
    await until(() => job(queued.id).state, (state) => state === "done");
    await until(() => alive(started.pid), (value) => !value);
    expect(lease().owner).toBeNull();
    expect(existsSync(join(writer.location.home, "jobs-pending"))).toBe(false);
    expect(readFileSync(join(writer.location.home, "background.log"), "utf8")).toContain("stopping: idle");
  }, 30_000);

  it("stops over its memory cap without losing the job, which then runs elsewhere", async () => {
    const queued = queueDemo({ batches: 2, delayMs: 10 });
    const started = start({ MEX_BACKGROUND_MEMORY_MB: "1" }) as { pid: number };
    const paused = await until(() => ({ owner: lease().owner, log: logText() }),
      value => value.owner === null && value.log.includes("memory restarts paused"), 60_000);
    expect(paused.log).toContain("stopping: memory");
    expect(paused.log).toContain("handoff after memory");
    const starts = startedPids(paused.log);
    expect(starts.length).toBeGreaterThan(1);
    expect(starts.length).toBeLessThanOrEqual(1 + MEMORY_RESTART_LIMIT);
    expect(alive(started.pid)).toBe(false);
    const row = writer.db.prepare("SELECT state, reason FROM jobs WHERE id=?").get(queued.id) as { state: string; reason: string | null };
    expect(row).toEqual({ state: "queued", reason: MEMORY_HOLD_REASON });
    // A later command can still start one worker. The restart count only stops a worker replacing itself.
    const again = start({ MEX_BACKGROUND_MEMORY_MB: "1" });
    expect(again.started).toBe(true);
    if (!again.started) return;
    await until(() => alive(again.pid), value => !value, 60_000);
    expect(startedPids(logText()).length).toBe(starts.length + 1);
    expect(job(queued.id).state).toBe("queued");
    expect(await mod.runPendingInForeground(writer, 10_000)).toBe(2);
    expect(job(queued.id).state).toBe("done");
  }, 90_000);

  it("does not start another worker when a memory stop has nothing left to do", async () => {
    const started = start({ MEX_BACKGROUND_MEMORY_MB: "1" }) as { pid: number };
    await until(() => alive(started.pid), value => !value);
    await until(() => logText(), text => text.includes("stopping: memory"));
    await sleep(500);
    expect(startedPids(logText())).toHaveLength(1);
    expect(logText()).not.toContain("handoff after memory");
    expect(lease().owner).toBeNull();
  }, 30_000);

  it("is off with MEX_BACKGROUND=0, and the foreground runner does the work instead", async () => {
    vi.stubEnv("MEX_BACKGROUND", "0");
    try {
      const queued = queueDemo({ batches: 3, delayMs: 10 });
      expect(start()).toEqual({ started: false, reason: "disabled" });
      expect(await mod.runPendingInForeground(writer, 10_000)).toBe(3);
      expect(job(queued.id).state).toBe("done");
    } finally { vi.stubEnv("MEX_BACKGROUND", ""); }
  });

  it("never starts from inside a background run, and doesn't start without work", () => {
    expect(start({}, false)).toEqual({ started: false, reason: "no-work" });
    vi.stubEnv("MEX_BACKGROUND", "1");
    try { expect(start()).toEqual({ started: false, reason: "inside-background" }); }
    finally { vi.stubEnv("MEX_BACKGROUND", ""); }
  });

  it("A8 restarts from the cheap marker only when work is pending", () => {
    expect(mod.restartIfPending({ home: writer.location.home, entry: bundle, args: [] })).toBeUndefined();
    queueDemo({ batches: 1, delayMs: 10 });
    const result = mod.restartIfPending({ home: writer.location.home, entry: bundle, args: [] });
    expect(result?.started).toBe(true);
    if (result?.started) pids.push(result.pid);
    unlinkSync(join(writer.location.home, "jobs-pending"));
    expect(mod.restartIfPending({ home: writer.location.home, entry: bundle, args: [] })).toBeUndefined();
  });
});

describe("the background log from outside the worker", () => {
  it("appends one timestamped line, rolls an oversized log over, and never throws", () => {
    const file = join(writer.location.home, "background.log");
    writeFileSync(file, "x".repeat(mod.LOG_LIMIT_BYTES + 1));
    mod.appendBackgroundLog(writer.location.home, "Review read failed while reading GitHub reviews (TypeError).");
    expect(readFileSync(`${file}.1`, "utf8")).toHaveLength(mod.LOG_LIMIT_BYTES + 1);
    expect(logText()).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z Review read failed while reading GitHub reviews \(TypeError\)\.\n$/u);
    expect(() => mod.appendBackgroundLog(join(home, "missing", "home"), "lost")).not.toThrow();
    expect(existsSync(join(home, "missing"))).toBe(false);
  });
});
