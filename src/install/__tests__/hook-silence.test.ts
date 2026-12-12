import { utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { checkHookSilence, HOOK_SESSION_GRACE_MS } from "../hook-silence.js";
import { file, guardFixture } from "./hook-guard-fixture.js";

const session = "019ab1dd-3856-7ff7-a227-aff80ae20db6";
it.each(["claude-code", "codex"] as const)("detects %s session activity without a heartbeat in a custom home", agent => {
  const f = guardFixture(agent);
  const config = join(f.root, "custom-agent");
  const path = join(config, agent === "codex" ? "hooks.json" : "settings.json");
  const now = Date.parse("2026-12-11T10:00:00Z");
  const from = now - 180_000;
  const transcript = agent === "claude-code" ? join(config, "projects", "test-repo", session + ".jsonl")
    : join(config, "sessions", "2026", "12", "11", `rollout-2026-12-11T10-00-00-${session}.jsonl`);
  const check = (at: number) => checkHookSilence(f.writer.location, f.options, agent, path, from, at);
  expect(check(now)).toEqual({ state: "quiet" });
  file(transcript, "session metadata contents are irrelevant");
  utimesSync(transcript, new Date(now - 500), new Date(now - 500));
  expect(check(now)).toEqual({ state: "pending", at: now - 500 });
  expect(check(now + HOOK_SESSION_GRACE_MS)).toEqual({ state: "stopped", at: now - 500 });
  utimesSync(transcript, new Date(now + 1_000), new Date(now + 1_000));
  expect(checkHookSilence(f.writer.location, f.options, agent, path, from, now + HOOK_SESSION_GRACE_MS, now - 500))
    .toEqual({ state: "stopped", at: now - 500 });
  const differentHome = join(dirname(f.path), "hook-file");
  expect(checkHookSilence(f.writer.location, f.options, agent, differentHome, from, now + HOOK_SESSION_GRACE_MS)).toEqual({ state: "quiet" });
  const heartbeat = file(join(f.home, "heartbeats", agent, session), "");
  utimesSync(heartbeat, new Date(now), new Date(now));
  expect(check(now + HOOK_SESSION_GRACE_MS)).toEqual({ state: "healthy" });
});
