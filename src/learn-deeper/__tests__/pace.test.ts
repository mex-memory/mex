import { afterEach, expect, it, vi } from "vitest";
import { ForgeClient, SourceError, Stopped } from "../forge.js";
import { readPace, requestPace } from "../pace.js";

it("reduces queued GraphQL concurrency after a congested wave without blocking REST reads", async () => {
  const pace = requestPace(8, undefined, Date.now, 6, undefined, true);
  let fail!: () => void, release!: () => void;
  const failedWave = new Promise<void>(resolve => { fail = resolve; });
  const nextWave = new Promise<void>(resolve => { release = resolve; });
  const starts: number[] = [];
  let nextStarted!: () => void;
  const started = new Promise<void>(resolve => { nextStarted = resolve; });
  const flights = Array.from({ length: 12 }, (_, i) => pace.run(async () => {
    starts.push(i);
    if (i < 6) {
      await failedWave;
      throw new SourceError("limit");
    }
    if (i === 6) nextStarted();
    await nextWave;
  }, undefined, true).catch(error => { expect(error).toMatchObject({ problem: "limit" }); }));
  try {
    await Promise.resolve();
    expect(starts).toEqual([0, 1, 2, 3, 4, 5]);
    fail();
    await started;
    await expect(pace.run(async () => "REST")).resolves.toBe("REST");
    expect(starts).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(pace.heavyInFlight()).toBe(3);
  } finally {
    fail();
    release();
    await Promise.all(flights);
  }
  expect(starts).toHaveLength(12);
});

it("restores GraphQL concurrency gradually after successful reads", async () => {
  const pace = requestPace(6, undefined, Date.now, 6, undefined, true);
  await expect(pace.run(async () => { throw new SourceError("limit"); }, undefined, true)).rejects.toMatchObject({ problem: "limit" });
  for (let i = 0; i < 12; i++) await pace.run(async () => {}, undefined, true);

  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const flights = Array.from({ length: 6 }, () => pace.run(() => hold, undefined, true));
  try { expect(pace.heavyInFlight()).toBe(4); }
  finally {
    release();
    await Promise.all(flights);
  }
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

it("keeps anonymous reads one at a time and authenticated reads within four", async () => {
  vi.useFakeTimers();
  for (const [anonymous, bound] of [[true, 1], [false, 4]] as const) {
    const pace = readPace(anonymous, sleep);
    let active = 0, max = 0;
    const tasks = Array.from({ length: 8 }, () => pace.run(async () => {
      active++;
      max = Math.max(max, active, pace.inFlight());
      await sleep(20);
      active--;
    }));
    const pending = Promise.all(tasks);
    await vi.runAllTimersAsync();
    await pending;
    expect(max).toBe(bound);
    expect(pace.inFlight()).toBe(0);
  }
});

it("backs off on 403 and 429 using retry-after, and on the reset time when it is later", async () => {
  vi.useFakeTimers();
  const start = Date.now();
  vi.setSystemTime(start);
  for (const status of [429, 403] as const) {
    let calls = 0;
    const request = vi.fn(async () => {
      calls++;
      if (calls === 1) return new Response("", { status, headers: { "retry-after": "2" } });
      return Response.json({ data: { ok: true } });
    });
    const client = new ForgeClient({ host: "github.com", slug: "fiction/transports" }, "fixture-token", request, 0);
    const pace = readPace(false, sleep, () => Date.now());
    const done = pace.run(() => client.graphql("query { ok }", {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(20);
    await expect(done).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
  }
  let calls = 0;
  const reset = Math.floor(start / 1000) + 10;
  const request = vi.fn(async () => {
    calls++;
    if (calls === 1) return new Response("", { status: 429, headers: { "retry-after": "2", "x-ratelimit-reset": String(reset) } });
    return Response.json({ data: { ok: true } });
  });
  const client = new ForgeClient({ host: "github.com", slug: "fiction/transports" }, "fixture-token", request, 0);
  const done = readPace(false, sleep, () => Date.now()).run(() => client.graphql("query { ok }", {}));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(8_000);
  await expect(done).resolves.toEqual({ ok: true });
  expect(calls).toBe(2);
});

it("keeps at most two heavy reads in flight while light reads use the spare slots", async () => {
  vi.useFakeTimers();
  const pace = readPace(false, sleep);
  let heavy = 0, maxHeavy = 0, active = 0, max = 0;
  const tasks = [
    ...Array.from({ length: 6 }, () => pace.run(async () => {
      heavy++;
      active++;
      maxHeavy = Math.max(maxHeavy, heavy, pace.heavyInFlight());
      max = Math.max(max, active);
      await sleep(50);
      heavy--;
      active--;
    }, undefined, true)),
    ...Array.from({ length: 4 }, () => pace.run(async () => {
      active++;
      max = Math.max(max, active);
      await sleep(50);
      active--;
    })),
  ];
  const pending = Promise.all(tasks);
  await vi.runAllTimersAsync();
  await pending;
  expect(maxHeavy).toBe(2);
  expect(max).toBeGreaterThan(2);
  expect(max).toBeLessThanOrEqual(4);
  expect(pace.inFlight()).toBe(0);
  expect(pace.heavyInFlight()).toBe(0);
});

it("stops a rate-limit wait when the read is aborted", async () => {
  vi.useFakeTimers();
  const pace = requestPace(4, sleep, () => Date.now());
  const controller = new AbortController();
  const done = pace.run(async () => { throw new SourceError("rate-limit", Date.now() + 60_000); }, controller.signal);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(done).rejects.toBeInstanceOf(Stopped);
});

it("leaves the queue when the read is stopped", async () => {
  const pace = requestPace(1, sleep, () => Date.now());
  let release!: () => void;
  const held = pace.run(() => new Promise<void>(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const stop = new AbortController();
  const queued = pace.run(() => Promise.resolve("ran"), stop.signal);
  stop.abort();
  await expect(queued).rejects.toBeInstanceOf(Stopped);
  release();
  await held;
  expect(pace.inFlight()).toBe(0);
});
