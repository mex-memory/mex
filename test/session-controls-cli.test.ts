import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { behaviorHookBinary } from "../src/hooks/__tests__/fixtures/behavior-hook.js";

let binary: string;
const roots: string[] = [];
beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "mex-session-controls-hook-")); roots.push(base);
  binary = await behaviorHookBinary(base);
}, 300_000);
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "mex-session-controls-")); roots.push(base);
  const root = join(base, "repo"), profile = join(base, "profile");
  mkdirSync(profile);
  execFileSync("git", ["init", "-q", root]);
  const env = {
    ...process.env, MEX_HOME: profile, HOME: profile, USERPROFILE: profile, LOCALAPPDATA: profile,
    CLAUDE_CONFIG_DIR: join(profile, "claude"), CODEX_HOME: join(profile, "codex"), COPILOT_HOME: join(profile, "copilot"),
    MEX_OFFLINE: "1", MEX_TELEMETRY: "0", MEX_INSTALL_AUTO: "0", MEX_HOOK_BINARY: binary, MEX_BACKGROUND: "0",
    MEX_SETUP_BACKGROUND_AGENTS: "0", NO_COLOR: "1", CLAUDECODE: "", CODEX_THREAD_ID: "",
  };
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  const hook = (agent: string, event: string, payload: Record<string, string>) => {
    const result = spawnSync(binary, [agent, event], { cwd: root, env, input: JSON.stringify({ cwd: root, hook_event_name: event, ...payload }), encoding: "utf8", timeout: 15_000 });
    expect(result.status, result.stderr || String(result.error)).toBe(0);
    return result.stdout;
  };
  // A saved note registers the repo, and a session start gives it.
  const saved = cli("note", "Use the pool for database calls, because direct connections leak.");
  expect(saved.status, saved.stderr).toBe(0);
  return { cli, hook };
}

describe.each(["claude-code", "codex"])("session controls in %s", agent => {
  it("prints the typed answer's rows in the terminal list, for the same session", () => {
    const { cli, hook } = fixture();
    expect(hook(agent, "SessionStart", { session_id: "s1", source: "startup" })).toContain("Use the pool");
    const typed = (JSON.parse(hook(agent, "UserPromptSubmit", { session_id: "s1", prompt: "mex what" })) as { reason: string }).reason.split("\n");
    expect(typed[0]).toBe("MEX · This session so far:");
    expect(typed.at(-1)).toBe("MEX · Times, files and what came next · mex what in a terminal");
    expect(typed[1]).toMatch(/^Gave 1 \(1 note\): Use the pool for database calls/u);
    const listed = cli("what");
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout).toContain(typed.slice(1, -1).join("\n"));
    expect(listed.stdout).toContain(`Session s1 in ${agent === "codex" ? "Codex" : "Claude Code"}`);
    expect(listed.stdout).not.toMatch(/mex hub|mex status|mex:start-brief/u);
    const json = cli("what", "--json");
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, session: "s1", agent, gave: 1, events: [], lines: expect.arrayContaining(typed.slice(1, -1)) });
  }, 60_000);

  it("pauses and resumes the session running here from a terminal", () => {
    const { cli, hook } = fixture();
    hook(agent, "SessionStart", { session_id: "s1", source: "startup" });
    const name = agent === "codex" ? "Codex" : "Claude Code";
    const paused = cli("pause");
    expect(paused.status, paused.stderr).toBe(0);
    expect(paused.stdout).toMatch(new RegExp(`^Paused MEX for the ${name} session s1 \\(last active \\d\\d:\\d\\d\\)\\. Run mex resume here`, "u"));
    // A paused session gets nothing, not even its brief after a clear.
    expect(hook(agent, "SessionStart", { session_id: "s1", source: "clear" })).toBe("{}\n");
    expect(JSON.parse(cli("pause", "--json").stdout)).toMatchObject({ ok: true, action: "pause", session: "s1", agent, changed: false, paused: true });
    const resumed = cli("resume", "--json");
    expect(JSON.parse(resumed.stdout)).toMatchObject({ ok: true, action: "resume", session: "s1", changed: true, paused: false });
    expect(hook(agent, "SessionStart", { session_id: "s1", source: "clear" })).toContain("Use the pool");
    const nothing = cli("resume");
    expect(nothing.status).toBe(1);
    expect(nothing.stderr.trim()).toBe("No session in this checkout is paused. Nothing to resume.");
  }, 60_000);
});
