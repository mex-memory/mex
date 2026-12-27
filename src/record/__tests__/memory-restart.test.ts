import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backgroundSuccessor, runBackground, backgroundStatus } from "../background.js";
import { openRecord, type RecordWriter } from "../index.js";
import { enqueueJob, registerJobKind } from "../jobs.js";
import {
  MEMORY_HOLD_REASON, MEMORY_RESTART_KEY, MEMORY_RESTART_LIMIT, MEMORY_RESTART_SOON_MS, MEMORY_RESTART_WINDOW_MS,
  decodeMemoryRestart, encodeMemoryRestart, nextMemoryRestart, type MemoryRestartState,
} from "../memory-restart.js";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const settings = { memoryMb: 1, pollMs: 60_000, heartbeatMs: 60_000, leaseMs: 120_000, idleMs: 60_000, takeoverMs: 5_000 };

registerJobKind({
  name: "memory-probe", label: "Memory probe", scope: "machine", sideEffects: "none",
  runBatch: () => ({ done: false, results: 1, checkpoint: { n: 1 } }),
});
registerJobKind({
  name: "memory-probe-fail", label: "Memory probe fail", scope: "machine", sideEffects: "none",
  runBatch: () => { throw new Error("fixture stop"); },
});

describe("memory restart policy", () => {
  const state = (count: number, since = NOW, hold = false): MemoryRestartState => ({ count, since, hold });

  it("starts a successor for a quick stop, and stops after a few", () => {
    let current = state(0);
    const spawned: boolean[] = [];
    for (let n = 0; n < MEMORY_RESTART_LIMIT + 1; n++) {
      const next = nextMemoryRestart(current, { now: NOW, startedAt: NOW, progressed: false, pending: true });
      spawned.push(next.spawn);
      current = next.state;
    }
    expect(spawned).toEqual([true, true, true, false]);
    expect(current).toMatchObject({ count: MEMORY_RESTART_LIMIT, hold: true });
  });

  it("leaves the record alone when nothing is waiting", () => {
    const previous = state(1, NOW - 1000);
    expect(nextMemoryRestart(previous, { now: NOW, startedAt: NOW, progressed: false, pending: false }))
      .toEqual({ state: previous, spawn: false, held: false });
  });

  it("counts a stop with no batch even after the short window, and a quick stop that did finish a batch", () => {
    const quiet = nextMemoryRestart(state(0, NOW), {
      now: NOW + MEMORY_RESTART_SOON_MS + 60_000, startedAt: NOW, progressed: false, pending: true,
    });
    expect(quiet.spawn).toBe(true);
    expect(quiet.state.count).toBe(1);
    const soon = nextMemoryRestart(state(0, NOW), {
      now: NOW + 10_000, startedAt: NOW, progressed: true, pending: true,
    });
    expect(soon.state.count).toBe(1);
  });

  it("starts again after a batch that ran past the short window, and after the count expires", () => {
    const productive = nextMemoryRestart(state(MEMORY_RESTART_LIMIT, NOW, true), {
      now: NOW + MEMORY_RESTART_SOON_MS, startedAt: NOW, progressed: true, pending: true,
    });
    expect(productive).toMatchObject({ spawn: true, held: false, state: { count: 0, hold: false } });
    const expired = nextMemoryRestart(state(MEMORY_RESTART_LIMIT, NOW - MEMORY_RESTART_WINDOW_MS - 1, true), {
      now: NOW, startedAt: NOW, progressed: false, pending: true,
    });
    expect(expired.spawn).toBe(true);
    expect(expired.state.count).toBe(1);
    expect(expired.state.hold).toBe(false);
  });

  it("names the detached worker, and nothing else", () => {
    expect(backgroundSuccessor(["node", "C:/app/cli.js", "__background"])).toEqual({
      entry: "C:/app/cli.js", args: ["__background"],
    });
    expect(backgroundSuccessor(["node", "C:/app/cli.js", "learn"])).toBeUndefined();
    expect(backgroundSuccessor(["node", "C:/app/entry.js"], "C:/app/entry.js")).toEqual({
      entry: "C:/app/entry.js", args: [],
    });
  });

  it("keeps a pause flag when the window expires, and ignores a broken record", () => {
    const raw = encodeMemoryRestart({ count: 2, since: NOW - MEMORY_RESTART_WINDOW_MS - 1, hold: true });
    expect(decodeMemoryRestart(raw, NOW)).toMatchObject({ count: 0, hold: true });
    expect(decodeMemoryRestart("nope", NOW)).toEqual({ count: 0, since: NOW, hold: false });
    expect(decodeMemoryRestart(undefined, NOW)).toEqual({ count: 0, since: NOW, hold: false });
    expect(JSON.parse(encodeMemoryRestart({ count: 1, since: NOW, hold: false })).hold).toBeUndefined();
  });
});

describe("a worker that stops for memory", () => {
  let root: string;
  let writer: RecordWriter;
  beforeEach(() => {
    vi.stubEnv("MEX_TELEMETRY", "0");
    vi.stubEnv("DO_NOT_TRACK", "1");
    root = mkdtempSync(join(tmpdir(), "mex-memory-restart-"));
    writer = openRecord({ home: join(root, "mex"), isNetwork: () => false });
  });
  afterEach(() => {
    writer.close();
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function stop(options: { memory?: () => number; clock?: () => number } = {}) {
    const spawned: string[] = [];
    const reason = await runBackground({
      home: writer.location.home, isNetwork: () => false, settings, entry: "worker.js",
      memory: options.memory ?? (() => Infinity), clock: options.clock,
      startSuccessor: entry => { spawned.push(entry); return 4242; },
    });
    return { reason, spawned };
  }

  function job(kind = "memory-probe") {
    return writer.db.prepare("SELECT state, reason FROM jobs WHERE kind=?").get(kind) as { state: string; reason: string | null };
  }

  it("starts one successor from the background command itself", async () => {
    const argv = process.argv;
    process.argv = [argv[0]!, "cli.js", "__background"];
    try {
      enqueueJob(writer, { kind: "memory-probe" });
      const spawned: string[] = [];
      const reason = await runBackground({
        home: writer.location.home, isNetwork: () => false, settings, memory: () => Infinity,
        startSuccessor: (entry, args) => { spawned.push(`${entry} ${args.join(" ")}`); return 4242; },
      });
      expect(reason).toBe("memory");
      expect(spawned).toEqual(["cli.js __background"]);
      expect(writer.db.prepare("SELECT owner FROM background WHERE id=1").get()).toEqual({ owner: null });
    } finally { process.argv = argv; }
  });

  it("does not start a successor from an ordinary command", async () => {
    enqueueJob(writer, { kind: "memory-probe" });
    const spawned: string[] = [];
    const reason = await runBackground({
      home: writer.location.home, isNetwork: () => false, settings, memory: () => Infinity,
      startSuccessor: entry => { spawned.push(entry); return 4242; },
    });
    expect(reason).toBe("memory");
    expect(spawned).toEqual([]);
    expect(job()).toEqual({ state: "queued", reason: null });
  });

  it("starts one successor when a job is still queued", async () => {
    enqueueJob(writer, { kind: "memory-probe" });
    const result = await stop();
    expect(result.reason).toBe("memory");
    expect(result.spawned).toEqual(["worker.js"]);
    expect(job()).toEqual({ state: "queued", reason: null });
    expect(writer.db.prepare("SELECT owner FROM background WHERE id=1").get()).toEqual({ owner: null });
    expect(decodeMemoryRestart(writer.setting("background", MEMORY_RESTART_KEY) ?? undefined, Date.now()).count).toBe(1);
  });

  it("does not start one when nothing is waiting", async () => {
    const result = await stop();
    expect(result.reason).toBe("memory");
    expect(result.spawned).toEqual([]);
    expect(writer.setting("background", MEMORY_RESTART_KEY)).toBeUndefined();
  });

  it("stops spawning after a few immediate stops and says why", async () => {
    enqueueJob(writer, { kind: "memory-probe" });
    const spawned: number[] = [];
    for (let n = 0; n < MEMORY_RESTART_LIMIT + 1; n++) spawned.push((await stop()).spawned.length);
    expect(spawned).toEqual([1, 1, 1, 0]);
    expect(job()).toEqual({ state: "queued", reason: MEMORY_HOLD_REASON });
    expect(backgroundStatus(writer).hold).toBe(MEMORY_HOLD_REASON);
  });

  it("does not spawn again when the next stop is still immediate, even after the pause line was cleared", async () => {
    enqueueJob(writer, { kind: "memory-probe-fail" });
    let now = NOW;
    let seen = false;
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background',?,?)").run(
      MEMORY_RESTART_KEY, encodeMemoryRestart({ count: MEMORY_RESTART_LIMIT, since: now, hold: true }));
    const result = await stop({
      clock: () => now,
      memory: () => {
        if (!seen) { seen = true; return 1; }
        now += 1000;
        return 10 * 1024 * 1024;
      },
    });
    expect(result.spawned).toEqual([]);
    expect(job("memory-probe-fail").reason).toBe("fixture stop");
    expect(decodeMemoryRestart(writer.setting("background", MEMORY_RESTART_KEY) ?? undefined, now)).toMatchObject({
      count: MEMORY_RESTART_LIMIT, hold: true,
    });
  });

  it("hands off again after a batch that ran long enough", async () => {
    enqueueJob(writer, { kind: "memory-probe" });
    let now = NOW;
    let seen = false;
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background',?,?)").run(
      MEMORY_RESTART_KEY, encodeMemoryRestart({ count: MEMORY_RESTART_LIMIT, since: now, hold: true }));
    writer.db.prepare("UPDATE jobs SET reason=? WHERE kind='memory-probe'").run(MEMORY_HOLD_REASON);
    const result = await stop({
      clock: () => now,
      memory: () => {
        if (!seen) { seen = true; return 1; }
        now += MEMORY_RESTART_SOON_MS;
        return 10 * 1024 * 1024;
      },
    });
    expect(result.spawned).toEqual(["worker.js"]);
    expect(job().reason).toBeNull();
    expect(decodeMemoryRestart(writer.setting("background", MEMORY_RESTART_KEY) ?? undefined, now)).toMatchObject({ count: 0, hold: false });
  });
});
