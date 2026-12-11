import { chmodSync, readFileSync, unlinkSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { setGlobalEnabled } from "../../controls/index.js";
import { HOOK_DAY_MS } from "../../record/hook-errors.js";
import { activeRows, uninstallAgents } from "../index.js";
import { checkHookGuard, HOOK_GUARD_PERIOD_MS, readHookGuardRecords, resolveHookRestore, runHookGuard } from "../hook-guard.js";
import { EVENTS, parseSettings } from "../settings.js";
import { hookSettingsBackupPath } from "../settings-write.js";
import { file, guardFixture } from "./hook-guard-fixture.js";

const rewritten = '{\r\n  // new agent setting\r\n  "personal"  : { "keep": true },\r\n}\r\n';
const look = (f: ReturnType<typeof guardFixture>) => readHookGuardRecords(f.options);
const live = (f: ReturnType<typeof guardFixture>) => readFileSync(f.path, "utf8");
const invoke = (f: ReturnType<typeof guardFixture>, now = Date.now()) => checkHookGuard({ ...f.options, trigger: "command", now });

it("quietly restores only missing hooks after an agent replaces its file", async () => {
  const f = guardFixture();
  const originalRow = activeRows(f.writer);
  file(f.path, rewritten);
  expect(await invoke(f)).toBe(true);
  expect(live(f)).toContain('  "personal"  : { "keep": true },\r\n');
  expect(live(f)).toContain("  // new agent setting\r\n");
  expect(Object.keys(parseSettings(Buffer.from(live(f))).hooks as object)).toEqual(EVENTS[f.agent]);
  const backup = JSON.parse(readFileSync(hookSettingsBackupPath(f.home, f.path), "utf8"));
  expect(Buffer.from(backup.data, "base64").toString()).toBe(rewritten);
  expect(activeRows(f.writer)).toEqual(originalRow);
  expect(look(f)).toMatchObject({ activity: [{ agent: f.agent, kind: "hooks-restored", events: EVENTS[f.agent] }], needsYou: [] });
  // The install journal still removes the restored hooks and keeps the new user entries.
  const outcome = await uninstallAgents(f.options);
  expect(outcome.conflicts).toEqual([]);
  expect(parseSettings(Buffer.from(live(f)))).toEqual({ personal: { keep: true } });
});

it("asks after a second removal within a day, survives expiry, and honors Leave off", async () => {
  const f = guardFixture();
  const now = Date.now();
  file(f.path, rewritten);
  await invoke(f, now);
  file(f.path, rewritten);
  await invoke(f, now + 10_000);
  expect(live(f)).toBe(rewritten);
  const [question] = look(f).needsYou;
  expect(question).toMatchObject({ code: "removed-again", actions: ["put-back", "leave-off"] });
  await invoke(f, now + 2 * HOOK_DAY_MS);
  expect(look(f).needsYou[0].id).toBe(question.id);
  expect(await resolveHookRestore(f.agent, question.id, "leave-off", f.options)).toBe(true);
  await invoke(f, now + 3 * HOOK_DAY_MS);
  expect(live(f)).toBe(rewritten);
  expect(look(f).needsYou).toEqual([]);
});

it("honors Put back only for the current question", async () => {
  const f = guardFixture();
  const now = Date.now();
  file(f.path, rewritten);
  await invoke(f, now);
  file(f.path, rewritten);
  await invoke(f, now + 1_000);
  const question = look(f).needsYou[0];
  expect(await resolveHookRestore(f.agent, "wrong-question", "put-back", f.options)).toBe(false);
  expect(live(f)).toBe(rewritten);
  expect(await resolveHookRestore(f.agent, question.id, "put-back", { ...f.options, now: now + 2_000 })).toBe(true);
  expect(Object.keys(parseSettings(Buffer.from(live(f))).hooks as object)).toEqual(EVENTS[f.agent]);
  expect(look(f)).toMatchObject({ activity: [{ kind: "hooks-restored" }, { kind: "hooks-restored" }], needsYou: [] });
});

it("does not restore when MEX is turned off", async () => {
  const f = guardFixture();
  setGlobalEnabled(f.writer, false);
  file(f.path, rewritten);
  expect(await invoke(f)).toBe(false);
  expect(live(f)).toBe(rewritten);
  expect(look(f)).toEqual({ activity: [], needsYou: [] });
});

it("does not restore after uninstall removes the hooks", async () => {
  const f = guardFixture();
  expect((await uninstallAgents(f.options)).conflicts).toEqual([]);
  expect(live(f)).toBe(f.original);
  expect(await invoke(f)).toBe(false);
  expect(live(f)).toBe(f.original);
});

it("does not restore after removal of the npm entry", async () => {
  const f = guardFixture();
  unlinkSync(f.entry);
  file(f.path, rewritten);
  await invoke(f);
  expect(live(f)).toBe(rewritten);
  expect(look(f).needsYou[0].code).toBe("command-unavailable");
});

it.each(["settings-syntax", "managed-hooks-only", "settings-permission"] as const)("raises %s without restoring", async code => {
  const f = guardFixture();
  const original = code === "settings-syntax" ? '{\n "hooks": BROKEN\n}' : rewritten;
  file(f.path, original);
  if (code === "managed-hooks-only") file(join(f.managedDir, "managed-settings.json"), '{"allowManagedHooksOnly":true}');
  if (code === "settings-permission") chmodSync(f.path, 0o444);
  try {
    await invoke(f);
    expect(live(f)).toBe(original);
    expect(look(f)).toMatchObject({ activity: [], needsYou: [{ code }] });
    expect(() => readFileSync(hookSettingsBackupPath(f.home, f.path))).toThrow();
  } finally { chmodSync(f.path, 0o600); }
});

it("preserves a changed agent home when the old daemon environment is stale", async () => {
  const f = guardFixture();
  const alternate = join(f.root, "alternate");
  const env = { ...f.env, CLAUDE_CONFIG_DIR: alternate };
  file(f.path, rewritten);
  await checkHookGuard({ ...f.options, env, trigger: "command" });
  await runHookGuard(f.writer, { ...f.options, trigger: "background" });
  expect(live(f)).toBe(rewritten);
  expect(look(f).needsYou[0]).toMatchObject({ code: "settings-home-moved", path: join(alternate, "settings.json") });
});

it("raises a silent-failure item and clears it when the same session leaves a heartbeat", async () => {
  const f = guardFixture();
  const now = Date.now();
  const session = "029ab1dd-3856-7ff7-a227-aff80ae20db6";
  const roll = file(join(dirname(f.path), "projects", "my-repo", session + ".jsonl"), "{}\n");
  utimesSync(roll, new Date(now - 60_000), new Date(now - 60_000));
  await runHookGuard(f.writer, { ...f.options, now, trigger: "background" });
  expect(look(f).needsYou).toMatchObject([{ code: "hooks-stopped", agent: f.agent, actions: ["repair", "copy-bug-report"] }]);
  const beat = file(join(f.home, "heartbeats", f.agent, session), "{}");
  utimesSync(beat, new Date(now), new Date(now));
  await runHookGuard(f.writer, { ...f.options, now: now + HOOK_GUARD_PERIOD_MS, trigger: "background" });
  expect(look(f).needsYou).toEqual([]);
});

it("uses the rewrite time when a second removal is first seen after the daemon was idle", async () => {
  const f = guardFixture();
  const now = Date.now();
  file(f.path, rewritten);
  await invoke(f, now);
  file(f.path, rewritten);
  const removed = new Date(now + 60_000);
  utimesSync(f.path, removed, removed);
  await invoke(f, now + 2 * HOOK_DAY_MS);
  expect(look(f).needsYou[0].code).toBe("removed-again");
  expect(live(f)).toBe(rewritten);
});

it("reuses a recent PowerShell answer for commands and asks again in the background", async () => {
  const f = guardFixture("codex", "win32", true);
  const powershell = vi.fn(() => ({ script: "C:\\fixture\\node.exe", policy: "Restricted" }));
  const now = Date.now();
  await checkHookGuard({ ...f.options, powershell, trigger: "command", now });
  await checkHookGuard({ ...f.options, powershell, trigger: "command", now: now + 1_000 });
  expect(powershell).toHaveBeenCalledTimes(1);
  await runHookGuard(f.writer, { ...f.options, powershell, trigger: "background", now: now + 2_000 });
  expect(powershell).toHaveBeenCalledTimes(2);
  await checkHookGuard({ ...f.options, powershell, trigger: "command", now: now + HOOK_DAY_MS + 3_000 });
  expect(powershell).toHaveBeenCalledTimes(3);
});
