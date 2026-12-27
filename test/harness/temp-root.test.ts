import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import setup, { releaseTempRoot } from "./temp-root.js";

function capture(run: () => void): string {
  const chunks: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    return write(chunk, encoding as BufferEncoding, callback);
  }) as typeof process.stderr.write;
  try {
    run();
    return chunks.join("");
  } finally {
    process.stderr.write = write;
  }
}

it("removes the root and leaves a folder reached only through a link", () => {
  const outside = mkdtempSync(join(tmpdir(), "mex-outside-"));
  writeFileSync(join(outside, "keep.txt"), "keep");
  const finish = setup();
  const root = process.env.TEMP ?? process.env.TMPDIR ?? "";
  mkdirSync(join(root, "nested"));
  writeFileSync(join(root, "nested", "plain.txt"), "plain");
  symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  let stderr = "";
  try {
    stderr = capture(() => finish());
    expect(existsSync(root)).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(stderr).not.toContain("mex-vitest left");
  } finally {
    releaseTempRoot(outside);
  }
});

it("leaves the folder in place when a file cannot be removed", async () => {
  const finish = setup();
  const root = process.env.TEMP ?? process.env.TMPDIR ?? "";
  const locked = join(root, "locked.txt");
  writeFileSync(locked, "busy");
  const release = await lockFile(locked);
  let stderr = "";
  try {
    expect(() => {
      stderr = capture(() => finish());
    }).not.toThrow();
    expect(existsSync(locked)).toBe(true);
    expect(existsSync(root)).toBe(true);
    expect(stderr).toContain(`mex-vitest left ${root}`);
  } finally {
    await release();
    const again = capture(() => releaseTempRoot(root));
    expect(again).not.toContain("mex-vitest left");
    expect(existsSync(root)).toBe(false);
  }
}, 20_000);

function lockFile(file: string): Promise<() => Promise<void>> {
  if (process.platform !== "win32") {
    chmodSync(file, 0o444);
    chmodSync(join(file, ".."), 0o555);
    return Promise.resolve(async () => {
      chmodSync(join(file, ".."), 0o755);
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
          await new Promise((done) => child.once("exit", done));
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
