import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { behaviorHookBinary } from "../src/hooks/__tests__/fixtures/behavior-hook.js";
import { openRecord } from "../src/record/index.js";
import { recordCheck } from "../src/knowledge/check.js";
import { serializeEntry, type EntryCheck } from "../src/knowledge/entry.js";
import { entry } from "../src/knowledge/__tests__/fixtures.js";
import { DEFAULTS_REPORT, defaultsScope, parseDefaultsReport } from "../src/knowledge/agent-defaults.js";

let binary: string;
beforeAll(async () => {
  binary = await behaviorHookBinary(mkdtempSync(join(tmpdir(), "mex-defaults-hook-")));
}, 300_000);

it("uses the Codex fallback only for a blocked slot and restores local files on uninstall", () => {
  const base = mkdtempSync(join(tmpdir(), "mex-defaults-cli-")), root = join(base, "repo"), profile = join(base, "profile");
  mkdirSync(profile);
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, process.platform === "win32" ? "kiro-cli.cmd" : "kiro-cli"), "", { mode: 0o755 });
  execFileSync("git", ["init", "-q", root]);
  // Discover only the fixture's Kiro and Git. A locally installed Claude CLI
  // would count as an additional agent that this Codex-only repo cannot reach.
  const gitTools = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  // Uninstall also needs PowerShell on Windows or ps on macOS.
  const systemTools = process.platform === "win32"
    ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0") : "/bin";
  const cli = resolve("dist/cli.js");
  const env = {
    ...process.env, MEX_HOME: profile, HOME: profile, USERPROFILE: profile, LOCALAPPDATA: profile,
    CLAUDE_CONFIG_DIR: join(profile, "claude"), CODEX_HOME: join(profile, "codex"), COPILOT_HOME: join(profile, "copilot"),
    PATH: [bin, gitTools, systemTools].join(delimiter), MEX_EARLY_AGENTS: "0",
    MEX_OFFLINE: "1", MEX_TELEMETRY: "0", MEX_INSTALL_AUTO: "0", MEX_HOOK_BINARY: binary, MEX_BACKGROUND: "0", MEX_SETUP_BACKGROUND_AGENTS: "0",
  };
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    expect(result.status, result.stderr || result.stdout || String(result.error)).toBe(0);
    return result.stdout;
  };
  // Doctor exits 1 when it lists a problem; these checks read its status lines either way.
  const doctor = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "doctor", ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    expect([0, 1], result.stderr || String(result.error)).toContain(result.status);
    return result.stdout;
  };
  const hook = (session: string, agent: string, event: string, fields: object) => {
    const input = JSON.stringify({ session_id: session, hook_event_name: event, cwd: root, ...fields });
    const result = spawnSync(binary, [agent, event], { cwd: root, env, input, encoding: "utf8", timeout: 15_000 });
    expect(result.status, result.stderr || String(result.error)).toBe(0);
    return (JSON.parse(result.stdout) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "";
  };
  const start = (session: string, agent = "codex") => hook(session, agent, "SessionStart", { source: "startup" });
  const code = "export const lane = 'stable';\n";
  writeFileSync(join(root, "app.ts"), code);
  const read = (session: string, agent = "codex") => agent === "codex"
    ? hook(session, agent, "PostToolUse", { tool_name: "exec_command", tool_use_id: session + "-read",
      tool_input: { command: "cat app.ts" }, tool_response: "Exit code: 0\nOutput:\n" + code })
    : hook(session, agent, "PostToolBatch", { tool_calls: [{ tool_name: "Read", tool_use_id: session + "-read",
      tool_input: { file_path: join(root, "app.ts") }, tool_response: code }] });
  const agents = join(root, "AGENTS.md"), override = join(root, "AGENTS.override.md"), exclude = join(root, ".git", "info", "exclude");
  const original = Buffer.from("# Repository instructions\r\nAlways add a changelog entry.\r\n");
  const learned = "Publish artifacts from the stable lane.", shared = "Keep artifact manifests sorted.";
  const ignore = readFileSync(exclude), docs = "# Release\n\n" + learned + "\n" + shared + "\n";
  writeFileSync(agents, original);
  writeFileSync(join(root, "README.md"), docs);
  mkdirSync(join(root, ".codex"));
  const setup = run("--no-wait");
  expect(setup).toMatch(/^ok Defaults: 14 rules .*1 left out/mu);
  // beta.2 supports Claude Code and Codex; the line does not list other agents.
  expect(setup).not.toMatch(/not available for/u);
  expect(setup).toContain("mex config set agent.defaults off removes them");
  expect(start("after-setup")).toContain("## MEX defaults");

  const team = join(root, ".mex", "learned");
  mkdirSync(team, { recursive: true });
  const teamFile = join(team, "mx_team01.md");
  writeFileSync(teamFile, serializeEntry(entry("mx_team01", {
    source: { type: "docs", ref: "README.md", quote: shared }, evidence: "docs",
  }, shared)));
  const writer = openRecord({ home: join(profile, ".mex") });
  const projectId = writer.checkout(root)!.project_id;
  try {
    expect(writer.db.prepare("SELECT count(*) AS count FROM model_calls").get()?.count).toBe(0);
    const scope = defaultsScope(writer.checkout(root)!.path);
    const report = parseDefaultsReport(writer.setting(scope, DEFAULTS_REPORT))!;
    // Simulate an older report that took a repository folder as evidence of an install.
    writer.db.prepare("UPDATE settings SET value=? WHERE scope=? AND key=?")
      .run(JSON.stringify({ ...report, unavailable: [...report.unavailable, "Devin"] }), scope, DEFAULTS_REPORT);
    const status = doctor();
    expect(status).toMatch(/^Defaults: 14 rules /mu);
    expect(status.split("\n").filter(line => line.includes("Kiro"))).toEqual(["  Kiro found - full support comes in MEX 0.9.0"]);
    expect(status).not.toContain("Devin");
    const statusJson = JSON.parse(doctor("--json")) as { defaultsReport: { unavailable: string[] }; agentsComingLater: string[] };
    expect(statusJson.defaultsReport.unavailable).toEqual([]);
    expect(statusJson.agentsComingLater).toContain("Kiro");
    expect(statusJson.agentsComingLater).not.toContain("Devin");
    const notes = join(writer.location.home, "projects", projectId, "notes");
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, "mx_person01.md"), serializeEntry(entry("mx_person01", {}, "Use the signed release tag.")));
    const check = recordCheck(binary, { checkout: root, kind: "source", role: "complete", target: { file: "README.md" } }) as EntryCheck;
    writeFileSync(join(notes, "mx_deep01.md"), serializeEntry(entry("mx_deep01", {
      source: { type: "docs", ref: "README.md", producer: "learn-deeper", quote: learned },
      evidence: "docs",
      checks: [check],
    }, learned)));
  } finally { writer.close(); }
  run("rules", "--write", "--now");
  const refreshed = doctor();
  expect(refreshed).toMatch(/^Defaults: 14 rules /mu);
  expect(refreshed.split("\n").filter(line => line.includes("Kiro"))).toEqual(["  Kiro found - full support comes in MEX 0.9.0"]);
  const settingOff = start("always-on-disabled");
  expect(settingOff).toContain("## MEX rules (Codex fallback)");
  expect(settingOff).toContain("Use the signed release tag.");
  expect(settingOff).toContain(shared);
  expect(settingOff).not.toContain(learned);
  expect(read("always-on-disabled")).toContain(learned);
  expect(run("config", "set", "learning.alwaysOn", "on", "--project")).toContain("no longer changes anything");
  run("rules", "--write", "--now");
  const shadowed = start("human-root");
  expect(shadowed).toContain("## MEX rules (Codex fallback)");
  expect(shadowed).toContain("## MEX defaults");
  expect(shadowed).toContain(shared);
  expect(shadowed).not.toContain(learned);
  expect(read("human-root")).toContain(learned);
  expect(shadowed.match(/Use the signed release tag\./gu)).toHaveLength(1);
  expect(shadowed).not.toContain("Add a changelog or release-note entry");
  const claude = start("claude", "claude-code");
  expect(claude).not.toContain(learned);
  expect(claude).not.toContain("## MEX rules (Codex fallback)");
  expect(read("claude", "claude-code")).toContain(learned);
  expect(claude).not.toContain("## MEX defaults");
  expect(readFileSync(agents)).toEqual(original);
  writeFileSync(join(root, "README.md"), "# Release\n\nThe publishing process changed.\n");
  for (const agent of ["codex", "claude-code"]) {
    const session = "stale-check-" + agent;
    expect(start(session, agent)).not.toContain(learned);
    expect(read(session, agent)).not.toContain(learned);
  }
  writeFileSync(join(root, "README.md"), docs);
  const preview = spawnSync(binary, ["--brief-run"], {
    cwd: root, env, encoding: "utf8", input: JSON.stringify({
      checkout: root, mex_home: join(profile, ".mex"), project_id: projectId, agent: "codex",
    }),
  });
  expect(JSON.parse(preview.stdout)).toMatchObject({ ok: true });
  expect(preview.stdout).not.toContain("MEX defaults");

  // The remaining checks cover local files only.
  unlinkSync(teamFile);
  expect(run("config", "set", "agent.defaults", "off")).toContain("Agent defaults off");
  expect(doctor("--json")).toContain('"agentDefaults": "off"');
  expect(doctor()).not.toContain("Defaults: 14 rules");
  const disabled = start("disabled");
  expect(disabled).toContain("## MEX rules (Codex fallback)");
  expect(disabled).not.toContain("## MEX defaults");
  expect(run("config", "set", "agent.defaults", "on")).toContain("Agent defaults on");
  unlinkSync(agents);
  expect(start("no-slot-conflict")).not.toContain("## MEX rules (Codex fallback)");
  run("rules", "--write", "--now");
  const generated = readFileSync(agents);
  expect(generated.toString()).not.toContain(learned);
  expect(generated.toString()).toContain("## MEX defaults");
  expect(start("native-file")).not.toContain("## MEX rules (Codex fallback)");
  writeFileSync(override, original);
  expect(start("native-shadowed")).toContain("## MEX rules (Codex fallback)");
  expect(readFileSync(agents)).toEqual(generated);
  expect(readFileSync(override)).toEqual(original);

  run("off");
  expect(existsSync(agents)).toBe(false);
  expect(start("checkout-off")).not.toContain("## MEX defaults");
  const uninstall = JSON.parse(run("uninstall", "--json")) as { conflicts: string[] };
  expect(uninstall.conflicts).toEqual([]);
  expect(existsSync(agents)).toBe(false);
  expect(readFileSync(override)).toEqual(original);
  expect(readFileSync(exclude)).toEqual(ignore);
}, 120_000);
