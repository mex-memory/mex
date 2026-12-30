import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checkCommandHooks } from "../hook-command-check.js";

const checkHookGuard = vi.fn(async () => false);
vi.mock("../hook-guard.js", () => ({ checkHookGuard }));

const temps: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  checkHookGuard.mockClear();
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

function installedHome(): void {
  const user = mkdtempSync(join(tmpdir(), "mex-hook-command-check-"));
  temps.push(user);
  mkdirSync(join(user, ".mex"));
  writeFileSync(join(user, ".mex", "install-recovery.json"), "{}\n");
  vi.stubEnv("MEX_HOME", user);
  vi.stubEnv("MEX_OFF", "");
  vi.stubEnv("MEX_BACKGROUND", "");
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
