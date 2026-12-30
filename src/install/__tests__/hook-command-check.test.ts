import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checkCommandHooks } from "../hook-command-check.js";

const checkHookGuard = vi.fn(async () => false);
vi.mock("../hook-guard.js", () => ({ checkHookGuard }));
const ensureBackground = vi.fn(() => ({ started: false, reason: "disabled" }));
vi.mock("../../record/background.js", () => ({ ensureBackground }));

const temps: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  checkHookGuard.mockClear();
  ensureBackground.mockClear();
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

function installedHome(): string {
  const user = mkdtempSync(join(tmpdir(), "mex-hook-command-check-"));
  temps.push(user);
  mkdirSync(join(user, ".mex"));
  writeFileSync(join(user, ".mex", "install-recovery.json"), "{}\n");
  vi.stubEnv("MEX_HOME", user);
  vi.stubEnv("MEX_OFF", "");
  vi.stubEnv("MEX_BACKGROUND", "");
  return join(user, ".mex");
}

it("does not observe hooks for uninstall, including dry-run, json, and purge", async () => {
  installedHome();
  await checkCommandHooks(["uninstall"]);
  await checkCommandHooks(["uninstall", "--dry-run"]);
  await checkCommandHooks(["uninstall", "--dry-run", "--json"]);
  await checkCommandHooks(["uninstall", "--json"]);
  await checkCommandHooks(["uninstall", "--purge"]);
  expect(checkHookGuard).not.toHaveBeenCalled();
});

it("does not observe hooks for uninstall after root --port, equals forms, boolean flags, and --", async () => {
  installedHome();
  await checkCommandHooks(["--port", "3000", "uninstall", "--dry-run", "--json"]);
  await checkCommandHooks(["--port=3000", "uninstall", "--dry-run", "--json"]);
  await checkCommandHooks(["--folder", "--no-wait", "--terminal", "--no-open", "uninstall"]);
  await checkCommandHooks(["--", "uninstall", "--dry-run", "--json"]);
  await checkCommandHooks(["--port", "3000", "--", "uninstall"]);
  expect(checkHookGuard).not.toHaveBeenCalled();
});

it("skips the hook guard and background writer for any --dry-run", async () => {
  const home = installedHome();
  // A watching guard would also start the background writer.
  checkHookGuard.mockImplementation(async () => true);
  try {
    await checkCommandHooks(["graph", "ground", "--dry-run"]);
    await checkCommandHooks(["--no-open", "graph", "--json", "compact-fingerprints", "--dry-run"]);
    await checkCommandHooks(["--port", "3000", "sync", "--deep", "--dry-run"]);
    await checkCommandHooks(["handoff", "done", "--yes", "--dry-run"]);
    await checkCommandHooks(["learn", "--dry-run", "--review"]);
    await checkCommandHooks(["install", "--dry-run", "--json"]);
    await checkCommandHooks(["off", "--dry-run"]);
    await checkCommandHooks(["--dry-run"]);
    await checkCommandHooks(["install", "--dry-run"], "command", { afterInstall: true });
    await checkCommandHooks(["--dry-run"], "command", { dashboardWillStart: true });
    await checkCommandHooks(["--dry-run"], "dashboard");
    expect(checkHookGuard).not.toHaveBeenCalled();
    expect(ensureBackground).not.toHaveBeenCalled();
    expect(readdirSync(home)).toEqual(["install-recovery.json"]);
    expect(readFileSync(join(home, "install-recovery.json"), "utf8")).toBe("{}\n");

    await checkCommandHooks(["graph", "compact-fingerprints"]);
    expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ home, observeOnly: false, trigger: "command" }));
    expect(ensureBackground).toHaveBeenCalledWith({ home, force: true });
  } finally {
    checkHookGuard.mockImplementation(async () => false);
  }
});

it("still observes hooks when a normal command only mentions dry-run in an argument", async () => {
  installedHome();
  await checkCommandHooks(["handoff", "try --dry-run first", "--yes"]);
  expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ observeOnly: false, trigger: "command" }));
  checkHookGuard.mockClear();
  await checkCommandHooks(["install"]);
  expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ observeOnly: true }));
});

it("still observes hooks for ordinary commands, observe-only off, and after install", async () => {
  installedHome();
  await checkCommandHooks(["doctor"]);
  expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ observeOnly: false, trigger: "command" }));
  checkHookGuard.mockClear();
  await checkCommandHooks(["off"]);
  expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ observeOnly: true }));
  checkHookGuard.mockClear();
  await checkCommandHooks(["install"], "command", { afterInstall: true });
  expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ observeOnly: false }));
});

it("still observes hooks when uninstall is an argument of an ordinary command", async () => {
  installedHome();
  await checkCommandHooks(["doctor", "uninstall"]);
  expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ observeOnly: false, trigger: "command" }));
  checkHookGuard.mockClear();
  await checkCommandHooks(["--port", "3000", "doctor", "uninstall"]);
  expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ observeOnly: false, trigger: "command" }));
  checkHookGuard.mockClear();
  await checkCommandHooks(["note", "uninstall"]);
  expect(checkHookGuard).toHaveBeenCalledWith(expect.objectContaining({ observeOnly: false, trigger: "command" }));
});
