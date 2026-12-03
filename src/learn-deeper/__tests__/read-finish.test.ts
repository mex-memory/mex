import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { abortableDelay, ForgeClient, Stopped } from "../forge.js";
import type { Repository } from "../source.js";

afterEach(() => { vi.unstubAllGlobals(); });

function timeouts(): number {
  return process.getActiveResourcesInfo().filter(item => item.includes("Timeout")).length;
}

it("drops a wait timer when the read is stopped", async () => {
  const before = timeouts();
  const stop = new AbortController();
  const pending = abortableDelay(60_000, stop.signal);
  await new Promise(resolve => setImmediate(resolve));
  expect(timeouts()).toBeGreaterThan(before);
  stop.abort();
  await expect(pending).rejects.toBeInstanceOf(Stopped);
  await new Promise(resolve => setImmediate(resolve));
  expect(timeouts()).toBe(before);
});

it("closes the connections a read opened", async () => {
  const sockets = () => process.getActiveResourcesInfo().filter(item => /Socket|TCP/u.test(item)).length;
  const server = createServer((request, response) => {
    response.end("{}");
    // The server's own socket is not the read's connection.
    request.socket.destroy();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The test server did not bind.");
  // Load the platform client, then point one read at this server through the pool the client owns.
  await fetch("data:,");
  const repo: Repository = { host: "github.com", slug: "example/memory" };
  const client = new ForgeClient(repo, "fixture", async (_url, init) => {
    const forwarded = init as RequestInit & { dispatcher?: unknown };
    expect(forwarded.dispatcher).toBeTruthy();
    return fetch(`http://127.0.0.1:${address.port}/`, { dispatcher: forwarded.dispatcher } as RequestInit);
  });
  const before = sockets();
  try {
    await client.get("/repos/example/memory");
    const opened = sockets();
    expect(opened).toBeGreaterThan(before);
    await client.close();
    await new Promise(resolve => setImmediate(resolve));
    expect(sockets(), process.getActiveResourcesInfo().join(", ")).toBeLessThan(opened);
  } finally {
    await client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
