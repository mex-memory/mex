import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  removeFixtureRoot,
  trackChildClose,
  waitForChildClose,
} from "./fixture-home-cleanup.mjs";

it("removes the fixture root and leaves a folder reached only through a junction or link", async () => {
  const outside = mkdtempSync(join(tmpdir(), "mex-fixture-outside-"));
  const root = mkdtempSync(join(tmpdir(), "mex-fixture-root-"));
  writeFileSync(join(outside, "keep.txt"), "keep");
  mkdirSync(join(root, "nested"));
  writeFileSync(join(root, "nested", "plain.txt"), "plain");
  symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  try {
    await removeFixtureRoot(root);
    expect(existsSync(root)).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
  } finally {
    await removeFixtureRoot(outside);
  }
});

it("fails explicitly when bounded cleanup cannot delete the fixture root", async () => {
  const root = mkdtempSync(join(tmpdir(), "mex-fixture-locked-"));
  const locked = join(root, "held.txt");
  writeFileSync(locked, "busy");
  const release = await lockPath(root, locked);
  try {
    await expect(removeFixtureRoot(root, { attempts: 3, delayMs: 20 })).rejects.toThrow();
    expect(existsSync(locked)).toBe(true);
    expect(existsSync(root)).toBe(true);
  } finally {
    await release();
    await removeFixtureRoot(root);
    expect(existsSync(root)).toBe(false);
  }
}, 20_000);

it("waits for a tracked fixture child to close", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ok')"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  trackChildClose(child);
  await waitForChildClose(child);
  expect(child.exitCode === 0 || child.signalCode !== null).toBe(true);
});

function lockPath(root: string, file: string): Promise<() => Promise<void>> {
  if (process.platform !== "win32") {
    chmodSync(file, 0o444);
    chmodSync(root, 0o555);
    return Promise.resolve(async () => {
      chmodSync(root, 0o755);
    });
  }
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(
      "powershell.exe",
      ["-NoProfile", "-Command", "$ErrorActionPreference = 'Stop'; $fs = [System.IO.File]::Open($env:MEX_LOCK_FILE, 'Open', 'Read', 'None'); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); try { [Console]::In.ReadLine() | Out-Null } finally { $fs.Close() }"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, MEX_LOCK_FILE: file } },
    );
    let out = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`lock did not start: ${out}`));
    }, 15_000);
    child.stdout?.on("data", (buf: Buffer) => {
      out += buf.toString();
      if (!settled && out.includes("LOCKED")) {
        settled = true;
        clearTimeout(timer);
        resolve(async () => {
          child.stdin?.end("\n");
          await new Promise<void>((done) => { child.once("exit", () => done()); });
        });
      }
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`lock exited ${code}: ${out}`));
    });
  });
}
