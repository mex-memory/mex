import { afterEach, expect, it, vi } from "vitest";
import { ForgeClient, SourceError, Stopped } from "../forge.js";
import { readPace, requestPace } from "../pace.js";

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
