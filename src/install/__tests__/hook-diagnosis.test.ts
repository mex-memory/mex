import { chmodSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { diagnoseAgentHooks } from "../hook-diagnosis.js";
import { EVENTS } from "../settings.js";
import { fixtureApprovals } from "./codex-approval-fixture.js";
import { file, guardFixture } from "./hook-guard-fixture.js";

it("recognizes an in-place Claude hook set", () => {
  const f = guardFixture();
  expect(diagnoseAgentHooks(f.agent, f.options)).toMatchObject({ inPlace: true, missingEvents: [], cause: null });
});

it.each(["agent update", "dotfiles sync"])("recognizes vanished registrations after a simulated %s", () => {
  const f = guardFixture();
  file(f.path, '{"permissions":{"allow":[]}}');
  expect(diagnoseAgentHooks(f.agent, f.options)).toMatchObject({
    inPlace: false, missingEvents: EVENTS[f.agent], cause: { code: "settings-rewritten", path: f.path },
  });
});

it("reports a broken settings line and keeps its bytes", () => {
  const f = guardFixture();
  const broken = '{\n  // setting\n  "hooks": BROKEN\n}\n';
  file(f.path, broken);
  expect(diagnoseAgentHooks(f.agent, f.options)).toMatchObject({
    inPlace: null, missingEvents: null, cause: { code: "settings-syntax", line: 3, path: f.path },
  });
  expect(readFileSync(f.path, "utf8")).toBe(broken);
});

it.each(["claude-code", "codex"] as const)("recognizes a different %s configuration home", agent => {
  const f = guardFixture(agent);
  const moved = join(f.root, "other");
  const env = { ...f.env, [agent === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: moved };
  expect(diagnoseAgentHooks(agent, { ...f.options, env })).toMatchObject({
    inPlace: false, cause: { code: "settings-home-moved", path: join(moved, agent === "codex" ? "hooks.json" : "settings.json") },
  });
});

it("honors a repository's hook switch without editing it", () => {
  const f = guardFixture();
  const repoRoot = join(f.root, "repo");
  const path = file(join(repoRoot, ".claude", "settings.local.json"), '{"disableAllHooks": true}');
  expect(diagnoseAgentHooks(f.agent, { ...f.options, repoRoot })).toMatchObject({
    inPlace: true, cause: { code: "repo-hooks-disabled", path },
  });
});

it("recognizes managed-only Claude hooks in a policy drop-in", () => {
  const f = guardFixture();
  const path = file(join(f.managedDir, "managed-settings.d", "10-policy.json"), '{"allowManagedHooksOnly": true}');
  expect(diagnoseAgentHooks(f.agent, f.options).cause).toMatchObject({ code: "managed-hooks-only", path, message: expect.stringContaining("administrator") });
});

it("recognizes Codex managed-only requirements without changing TOML", () => {
  const f = guardFixture("codex");
  const bytes = "# Company policy\r\nallow_managed_hooks_only = true\r\n";
  const path = file(join(f.managedDir, "requirements.toml"), bytes);
  expect(diagnoseAgentHooks(f.agent, f.options).cause).toMatchObject({ code: "managed-hooks-only", path });
  expect(readFileSync(path, "utf8")).toBe(bytes);
});

it("detects Codex's feature switch, initial approval, and withdrawn trust", () => {
  const f = guardFixture("codex");
  const config = join(dirname(f.path), "config.toml");
  expect(diagnoseAgentHooks(f.agent, f.options).cause?.code).toBe("codex-approval-required");
  file(config, "# Keep this TOML comment\n[features]\nhooks = false\n");
  expect(diagnoseAgentHooks(f.agent, f.options).cause?.code).toBe("agent-hooks-disabled");
  const hashes = fixtureApprovals(f.path);
  file(config, hashes.join("\n"));
  expect(diagnoseAgentHooks(f.agent, f.options).cause).toBeNull();
  file(config, hashes.slice(1).join("\n"));
  expect(diagnoseAgentHooks(f.agent, f.options).cause?.code).toBe("codex-approval-required");
  file(config, hashes.join("\n") + "enabled = false\n");
  expect(diagnoseAgentHooks(f.agent, f.options).cause?.code).toBe("codex-hook-disabled");
  file(config, hashes.slice(1).join("\n") + "enabled = false\n");
  expect(diagnoseAgentHooks(f.agent, f.options).cause?.code).toBe("codex-hook-disabled");
  file(config, hashes.join("\n").replace(/trusted_hash = ".+?"/u, "trusted_hash = 45"));
  expect(diagnoseAgentHooks(f.agent, f.options).cause?.code).toBe("codex-approval-unknown");
  file(config, hashes.join("\n").replaceAll("[hooks.state.\"", "[hooks.state.\"file:"));
  expect(diagnoseAgentHooks(f.agent, f.options).cause).toBeNull();
});

it("reports a relocated command and detects a second CLI entry", () => {
  const f = guardFixture();
  const other = file(join(f.root, "other-mex.js"), "");
  expect(diagnoseAgentHooks(f.agent, { ...f.options, entry: other }).cause?.code).toBe("command-unavailable");
  unlinkSync(f.runner);
  expect(diagnoseAgentHooks(f.agent, f.options)).toMatchObject({
    inPlace: true, cause: { code: "command-unavailable", path: f.runner },
  });
});

it("reports a read-only settings file even if atomic rename via its parent would work", () => {
  const f = guardFixture();
  chmodSync(f.path, 0o444);
  try { expect(diagnoseAgentHooks(f.agent, f.options).cause?.code).toBe("settings-permission"); }
  finally { chmodSync(f.path, 0o600); }
});

it("maps a blocked PowerShell script without running or changing the policy", () => {
  const f = guardFixture("codex", "win32", true);
  const powershell = vi.fn(() => ({ script: "C:\\fixture\\node.ps1", policy: "Restricted" }));
  expect(diagnoseAgentHooks(f.agent, { ...f.options, powershell }).cause).toMatchObject({
    code: "powershell-blocked", message: expect.stringContaining("Set-ExecutionPolicy -Scope CurrentUser RemoteSigned"),
  });
  expect(powershell).toHaveBeenCalledWith("node", f.env);
  powershell.mockReturnValue({ script: "C:\\fixture\\node.exe", policy: "Restricted" });
  expect(diagnoseAgentHooks(f.agent, { ...f.options, powershell }).cause?.code).toBe("codex-approval-required");
});
