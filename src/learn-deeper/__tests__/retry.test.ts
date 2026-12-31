import { afterEach, expect, it, vi } from "vitest";
import { ForgeClient, Stopped } from "../forge.js";
import { readPace } from "../pace.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const repo = { host: "github.com" as const, slug: "fiction/transports" };
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
const ok = () => Response.json({ data: { ok: true } });
const client = (request: typeof fetch) => new ForgeClient(repo, "fixture-token", request, 0);

function hang(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
    });
  });
}

it.each([
  ["a network error", async () => { throw new TypeError("fetch failed"); }],
  ["an HTTP 502", async () => new Response("bad gateway", { status: 502 })],
  ["a GraphQL timeout", async () => Response.json({ errors: [{ type: "TIMEOUT", message: "Your query was timed out." }] })],
  ["a GraphQL server glitch", async () => Response.json({ errors: [{ message: "Something went wrong." }] })],
] as const)("retries %s and succeeds on the second try", async (_name, fail) => {
  vi.useFakeTimers();
  let calls = 0;
  const request = vi.fn(async () => {
    calls++;
    if (calls === 1) return fail();
    return ok();
  });
  const done = client(request).graphql("query { ok }", {});
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(1_500);
  await expect(done).resolves.toEqual({ ok: true });
  expect(calls).toBe(2);
});

it("retries a timed-out request and succeeds on the second try", async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), Number(ms));
    return controller.signal;
  });
  let calls = 0;
  const request = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    if (calls === 1) return hang(init);
    return Promise.resolve(ok());
  });
  const done = client(request).graphql("query { ok }", {});
  await vi.advanceTimersByTimeAsync(20_000);
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(1_500);
  await expect(done).resolves.toEqual({ ok: true });
  expect(calls).toBe(2);
});

it("retries a body read that dies and succeeds on the second try", async () => {
  vi.useFakeTimers();
  let calls = 0;
  const request = vi.fn(async () => {
    calls++;
    if (calls === 1) {
      return new Response(new ReadableStream({ pull(controller) {
        controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
      } }),
        { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return ok();
  });
  const done = client(request).graphql("query { ok }", {});
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(1_500);
  await expect(done).resolves.toEqual({ ok: true });
  expect(calls).toBe(2);
});

it.each(["a network error", "an HTTP 502"] as const)("stays offline after three %s failures", async (kind) => {
  vi.useFakeTimers();
  const request = vi.fn(async () => {
    if (kind === "a network error") throw new TypeError("fetch failed");
    return new Response("bad gateway", { status: 502 });
  });
  const done = client(request).graphql("query { ok }", {});
  const settled = expect(done).rejects.toMatchObject({ problem: "offline" });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(4_000);
  await settled;
  expect(request).toHaveBeenCalledTimes(3);
});

it.each(["timeout", "temporary"] as const)("keeps failed review requests distinct from offline (%s)", async problem => {
  vi.useFakeTimers();
  const request = vi.fn(async () => {
    if (problem === "timeout") throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    return new Response(null, { status: 502 });
  });
  const forge = client(request);
  forge.watchRateLimits = true;
  const rejected = expect(forge.get("/repos/fiction/transports")).rejects.toMatchObject({ problem, retryable: false });
  await vi.advanceTimersByTimeAsync(5_000);
  await rejected;
  expect(request).toHaveBeenCalledTimes(3);
});

it("tries a wide gateway timeout twice and then leaves it to be split", async () => {
  vi.useFakeTimers();
  const query = "query HarvestChanges($owner:String!,$name:String!){repository(owner:$owner,name:$name){p0:pullRequest(number:1){number} p1:pullRequest(number:2){number}}}";
  const request = vi.fn(async () => new Response("gateway timeout", { status: 504 }));
  const done = client(request).graphql(query, { owner: "fiction", name: "transports" });
  const assertion = expect(done).rejects.toMatchObject({ problem: "limit", dropped: true });
  await vi.advanceTimersByTimeAsync(1_500);
  await assertion;
  expect(request).toHaveBeenCalledTimes(2);
});

it("backs off and returns a split signal when the review socket times out", async () => {
  vi.useFakeTimers();
  const request = vi.fn(async () => { throw new TypeError("fetch failed", { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } }); });
  const forge = client(request);
  forge.watchRateLimits = true;
  const failed = forge.graphql("query HarvestCommentText($ids:[ID!]!){nodes(ids:$ids){id}}", { ids: ["a", "b"] })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.runAllTimersAsync();
  expect(await failed).toMatchObject({ problem: "limit", retryable: false });
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([401, 403, 404] as const)("does not retry HTTP %s", async status => {
  vi.useFakeTimers();
  const request = vi.fn(async () => new Response("", { status }));
  const done = client(request).graphql("query { ok }", {});
  const assertion = expect(done).rejects.toMatchObject({ problem: "login" });
  await vi.advanceTimersByTimeAsync(20_000);
  await assertion;
  expect(request).toHaveBeenCalledTimes(1);
});

it("does not retry when the person has already stopped", async () => {
  const controller = new AbortController();
  controller.abort();
  const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    return ok();
  });
  const forge = client(request);
  forge.signal = controller.signal;
  await expect(forge.graphql("query { ok }", {})).rejects.toBeInstanceOf(Stopped);
  expect(request).toHaveBeenCalledTimes(1);
});

it("stops a retry wait when the read is aborted and does not start another request", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let calls = 0;
  const request = vi.fn(async () => {
    calls++;
    return new Response("bad gateway", { status: 502 });
  });
  const forge = client(request);
  forge.signal = controller.signal;
  const pace = readPace(false, sleep, () => Date.now());
  const done = pace.run(() => forge.graphql("query { ok }", {}), controller.signal, true);
  const settled = expect(done).rejects.toBeInstanceOf(Stopped);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toBe(1);
  expect(pace.inFlight()).toBe(1);
  controller.abort();
  await vi.advanceTimersByTimeAsync(20_000);
  await settled;
  expect(calls).toBe(1);
  expect(pace.inFlight()).toBe(0);
});
