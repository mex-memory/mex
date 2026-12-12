import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { formatStatus } from "../src/status.js";

it("status and doctor share a read-only JSON view without a legacy scaffold", () => {
  const base = mkdtempSync(join(tmpdir(), "mex-status-cli-")), repo = join(base, "repo");
  mkdirSync(repo); mkdirSync(join(repo, ".git"));
  const env = { ...process.env, MEX_HOME: join(base, "home"), CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: join(base, "codex"), LOCALAPPDATA: join(base, "local"), MEX_TELEMETRY: "0", MEX_INSTALL_AUTO: "0", MEX_BACKGROUND: "0" };
  const bin = join(base, "bin");
  mkdirSync(bin);
  for (const agent of ["copilot", "opencode", "cursor-agent"]) {
    writeFileSync(join(bin, process.platform === "win32" ? `${agent}.exe` : agent), "", { mode: 0o755 });
  }
  const home = join(env.MEX_HOME, ".mex");
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], { cwd: repo, env: { ...env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` }, encoding: "utf8", timeout: 15_000 });
  const status = run("status", "--json"), doctor = run("doctor", "--json");
  expect(status.status, status.stderr).toBe(0);
  expect(doctor.status, doctor.stderr).toBe(1);
  const { problems, codeMap, database, ...view } = JSON.parse(doctor.stdout);
  expect(view).toEqual(JSON.parse(status.stdout));
  expect(view.hookErrors).toBeNull();
  expect(view.agentsComingLater).toEqual(expect.arrayContaining(["Cursor", "Copilot CLI", "OpenCode"]));
  expect(problems.join("\n")).not.toMatch(/Cursor|Copilot CLI|OpenCode/u);
  const plainDoctor = formatStatus(view, { doctor: true, ascii: true });
  for (const agent of ["Cursor", "Copilot CLI", "OpenCode"]) {
    expect(plainDoctor.split(/\r?\n/u).filter(line => line.includes(agent)).map(line => line.trim())).toEqual([
      `${agent} found - full support comes in MEX 0.9.0`,
    ]);
  }
  expect(problems).toContain("Hook binary missing: run mex install");
  // Doctor alone checks the database. Before the first install a missing one is not a problem.
  expect(database).toMatchObject({ readable: false, code: "RECORD_DB_MISSING", copies: [] });
  expect(problems.join("\n")).not.toContain("RECORD_DB_MISSING");
  expect(JSON.parse(status.stdout).database).toBeUndefined();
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
  const codes = { deadline: 3 }, codeSince = { deadline: first };
  const codedRecent = [{ at: first, agent: "claude-code", event: "Stop", kind: "busy", code: "deadline", detail: "ran out of time" }];
  writeFileSync(join(home, "hook-errors.json"), JSON.stringify({ version: 1, counts: { busy: 3 }, codes, code_since: codeSince, first, recent: codedRecent }));
  const coded = run("doctor", "--json");
  const codedView = JSON.parse(coded.stdout).hookErrors;
  expect(codedView.codes).toEqual(codes);
  expect(codedView.codeSince).toEqual(codeSince);
  expect(codedView.recent[0].code).toBe("deadline");
  expect(coded.stdout).not.toContain("ran out of time is private");
  const text = run("doctor");
  expect(text.stdout).toContain("deadline: 3 since 17 Nov - A hook ran out of time, so MEX skipped it. If this keeps happening, run mex doctor");
});
