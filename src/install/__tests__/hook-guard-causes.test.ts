// Edge-case section T (keeping hooks in): one test per row, named by row id.
// The engine (hook-guard, hook-diagnosis) does the work; these tests drive it the way the
// dashboard and the terminal do and check what the person is shown.
import { chmodSync, readdirSync, readFileSync, renameSync, unlinkSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setGlobalEnabled } from "../../controls/index.js";
import { readHookGuardView, readHookProblems, fixableByMex } from "../../hub/machine/hook-guard-view.js";
import { repoHookSwitches } from "../../hub/machine/agents-snapshot.js";
import { HOOK_DAY_MS } from "../../record/hook-errors.js";
import { recordLocation } from "../../record/location.js";
import { inspectAgentHooks, LAST_HOOK_INSTALL, type HookInstallEvidence } from "../hook-diagnosis.js";
import { checkHookGuard, HOOK_GUARD_PERIOD_MS, readHookGuardRecords, resolveHookRestore, runHookGuard } from "../hook-guard.js";
import { runHookGuardCli } from "../hook-guard-cli.js";
import { EVENTS, parseSettings } from "../settings.js";
import { hookSettingsBackupPath } from "../settings-write.js";
import { file, guardFixture } from "./hook-guard-fixture.js";

type Fixture = ReturnType<typeof guardFixture>;
const updated = '{\r\n  // the agent added a setting\r\n  "theme"  : "dark",\r\n}\r\n';
const look = (f: Fixture) => readHookGuardRecords(f.options);
const view = (f: Fixture) => readHookGuardView({ ...f.options, version: "0.9.0" });
const text = (f: Fixture) => readFileSync(f.path, "utf8");
const hooksOf = (f: Fixture) => Object.keys(parseSettings(Buffer.from(text(f))).hooks as object);
const command = (f: Fixture, now = Date.now(), extra = {}) => checkHookGuard({ ...f.options, trigger: "command", now, ...extra });
const background = (f: Fixture, now = Date.now()) => runHookGuard(f.writer, { ...f.options, trigger: "background", now });
const evidence = (f: Fixture) => f.writer.db.prepare(LAST_HOOK_INSTALL).get(f.agent) as unknown as HookInstallEvidence;

describe("T: keeping hooks in", () => {
  it("T1: an agent update rewriting its settings gets MEX's hooks put back, with a quiet Activity line", async () => {
    const f = guardFixture();
    file(f.path, updated);
    await command(f);
    expect(hooksOf(f)).toEqual(EVENTS[f.agent]);
    expect(text(f)).toContain('"theme"  : "dark"');
    const { activity, needsYou } = view(f);
    expect(needsYou).toEqual([]);
    expect(activity).toMatchObject([{ agent: "claude-code", events: EVENTS["claude-code"] }]);
  });

  it("T2: another tool or a dotfiles sync replacing the file (atomic rename) gets the same quiet restore", async () => {
    const f = guardFixture();
    const synced = file(join(f.root, "dotfiles", "settings.json"), '{"model": "synced"}\n');
    renameSync(synced, f.path);
    await background(f);
    expect(hooksOf(f)).toEqual(EVENTS[f.agent]);
    expect(parseSettings(Buffer.from(text(f))).model).toBe("synced");
    expect(view(f).activity).toHaveLength(1);
  });

  it("T3: a settings file with a syntax error is never overwritten, and the card names the line", async () => {
    const f = guardFixture();
    const broken = '{\n  // mine\n  "hooks": BROKEN\n}\n';
    file(f.path, broken);
    await command(f);
    await background(f, Date.now() + HOOK_GUARD_PERIOD_MS);
    expect(text(f)).toBe(broken);
    expect(() => readFileSync(hookSettingsBackupPath(f.home, f.path))).toThrow();
    const [need] = view(f).needsYou;
    expect(need).toMatchObject({ code: "settings-syntax", line: 3, path: f.path, fixable: false });
    expect(need.message).toContain("line 3");
  });

  it("T4: a moved settings folder is found from the install journal and offered a repair", async () => {
    const f = guardFixture();
    const moved = join(f.root, "work-profile");
    await command(f, Date.now(), { env: { ...f.env, CLAUDE_CONFIG_DIR: moved } });
    const [need] = view(f).needsYou;
    expect(need).toMatchObject({ code: "settings-home-moved", actions: ["repair"], path: join(moved, "settings.json"), fixable: true });
    // The background process keeps the folder the last terminal used, not its own stale one.
    await background(f, Date.now() + HOOK_GUARD_PERIOD_MS);
    expect(look(f).needsYou[0]).toMatchObject({ code: "settings-home-moved" });
  });

  it("T5: a repo's own settings turning hooks off is reported per repo and never overridden", () => {
    const f = guardFixture();
    const repoRoot = join(f.root, "repo");
    const switchFile = file(join(repoRoot, ".claude", "settings.json"), '{\n  // team choice\n  "disableAllHooks": true\n}\n');
    const codexSwitch = file(join(repoRoot, ".codex", "config.toml"), "[features]\nhooks = false\n");
    const cause = inspectAgentHooks(f.agent, { ...f.options, repoRoot }, evidence(f)).diagnosis.cause;
    expect(cause).toMatchObject({ code: "repo-hooks-disabled", path: switchFile });
    expect(fixableByMex("repo-hooks-disabled")).toBe(false);
    const projects = [{ name: "acme/api", checkouts: [{ path: repoRoot }] }];
    expect(repoHookSwitches("claude-code", projects)).toEqual([{ repo: "acme/api", path: switchFile, message: expect.stringContaining("disableAllHooks") }]);
    expect(repoHookSwitches("codex", projects)).toEqual([{ repo: "acme/api", path: codexSwitch, message: expect.stringContaining("hooks = false") }]);
    expect(readFileSync(switchFile, "utf8")).toContain("// team choice");
  });

  it("T6: managed settings that allow only the organization's hooks say MEX can't fix it", async () => {
    const f = guardFixture();
    file(join(f.managedDir, "managed-settings.json"), '{"allowManagedHooksOnly": true}');
    file(f.path, updated);
    await command(f);
    expect(text(f)).toBe(updated);
    const [need] = view(f).needsYou;
    expect(need).toMatchObject({ code: "managed-hooks-only", fixable: false, actions: [] });
    expect(need.message).toMatch(/Only your administrator can change this/u);
  });

  it("T7: Codex's hooks switch off, or its approval withdrawn, becomes the waiting-for-approval card", async () => {
    const f = guardFixture("codex");
    await command(f);
    expect(view(f).needsYou).toMatchObject([{ code: "codex-approval-required", fixable: false, agent: "codex" }]);
    file(join(dirname(f.path), "config.toml"), "# keep me\n[features]\nhooks = false\n");
    await command(f, Date.now() + 1_000);
    expect(view(f).needsYou).toMatchObject([{ code: "agent-hooks-disabled", fixable: false }]);
    expect(readFileSync(join(dirname(f.path), "config.toml"), "utf8")).toBe("# keep me\n[features]\nhooks = false\n");
  });

  it("T8: a hook command that is gone or moved is reported with Repair, and nothing is rewritten in place", async () => {
    const f = guardFixture();
    unlinkSync(f.runner);
    await command(f);
    const [need] = view(f).needsYou;
    expect(need).toMatchObject({ code: "command-unavailable", actions: ["repair"], fixable: true });
    expect(need.message).toContain("mex install");
    expect(text(f)).toBe(f.installed.toString());
  });

  it("T9: a read-only settings file gets the plain cause once, with no retry loop", async () => {
    const f = guardFixture();
    file(f.path, updated);
    chmodSync(f.path, 0o444);
    try {
      const now = Date.now();
      await command(f, now);
      for (let pass = 1; pass <= 3; pass++) await background(f, now + pass * HOOK_GUARD_PERIOD_MS);
      expect(text(f)).toBe(updated);
      expect(look(f).needsYou).toMatchObject([{ code: "settings-permission" }]);
      expect(view(f).needsYou[0].fixable).toBe(false);
      expect(() => readFileSync(hookSettingsBackupPath(f.home, f.path))).toThrow();
    } finally { chmodSync(f.path, 0o600); }
  });

  it("T10: a PowerShell policy that blocks the Codex hook script gives the exact policy fix", async () => {
    const f = guardFixture("codex", "win32", true);
    const powershell = vi.fn(() => ({ script: "C:\\tools\\node.ps1", policy: "Restricted" }));
    await checkHookGuard({ ...f.options, powershell, trigger: "dashboard" });
    const [need] = view(f).needsYou;
    expect(need).toMatchObject({ code: "powershell-blocked", fixable: false });
    expect(need.message).toContain("Set-ExecutionPolicy -Scope CurrentUser RemoteSigned");
    powershell.mockReturnValue({ script: "C:\\tools\\node.ps1", policy: "Restricted", managed: true } as never);
    await checkHookGuard({ ...f.options, powershell, trigger: "dashboard", now: Date.now() + 1_000 });
    expect(view(f).needsYou[0].message).toContain("administrator");
  });

  it("T11: sessions with no hook heartbeat raise the silent-failure card, with a bug report, until a hook fires", async () => {
    const f = guardFixture();
    const now = Date.now();
    const session = "0f8a1b2c-3d4e-4f50-8a6b-7c8d9e0f1a2b";
    const transcript = file(join(dirname(f.path), "projects", "acme-api", session + ".jsonl"), "{}\n");
    utimesSync(transcript, new Date(now - 90_000), new Date(now - 90_000));
    await background(f, now);
    const [need] = view(f).needsYou;
    expect(need).toMatchObject({ code: "hooks-stopped", actions: ["repair", "copy-bug-report"] });
    expect(need.bugReport).toContain("Code: hooks-stopped");
    expect(need.bugReport).toContain("MEX version: 0.9.0");
    const beat = file(join(f.home, "heartbeats", f.agent, session), "{}");
    utimesSync(beat, new Date(now), new Date(now));
    await background(f, now + HOOK_GUARD_PERIOD_MS);
    expect(view(f).needsYou).toEqual([]);
  });

  it("T12: never fight the person: a second removal within a day asks, Leave off holds, and MEX off never restores", async () => {
    const f = guardFixture();
    const now = Date.now();
    file(f.path, updated);
    await command(f, now);
    file(f.path, updated);
    await command(f, now + 60_000);
    expect(text(f)).toBe(updated);
    const [question] = view(f).needsYou;
    expect(question).toMatchObject({ code: "removed-again", actions: ["put-back", "leave-off"] });
    expect(await resolveHookRestore(f.agent, question.id, "leave-off", f.options)).toBe(true);
    for (let pass = 1; pass <= 3; pass++) await background(f, now + pass * HOOK_DAY_MS);
    expect(text(f)).toBe(updated);
    expect(view(f).needsYou).toEqual([]);

    const off = guardFixture();
    setGlobalEnabled(off.writer, false);
    file(off.path, updated);
    await command(off);
    await background(off);
    expect(text(off)).toBe(updated);
    expect(view(off)).toEqual({ activity: [], needsYou: [] });
  });

  it("T13: write safety: a backup first, the file's own formatting and comments kept, other entries untouched, atomic", async () => {
    const f = guardFixture();
    const mine = '{\r\n  // my comment\r\n  "hooks": {\r\n    "Stop": [ { "hooks": [ { "type": "command", "command": "my-own-check" } ] } ]\r\n  },\r\n  "env":   { "KEEP": "1" },\r\n}\r\n';
    file(f.path, mine);
    await command(f);
    const after = text(f);
    expect(after).toContain("  // my comment\r\n");
    expect(after).toContain('"env":   { "KEEP": "1" }');
    const settings = parseSettings(Buffer.from(after)) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    expect(settings.hooks.Stop[0].hooks[0].command).toBe("my-own-check");
    expect(Object.keys(settings.hooks)).toEqual(expect.arrayContaining([...EVENTS[f.agent]]));
    const backup = JSON.parse(readFileSync(hookSettingsBackupPath(f.home, f.path), "utf8"));
    expect(Buffer.from(backup.data, "base64").toString()).toBe(mine);
    // The atomic replace leaves no temporary files beside the settings.
    expect(readdirSync(dirname(f.path)).filter(name => !["settings.json", "projects"].includes(name))).toEqual([]);
  });

  it("T14: problems stay calm: only crash or parse codes, or 3 of one code in a day, escalate; locked and one killed never do", async () => {
    const f = guardFixture();
    const now = Date.now();
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const directory = recordLocation({ ...f.options, create: false }).directory;
    const write = (recent: { code: string; kind: string; at: string }[]) => file(join(directory, "hook-errors.json"), JSON.stringify({
      version: 1, counts: { delivery: recent.length }, first: at(600),
      recent: recent.map(row => ({ ...row, agent: "claude-code", event: "PreToolUse", detail: "fixture" })),
    }));
    write([
      ...Array.from({ length: 5 }, (_, index) => ({ code: "locked", kind: "busy", at: at(10 + index) })),
      { code: "killed", kind: "delivery", at: at(20) },
      { code: "deadline", kind: "delivery", at: at(30) }, { code: "deadline", kind: "delivery", at: at(40) },
    ]);
    await background(f, now);
    expect(view(f).needsYou).toEqual([]);
    const calm = readHookProblems({ ...f.options, now });
    expect(calm.problems.map(({ code, count, escalated }) => [code, count, escalated]).sort()).toEqual([
      ["deadline", 2, false], ["killed", 1, false], ["locked", 5, false],
    ]);
    write([{ code: "deadline", kind: "delivery", at: at(5) }, { code: "deadline", kind: "delivery", at: at(30) },
      { code: "deadline", kind: "delivery", at: at(40) }, { code: "parse", kind: "parse", at: at(50) }]);
    await background(f, now + HOOK_GUARD_PERIOD_MS);
    expect(view(f).needsYou.map(need => need.errorCode).sort()).toEqual(["deadline", "parse"]);
    expect(view(f).needsYou.every(need => need.actions.includes("copy-bug-report") && need.bugReport)).toBe(true);
    // A week-old problem no longer counts toward "N problems this week".
    expect(readHookProblems({ ...f.options, now: now + 8 * HOOK_DAY_MS }).problems).toEqual([]);
  });
});

describe("D6: terminal paths for hook cards", () => {
  it("V3/D6: mex doctor hooks lists the question and answers it, so the card disappears from open pages", async () => {
    const f = guardFixture();
    const now = Date.now();
    file(f.path, updated);
    await command(f, now);
    file(f.path, updated);
    await command(f, now + 30_000);
    const lines: string[] = [];
    await runHookGuardCli({ home: f.home, env: f.env, diagnosis: f.options, write: line => lines.push(line) });
    expect(lines.join("\n")).toContain("mex doctor hooks --put-back claude-code");
    lines.length = 0;
    await runHookGuardCli({ home: f.home, env: f.env, diagnosis: f.options, putBack: "claude", entry: f.entry, now: now + 40_000, write: line => lines.push(line) });
    expect(lines).toEqual(["Put back Claude Code's MEX hooks."]);
    expect(hooksOf(f)).toEqual(EVENTS[f.agent]);
    expect(view(f).needsYou).toEqual([]);
    lines.length = 0;
    await runHookGuardCli({ home: f.home, env: f.env, diagnosis: f.options, leaveOff: "codex", write: line => lines.push(line) });
    expect(lines).toEqual(["Codex has no open question about its hooks."]);
    await expect(runHookGuardCli({ home: f.home, putBack: "cursor" })).rejects.toThrow(/Use claude-code or codex/u);
  });
});
