import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shareRepo } from "../../knowledge/__tests__/share-fixtures.js";
import { knowledgeProject } from "../../knowledge/context.js";
import { buildUpgradeCommand, upgradeResultText } from "../cli.js";
import { UPGRADE_TEAM_NOTICE, upgradeTeamNotice } from "../team-notice.js";

const originalCwd = process.cwd();
afterEach(() => { process.chdir(originalCwd); process.exitCode = 0; vi.restoreAllMocks(); });
function fixture() {
  const f = shareRepo();
  mkdirSync(join(f.root, ".mex/context"), { recursive: true });
  writeFileSync(join(f.root, ".mex/context/rules.md"), "# Rules\nA cache is disposable because Markdown owns the knowledge.\n");
  writeFileSync(join(f.root, ".mex/SETUP.md"), "Obsolete setup.\n");
  f.git("add", "."); f.git("commit", "-qm", "old scaffold");
  process.chdir(f.root);
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation(value => { lines.push(String(value)); });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  return { ...f, lines };
}
describe("upgrade team notice", () => {
  it("is one sentence on a branch someone else can merge, and absent when nothing is committed", () => {
    expect(upgradeTeamNotice({ tracked: ["AGENTS.md"], upgraded: false })).toBe(UPGRADE_TEAM_NOTICE);
    expect(upgradeTeamNotice({ tracked: [], upgraded: false })).toBeNull();
    expect(upgradeTeamNotice({ tracked: ["AGENTS.md"], upgraded: true })).toBeNull();
    const applied = upgradeResultText({ personal: 1, local: 2, commit: "abc", branch: "mex/upgrade-2026-12-06", files: ["AGENTS.md"] });
    expect(applied).toContain(UPGRADE_TEAM_NOTICE);
    expect(applied.startsWith("Imported 1 personal entries and applied 2 local changes.")).toBe(true);
    expect(applied).toContain("Review the branch; push only when ready: git push -u origin mex/upgrade-2026-12-06");
    expect(applied).not.toContain("!!");
    expect(applied).not.toContain("mex setup");
    const carried = upgradeResultText({ personal: 1, local: 2, commit: "abc", branch: "mex/upgrade-2026-12-06", files: ["AGENTS.md"], carried: ["AGENTS.md", ".mex/context/rules.md"] });
    expect(carried).toContain("  AGENTS.md");
    expect(carried).toContain("  .mex/context/rules.md");
    expect(carried).toContain("Compare tracked working files with mex/upgrade-2026-12-06 (git diff mex/upgrade-2026-12-06 --)");
    expect(carried).toContain("preserve all user edits you still need");
    expect(carried).toContain("secrets or other sensitive fields");
    expect(carried).not.toContain("git checkout --");
    const localOnly = upgradeResultText({ personal: 1, local: 0, commit: null, branch: "mex/upgrade-2026-12-06", files: [] });
    expect(localOnly).not.toContain("needs MEX 0.9");
    expect(localOnly).toBe("Imported 1 personal entries and applied 0 local changes.");
    const guide = readFileSync("COMPATIBILITY.md", "utf8").replace(/\s+/gu, " ");
    const section = guide.slice(guide.indexOf("## Upgrading from 0.8"), guide.indexOf("## Package and API scope"));
    expect(section).toContain(UPGRADE_TEAM_NOTICE);
  });
});

describe("root upgrade command", () => {
  it("requires an exact preview, applies it, and preserves an existing telemetry opt-out", async () => {
    const f = fixture(), p = knowledgeProject({ projectPath: f.root });
    mkdirSync(p.location.home, { recursive: true });
    const disabled = join(p.location.home, "telemetry-disabled");
    writeFileSync(disabled, "off\n");
    const caches = [".mex/graph.db", ".mex/graph.db-wal", ".mex/graph.db-shm"];
    for (const path of caches) writeFileSync(join(f.root, path), "fixture cache");
    await buildUpgradeCommand().parseAsync(["--json"], { from: "user" });
    const preview = JSON.parse(f.lines.at(-1)!) as {
      revision: string; ready: boolean; applied: boolean; assets: { caches: Array<{ path: string; bytes: number }> };
    };
    expect(preview.assets.caches).toEqual(caches.map(path => expect.objectContaining({ path, bytes: 13 })));
    for (const path of caches) expect(existsSync(join(f.root, path))).toBe(true);
    expect(preview.ready).toBe(true); expect(preview.applied).toBe(false);
    expect(JSON.stringify(preview)).not.toContain("needs MEX 0.9");
    expect(existsSync(p.location.record)).toBe(false);
    await buildUpgradeCommand().parseAsync(["--apply", "--expect", preview.revision, "--json"], { from: "user" });
    const result = JSON.parse(f.lines.at(-1)!) as { ok: boolean; applied: boolean; branch: string };
    expect(result).toMatchObject({ ok: true, applied: true });
    expect(JSON.stringify(result)).not.toContain("needs MEX 0.9");
    expect(f.git("log", "-1", "--format=%B", result.branch)).toContain(UPGRADE_TEAM_NOTICE);
    expect(f.git("show", `${result.branch}:.mex/learned/`)).toContain("mx_");
    expect(readFileSync(disabled, "utf8")).toBe("off\n");
    for (const path of caches) expect(existsSync(join(f.root, path))).toBe(false);
    await buildUpgradeCommand().parseAsync(["--json"], { from: "user" });
    expect(JSON.parse(f.lines.at(-1)!)).toMatchObject({ alreadyUpgraded: true, branch: result.branch });
  // Preview and apply each prepare a Git worktree, then apply creates a branch and commit.
  // Windows runs of the whole sequence have taken up to 66 seconds.
  }, 90_000);
  it("says in plain words what applying does and lists a note whose text it changed", async () => {
    const f = fixture();
    writeFileSync(join(f.root, ".mex/context/rules.md"), "# Rules\nA cache is​ disposable.\n");
    f.git("commit", "-qam", "hidden character");
    await buildUpgradeCommand().parseAsync([], { from: "user" });
    const text = f.lines.join("\n");
    expect(text).toContain("This commits to a new branch on this machine and pushes nothing. Add --pr to push it and open a pull request.");
    expect(text).toContain(".mex/context/rules.md: its note differs from what the file says. mex upgrade --diff shows how");
    expect(text.split(UPGRADE_TEAM_NOTICE)).toHaveLength(2);
    expect(process.exitCode ?? 0).toBe(0);
    expect(text).not.toContain("!!");
    expect(text).not.toContain("can keep using MEX 0.8");
    const revision = /--expect (\S+)/u.exec(text)?.[1];
    expect(revision).toBeTruthy();
    const previewLines = f.lines.length;
    const head = f.git("rev-parse", "HEAD");
    await buildUpgradeCommand().parseAsync(["--apply", "--expect", revision!], { from: "user" });
    const applied = f.lines.slice(previewLines).join("\n");
    expect(applied).toContain(UPGRADE_TEAM_NOTICE);
    expect(applied.startsWith("Imported ")).toBe(true);
    expect(applied).not.toContain("!!");
    expect(applied).not.toContain("mex setup");
    expect(process.exitCode ?? 0).toBe(0);
    expect(f.git("rev-parse", "HEAD")).toBe(head);
    const branch = f.git("for-each-ref", "--format=%(refname:short)", "refs/heads/mex/");
    expect(f.git("log", "-1", "--format=%B", branch).startsWith("Upgrade MEX knowledge from 0.8\n\n")).toBe(true);
    expect(f.git("log", "-1", "--format=%B", branch)).toContain(UPGRADE_TEAM_NOTICE);
  }, 120_000);
  it("warns that a custom section naming a removed command is withheld pending review", async () => {
    const f = fixture();
    writeFileSync(join(f.root, ".mex/AGENTS.md"), "# Project\n\n## Heartbeat\nRun `mex heartbeat`.\n\n## Rules\nKeep mutations explicit.\n");
    f.git("add", ".mex/AGENTS.md"); f.git("commit", "-qm", "custom heartbeat heading");
    await buildUpgradeCommand().parseAsync([], { from: "user" });
    const text = f.lines.join("\n");
    expect(text).toContain("Imported notes that name removed MEX commands are withheld pending human review. They are not active");
    expect(text).toContain(".mex/AGENTS.md names mex heartbeat");
    expect(text).not.toContain("mex doctor");
    expect(process.exitCode ?? 0).toBe(0);
  }, 60_000);
  it.each([true, false])("reports skipped cleanup of a customized SETUP.md in text and JSON (tracked: %s)", async tracked => {
    const f = fixture();
    if (!tracked) {
      f.git("rm", "-q", ".mex/SETUP.md"); f.git("commit", "-qm", "drop setup");
      writeFileSync(join(f.root, ".mex/SETUP.md"), "Obsolete setup.\n");
    }
    await buildUpgradeCommand().parseAsync([], { from: "user" });
    const text = f.lines.join("\n");
    expect(text).toContain(".mex/SETUP.md: changed from every known stock 0.8 template, so cleanup left it in place");
    expect(text).not.toContain("removed .mex/SETUP.md");
    expect(readFileSync(join(f.root, ".mex/SETUP.md"), "utf8")).toBe("Obsolete setup.\n");
    await buildUpgradeCommand().parseAsync(["--json"], { from: "user" });
    const preview = JSON.parse(f.lines.at(-1)!) as {
      ready: boolean; tracked: Array<{ path: string; after: string | null }>; local: Array<{ path: string }>;
      issues: Array<{ code: string; path: string; blocking?: boolean }>; retained: string[];
    };
    expect(preview.ready).toBe(true);
    expect(preview.tracked.find(change => change.path === ".mex/SETUP.md")).toBeUndefined();
    expect(preview.local.find(change => change.path === ".mex/SETUP.md")).toBeUndefined();
    expect(preview.issues).toContainEqual({ code: "OBSOLETE_DOCUMENT_REVIEW", path: ".mex/SETUP.md", blocking: false });
    expect(preview.retained).toContain(".mex/SETUP.md");
  }, 60_000);
  it("calls out carried edits on --diff and discloses untracked config local cleanup", async () => {
    const f = fixture();
    writeFileSync(join(f.root, ".mex/context/rules.md"), "# Rules\nA cache is disposable because Markdown owns the knowledge, edited.\n");
    writeFileSync(join(f.root, ".mex/config.json"), '{\n  "scaffold_id": "kept-id",\n  "origin": null\n}\n');
    await buildUpgradeCommand().parseAsync(["--diff"], { from: "user" });
    const text = f.lines.join("\n");
    expect(text).toContain("Your uncommitted changes go onto the review branch. Check them for secrets or other sensitive fields");
    expect(text).toContain(".mex/context/rules.md");
    expect(text).toContain("This checkout's untracked .mex/config.json is removed on this machine during local cleanup.");
    expect(text).toContain("The review branch gets the 0.9 config built from it.");
    expect(text).toContain("Check .mex/config.json for secrets or other sensitive fields before you share the branch.");
    expect(text).not.toContain("will be committed on the review branch and then removed");
    expect(text).not.toContain("git checkout --");
    await buildUpgradeCommand().parseAsync(["--json"], { from: "user" });
    const preview = JSON.parse(f.lines.at(-1)!) as { carried: string[]; local: Array<{ path: string; after: string | null }> };
    expect(preview.carried).toContain(".mex/context/rules.md");
    expect(preview.local).toContainEqual({ path: ".mex/config.json", before: '{\n  "scaffold_id": "kept-id",\n  "origin": null\n}\n', after: null });
  }, 60_000);
  it.each([{ flags: ["--pr"] }, { flags: ["--apply"] }, { flags: ["--finish", "--discard"] }, { flags: ["--expect", "unapproved"] }])("refuses incomplete or conflicting flags $flags", async ({ flags }) => {
    const f = fixture();
    await buildUpgradeCommand().parseAsync([...flags, "--json"], { from: "user" });
    expect(JSON.parse(f.lines.at(-1)!)).toMatchObject({ ok: false });
    expect(process.exitCode).toBe(1);
    expect(existsSync(knowledgeProject({ projectPath: f.root }).location.record)).toBe(false);
  });
});
