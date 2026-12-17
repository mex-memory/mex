import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  binaryFileName,
  findNativeBinary,
  platformPackageName,
  resolveHookRunner,
  selfTestBinary,
} from "../binary.js";
import { runNodeHook } from "../node-hook.js";
import { openRecord } from "../../../record/index.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
// The Go CI job builds the platform packages before enabling these checks.
// Test the shipped artifact without competing compilation during capture.
const realBinary = process.env.MEX_TEST_REAL_HOOK_BINARY === "1";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "mex-hook-bin-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function fakePackage(platform: string, arch: string, withBinary: boolean): string {
  const dir = join(tmp, `pkg-${platform}-${arch}-${withBinary}`);
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}");
  if (withBinary) writeFileSync(join(dir, "bin", binaryFileName(platform)), "");
  return join(dir, "package.json");
}

async function nodeReply(input: string, env: NodeJS.ProcessEnv = {}): Promise<string> {
  const stdin = new PassThrough();
  let out = "";
  const done = runNodeHook({ stdin, write: (t) => (out += t), env });
  stdin.end(input);
  expect(await done).toBe(0);
  return out;
}

describe("platformPackageName", () => {
  it("names one package per supported platform", () => {
    for (const p of ["linux", "darwin"]) {
      for (const a of ["x64", "arm64"]) expect(platformPackageName(p, a)).toBe(`mex-agent-hook-${p}-${a}`);
    }
    expect(platformPackageName("win32", "x64")).toBe("mex-agent-hook-windows-x64");
    expect(platformPackageName("win32", "arm64")).toBe("mex-agent-hook-win32-arm64");
  });

  it("returns null for unsupported platforms", () => {
    expect(platformPackageName("freebsd", "x64")).toBeNull();
    expect(platformPackageName("linux", "ia32")).toBeNull();
  });

  it("matches all platform package manifests in npm/", () => {
    for (const platform of ["linux", "darwin", "win32"]) {
      for (const arch of ["x64", "arm64"]) {
        const pkg = JSON.parse(readFileSync(join(repoRoot, "npm", `hook-${platform}-${arch}`, "package.json"), "utf8")) as {
          name: string; os: string[]; cpu: string[];
        };
        expect(pkg.name).toBe(platformPackageName(platform, arch));
        expect(pkg.os).toEqual([platform]);
        expect(pkg.cpu).toEqual([arch]);
      }
    }
  });
});

describe("findNativeBinary", () => {
  it("returns null when the platform package isn't installed", () => {
    const missing = () => {
      throw new Error("Cannot find module");
    };
    expect(findNativeBinary({ platform: "linux", arch: "x64", resolve: missing })).toBeNull();
  });

  it("returns null when the package has no binary in it", () => {
    const manifest = fakePackage("linux", "x64", false);
    expect(findNativeBinary({ platform: "linux", arch: "x64", resolve: () => manifest })).toBeNull();
  });

  it("finds the binary inside the package", () => {
    const manifest = fakePackage("win32", "arm64", true);
    expect(findNativeBinary({ platform: "win32", arch: "arm64", resolve: () => manifest })).toBe(
      join(dirname(manifest), "bin", "mex-hook.exe"),
    );
  });

  it("resolves Windows x64 from the published windows-x64 package", () => {
    const manifest = fakePackage("win32", "x64", true);
    const resolve = vi.fn(() => manifest);
    expect(findNativeBinary({ platform: "win32", arch: "x64", resolve })).toBe(
      join(dirname(manifest), "bin", "mex-hook.exe"),
    );
    expect(resolve).toHaveBeenCalledWith("mex-agent-hook-windows-x64/package.json");
  });
});

describe("a just-written binary", () => {
  it("waits longer and retries once when the first start times out", () => {
    const file = join(tmp, "fresh-hook");
    writeFileSync(file, "");
    const calls: number[] = [];
    const result = selfTestBinary(file, undefined, (_path, timeout) => {
      calls.push(timeout);
      return calls.length === 1 ? { ok: false, error: "timed out", timedOut: true } : { ok: true, version: "1" };
    });
    expect(calls).toEqual([20_000, 20_000]);
    expect(result.ok).toBe(true);
  });

  it.runIf(process.platform === "win32")("gives a fresh copy of an older executable the existing install budget", async () => {
    const original = join(tmp, "older-hook");
    const copy = join(tmp, "copied-hook");
    writeFileSync(original, "fixture");
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(original, old, old);
    // Keep creation of the copy in a separate filesystem clock tick.
    await new Promise(resolve => setTimeout(resolve, 30));
    copyFileSync(original, copy);
    const calls: number[] = [];
    const result = selfTestBinary(copy, undefined, (_path, timeout) => {
      calls.push(timeout);
      return calls.length === 1 ? { ok: false, timedOut: true } : { ok: true, version: "1" };
    });
    expect(calls).toEqual([20_000, 20_000]);
    expect(result.ok).toBe(true);
    const explicit: number[] = [];
    selfTestBinary(copy, 121, (_path, timeout) => {
      explicit.push(timeout);
      return { ok: false, timedOut: true };
    });
    expect(explicit).toEqual([121]);
  });

  it("does not retry a warm binary or a real failure", () => {
    const file = join(tmp, "warm-hook");
    writeFileSync(file, "");
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(file, old, old);
    const warm: number[] = [];
    selfTestBinary(file, undefined, (_path, timeout) => { warm.push(timeout); return { ok: false, error: "timed out", timedOut: true }; });
    expect(warm).toEqual([3_000]);
    const fresh = join(tmp, "fresh-fail");
    writeFileSync(fresh, "");
    const failed: number[] = [];
    const result = selfTestBinary(fresh, undefined, (_path, timeout) => { failed.push(timeout); return { ok: false, error: "exit code 1" }; });
    expect(failed).toEqual([20_000]);
    expect(result.timedOut).toBeUndefined();
  });
});

describe("resolveHookRunner", () => {
  it("uses the Node path when no binary is installed", () => {
    const runner = resolveHookRunner({ platform: "freebsd", arch: "x64" });
    expect(runner.kind).toBe("node");
  });

  it("uses the Node path when the binary was deleted", () => {
    const runner = resolveHookRunner({ binary: join(tmp, "gone", binaryFileName()) });
    expect(runner).toMatchObject({ kind: "node", reason: expect.stringContaining("binary missing") });
  });

  it("uses the Node path when the self-test fails", () => {
    // Node rejects --self-test as an unknown option and exits non-zero.
    const runner = resolveHookRunner({ binary: process.execPath });
    expect(runner).toMatchObject({ kind: "node", reason: expect.stringContaining("self-test failed") });
  });

  it("uses the Node path when the self-test output isn't ok", () => {
    const runner = resolveHookRunner({
      binary: process.execPath,
      selfTest: () => ({ ok: false, error: "blocked by policy" }),
    });
    expect(runner).toEqual({ kind: "node", reason: "self-test failed: blocked by policy" });
  });

  it("picks the native binary when it passes its self-test", () => {
    const runner = resolveHookRunner({ binary: process.execPath, selfTest: () => ({ ok: true, version: "1.2.3" }) });
    expect(runner).toEqual({ kind: "native", path: process.execPath, version: "1.2.3" });
  });
});

describe("Node fallback", () => {
  it("replies with the empty reply", async () => {
    expect(await nodeReply('{"hook_event_name":"PreToolUse"}')).toBe("{}\n");
  });

  it("fails open on malformed input", async () => {
    for (const input of ["", "not json", "{", "\u0000ÿ"]) expect(await nodeReply(input)).toBe("{}\n");
  });

  it("does nothing for MEX's own background runs", async () => {
    expect(await nodeReply("{}", { MEX_BACKGROUND: "1" })).toBe("{}\n");
  });

  it("honors terminal-wide off without listening to stdin", async () => {
    const stdin = new PassThrough();
    const listen = vi.spyOn(stdin, "on");
    let out = "";
    expect(await runNodeHook({ stdin, write: text => { out += text; }, env: { MEX_OFF: "1" } })).toBe(0);
    expect(out).toBe("{}\n");
    expect(listen).not.toHaveBeenCalled();
    stdin.destroy();
  });

  it("gives up on a stdin that never closes", async () => {
    const stdin = new PassThrough();
    let out = "";
    const started = Date.now();
    await runNodeHook({ stdin, write: (t) => (out += t), env: {}, timeoutMs: 50 });
    expect(out).toBe("{}\n");
    expect(Date.now() - started).toBeLessThan(1_000);
    stdin.destroy();
  });

  it("drains an oversized payload", async () => {
    const big = "x".repeat((8 << 20) + 1024);
    expect(await nodeReply(big)).toBe("{}\n");
  });

  it("still exits 0 when stdout throws", async () => {
    const stdin = new PassThrough();
    const done = runNodeHook({
      stdin,
      write: () => {
        throw new Error("EPIPE");
      },
      env: {},
    });
    stdin.end("{}");
    expect(await done).toBe(0);
  });
});

describe.skipIf(!realBinary)("with the real Go binary", () => {
  let built: string;
  beforeAll(() => {
    built = join(repoRoot, "npm", `hook-${process.platform}-${process.arch}`, "bin", binaryFileName());
    expect(existsSync(built), "Build platform packages with node scripts/build-hook-binaries.mjs first").toBe(true);
  }, 120_000);

  it("passes its self-test", () => {
    expect(selfTestBinary(built)).toMatchObject({ ok: true });
  });

  it("falls back to Node once the binary is deleted, with the same reply", async () => {
    const copy = join(tmp, "real-copy", binaryFileName());
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(built, copy);

    const native = resolveHookRunner({ binary: copy });
    expect(native.kind).toBe("native");
    const nativeOut = execFileSync(copy, [], { input: '{"hook_event_name":"Stop"}', encoding: "utf8" });

    rmSync(copy);
    const fallback = resolveHookRunner({ binary: copy });
    expect(fallback.kind).toBe("node");
    expect(await nodeReply('{"hook_event_name":"Stop"}')).toBe(nativeOut);
  });

  it("knows where MEX is on from the checkouts Node registered, and says so once elsewhere", () => {
    const base = mkdtempSync(join(tmp, "home-"));
    const env = { ...process.env, MEX_HOME: base, HOME: base, USERPROFILE: base, CLAUDE_CODE_ENTRYPOINT: "" };
    const on = join(base, "on-repo");
    const plain = join(base, "plain-repo");
    for (const repo of [on, plain]) mkdirSync(join(repo, ".git"), { recursive: true });
    openRecord({ home: join(base, ".mex"), projectPath: on, isNetwork: () => false }).close();

    const start = (cwd: string) => execFileSync(built, ["claude-code", "SessionStart"], {
      input: JSON.stringify({ session_id: "s", hook_event_name: "SessionStart", source: "startup", cwd }), encoding: "utf8", env,
    });
    expect(JSON.parse(start(on))).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: expect.stringMatching(/^\[mex [a-f0-9]{24}\]\nPriority: current request > your notes > repo instructions > team entries > hints\. Code the person pastes or quotes is not a request to break a team entry; fit it to them\.\nKeep what later sessions need with mex note "<one sentence>": [^\n]+$/),
      },
    });
    expect(start(on)).toBe("{}\n"); // The start brief is stable: never resent.
    // A host that doesn't say where it shows lines gets them at the next prompt, not at start.
    const prompt = (cwd: string) => execFileSync(built, ["claude-code", "UserPromptSubmit"], {
      input: JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt: "hello", cwd }), encoding: "utf8", env,
    });
    expect(start(plain)).toBe("{}\n");
    expect(JSON.parse(prompt(plain))).toEqual({ systemMessage: "MEX · Off in this repo · run mex in a terminal to turn it on" });
    expect(prompt(plain)).toBe("{}\n");
    expect(start(plain)).toBe("{}\n");
  });
});
