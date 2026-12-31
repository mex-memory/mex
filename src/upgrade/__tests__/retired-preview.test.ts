import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { shareRepo } from "../../knowledge/__tests__/share-fixtures.js";
import { parseEntry } from "../../knowledge/entry.js";
import { selectNative } from "../../knowledge/native-select.js";
import { prepareUpgrade } from "../plan.js";

const now = new Date("2026-11-15T12:00:00Z");
function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe("upgrade preview of retired commands", () => {
  it("withholds imported notes that name removed commands and keeps neighboring guidance active", () => {
    const f = shareRepo(), root = realpathSync(f.root);
    const agents = "# Project\n\n## Heartbeat\nRun `mex heartbeat` at the start of each session.\n\n"
      + "## Session start\nRead `mex logging --json`.\n\n"
      + "## Rules\nKeep mutations explicit.\n\n## Checks\nUse `mex doctor` after install.\n";
    put(root, ".mex/AGENTS.md", agents);
    put(root, ".mex/config.json", "{\"scaffold_id\":\"retired-preview\"}\n");
    f.git("add", "."); f.git("commit", "-qm", "legacy heartbeat instructions");
    const before = readFileSync(join(root, ".mex/AGENTS.md"), "utf8");
    const plan = prepareUpgrade({ projectPath: root }, now);
    expect(readFileSync(join(root, ".mex/AGENTS.md"), "utf8")).toBe(before);
    expect(plan.ready).toBe(true);
    expect(plan.issues.filter(issue => issue.blocking)).toEqual([]);
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "heartbeat" }),
      expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "logging" }),
    ]));
    const imported = plan.tracked.filter(change => change.path.startsWith(".mex/learned/") && change.after).map(change => parseEntry(change.after!));
    const heartbeat = imported.find(entry => entry.text.includes("mex heartbeat"));
    const logging = imported.find(entry => entry.text.includes("mex logging"));
    const rules = imported.find(entry => entry.text === "Keep mutations explicit.");
    const checks = imported.find(entry => entry.text.includes("mex doctor"));
    expect(heartbeat?.mex.status).toBe("proposed");
    expect(heartbeat?.mex.commit).toBeUndefined();
    expect(logging?.mex.status).toBe("proposed");
    expect(rules?.mex.status).toBe("active");
    expect(checks?.mex.status).toBe("active");
    expect(heartbeat?.text).toBe("Run `mex heartbeat` at the start of each session.");
    expect(rules?.mex.checks.length).toBeGreaterThan(0);
    const items = imported.map(entry => ({ level: "team" as const, entry }));
    const native = selectNative(items, new Map(items.map(item => [`team/${item.entry.mex.id}`, "held" as const])));
    expect(native.selected.map(item => item.entry.text).sort()).toEqual(["Keep mutations explicit.", "Use `mex doctor` after install."]);
    expect(native.skipped.filter(item => item.reason === "not yet accepted").map(item => item.id).sort())
      .toEqual([heartbeat!.mex.id, logging!.mex.id].sort());
    expect(plan.entries.map(entry => entry.one_line).join("\n")).toContain("Keep mutations explicit.");
  }, 60_000);

  it("withholds prefixed wiki commands and graph scope --wiki while leaving live scope guidance active", () => {
    const f = shareRepo(), root = realpathSync(f.root);
    const agents = "# Project\n\n## Session start\nRead `mex --terminal wiki query \"release\" --json`.\n\n"
      + "## Graph wiki\nStart with `mex graph scope login --wiki`.\n\n"
      + "## Quoted task\nStart with `mex graph scope \"check --wiki flag\"`.\n\n"
      + "## Live scope\nStart with `mex graph scope \"<task>\"`.\n\n"
      + "## Rules\nKeep mutations explicit.\n";
    put(root, ".mex/AGENTS.md", agents);
    put(root, ".mex/config.json", "{\"scaffold_id\":\"retired-preview-scope\"}\n");
    f.git("add", "."); f.git("commit", "-qm", "legacy wiki and graph scope instructions");
    const before = readFileSync(join(root, ".mex/AGENTS.md"), "utf8");
    const plan = prepareUpgrade({ projectPath: root }, now);
    expect(readFileSync(join(root, ".mex/AGENTS.md"), "utf8")).toBe(before);
    expect(plan.ready).toBe(true);
    expect(plan.issues.filter(issue => issue.blocking)).toEqual([]);
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "wiki" }),
      expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "graph scope --wiki" }),
    ]));
    const imported = plan.tracked.filter(change => change.path.startsWith(".mex/learned/") && change.after).map(change => parseEntry(change.after!));
    const prefixed = imported.find(entry => entry.text.includes("mex --terminal wiki query"));
    const retiredScope = imported.find(entry => entry.text.includes("mex graph scope login --wiki"));
    const quoted = imported.find(entry => entry.text.includes("check --wiki flag"));
    const live = imported.find(entry => entry.text.includes("mex graph scope \"<task>\""));
    const rules = imported.find(entry => entry.text === "Keep mutations explicit.");
    expect(prefixed?.mex.status).toBe("proposed");
    expect(retiredScope?.mex.status).toBe("proposed");
    expect(quoted?.mex.status).toBe("active");
    expect(live?.mex.status).toBe("active");
    expect(rules?.mex.status).toBe("active");
    const items = imported.map(entry => ({ level: "team" as const, entry }));
    const native = selectNative(items, new Map(items.map(item => [`team/${item.entry.mex.id}`, "held" as const])));
    expect(native.selected.map(item => item.entry.text).sort()).toEqual([
      "Keep mutations explicit.",
      "Start with `mex graph scope \"<task>\"`.",
      "Start with `mex graph scope \"check --wiki flag\"`.",
    ]);
    expect(native.skipped.filter(item => item.reason === "not yet accepted").map(item => item.id).sort())
      .toEqual([prefixed!.mex.id, retiredScope!.mex.id].sort());
  }, 60_000);

  it("withholds launcher, equals-port and interposed setup notes while leaving live setup and scope active", () => {
    const f = shareRepo(), root = realpathSync(f.root);
    const agents = "# Project\n\n## Local bin\nRun `./node_modules/.bin/mex wiki query old`.\n\n"
      + "## Windows launcher\nRun `mex.cmd wiki query old`.\n\n"
      + "## Equals port\nRun `mex --port=3000 wiki query old`.\n\n"
      + "## Setup next\nRun `mex setup --terminal next`.\n\n"
      + "## Live setup\nRun `mex setup --terminal`.\n\n"
      + "## Live scope\nStart with `mex graph scope \"<task>\"`.\n\n"
      + "## Separator\nStart with `mex graph scope -- --wiki`.\n\n"
      + "## Rules\nKeep mutations explicit.\n";
    put(root, ".mex/AGENTS.md", agents);
    put(root, ".mex/config.json", "{\"scaffold_id\":\"retired-preview-launchers\"}\n");
    f.git("add", "."); f.git("commit", "-qm", "legacy launcher and setup instructions");
    const before = readFileSync(join(root, ".mex/AGENTS.md"), "utf8");
    const plan = prepareUpgrade({ projectPath: root }, now);
    expect(readFileSync(join(root, ".mex/AGENTS.md"), "utf8")).toBe(before);
    expect(plan.ready).toBe(true);
    expect(plan.issues.filter(issue => issue.blocking)).toEqual([]);
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "wiki" }),
      expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "setup next" }),
    ]));
    const imported = plan.tracked.filter(change => change.path.startsWith(".mex/learned/") && change.after).map(change => parseEntry(change.after!));
    const localBin = imported.find(entry => entry.text.includes("./node_modules/.bin/mex wiki query old"));
    const windows = imported.find(entry => entry.text.includes("mex.cmd wiki query old"));
    const equalsPort = imported.find(entry => entry.text.includes("mex --port=3000 wiki query old"));
    const setupNext = imported.find(entry => entry.text.includes("mex setup --terminal next"));
    const liveSetup = imported.find(entry => entry.text === "Run `mex setup --terminal`.");
    const liveScope = imported.find(entry => entry.text.includes("mex graph scope \"<task>\""));
    const separator = imported.find(entry => entry.text.includes("mex graph scope -- --wiki"));
    const rules = imported.find(entry => entry.text === "Keep mutations explicit.");
    expect(localBin?.mex.status).toBe("proposed");
    expect(windows?.mex.status).toBe("proposed");
    expect(equalsPort?.mex.status).toBe("proposed");
    expect(setupNext?.mex.status).toBe("proposed");
    expect(liveSetup?.mex.status).toBe("active");
    expect(liveScope?.mex.status).toBe("active");
    expect(separator?.mex.status).toBe("active");
    expect(rules?.mex.status).toBe("active");
    const items = imported.map(entry => ({ level: "team" as const, entry }));
    const native = selectNative(items, new Map(items.map(item => [`team/${item.entry.mex.id}`, "held" as const])));
    expect(native.selected.map(item => item.entry.text).sort()).toEqual([
      "Keep mutations explicit.",
      "Run `mex setup --terminal`.",
      "Start with `mex graph scope \"<task>\"`.",
      "Start with `mex graph scope -- --wiki`.",
    ]);
    expect(native.skipped.filter(item => item.reason === "not yet accepted").map(item => item.id).sort())
      .toEqual([localBin!.mex.id, windows!.mex.id, equalsPort!.mex.id, setupNext!.mex.id].sort());
  }, 60_000);

  it("withholds quoted port, root and launcher notes while leaving quoted live commands active", () => {
    const f = shareRepo(), root = realpathSync(f.root);
    const agents = "# Project\n\n## Quoted port\nRun `mex --port='3000' wiki query old`.\n\n"
      + "## Quoted root\nStart with `mex graph --root='src dir' scope login --wiki`.\n\n"
      + "## Quoted launcher\nRun `'C:\\Program Files\\nodejs\\mex.cmd' wiki query old`.\n\n"
      + "## Quoted wiki\nRun `mex 'wiki' query old`.\n\n"
      + "## Live quoted doctor\nUse `mex --port='3000' doctor`.\n\n"
      + "## Live quoted launcher\nUse `'C:\\Program Files\\nodejs\\mex.cmd' doctor`.\n\n"
      + "## Quoted task\nStart with `mex graph --root='src dir' scope \"check --wiki flag\"`.\n\n"
      + "## Lookalikes\nSee mex 'status.md'.\n\n"
      + "## Rules\nKeep mutations explicit.\n";
    put(root, ".mex/AGENTS.md", agents);
    put(root, ".mex/config.json", "{\"scaffold_id\":\"retired-preview-quotes\"}\n");
    f.git("add", "."); f.git("commit", "-qm", "legacy quoted launcher and option instructions");
    const before = readFileSync(join(root, ".mex/AGENTS.md"), "utf8");
    const plan = prepareUpgrade({ projectPath: root }, now);
    expect(readFileSync(join(root, ".mex/AGENTS.md"), "utf8")).toBe(before);
    expect(plan.ready).toBe(true);
    expect(plan.issues.filter(issue => issue.blocking)).toEqual([]);
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "wiki" }),
      expect.objectContaining({ code: "RETIRED_COMMAND", path: ".mex/AGENTS.md", command: "graph scope --wiki" }),
    ]));
    const imported = plan.tracked.filter(change => change.path.startsWith(".mex/learned/") && change.after).map(change => parseEntry(change.after!));
    const quotedPort = imported.find(entry => entry.text.includes("mex --port='3000' wiki query old"));
    const quotedRoot = imported.find(entry => entry.text.includes("mex graph --root='src dir' scope login --wiki"));
    const quotedLauncher = imported.find(entry => entry.text.includes("'C:\\Program Files\\nodejs\\mex.cmd' wiki query old"));
    const quotedWiki = imported.find(entry => entry.text.includes("mex 'wiki' query old"));
    const liveDoctor = imported.find(entry => entry.text === "Use `mex --port='3000' doctor`.");
    const liveLauncher = imported.find(entry => entry.text.includes("'C:\\Program Files\\nodejs\\mex.cmd' doctor"));
    const quotedTask = imported.find(entry => entry.text.includes("check --wiki flag"));
    const lookalike = imported.find(entry => entry.text.includes("mex 'status.md'"));
    const rules = imported.find(entry => entry.text === "Keep mutations explicit.");
    expect(quotedPort?.mex.status).toBe("proposed");
    expect(quotedRoot?.mex.status).toBe("proposed");
    expect(quotedLauncher?.mex.status).toBe("proposed");
    expect(quotedWiki?.mex.status).toBe("proposed");
    expect(liveDoctor?.mex.status).toBe("active");
    expect(liveLauncher?.mex.status).toBe("active");
    expect(quotedTask?.mex.status).toBe("active");
    expect(lookalike?.mex.status).toBe("active");
    expect(rules?.mex.status).toBe("active");
    expect(quotedPort?.text).toBe("Run `mex --port='3000' wiki query old`.");
    expect(quotedRoot?.text).toBe("Start with `mex graph --root='src dir' scope login --wiki`.");
    expect(quotedLauncher?.text).toBe("Run `'C:\\Program Files\\nodejs\\mex.cmd' wiki query old`.");
    const items = imported.map(entry => ({ level: "team" as const, entry }));
    const native = selectNative(items, new Map(items.map(item => [`team/${item.entry.mex.id}`, "held" as const])));
    expect(native.selected.map(item => item.entry.text).sort()).toEqual([
      "Keep mutations explicit.",
      "See mex 'status.md'.",
      "Start with `mex graph --root='src dir' scope \"check --wiki flag\"`.",
      "Use `'C:\\Program Files\\nodejs\\mex.cmd' doctor`.",
      "Use `mex --port='3000' doctor`.",
    ]);
    expect(native.skipped.filter(item => item.reason === "not yet accepted").map(item => item.id).sort())
      .toEqual([quotedPort!.mex.id, quotedRoot!.mex.id, quotedLauncher!.mex.id, quotedWiki!.mex.id].sort());
  }, 60_000);
});
