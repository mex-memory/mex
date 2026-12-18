import type { MachineHealth, MachineProject } from "@mex/hub-contracts/machine";
import type { FixtureVariant } from "./fixtures";
import type { MachineSettings, MachineStorage, MachineUninstallPreview, SettingsWrite } from "./types";

const dayMs = 86_400_000;
const reportFields = [
  "schema_version", "source", "mex_version", "os", "installation_id", "$process_person_profile", "$geoip_disable",
];

const storage: MachineStorage = {
  recordBytes: 92_000_000,
  hooksBytes: 244_000_000,
  indexes: [
    { repoId: "storefront", repo: "Storefront", bytes: 462_000_000 },
    { repoId: "design-kit", repo: "Design kit", bytes: 238_000_000 },
    { repoId: "docs-site", repo: "Docs site", bytes: 105_000_000 },
  ],
  notesBytes: 57_000_000,
  telemetryBytes: 2_000_000,
  totalBytes: 1_200_000_000,
  repos: [
    { repoId: "storefront", repo: "Storefront", knowledgeBytes: 31_000_000, cacheBytes: 462_000_000, personalItems: 44, deepAnalysisRunning: false },
    { repoId: "design-kit", repo: "Design kit", knowledgeBytes: 18_000_000, cacheBytes: 238_000_000, personalItems: 21, deepAnalysisRunning: true },
    { repoId: "docs-site", repo: "Docs site", knowledgeBytes: 8_000_000, cacheBytes: 105_000_000, personalItems: 6, deepAnalysisRunning: false },
  ],
  mexBytes: 338_000_000,
  retention: { deliveryDays: 30, captureDays: 90, captureMegabytes: 200 },
};

function uninstallPreview(dataSize: number): MachineUninstallPreview {
  const claude = "~/.claude/settings.json";
  const codex = "~/.codex/hooks.json";
  const bin = "~/.mex/bin";
  const localExclude = "/work/storefront/.git/info/exclude";
  return {
    changes: [
      {
        id: "claude-session", group: "Claude Code", path: claude, entry: "Session hooks",
        before: "~/.local/bin/session-log",
        mexValue: "~/.local/bin/session-log + mex-hook for SessionStart, SessionEnd, Stop",
        restores: "~/.local/bin/session-log",
      },
      {
        id: "claude-tools", group: "Claude Code", path: claude, entry: "Tool hooks",
        before: null, mexValue: "mex-hook claude-code · PreToolUse, PostToolUse, PostToolUseFailure, PostToolBatch", restores: "Remove 4 mex entries",
      },
      {
        id: "claude-context", group: "Claude Code", path: claude, entry: "Prompt and context hooks",
        before: null, mexValue: "mex-hook claude-code · UserPromptSubmit, PreCompact, PostCompact, SubagentStart, InstructionsLoaded", restores: "Remove 5 mex entries",
      },
      {
        id: "codex-session", group: "Codex", path: codex, entry: "Session hooks",
        before: null, mexValue: "mex-hook codex · SessionStart, SessionEnd, Stop, SubagentStart", restores: "Remove 4 mex entries",
      },
      {
        id: "codex-context", group: "Codex", path: codex, entry: "Prompt, tool and context hooks",
        before: null, mexValue: "mex-hook codex · UserPromptSubmit, PreToolUse, PostToolUse, PreCompact, PostCompact", restores: "Remove 5 mex entries",
      },
      {
        id: "codex-compaction", group: "Codex", path: "/work/storefront/.codex/config.toml", entry: "model_auto_compact_token_limit",
        before: "96000", mexValue: "128000", restores: "96000",
      },
      ...[
        ["mex-hook", "Hook executable", "mex 0.9.0 executable · 7.4 MB"],
        ["mex-hook.cjs", "Fallback hook", "mex 0.9.0 script · 18 KB"],
        ["launcher.json", "Launch configuration", "entry: /opt/homebrew/lib/node_modules/mex-agent/dist/cli.js"],
      ].map(([file, entry, mexValue]) => ({
        id: file, group: "mex runtime", path: bin + "/" + file, entry,
        before: null, mexValue, restores: "Remove file",
      })),
      ...[
        ["storefront", localExclude],
        ["storefront-checkout", "/work/storefront-checkout/.git/info/exclude"],
        ["design-kit", "/work/design-kit/.git/info/exclude"],
      ].map(([id, path]) => ({
        id, group: "Git exclude entries", path, entry: "mex repo-start block",
        before: null, mexValue: "/.mex/*\n!/.mex/learned/\n!/.mex/handoffs/\n!/.mex/config.json\n!/.mex/sources.json\n!/.mex/native.json",
        restores: "Remove the repo-start block",
      })),
    ],
    notRemoved: [
      { path: "/work/storefront/.claude/rules/mex-local.md", kind: "personalRule" },
      { path: "/work/storefront/AGENTS.md", kind: "personalRule" },
      { path: localExclude, kind: "gitExclude" },
    ],
    dataPath: "~/.mex",
    dataSize,
    agents: [{ name: "Claude Code", hooks: 12 }, { name: "Codex", hooks: 9 }],
    deepAnalysis: ["Design kit"],
    runningSessions: 2,
  };
}

export function fixtureSettings(now: number, variant: FixtureVariant, projects: MachineProject[], ai: MachineSettings["ai"]) {
  const relative = (days: number) => new Date(now + days * dayMs).toISOString();
  const localTime = (hour: number, minute = 0) => {
    const value = new Date(now);
    value.setHours(hour, minute, 0, 0);
    return value;
  };
  const until = localTime(15);
  if (until.getTime() <= now) until.setDate(until.getDate() + 1);
  const started = localTime(9, 2);
  if (started.getTime() > now) started.setDate(started.getDate() - 1);
  const forcedOff = variant === "settings-forced-off";
  const reports: [string, string[]][] = [
    ["daily", ["counts", "agents", "by_agent"]],
    ["daily", ["counts", "agents", "by_agent"]],
    ["setup.finished", ["agents", "duration", "outcome", "project_id"]],
    ["daily", ["counts", "agents", "by_agent"]],
    ["install.first_run", ["agents"]],
  ];
  const settings: MachineSettings = {
    browser: { signOut: { source: "default" }, signOutEverywhere: { source: "default" } },
    everywhere: { enabled: true, source: "default" },
    capture: { enabled: true, source: "default" },
    repos: projects.map(({ id, name, shared, checkouts }) => ({
      id, name,
      checkouts: checkouts.map(({ path, state, exists }) => ({
        path, source: "checkout",
        power: path === "/work/storefront-checkout"
          ? { state: "offUntil", until: until.toISOString() }
          : state === "off" ? { state: "off" } : { state: "on" },
        disabledReason: exists ? undefined : "This checkout is missing from disk.",
      })),
      capture: {
        enabled: id !== "design-kit", source: id === "design-kit" ? "repo" : "default",
        disabledReason: checkouts.some(({ exists }) => exists) ? undefined : "No checkout for this repo is on disk.",
      },
      sharing: {
        mode: id === "storefront" ? "automatic" : "manual", source: shared ? "repo" : "policy",
        disabledReason: shared ? undefined : "This repo hasn’t been shared with mex.",
      },
      weekly: shared ? { nextRunAt: relative(id === "storefront" ? 7 : 9) } : null,
      power: { enabled: checkouts.some(({ state }) => state !== "off"), source: "checkout",
        disabledReason: checkouts.some(({ exists }) => exists) ? undefined : "No checkout for this repo is on disk. Run mex there to bring it back." },
      alwaysOn: { enabled: id === "storefront", source: id === "storefront" ? "repo" : "default" },
      weeklyRefresh: { enabled: Boolean(shared), source: "default" },
      deepAgent: { agent: id === "design-kit" ? "codex" : "claude-code", source: id === "design-kit" ? "repo" : "default" },
    })),
    general: {
      aiLimit: { percent: 3, source: "default" },
      background: { enabled: true, source: "default" },
      learnFromTyping: { enabled: false, source: "default" },
    },
    privacy: {
      agentMemory: { enabled: true, source: "default" },
      hintExpiry: { months: 6, source: "default" },
      sent: {
        github: [{ repo: "Storefront", pullRequests: 214 }, { repo: "Design kit" }],
        agents: [
          { agent: "Claude Code", purposes: ["Deep analysis", "Check a learned rule"], repos: ["Storefront"] },
          { agent: "Codex", purposes: ["Deep analysis"], repos: ["Design kit"] },
        ],
        reports: 5,
      },
    },
    deepAgents: [{ id: "claude-code", name: "Claude Code" }, { id: "codex", name: "Codex" }],
    ai,
    telemetry: forcedOff
      ? { enabled: false, source: "environment", disabledReason: "Off because DO_NOT_TRACK is set" }
      : { enabled: true, source: "global" },
    outbound: {
      telemetry: reports.map(([event, fields], index) => ({
        id: "report-" + index, at: relative(-index - 1), event, fields: [...reportFields, ...fields],
      })),
      modelCalls: [
        { id: "model-1", at: relative(-0.1), purpose: "Check a learned rule", tokens: 2_940, estimated: false, agent: "Claude Code" },
        { id: "model-2", at: relative(-0.6), purpose: "Deep analysis", tokens: 16_420, estimated: true, agent: "Codex" },
        { id: "model-3", at: relative(-1.3), purpose: "Learn from a review", tokens: 8_760, estimated: false, agent: "Claude Code" },
        { id: "model-4", at: relative(-2.5), purpose: "Check a learned rule", tokens: 2_150, estimated: false, agent: "Codex" },
      ],
    },
    hints: { active: 14, confirmed: 6, expiryMonths: 6, source: "default" },
    storage,
    about: {
      version: "0.9.0", homePath: "/Users/sam/.mex", hubMode: "background",
      background: { startedAt: started.toISOString(), version: "0.9.0" },
    },
  };

  return { settings, uninstall: uninstallPreview(storage.totalBytes), health: fixtureHealth(now, variant) };
}

export function fixtureHealth(now: number, variant: FixtureVariant): MachineHealth {
  const at = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const day = (days: number) => new Date(now - days * dayMs).toISOString().slice(0, 10);
  const broken = variant === "settings-database";
  return {
    checkedAt: at(0.02),
    database: broken
      ? { readable: false, code: "RECORD_DB_UNREADABLE", message: "The database file is damaged.", path: "/Users/sam/.mex/record.db", copies: [day(0), day(1), day(2)] }
      : { readable: true, copies: [day(0), day(1)] },
    checks: [
      { id: "background", state: "ok", text: "mex is running in the background" },
      broken ? { id: "database", state: "fail", text: "mex can’t read its database", action: { label: "Restore a copy", href: "/settings/health" } }
        : { id: "database", state: "ok", text: "Its database reads and writes fine" },
      { id: "claude-code", state: "ok", text: "Claude Code’s hooks are in place" },
      { id: "codex", state: "warn", text: "Codex’s hooks wait for your approval", action: { label: "How to approve", href: "/settings/agents/codex" } },
      { id: "path", state: "ok", text: "The mex your agents call is this one (0.9.0)" },
      { id: "disk", state: "ok", text: "Enough disk space (84 GB free)" },
    ],
    problems: [
      { code: "deadline", agent: "Claude Code", meaning: "A hook ran out of time, so mex skipped it", action: "If this keeps happening, run mex doctor", times: 3, last: at(2) },
      { code: "locked", agent: "Codex", meaning: "The local record was locked, so mex skipped the hook", action: "Your agent kept working. It usually clears on its own", times: 1, last: at(26) },
    ],
    codes: [
      { code: "deadline", meaning: "A hook ran out of time, so mex skipped it", action: "If this keeps happening, run mex doctor" },
      { code: "locked", meaning: "The local record was locked, so mex skipped the hook", action: "Your agent kept working. It usually clears on its own" },
      { code: "RECORD_DB_UNREADABLE", meaning: "mex can’t read its database, or it failed its check", action: "Restore the latest daily copy" },
      { code: "INVALID_VALUE", meaning: "That value can’t be saved", action: "Choose one of the values offered" },
    ],
  };
}

export function updateFixtureSettings(settings: MachineSettings, request: Exclude<SettingsWrite, { type: "signOut" }>): MachineSettings {
  switch (request.type) {
    case "globalPower":
      return { ...settings, everywhere: { enabled: request.enabled, source: "global" } };
    case "telemetry":
      return settings.telemetry.disabledReason ? settings : { ...settings, telemetry: { enabled: request.enabled, source: "global" } };
    case "checkoutPower":
      return {
        ...settings,
        repos: settings.repos.map((repo) => ({
          ...repo, checkouts: repo.checkouts.map((checkout) => checkout.path === request.path && !checkout.disabledReason
            ? { ...checkout, power: request.power }
            : checkout),
        })),
      };
    case "capture":
      if (!request.repoId) return { ...settings, capture: { enabled: request.enabled, source: "global" } };
      return {
        ...settings,
        repos: settings.repos.map((repo) => repo.id === request.repoId && !repo.capture.disabledReason
          ? { ...repo, capture: { enabled: request.enabled, source: "repo" } }
          : repo),
      };
    case "sharing":
      return {
        ...settings,
        repos: settings.repos.map((repo) => repo.id === request.repoId && !repo.sharing.disabledReason
          ? { ...repo, sharing: { mode: request.mode, source: "repo" } }
          : repo),
      };
    case "repoPower":
    case "alwaysOn":
    case "weeklyRefresh": {
      const key = request.type === "repoPower" ? "power" : request.type;
      return { ...settings, repos: settings.repos.map(repo => repo.id === request.repoId && !repo[key].disabledReason
        ? { ...repo, [key]: { enabled: request.enabled, source: "repo" } } : repo) };
    }
    case "deepAgent":
      return { ...settings, repos: settings.repos.map(repo => repo.id === request.repoId ? { ...repo, deepAgent: { agent: request.agent, source: "repo" } } : repo) };
    case "background":
    case "learnFromTyping":
      return { ...settings, general: { ...settings.general, [request.type]: { enabled: request.enabled, source: "global" } } };
    case "agentMemory":
      return { ...settings, privacy: { ...settings.privacy, agentMemory: { enabled: request.enabled, source: "global" } } };
    case "aiLimit":
      if (![1, 3, 5, 10].includes(request.percent)) throw new Error("Choose 1, 3, 5 or 10%.");
      return { ...settings, general: { ...settings.general, aiLimit: { percent: request.percent as 1 | 3 | 5 | 10, source: "global" } } };
    case "hintExpiry":
      if (!Number.isInteger(request.months) || request.months < 1 || request.months > 120) throw new Error("Choose a whole number between 1 and 120 months.");
      return { ...settings, privacy: { ...settings.privacy, hintExpiry: { months: request.months, source: "global" } } };
  }
}
