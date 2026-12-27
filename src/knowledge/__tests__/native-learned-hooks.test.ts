import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { openRecord } from "../../record/index.js";
import { setLearningTrial } from "../../learn-deeper/trial-settings.js";
import { serializeEntry } from "../entry.js";
import { HOOK_LEARNED_MARK, LEARNED_START_PLAN, rebuildNative } from "../native.js";
import { planNative } from "../native-plan.js";
import { writeNative } from "../native-write.js";
import { entry } from "./fixtures.js";

// Every check holds here; this file is about where learned rules are written.
vi.mock("../check.js", async original => ({
  ...await original<typeof import("../check.js")>(),
  currentVerdicts: () => new Map([["team/mx_deepwide1", "held"], ["team/mx_deeparea1", "held"]]),
}));

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function fixture(scope = "**") {
  const base = mkdtempSync(join(tmpdir(), "mex-always-on-")), root = join(base, "repo"), home = join(base, "home");
  dirs.push(base);
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, ".claude"));
  mkdirSync(join(root, ".mex", "learned"), { recursive: true });
  writeFileSync(join(root, "CONTRIBUTING.md"), "Always use the stable branch for release fixes.\n");
  const human = entry("mx_team01", { source: { type: "docs", ref: "CONTRIBUTING.md" }, evidence: "docs" }, "Releases go through the release workflow, because tags trigger publishing.");
  const learned = entry("mx_deepwide1", {
    scope: [scope],
    source: { type: "docs", ref: "CONTRIBUTING.md", producer: "learn-deeper" }, evidence: "docs",
    checks: [{ kind: "quote", role: "complete", files: {}, saw: { hash: `sha256:${"0".repeat(64)}` },
      target: { file: "CONTRIBUTING.md", exact: "Always use the stable branch for release fixes.", prefix: "", suffix: "" } }],
  }, "Open release fixes against the stable branch.");
  writeFileSync(join(root, ".mex", "learned", "mx_team01.md"), serializeEntry(human));
  writeFileSync(join(root, ".mex", "learned", "mx_deepwide1.md"), serializeEntry(learned));
  const options = { projectPath: root, home, isNetwork: () => false };
  openRecord(options).close();
  const read = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : "";
  const plan = () => {
    const reader = openRecord(options);
    try { return JSON.parse(reader.setting("checkout:" + reader.checkout(root)!.path, LEARNED_START_PLAN) ?? "null"); }
    finally { reader.close(); }
  };
  return { root, options, read, plan };
}

const learnedIds = (text: string) => text.match(/mx_deep\w+/gu) ?? [];
const ruleFiles = [".claude/rules/mex.md", ".claude/rules/mex-local.md", "AGENTS.md", ".claude/rules/mex-local-area-src.md"];

// A rule file is read before any hook can check it. Learned rules reach the
// agents only through hooks, which check each one when it is given.
describe("learned rules and rule files", () => {
  it("writes no learned line into any rule file, whatever learning.alwaysOn says", () => {
    const f = fixture();
    const outputs: string[] = [];
    for (const value of [undefined, "on", "off"] as const) {
      if (value) {
        const writer = openRecord(f.options);
        try { setLearningTrial(writer, "learning.alwaysOn", value, f.root); } finally { writer.close(); }
      }
      rebuildNative(f.options, { force: true });
      expect(f.read(".claude/rules/mex.md")).toContain("<!-- mex:mx_team01 -->");
      const all = ruleFiles.map(f.read).join("\n");
      expect(learnedIds(all)).toEqual([]);
      expect(f.plan()).toBeNull();
      outputs.push(all);
    }
    expect(new Set(outputs).size).toBe(1);
  });

  it("keeps an area rule out of its path-scoped file too", () => {
    const f = fixture();
    mkdirSync(join(f.root, "src"));
    writeFileSync(join(f.root, "src", "app.ts"), "export const lane = \"stable\";\n");
    const area = entry("mx_deeparea1", {
      scope: ["src/**"],
      source: { type: "docs", ref: "CONTRIBUTING.md", producer: "learn-deeper" }, evidence: "docs",
      checks: [{ kind: "quote", role: "supporting", files: {}, saw: { hash: `sha256:${"ab".repeat(32)}` },
        target: { file: "src/app.ts", exact: "export const lane = \"stable\";", prefix: "", suffix: "" } }],
    }, "Keep the stable lane in src.");
    writeFileSync(join(f.root, ".mex", "learned", "mx_deeparea1.md"), serializeEntry(area));
    const result = rebuildNative(f.options, { force: true, agents: ["claude-code"] });
    const written = (result.written ?? []).map(path => readFileSync(join(f.root, path), "utf8")).join("\n");
    expect(written).toContain("<!-- mex:mx_team01 -->");
    expect(learnedIds(written)).toEqual([]);
  });

  it("removes learned lines and the start plan an older build wrote, and marks the checkout", () => {
    const f = fixture();
    mkdirSync(join(f.root, "src"));
    writeFileSync(join(f.root, "src", "app.ts"), "export {};\n");
    const area = entry("mx_deeparea1", { scope: ["src/**"], source: { type: "docs", ref: "CONTRIBUTING.md", producer: "learn-deeper" }, evidence: "docs" },
      "Keep the stable lane in src.");
    const human = entry("mx_team01", { source: { type: "docs", ref: "CONTRIBUTING.md" }, evidence: "docs" }, "Releases go through the release workflow, because tags trigger publishing.");
    // What an older build left: a local file with a learned line, and its plan.
    let old: string[] = [];
    const writer = openRecord(f.options);
    try {
      const scope = "checkout:" + writer.checkout(f.root)!.path;
      writer.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?,?)").run(scope, LEARNED_START_PLAN, JSON.stringify([{ id: "mx_deepwide1", level: "team", claim: "0".repeat(64) }]));
      const plan = planNative(f.root, ["claude-code"], [{ level: "personal", entry: area }, { level: "team", entry: human }], false, [], true);
      old = writeNative(plan, { root: f.root, projectDirectory: join(f.options.home, "projects", writer.checkout(f.root)!.project_id), writer }).written ?? [];
    } finally { writer.close(); }
    const files = [...new Set([...ruleFiles, ...old])];
    expect(learnedIds(files.map(f.read).join("\n"))).toContain("mx_deeparea1");
    rebuildNative(f.options, { force: true, agents: ["claude-code"] });
    expect(learnedIds(files.map(f.read).join("\n"))).toEqual([]);
    expect(f.plan()).toBeNull();
    const reader = openRecord(f.options);
    try { expect(reader.setting("checkout:" + reader.checkout(f.root)!.path, HOOK_LEARNED_MARK)).toBe("true"); }
    finally { reader.close(); }
  });
});
