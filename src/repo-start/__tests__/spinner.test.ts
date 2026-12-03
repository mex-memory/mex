import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { startSpinner } from "../spinner.js";

vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

it("erases the last frame even if the child exits without clearing it", async () => {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout, unref() {}, send() { return true; },
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  const spinner = startSpinner({ capture: true });
  spinner.update("\r\x1b[2KUpdating rules");
  stdout.write("\r\x1b[2KUpdating rules");
  const stopped = spinner.stop();
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  await stopped;
  expect(spinner.output() + "Defaults: 15 rules\n").toBe("\r\x1b[2KUpdating rules\r\x1b[2KDefaults: 15 rules\n");
});

it("leaves the clear to the child that drew the line when it says it cleared", async () => {
  const stdout = new PassThrough();
  const child: EventEmitter & { stdout: PassThrough; unref(): void; send(message: { stop?: boolean }): boolean } = Object.assign(new EventEmitter(), {
    stdout, unref() {},
    send(message: { stop?: boolean }) {
      if (message.stop) queueMicrotask(() => {
        stdout.write("\r\x1b[2K");
        child.emit("message", { cleared: true });
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return true;
    },
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  const spinner = startSpinner({ capture: true });
  spinner.update("\r\x1b[2KUpdating rules");
  stdout.write("\r\x1b[2KUpdating rules");
  await spinner.stop();
  // One clear, from the child. A second one from this process can reach a Windows console without its carriage return.
  expect(spinner.output() + "Defaults: 15 rules\n").toBe("\r\x1b[2KUpdating rules\r\x1b[2KDefaults: 15 rules\n");
});

it("keeps drawing while the main thread is busy", async () => {
  const spinner = startSpinner({ capture: true });
  try {
    spinner.update("\r\x1b[2Kworking \0");
    const framesOf = () => spinner.output().match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu) ?? [];
    // The child has to be up and drawing before the block. Under load its start
    // lands inside a fixed wait, so the block then sees only the first frame.
    const readyBy = Date.now() + 5_000;
    while (Date.now() < readyBy && framesOf().length === 0) await new Promise(resolve => setTimeout(resolve, 20));
    const before = framesOf();
    expect(before.length).toBeGreaterThan(0);
    const started = Date.now();
    while (Date.now() - started < 1_200) { /* the main thread is blocked, as git and the checker block it */ }
    await new Promise(resolve => setTimeout(resolve, 100));
    const after = framesOf();
    expect(after.length).toBeGreaterThan(before.length);
    expect(new Set(after).size).toBeGreaterThan(1);
  } finally { await spinner.stop(); }
});

it("draws the first line before the parent handles any child messages", async () => {
  const spinner = startSpinner({ capture: true, ascii: true });
  try {
    spinner.update("\r\x1b[2Kworking @@SPIN@@ \0");
    const started = Date.now();
    while (Date.now() - started < 1_200) { /* startup must not depend on the blocked parent */ }
    spinner.update("\r\x1b[2Knext \0");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !spinner.output().includes("next ")) await new Promise(resolve => setTimeout(resolve, 20));
    const firstFrames = spinner.output().split("working @@SPIN@@ ").slice(1).map(line => line[0]);
    expect(new Set(firstFrames).size).toBeGreaterThan(1);
    expect(spinner.output()).toMatch(/next [|/\\-]/u);
  } finally { await spinner.stop(); }
});

it("shows the latest update when text changes during child startup", async () => {
  const spinner = startSpinner({ capture: true });
  try {
    spinner.update("first \0");
    spinner.update("latest \0");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !spinner.output().includes("latest ")) await new Promise(resolve => setTimeout(resolve, 20));
    expect(spinner.output()).toContain("latest ");
  } finally { await spinner.stop(); }
});
