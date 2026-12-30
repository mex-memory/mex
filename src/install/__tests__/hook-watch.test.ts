import { execFileSync } from "node:child_process";
import { readFileSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { launcherFile } from "../../hooks/shim/launcher.js";
import { HOOK_GUARD_PERIOD_MS, readHookGuardRecords } from "../hook-guard.js";
import { HookSettingsWatch } from "../hook-watch.js";
import { file, guardFixture } from "./hook-guard-fixture.js";

it("notices atomic settings replacements and asks after the next removal", async () => {
  const f = guardFixture();
  const watch = new HookSettingsWatch(f.writer, f.options);
  const replace = () => renameSync(file(f.path + ".fixture.tmp", "{}"), f.path);
  try {
    await watch.check();
    replace();
    await vi.waitFor(async () => {
      await watch.check();
      expect(readHookGuardRecords(f.options).activity).toHaveLength(1);
    }, { timeout: 3_000, interval: 50 });
    replace();
    await vi.waitFor(async () => {
      await watch.check();
      expect(readHookGuardRecords(f.options).needsYou[0]?.code).toBe("removed-again");
    }, { timeout: 3_000, interval: 50 });
    expect(readFileSync(f.path, "utf8")).toBe("{}");
  } finally { watch.close(); }
});

it("checks on the periodic tick and dashboard open even before a watch event arrives", async () => {
  const f = guardFixture();
  let now = Date.now();
  const watch = new HookSettingsWatch(f.writer, f.options, () => now);
  try {
    await watch.check();
    file(f.path, "{}");
    now += HOOK_GUARD_PERIOD_MS;
    await watch.check();
    expect(readHookGuardRecords(f.options).activity).toHaveLength(1);
    file(f.path, "{}");
    now += 1;
    await watch.check(true);
    expect(readHookGuardRecords(f.options).needsYou[0]?.code).toBe("removed-again");
  } finally { watch.close(); }
});

it("checks hooks on a built command but leaves mex --version alone", () => {
  const f = guardFixture();
  const cli = resolve("dist/cli.js");
  file(launcherFile(f.home), JSON.stringify({ version: 1, node: process.execPath, entry: cli }));
  file(join(f.home, "install-recovery.json"), "{}");
  file(f.path, "{}");
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], {
    cwd: f.root, encoding: "utf8", env: { ...process.env, HOME: f.root, USERPROFILE: f.root, MEX_HOME: f.root,
      CLAUDE_CONFIG_DIR: dirname(f.path), CODEX_HOME: join(f.root, ".codex"), COPILOT_HOME: join(f.root, ".copilot"),
      PATH: f.env.PATH, MEX_BACKGROUND: "0", MEX_OFF: "0" },
  });
  expect(run("--version").trim()).toMatch(/^\d+\.\d+\.\d+/u);
  expect(readHookGuardRecords(f.options).activity).toEqual([]);
  expect(() => run("capabilities", "--json")).toThrow(expect.objectContaining({
    status: 1, stdout: "",
    stderr: "The 0.8 capability manifest has retired. Run mex doctor or mex --help.\n",
  }));
  expect(readFileSync(f.path, "utf8")).toBe("{}");
  expect(readHookGuardRecords(f.options).activity).toEqual([]);
  expect(JSON.parse(run("jobs", "--json"))).toEqual(expect.objectContaining({ jobs: expect.any(Array) }));
  expect(readHookGuardRecords(f.options).activity).toEqual([
    expect.objectContaining({ agent: f.agent, kind: "hooks-restored", cause: "settings-rewritten" }),
  ]);
});
