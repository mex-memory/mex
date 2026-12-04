import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentStatuses } from "../agents.js";
import { installAgents } from "../index.js";
import { detectAgents, runnableAgents } from "../../model-runner/agents.js";
import { OPENCODE_PLUGIN_MARKER } from "../opencode-plugin.js";

const temps: string[] = [];
afterEach(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });
function put(path: string, text: string) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
function setup() {
  const user = mkdtempSync(join(tmpdir(), "mex-agents-")); temps.push(user);
  return { user, userHome: user, home: join(user, ".mex"), env: {} as NodeJS.ProcessEnv };
}

it("ignores the VS Code Copilot launcher for both installation and runner selection", async () => {
  const f = setup();
  const shim = join(f.user, "editor", "bin", "copilot-shim");
  const real = join(f.user, "tools");
  put(join(shim, "copilot.exe"), "Editor launcher fixture");
  put(join(real, "copilot.exe"), "Standalone CLI fixture");
  const options = { ...f, platform: "win32" as const, includeSessions: false, env: { Path: shim, PATHEXT: ".exe" } };

  expect(detectAgents(options).find(agent => agent.id === "copilot")).toMatchObject({
    installed: false, cli: null, runner: { ok: false },
  });
  expect((await installAgents(options)).agents).toEqual([]);

  options.env.Path = `${shim};${real}`;
  expect(runnableAgents(detectAgents(options))).toMatchObject([{ id: "copilot", cli: join(real, "copilot.exe") }]);
});

it("keeps an earlier directory's command ahead of a later one, and does not reuse a stale PATH", () => {
  const f = setup();
  const first = join(f.user, "first");
  const second = join(f.user, "second");
  put(join(first, "cursor-agent.exe"), "earlier");
  put(join(second, "agent.exe"), "later");
  const env = { Path: `${first};${second};${first}`, PATHEXT: ".EXE" };
  expect(detectAgents({ ...f, platform: "win32", includeSessions: false, env }).find(agent => agent.id === "cursor")?.cli)
    .toBe(join(first, "cursor-agent.exe"));
  expect(detectAgents({ ...f, platform: "win32", includeSessions: false, env: { Path: second, PATHEXT: ".EXE" } }).find(agent => agent.id === "cursor")?.cli)
    .toBe(join(second, "agent.exe"));
});

// The native Claude Code install and Homebrew put a symlink on PATH, not a file. The CI runner is Linux.
it.skipIf(process.platform === "win32")("finds a command that is a symlink, and ignores one that is not executable", () => {
  const f = setup();
  const bin = join(f.user, "bin");
  const target = join(f.user, "versions", "claude-1");
  put(target, "#!/bin/sh\n");
  chmodSync(target, 0o755);
  mkdirSync(bin, { recursive: true });
  symlinkSync(target, join(bin, "claude"));
  put(join(bin, "codex"), "not executable");
  chmodSync(join(bin, "codex"), 0o644);
  const agents = detectAgents({ ...f, platform: process.platform, includeSessions: false, env: { PATH: bin } });
  expect(agents.find(agent => agent.id === "claude-code")?.cli).toBe(join(bin, "claude"));
  expect(agents.find(agent => agent.id === "codex")?.cli ?? null).toBeNull();
});

it("never takes a folder named like the command", () => {
  const f = setup();
  const first = join(f.user, "first");
  const second = join(f.user, "second");
  mkdirSync(join(first, "claude.exe"), { recursive: true });
  put(join(second, "claude.exe"), "real");
  const env = { Path: `${first};${second}`, PATHEXT: ".EXE" };
  expect(detectAgents({ ...f, platform: "win32", includeSessions: false, env }).find(agent => agent.id === "claude-code")?.cli)
    .toBe(join(second, "claude.exe"));
});

describe("agent status for mex doctor", () => {
  it("lists unsupported agents without an install warning", () => {
    const f = setup();
    const rows = agentStatuses({ ...f, onPath: program => ["copilot", "opencode", "cursor-agent"].includes(program) });
    expect(rows.map(row => [row.agent, row.ok, row.detail])).toEqual([
      ["copilot", true, "found · full support comes in MEX 0.9.0"],
      ["opencode", true, "found · full support comes in MEX 0.9.0"],
      ["cursor", true, "found · full support comes in MEX 0.9.0"],
    ]);
  });

  it("notices an agent installed after MEX and asks to add MEX", () => {
    const f = setup();
    const rows = agentStatuses({ userHome: f.userHome, home: f.home, env: { ...f.env, MEX_EARLY_AGENTS: "1" }, platform: "linux", onPath: program => program === "copilot" || program === "opencode" });
    expect(rows.map(row => [row.agent, row.ok, row.detail])).toEqual([
      ["copilot", false, "found · add MEX: `mex install`"],
      ["opencode", false, "found · add MEX: `mex install`"],
    ]);
  });

  it("retests the registered Copilot hook and reports a failure loudly", () => {
    const f = setup();
    put(join(f.user, ".copilot", "hooks.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [{ bash: "'/x/.mex/bin/mex-hook' 'copilot' 'preToolUse'" }] } }));
    put(join(f.user, ".config", "opencode", "plugin", "mex.js"), `${OPENCODE_PLUGIN_MARKER}\n`);
    let calls = 0;
    const passing = agentStatuses({ userHome: f.userHome, home: f.home, env: { ...f.env, MEX_EARLY_AGENTS: "1" }, platform: "linux", onPath: () => false, commandTest: () => { calls++; return { ok: true }; } });
    expect(calls).toBe(1);
    expect(passing.find(row => row.agent === "copilot")).toMatchObject({ ok: true, reached: true });
    expect(passing.find(row => row.agent === "copilot")!.detail).toContain("self-test passed");
    expect(passing.find(row => row.agent === "opencode")).toMatchObject({ ok: true, reached: true });
    const failing = agentStatuses({ userHome: f.userHome, home: f.home, env: { ...f.env, MEX_EARLY_AGENTS: "1" }, platform: "linux", onPath: () => true, commandTest: () => ({ ok: false, error: "blocked by policy" }) });
    const copilot = failing.find(row => row.agent === "copilot")!;
    expect(copilot.ok).toBe(false);
    expect(copilot.detail).toContain("blocked by policy");
    expect(copilot.detail).toContain("mex install");
  });

  it("says plainly how Devin and Kiro are reached", () => {
    const f = setup();
    put(join(f.user, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "/x/.mex/bin/mex-hook" }] }] } }));
    const rows = agentStatuses({ userHome: f.userHome, home: f.home, env: { ...f.env, MEX_EARLY_AGENTS: "1" }, platform: "linux", onPath: program => program === "devin" || program === "kiro-cli" });
    expect(rows.find(row => row.agent === "devin")).toMatchObject({ ok: true, reached: true });
    expect(rows.find(row => row.agent === "kiro")!.detail).toContain("rule files only");
    expect(rows.find(row => row.agent === "kiro")!.ok).toBe(true);
  });
});
