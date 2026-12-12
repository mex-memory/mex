import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCheckoutEnabled, setGlobalEnabled } from "../../controls/index.js";
import { keepHubOpen, readBound } from "../../hub/machine/state.js";
import { USAGE_WINDOW_WAIT } from "../../model-runner/budget-queue.js";
import { BackgroundAgentsDisabledError, launchRetryPending, nextLaunchRetry } from "../../model-runner/errors.js";
import { formatStatus, readStatus } from "../../status.js";
import { backgroundStatus, backgroundWorkWaiting, describeBackground, ensureBackground, queueJob, runBackground } from "../background.js";
import { setSetting } from "../../settings/index.js";
import { runJobsList } from "../jobs-command.js";
import { registerJobKind, requestJob, type JobRow } from "../jobs.js";
import { openRecord, type RecordWriter } from "../index.js";
import { modelWaitFields } from "../wait-hold.js";

let releaseSoon = false;
let soonRuns = 0;

registerJobKind<unknown, { launchRetry?: { failures: number; retryAt: number } }>({
  name: "helper-blocked-probe",
  label: "Memory filter",
  scope: "machine",
  sideEffects: "none",
  ready(job) { return !launchRetryPending(job.checkpoint, Date.now()); },
  runBatch() {
    if (process.env.MEX_SETUP_BACKGROUND_AGENTS === "0") {
      return {
        checkpoint: { launchRetry: nextLaunchRetry(undefined, Date.now()) },
        ...modelWaitFields(new BackgroundAgentsDisabledError("codex")),
      };
    }
    return { checkpoint: {}, done: true, results: 1, summary: "The filter ran." };
  },
});

registerJobKind({
  name: "helper-soon-probe",
  label: "Deep analysis",
  scope: "machine",
  sideEffects: "none",
  ready() { return releaseSoon; },
  runBatch() {
    soonRuns += 1;
    if (!releaseSoon) return { checkpoint: {}, wait: "Paused.", hold: "soon" as const, until: Date.now() + 60_000 };
    return { checkpoint: {}, done: true, results: 1, summary: "continued" };
  },
});

registerJobKind({
  name: "helper-untimed-probe",
  label: "Memory filter",
  scope: "machine",
  sideEffects: "none",
  ready() { return false; },
  runBatch() { return { checkpoint: {}, wait: "Paused.", hold: "soon" as const }; },
});

registerJobKind({
  name: "helper-stale-probe",
  label: "Deep analysis",
  scope: "machine",
  sideEffects: "none",
  ready() { return false; },
  runBatch() { return { checkpoint: {}, wait: "Paused.", hold: "soon" as const, until: Date.now() - 16 * 60_000 }; },
});

registerJobKind({
  name: "helper-off-probe",
  label: "Memory filter",
  scope: "project",
  sideEffects: "none",
  ready() { return true; },
  runBatch() { return { checkpoint: {}, done: true, results: 1, summary: "The filter ran." }; },
});

registerJobKind({
  name: "helper-unmarked-probe",
  label: "Memory filter",
  scope: "machine",
  sideEffects: "none",
  ready() { return false; },
  runBatch() { return { checkpoint: {}, wait: USAGE_WINDOW_WAIT }; },
});

let root = "";
let writer: RecordWriter | undefined;

function open(repoName?: string): RecordWriter {
  root = mkdtempSync(join(tmpdir(), "mex-bg-idle-"));
  const repo = repoName ? join(root, repoName) : undefined;
  if (repo) mkdirSync(repo);
  vi.stubEnv("MEX_HOME", root);
  vi.stubEnv("MEX_TELEMETRY", "0");
  vi.stubEnv("DO_NOT_TRACK", "1");
  vi.stubEnv("CLAUDE_CONFIG_DIR", root);
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("COPILOT_HOME", root);
  writer = openRecord({ ...(repo ? { home: root, projectPath: repo } : {}), isNetwork: () => false });
  return writer;
}

afterEach(() => {
  try { writer?.close(); } catch { /* already closed */ }
  writer = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  releaseSoon = false;
  soonRuns = 0;
});

function row(id: string): JobRow {
  return writer!.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow;
}

it("leaves background work queued while switched off and runs it once switched on", async () => {
  const writer = open("repo");
  vi.stubEnv("MEX_BACKGROUND", undefined);
  const home = writer.location.home;
  const projectId = writer.checkout(join(root, "repo"))!.project_id;
  const { job } = queueJob(writer, { kind: "helper-off-probe", projectId });
  setSetting("background.enabled", "off", { home });
  expect(ensureBackground({ home })).toEqual({ started: false, reason: "disabled" });
  expect(await runBackground({ home })).toBe("disabled");
  expect(row(job.id).state).toBe("queued");
  setSetting("background.enabled", "on", { home });
  expect(await runBackground({ home, settings: { pollMs: 5, idleMs: 10 }, memory: () => 0 })).toBe("idle");
  expect(row(job.id).state).toBe("done");
});

it("keeps the dashboard up with automatic work off and runs only explicitly started or resumed jobs", async () => {
  const writer = open("repo");
  const home = writer.location.home;
  const projectId = writer.checkout(join(root, "repo"))!.project_id;
  const resumed = queueJob(writer, { kind: "helper-off-probe", projectId }).job;
  requestJob(writer, resumed.id, "pause");
  setSetting("background.enabled", "off", { home });
  keepHubOpen(writer, Date.now() + 60_000);
  const worker = runBackground({ home, settings: { pollMs: 10, idleMs: 50 }, memory: () => 0 });
  try {
    await until(() => readBound(writer)?.mode === "background", 10_000);
    const port = readBound(writer)!.port;
    const hello = () => fetch(`http://127.0.0.1:${port}/api/v1/hello`, { signal: AbortSignal.timeout(5_000) });
    expect((await hello()).status).toBe(200);

    const automatic = queueJob(writer, { kind: "helper-soon-probe" }).job;
    requestJob(writer, resumed.id, "resume");
    await until(() => row(resumed.id).state === "done", 10_000);
    const started = queueJob(writer, { kind: "helper-off-probe", projectId, manual: true }).job;
    await until(() => row(started.id).state === "done", 10_000);
    expect(row(automatic.id).state).toBe("queued");
    expect(soonRuns).toBe(0);

    setSetting("background.enabled", "on", { home });
    await until(() => row(automatic.id).state === "waiting", 10_000);
    setSetting("background.enabled", "off", { home });
    expect((await hello()).status).toBe(200);
  } finally {
    setGlobalEnabled(writer, false);
    expect(await worker).toBe("disabled");
  }
  expect(readBound(writer)).toBeUndefined();
});
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function until(ready: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(25);
  }
}

const settings = { idleMs: 2500, pollMs: 40, heartbeatMs: 50, memoryMb: 4096, leaseMs: 30_000, takeoverMs: 30_000 };

it("stops when the only job is waiting on background agents, then runs it once they are allowed", async () => {
  const home = open();
  vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS", "0");
  const queued = queueJob(home, { kind: "helper-blocked-probe" });
  const marker = join(home.location.home, "jobs-pending");
  expect(existsSync(marker)).toBe(true);
  const notes: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    notes.push(String(chunk));
    return true;
  });
  const done = runBackground({
    home: home.location.home, isNetwork: () => false, settings, memory: () => 0,
  });
  let idleLine = "";
  try {
    await until(() => {
      const status = backgroundStatus(home);
      idleLine = describeBackground(status);
      return status.running === true && idleLine.includes("Background: idle. It stops at")
        && idleLine.includes("Background agent commands are off.");
    }, 15_000);
    expect(idleLine).not.toContain("up, with work waiting");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    await runJobsList({});
    const jobs = lines.join("\n");
    expect(jobs).toContain("Background: idle. It stops at");
    expect(jobs).toContain("Background agent commands are off.");
    expect(jobs).not.toContain("up, with work waiting");
    const view = readStatus({ isNetwork: () => false, cwd: root });
    expect(view.background?.helper).toContain("Background: idle. It stops at");
    expect(view.background?.helper).toContain("Memory filter is waiting: Background agent commands are off.");
    expect(view.background?.helper).not.toContain("up, with work waiting");
    const doctor = formatStatus(view, { doctor: true });
    const statusText = formatStatus(view);
    expect(doctor).toContain(view.background?.helper ?? "");
    expect(statusText).toContain(view.background?.helper ?? "");
    expect(await done).toBe("idle");
  } finally {
    spy.mockRestore();
    vi.stubEnv("MEX_BACKGROUND", "0");
    await Promise.race([done.catch(() => undefined), sleep(3000)]);
    vi.stubEnv("MEX_BACKGROUND", "");
  }
  expect(notes.join("")).toContain("stopping: idle");
  const waiting = row(queued.job.id);
  expect(waiting.state).toBe("waiting");
  expect(waiting.reason).toBe("Background agent commands are off.");
  expect(waiting.wait_hold).toBe("blocked");
  expect(waiting.state).not.toBe("failed");
  expect(waiting.state).not.toBe("cancelled");
  expect(existsSync(marker)).toBe(true);
  expect(backgroundWorkWaiting(home)).toBe(true);

  vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS", "1");
  const again = runBackground({
    home: home.location.home, isNetwork: () => false, settings, memory: () => 0,
  });
  try {
    expect(await again).toBe("idle");
  } finally {
    vi.stubEnv("MEX_BACKGROUND", "0");
    await Promise.race([again.catch(() => undefined), sleep(3000)]);
  }
  const finished = row(queued.job.id);
  expect(finished.state).toBe("done");
  expect(finished.reason).not.toBe("Background agent commands are off.");
  expect(finished.results).toBe(1);
  expect(existsSync(marker)).toBe(false);
  expect(backgroundWorkWaiting(home)).toBe(false);
}, 40_000);

it("keeps the helper up while a job is in a backoff, whatever the sentence says", async () => {
  const home = open();
  releaseSoon = false;
  soonRuns = 0;
  const queued = queueJob(home, { kind: "helper-soon-probe" });
  let settled = false;
  const done = runBackground({
    home: home.location.home, isNetwork: () => false,
    settings: { ...settings, idleMs: 600 }, memory: () => 0,
  }).then((reason) => { settled = true; return reason; });
  try {
    await until(() => soonRuns >= 1 && row(queued.job.id).state === "waiting", 15_000);
    expect(row(queued.job.id)).toMatchObject({ state: "waiting", reason: "Paused.", wait_hold: "soon" });
    const runs = soonRuns;
    await sleep(1500);
    expect(settled).toBe(false);
    expect(soonRuns).toBe(runs);
    const text = describeBackground(backgroundStatus(home));
    expect(text).toBe("Background: up, with work waiting.");
    expect(text).not.toContain("idle");
    releaseSoon = true;
    expect(await done).toBe("idle");
  } finally {
    releaseSoon = true;
    vi.stubEnv("MEX_BACKGROUND", "0");
    await Promise.race([done.catch(() => undefined), sleep(3000)]);
  }
  expect(row(queued.job.id).state).toBe("done");
  expect(row(queued.job.id).state).not.toBe("waiting");
}, 30_000);

it("does not keep the helper up when a wait omits its hold, even if the sentence sounds temporary", async () => {
  const home = open();
  const queued = queueJob(home, { kind: "helper-unmarked-probe" });
  const done = runBackground({
    home: home.location.home, isNetwork: () => false, settings, memory: () => 0,
  });
  try {
    await until(() => {
      const text = describeBackground(backgroundStatus(home));
      return text.includes("Background: idle. It stops at") && text.includes(USAGE_WINDOW_WAIT);
    }, 15_000);
    const text = describeBackground(backgroundStatus(home));
    expect(text).not.toContain("up, with work waiting");
    expect(await done).toBe("idle");
  } finally {
    vi.stubEnv("MEX_BACKGROUND", "0");
    await Promise.race([done.catch(() => undefined), sleep(3000)]);
  }
  const waiting = row(queued.job.id);
  expect(waiting.state).toBe("waiting");
  expect(waiting.reason).toBe(USAGE_WINDOW_WAIT);
  expect(waiting.wait_hold).toBe("blocked");
  expect(waiting.state).not.toBe("failed");
  expect(existsSync(join(home.location.home, "jobs-pending"))).toBe(true);
}, 30_000);

it("stops when automatic work is off for the only queued job, then runs it once work is allowed", async () => {
  const home = open("repo");
  const repo = join(root, "repo");
  const projectId = home.checkout(repo)!.project_id;
  setCheckoutEnabled(home, repo, false);
  const queued = queueJob(home, { kind: "helper-off-probe", projectId });
  const marker = join(home.location.home, "jobs-pending");
  expect(existsSync(marker)).toBe(true);
  const done = runBackground({
    home: home.location.home, isNetwork: () => false, settings, memory: () => 0,
  });
  let idleLine = "";
  try {
    await until(() => {
      const status = backgroundStatus(home);
      idleLine = describeBackground(status);
      return status.running === true && idleLine.includes("Background: idle. It stops at")
        && idleLine.includes("MEX is off here.");
    }, 15_000);
    expect(idleLine).not.toContain("up, with work waiting");
    expect(await done).toBe("idle");
  } finally {
    vi.stubEnv("MEX_BACKGROUND", "0");
    await Promise.race([done.catch(() => undefined), sleep(3000)]);
    vi.stubEnv("MEX_BACKGROUND", "");
  }
  const held = row(queued.job.id);
  expect(held.state).toBe("queued");
  expect(held.state).not.toBe("failed");
  expect(held.state).not.toBe("cancelled");
  expect(held.state).not.toBe("done");
  expect(existsSync(marker)).toBe(true);
  expect(backgroundWorkWaiting(home)).toBe(true);
  setCheckoutEnabled(home, repo, true);
  const again = runBackground({
    home: home.location.home, isNetwork: () => false, settings, memory: () => 0,
  });
  try {
    expect(await again).toBe("idle");
  } finally {
    vi.stubEnv("MEX_BACKGROUND", "0");
    await Promise.race([again.catch(() => undefined), sleep(3000)]);
  }
  const finished = row(queued.job.id);
  expect(finished.state).toBe("done");
  expect(finished.results).toBe(1);
  expect(finished.state).not.toBe("queued");
  expect(existsSync(marker)).toBe(false);
  expect(backgroundWorkWaiting(home)).toBe(false);
}, 40_000);

it("stops when a soon wait has no clear-by time", async () => {
  const home = open();
  const queued = queueJob(home, { kind: "helper-untimed-probe" });
  const done = runBackground({
    home: home.location.home, isNetwork: () => false, settings, memory: () => 0,
  });
  try {
    await until(() => {
      const text = describeBackground(backgroundStatus(home));
      return text.includes("Background: idle. It stops at") && text.includes("Paused.");
    }, 15_000);
    const text = describeBackground(backgroundStatus(home));
    expect(text).not.toContain("up, with work waiting");
    expect(await done).toBe("idle");
  } finally {
    vi.stubEnv("MEX_BACKGROUND", "0");
    await Promise.race([done.catch(() => undefined), sleep(3000)]);
  }
  const waiting = row(queued.job.id);
  expect(waiting.state).toBe("waiting");
  expect(waiting.wait_hold).toBe("blocked");
  expect(waiting.reason).toBe("Paused.");
  expect(waiting.state).not.toBe("failed");
  expect(waiting.state).not.toBe("done");
  expect(existsSync(join(home.location.home, "jobs-pending"))).toBe(true);
}, 30_000);

it("stops when a soon wait's clear-by time is already past the idle window", async () => {
  const home = open();
  const queued = queueJob(home, { kind: "helper-stale-probe" });
  const done = runBackground({
    home: home.location.home, isNetwork: () => false, settings, memory: () => 0,
  });
  try {
    await until(() => {
      const text = describeBackground(backgroundStatus(home));
      return text.includes("Background: idle. It stops at") && text.includes("Paused.");
    }, 15_000);
    const text = describeBackground(backgroundStatus(home));
    expect(text).not.toContain("up, with work waiting");
    expect(await done).toBe("idle");
  } finally {
    vi.stubEnv("MEX_BACKGROUND", "0");
    await Promise.race([done.catch(() => undefined), sleep(3000)]);
  }
  const waiting = row(queued.job.id);
  expect(waiting.state).toBe("waiting");
  expect(waiting.wait_hold).toBe("soon");
  expect(waiting.reason).toBe("Paused.");
  expect(waiting.state).not.toBe("failed");
  expect(waiting.state).not.toBe("done");
  const clearBy = JSON.parse(waiting.checkpoint!).waitUntil as number;
  expect(clearBy).toBeLessThan(Date.now());
  expect(existsSync(join(home.location.home, "jobs-pending"))).toBe(true);
}, 30_000);
