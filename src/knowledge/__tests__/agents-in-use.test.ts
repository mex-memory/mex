import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { installAgents } from "../../install/index.js";
import { agentsInUse, liveSessions } from "../agents-in-use.js";

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function temp(): string { const d = mkdtempSync(join(tmpdir(), "mex-agents-")); dirs.push(d); return d; }

function beat(home: string, agent: string, session: string, cwd: string, ageMs: number): void {
  mkdirSync(join(home, "heartbeats", agent), { recursive: true });
  const file = join(home, "heartbeats", agent, session);
  writeFileSync(file, JSON.stringify({ agent, session_id: session, cwd, started: "2026-11-15T00:00:00Z" }));
  const at = new Date(Date.now() - ageMs);
  utimesSync(file, at, at);
}

describe("agents in use", () => {
  it("come from files in the repo", () => {
    const root = temp();
    expect(agentsInUse(root)).toEqual([]);
    mkdirSync(join(root, ".claude"));
    expect(agentsInUse(root)).toEqual(["claude-code"]);
    writeFileSync(join(root, "AGENTS.md"), "# Rules\n");
    expect(agentsInUse(root)).toEqual(["claude-code", "codex"]);
  });

  it("and from hooks that ran in this checkout on this machine", () => {
    const root = temp(), other = temp(), home = temp();
    mkdirSync(join(root, "src"));
    beat(home, "codex", "s1", join(root, "src"), 1000);
    beat(home, "claude-code", "s2", other, 1000);
    expect(agentsInUse(root, home)).toEqual(["codex"]);
  });

  it("a session is live only while its heartbeat is recent", () => {
    const root = temp(), home = temp();
    beat(home, "claude-code", "old", root, 60 * 60 * 1000);
    expect(liveSessions(root, home)).toEqual([]);
    beat(home, "claude-code", "now", root, 1000);
    expect(liveSessions(root, home)).toEqual(["claude-code"]);
  });

  it("a session the agent reported ended is not live, however recent", () => {
    const root = temp(), home = temp();
    beat(home, "claude-code", "done", root, 1000);
    const file = join(home, "heartbeats", "claude-code", "done");
    writeFileSync(file, JSON.stringify({ agent: "claude-code", session_id: "done", cwd: root, started: "2026-11-15T00:00:00Z", ended: "2026-11-15T01:00:00Z" }));
    expect(liveSessions(root, home)).toEqual([]);
  });
});

describe("agents in use when a sign belongs to an agent not released yet", () => {
  async function installed(): Promise<{ home: string }> {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-agents-inst-")));
    dirs.push(base);
    const entry = join(base, "cli.js"), fallback = join(base, "fallback.cjs"), binary = join(base, "native");
    for (const file of [entry, fallback, binary]) writeFileSync(file, "// fixture\n");
    const user = join(base, "user"), home = join(user, ".mex"), cwd = join(base, "cwd");
    mkdirSync(cwd, { recursive: true });
    await installAgents({ home, userHome: user, cwd, entry, fallbackFile: fallback, nativeBinary: binary,
      selfTest: () => ({ ok: true }), available: agent => agent === "claude-code" || agent === "codex", env: {} });
    return { home };
  }

  it("a Copilot file alone does not hide the installed agents", async () => {
    vi.stubEnv("MEX_EARLY_AGENTS", "");
    const root = temp();
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github", "copilot-instructions.md"), "# Copilot\n");
    const { home } = await installed();
    expect(agentsInUse(root, home)).toEqual(["claude-code", "codex"]);
  });

  it("a Copilot heartbeat and the Copilot instructions folder do not hide them either", async () => {
    vi.stubEnv("MEX_EARLY_AGENTS", "");
    const root = temp();
    mkdirSync(join(root, ".github", "instructions"), { recursive: true });
    const { home } = await installed();
    beat(home, "copilot", "c1", root, 1000);
    expect(agentsInUse(root, home)).toEqual(["claude-code", "codex"]);
  });

  it("a real sign for a released agent still wins over the installed defaults", async () => {
    vi.stubEnv("MEX_EARLY_AGENTS", "");
    const root = temp();
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github", "copilot-instructions.md"), "# Copilot\n");
    writeFileSync(join(root, "AGENTS.md"), "# Rules\n");
    const { home } = await installed();
    expect(agentsInUse(root, home)).toEqual(["codex"]);
  });

  it("with early agents on, Copilot's sign still counts", async () => {
    vi.stubEnv("MEX_EARLY_AGENTS", "1");
    const root = temp();
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github", "copilot-instructions.md"), "# Copilot\n");
    const { home } = await installed();
    expect(agentsInUse(root, home)).toEqual(["copilot"]);
  });

  it("a Copilot file with nothing installed gives no agents", () => {
    vi.stubEnv("MEX_EARLY_AGENTS", "");
    const root = temp(), home = temp();
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github", "copilot-instructions.md"), "# Copilot\n");
    expect(agentsInUse(root, home)).toEqual([]);
  });
});
