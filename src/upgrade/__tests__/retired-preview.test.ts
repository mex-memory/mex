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
});
