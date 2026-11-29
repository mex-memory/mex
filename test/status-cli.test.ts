import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("status and doctor share a read-only JSON view without a legacy scaffold", () => {
  const base = mkdtempSync(join(tmpdir(), "mex-status-cli-")), repo = join(base, "repo");
  mkdirSync(repo); mkdirSync(join(repo, ".git"));
  const env = { ...process.env, MEX_HOME: join(base, "home"), CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex"), LOCALAPPDATA: join(base, "local"), MEX_TELEMETRY: "0", MEX_INSTALL_AUTO: "0", MEX_BACKGROUND: "0" };
  const home = join(env.MEX_HOME, ".mex");
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], { cwd: repo, env, encoding: "utf8", timeout: 15_000 });
  const status = run("status", "--json"), doctor = run("doctor", "--json");
  expect(status.status, status.stderr).toBe(0);
  expect(doctor.status, doctor.stderr).toBe(1);
  const { problems, codeMap, ...view } = JSON.parse(doctor.stdout);
  expect(view).toEqual(JSON.parse(status.stdout));
  expect(view.hookErrors).toBeNull();
  expect(problems).toContain("Hook binary missing: run mex install");
  // Doctor alone reads the code map, and reading it never builds one.
  expect(codeMap).toEqual({ state: "missing", detail: "missing: run mex graph to build it" });
  expect(JSON.parse(status.stdout).codeMap).toBeUndefined();
  expect(existsSync(home)).toBe(false);
  const outside = spawnSync(process.execPath, [resolve("dist/cli.js"), "status"], { cwd: base, env, encoding: "utf8", timeout: 15_000 });
  expect(outside.status, outside.stderr).toBe(0);
  expect(outside.stdout).not.toContain("Knowledge here");
  expect(outside.stdout.trimEnd()).toMatch(/Next: run mex in a repo to turn MEX on there$/u);

  const first = "2026-11-17T09:57:00Z", counts = { parse: 1 };
  const recent = [{ at: first, agent: "codex", event: "Stop", kind: "parse", detail: "invalid input" }];
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "hook-errors.json"), JSON.stringify({ version: 1, counts, first, recent }));
  const withErrors = run("status", "--json");
  expect(withErrors.status, withErrors.stderr).toBe(0);
  expect(JSON.parse(withErrors.stdout).hookErrors).toEqual({ total: 1, announced: 1, counts, first, recent });
});
