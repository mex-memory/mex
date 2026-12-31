import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { assertPurgeLocation } from "../../install/purge-home.js";
import { BACKGROUND_DEFAULTS, launchBackground } from "../background-lease.js";
import { openRecord, type RecordWriter } from "../index.js";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});

const temps: string[] = [];
const links: string[] = [];
const originalCwd = process.cwd();
let writer: RecordWriter | undefined;

afterEach(() => {
  try { writer?.close(); } catch { /* closed */ }
  writer = undefined;
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  vi.mocked(spawn).mockReset();
  for (const path of links.splice(0)) dropLink(path);
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function directoryLinkType(): "junction" | "dir" {
  return process.platform === "win32" ? "junction" : "dir";
}

function dropLink(path: string): void {
  try {
    if (!lstatSync(path).isSymbolicLink()) return;
    if (process.platform === "win32") rmdirSync(path);
    else unlinkSync(path);
  } catch { /* already gone */ }
}

function linkDir(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, directoryLinkType());
  links.push(path);
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
}

function fakeChild() {
  return Object.assign(new EventEmitter(), { pid: 4242, unref: vi.fn() });
}

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-bg-lease-")));
  temps.push(base);
  const launcher = join(base, "launcher");
  const unrelated = join(base, "unrelated");
  mkdirSync(launcher);
  mkdirSync(unrelated);
  const alias = join(launcher, "profiles", ".mex");
  writeFileSync(join(unrelated, "unrelated-sentinel"), "unrelated sentinel\n");
  linkDir(unrelated, alias);
  const entry = join(base, "cli.js");
  writeFileSync(entry, "// fixture cli\n");
  writer = openRecord({ home: unrelated, isNetwork: () => false });
  vi.mocked(spawn).mockReturnValue(fakeChild() as unknown as ReturnType<typeof spawn>);
  vi.stubEnv("MEX_OFF", "0");
  vi.stubEnv("MEX_BACKGROUND", "");
  process.chdir(launcher);
  return { base, launcher, unrelated, alias, entry, writer };
}

function launchedEnv(): NodeJS.ProcessEnv {
  expect(spawn).toHaveBeenCalledTimes(1);
  const options = vi.mocked(spawn).mock.calls[0]?.[2] as { cwd?: string; env?: NodeJS.ProcessEnv };
  expect(options.cwd).toBe(writer!.location.home);
  return options.env ?? {};
}

it("resolves a relative MEX_HOME against the launcher cwd so purge still sees the original alias after the helper cwd shift", () => {
  const f = fixture();
  const launcherCwd = process.cwd();
  const env = { MEX_HOME: "profiles" };
  const snapshot = { ...env };
  const result = launchBackground(f.writer, { entry: f.entry, env, home: f.writer.location.home }, BACKGROUND_DEFAULTS);
  expect(result).toMatchObject({ started: true, pid: 4242 });
  expect(env).toEqual(snapshot);

  const spawned = launchedEnv();
  const aliasHome = resolve(launcherCwd, "profiles");
  expect(spawned.MEX_HOME).toBe(aliasHome);
  expect(spawned.MEX_HOME).not.toBe(f.unrelated);
  expect(lstatSync(join(spawned.MEX_HOME!, ".mex")).isSymbolicLink()).toBe(true);
  expect(realpathSync.native(join(spawned.MEX_HOME!, ".mex"))).toBe(realpathSync.native(f.unrelated));

  process.chdir(f.writer.location.home);
  vi.stubEnv("MEX_HOME", "profiles");
  expect(() => assertPurgeLocation({ home: f.writer.location.home })).not.toThrow();
  vi.stubEnv("MEX_HOME", spawned.MEX_HOME);
  expect(() => assertPurgeLocation({ home: f.writer.location.home })).toThrow(/redirected/);
});

it("reads relative MEX_HOME from options.env and leaves missing, blank, and absolute values unchanged", () => {
  const f = fixture();
  vi.stubEnv("MEX_HOME", "profiles");
  expect(launchBackground(f.writer, { entry: f.entry }, BACKGROUND_DEFAULTS)).toMatchObject({ started: true });
  expect(launchedEnv().MEX_HOME).toBe(resolve(process.cwd(), "profiles"));
  expect(process.env.MEX_HOME).toBe("profiles");

  vi.mocked(spawn).mockClear();
  f.writer.db.prepare("UPDATE background SET spawned_at=NULL WHERE id=1").run();
  vi.stubEnv("MEX_HOME", join(f.base, "process-home"));

  expect(launchBackground(f.writer, { entry: f.entry, env: { MEX_HOME: "profiles" } }, BACKGROUND_DEFAULTS))
    .toMatchObject({ started: true });
  expect(launchedEnv().MEX_HOME).toBe(resolve(process.cwd(), "profiles"));

  vi.mocked(spawn).mockClear();
  f.writer.db.prepare("UPDATE background SET spawned_at=NULL WHERE id=1").run();
  const missing = { MEX_OFF: "0" };
  expect(launchBackground(f.writer, { entry: f.entry, env: missing }, BACKGROUND_DEFAULTS)).toMatchObject({ started: true });
  expect(launchedEnv()).not.toHaveProperty("MEX_HOME");
  expect(missing).toEqual({ MEX_OFF: "0" });

  vi.mocked(spawn).mockClear();
  f.writer.db.prepare("UPDATE background SET spawned_at=NULL WHERE id=1").run();
  expect(launchBackground(f.writer, { entry: f.entry, env: { MEX_HOME: "" } }, BACKGROUND_DEFAULTS)).toMatchObject({ started: true });
  expect(launchedEnv().MEX_HOME).toBe("");

  vi.mocked(spawn).mockClear();
  f.writer.db.prepare("UPDATE background SET spawned_at=NULL WHERE id=1").run();
  expect(launchBackground(f.writer, { entry: f.entry, env: { MEX_HOME: "   " } }, BACKGROUND_DEFAULTS)).toMatchObject({ started: true });
  expect(launchedEnv().MEX_HOME).toBe("   ");

  vi.mocked(spawn).mockClear();
  f.writer.db.prepare("UPDATE background SET spawned_at=NULL WHERE id=1").run();
  const absolute = join(f.launcher, "profiles");
  expect(launchBackground(f.writer, { entry: f.entry, env: { MEX_HOME: absolute } }, BACKGROUND_DEFAULTS)).toMatchObject({ started: true });
  expect(launchedEnv().MEX_HOME).toBe(absolute);
});
