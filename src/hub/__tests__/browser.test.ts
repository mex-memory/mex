import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { openDashboardBrowser, openHubBrowser } from "../browser.js";

describe("openHubBrowser", () => {
  it.each([
    ["darwin", "open", ["http://127.0.0.1:4317/#token"]],
    ["linux", "xdg-open", ["http://127.0.0.1:4317/#token"]],
    [
      "win32",
      "rundll32.exe",
      ["url.dll,FileProtocolHandler", "http://127.0.0.1:4317/#token"],
    ],
  ] as const)("uses fixed argv on %s", (currentPlatform, expectedCommand, expectedArgs) => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const spawnProcess = vi.fn(() => child) as never;

    openHubBrowser("http://127.0.0.1:4317/#token", {
      platform: currentPlatform,
      spawn: spawnProcess,
    });

    expect(spawnProcess).toHaveBeenCalledWith(expectedCommand, expectedArgs, {
      detached: true,
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it.each([
    "https://127.0.0.1:4317/",
    "http://localhost:4317/",
    "http://127.0.0.1/",
    "http://user@127.0.0.1:4317/",
    "not a URL",
  ])("rejects an unsafe launch URL: %s", (url) => {
    expect(() => openHubBrowser(url)).toThrow(/MEX browser URL/);
  });

  it("does not surface process launch failures", () => {
    const spawnProcess = vi.fn(() => {
      throw new Error("no display");
    }) as never;

    expect(() => openHubBrowser("http://127.0.0.1:4317/", {
      platform: "linux",
      spawn: spawnProcess,
    })).not.toThrow();
  });
});

describe("openDashboardBrowser", () => {
  const url = "http://127.0.0.1:4317/#token";
  it.each([["exit", 0, "opened"], ["exit", 1, "failed"], ["error", new Error("ENOENT"), "failed"]] as const)(
    "observes immediate %s (%s)", async (event, value, result) => {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      const opened = openDashboardBrowser(url, { spawn: vi.fn(() => child) as never });
      child.emit(event, value);
      await expect(opened).resolves.toBe(result);
      expect(child.unref).toHaveBeenCalledOnce();
    },
  );

  it("stops waiting for a launcher that stays running", async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      const opened = openDashboardBrowser(url, { spawn: vi.fn(() => child) as never });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(opened).resolves.toBe("opened");
    } finally { vi.useRealTimers(); }
  });
});
