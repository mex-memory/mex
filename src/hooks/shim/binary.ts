/**
 * Finds the native mex-hook binary for this machine and proves it runs.
 * When it can't, callers use the Node fallback (dist/hook.js) instead.
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const SUPPORTED: ReadonlySet<string> = new Set([
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
  "win32-x64",
  "win32-arm64",
]);

const SELF_TEST_TIMEOUT_MS = 3_000;
/** Windows scans a newly written executable. The first run needs longer than a warm one, and one retry. */
const FRESH_FOR_MS = 10 * 60 * 1000;
const FRESH_TIMEOUT_MS = 20_000;

/** The npm package that carries the binary for a platform, or null if there is none. */
export function platformPackageName(platform: string = process.platform, arch: string = process.arch): string | null {
  const key = `${platform}-${arch}`;
  if (!SUPPORTED.has(key)) return null;
  return `mex-agent-hook-${key === "win32-x64" ? "windows-x64" : key}`;
}

export function binaryFileName(platform: string = process.platform): string {
  return platform === "win32" ? "mex-hook.exe" : "mex-hook";
}

export interface FindBinaryOptions {
  platform?: string;
  arch?: string;
  /** Resolves a package specifier to a file path; defaults to Node's resolver. */
  resolve?: (specifier: string) => string;
}

/** Path to the installed binary, or null when its package or file is missing. */
export function findNativeBinary(options: FindBinaryOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const pkg = platformPackageName(platform, options.arch ?? process.arch);
  if (!pkg) return null;
  const resolve = options.resolve ?? createRequire(import.meta.url).resolve;
  let manifest: string;
  try {
    manifest = resolve(`${pkg}/package.json`);
  } catch {
    return null;
  }
  const bin = join(dirname(manifest), "bin", binaryFileName(platform));
  return existsSync(bin) ? bin : null;
}

export interface SelfTestResult {
  ok: boolean;
  version?: string;
  error?: string;
  /** The process was stopped for time, not because it failed. */
  timedOut?: boolean;
}

function runSelfTest(path: string, timeoutMs: number): SelfTestResult {
  const res = spawnSync(path, ["--self-test"], {
    input: "",
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, MEX_BACKGROUND: "1" },
  });
  const code = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = !!res.error && (code === "ETIMEDOUT" || /ETIMEDOUT/u.test(res.error.message));
  if (res.error) return { ok: false, error: res.error.message, ...(timedOut ? { timedOut: true } : {}) };
  if (res.status !== 0) return { ok: false, error: `exit code ${res.status ?? res.signal}` };
  try {
    const parsed = JSON.parse(res.stdout) as { ok?: unknown; version?: unknown; error?: unknown };
    if (parsed.ok === true) return { ok: true, version: String(parsed.version ?? "") };
    return { ok: false, error: typeof parsed.error === "string" ? parsed.error : "self-test did not report ok" };
  } catch {
    return { ok: false, error: "self-test output is not JSON" };
  }
}

/** Runs `<binary> --self-test` and checks it reported ok. A just-written binary gets a long first try and one retry. */
export function selfTestBinary(path: string, timeoutMs = SELF_TEST_TIMEOUT_MS, run: (path: string, timeoutMs: number) => SelfTestResult = runSelfTest): SelfTestResult {
  let fresh = false;
  if (timeoutMs === SELF_TEST_TIMEOUT_MS) {
    try {
      const stat = statSync(path);
      // Windows can preserve both modification and change timestamps on
      // copy. A creation time newer than the change time identifies that
      // case without treating a recent access or chmod as a new install.
      const copied = process.platform === "win32" && stat.birthtimeMs > stat.ctimeMs;
      const installed = copied ? Math.max(stat.mtimeMs, stat.birthtimeMs) : stat.mtimeMs;
      fresh = Date.now() - installed < FRESH_FOR_MS;
    } catch { fresh = false; }
  }
  const attempts = fresh ? [FRESH_TIMEOUT_MS, FRESH_TIMEOUT_MS] : [timeoutMs];
  let last: SelfTestResult = { ok: false, error: "not run" };
  for (let i = 0; i < attempts.length; i++) {
    last = run(path, attempts[i]!);
    if (last.ok || !last.timedOut) return last;
  }
  return last;
}

export type HookRunner =
  | { kind: "native"; path: string; version: string }
  | { kind: "node"; reason: string };

export interface ResolveRunnerOptions extends FindBinaryOptions {
  /** Use this binary instead of looking one up (tests, and a binary already copied to ~/.mex/bin). */
  binary?: string;
  selfTest?: (path: string) => SelfTestResult;
}

/** Picks the native binary when it is present and passes its self-test, else the Node path. */
export function resolveHookRunner(options: ResolveRunnerOptions = {}): HookRunner {
  const path = options.binary ?? findNativeBinary(options);
  if (!path) return { kind: "node", reason: "no native binary for this platform" };
  if (!existsSync(path)) return { kind: "node", reason: `binary missing: ${path}` };
  const result = (options.selfTest ?? selfTestBinary)(path);
  if (!result.ok) return { kind: "node", reason: `self-test failed: ${result.error ?? "unknown"}` };
  return { kind: "native", path, version: result.version ?? "" };
}
