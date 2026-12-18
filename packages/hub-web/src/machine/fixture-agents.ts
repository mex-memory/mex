import type { FixtureVariant } from "./fixtures";
import type { MachineHookGuard, MachineOtherAgent } from "@mex/hub-contracts/machine";
import type { AgentRepairPreview, MachineAgent } from "./types";

const claudeEvents = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch",
  "PreCompact", "PostCompact", "SubagentStart", "Stop", "SessionEnd", "InstructionsLoaded",
];
const codexEvents = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PreCompact", "PostCompact", "SubagentStart", "Stop", "SessionEnd"];

const claudeConfig = "~/.claude/settings.json";
const codexConfig = "~/.codex/hooks.json";
const missingEvents = new Set(["PreToolUse", "PostToolUse"]);
const hookBinary = "/Users/sam/.mex/bin/mex-hook";

const claudeRepairDiff = [
  "--- " + claudeConfig,
  "+++ " + claudeConfig,
  "@@",
  ' {',
  '   "hooks": {',
  ...[...missingEvents].flatMap((event) => [
    '+    "' + event + '": [{',
    '+      "hooks": [{',
    '+        "type": "command", "command": "' + hookBinary + '",',
    '+        "args": ["claude-code", "' + event + '"],',
    '+        "timeout": 10, "onFailure": "continue"',
    '+      }]',
    '+    }],',
  ]),
  '     "SessionStart": [{',
  '       "hooks": [{ "type": "command", "command": "' + hookBinary + '",',
  '         "args": ["claude-code", "SessionStart"], "timeout": 10, "onFailure": "continue" }]',
  '     }]',
  '   }',
  ' }',
].join("\n");

export function fixtureAgents(now: number, variant: FixtureVariant) {
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const broken = variant === "agents-broken";
  const terminal = variant === "agents-terminal";
  const agents: MachineAgent[] = [
    {
      id: "claude-code",
      name: "Claude Code",
      state: broken ? "needsRepair" : "working",
      hooks: { canVerify: true, events: claudeEvents.map((name) => ({ name, status: broken && missingEvents.has(name) ? "missing" : "installed" })) },
      trust: "approved",
      lastFiredAt: ago(broken ? 48 : 2),
      errors: broken ? [
        { message: "Tool hooks are missing", at: ago(18) },
        { message: "Hook timed out", at: ago(52) },
      ] : [],
      files: [
        { path: claudeConfig, kind: "hookConfig", hiddenFromGit: false },
        { path: "/work/storefront/.claude/rules/mex-local.md", kind: "rule", hiddenFromGit: true, repo: "Storefront" },
        { path: "/work/storefront/.git/info/exclude", kind: "gitExclude", hiddenFromGit: false, repo: "Storefront" },
      ],
      repair: broken ? "browser" : "unavailable",
      version: "2.6.1", settingsPath: "/Users/sam/.claude/settings.json", problemsThisWeek: broken ? 2 : 1,
      mexLines: ["{", '  "hooks": {', '    "SessionStart": [', "      {", '        "hooks": [{ "type": "command", "command": "' + hookBinary + '" }]', "      }", "    ]", "  }", "}"],
    },
    {
      id: "codex",
      name: "Codex",
      state: terminal ? "needsRepair" : "needsApproval",
      hooks: { canVerify: true, events: codexEvents.map((name) => ({ name, status: terminal ? "unverified" : "installed" })) },
      trust: terminal ? "unknown" : "needsApproval",
      lastFiredAt: null,
      errors: terminal ? [{ message: "Couldn’t read hooks.json", at: ago(7) }] : [],
      files: [
        { path: codexConfig, kind: "hookConfig", hiddenFromGit: false },
        { path: "/work/storefront/AGENTS.md", kind: "rule", hiddenFromGit: true, repo: "Storefront" },
        { path: "/work/storefront/.codex/config.toml", kind: "agentSettings", hiddenFromGit: true, repo: "Storefront" },
        { path: "/work/storefront/.git/info/exclude", kind: "gitExclude", hiddenFromGit: false, repo: "Storefront" },
      ],
      repair: terminal ? "terminal" : "unavailable",
      version: "0.92.0", settingsPath: "/Users/sam/.codex/hooks.json", problemsThisWeek: 0,
    },
  ];

  const repairPreviews: Partial<Record<MachineAgent["id"], AgentRepairPreview>> = {
    "claude-code": {
      agentId: "claude-code", type: "browser", revision: "claude-hook-entries-1",
      changes: [{ path: claudeConfig, diff: claudeRepairDiff }],
    },
    codex: {
      agentId: "codex", type: "terminal", command: "mex install",
      reason: "The background process can’t read the Codex configuration used by your shell. Run the installer in the terminal where you use Codex.",
    },
  };

  const missing = variant === "agents-missing";
  if (missing) agents[0] = { ...agents[0], state: "notFound", detected: false, version: null, files: [], repair: "unavailable",
    hooks: { canVerify: true, events: claudeEvents.map((name) => ({ name, status: "missing" as const })) }, lastFiredAt: null };
  const otherAgents: MachineOtherAgent[] = [
    { id: "cursor", name: "Cursor", found: true }, { id: "gemini", name: "Gemini CLI", found: false },
    { id: "copilot", name: "GitHub Copilot", found: true }, { id: "devin", name: "Devin", found: false },
    { id: "antigravity", name: "Antigravity", found: false }, { id: "kiro", name: "Kiro", found: false },
    { id: "opencode", name: "OpenCode", found: false },
  ];
  const hookGuard: MachineHookGuard = {
    activity: [{ id: "claude-code:restore:1", agent: "claude-code", at: ago(broken ? 300 : 30), events: ["PreToolUse"],
      message: "mex put back Claude Code's hooks after its settings changed." }],
    needsYou: broken ? [{ id: "claude-code:removed-again:1", agent: "claude-code", at: ago(5), code: "removed-again", path: claudeConfig,
      message: "Claude Code's mex hooks disappeared again. Put them back or leave them off?", actions: ["put-back", "leave-off"], fixable: true }] : [],
  };
  return { agents, otherAgents, hookGuard, repairPreviews };
}
