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
    expect(text).toContain(".mex/context/rules.md: its note differs from what the file says; mex upgrade --diff shows how");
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
  it.each([{ flags: ["--pr"] }, { flags: ["--apply"] }, { flags: ["--finish", "--discard"] }, { flags: ["--expect", "unapproved"] }])("refuses incomplete or conflicting flags $flags", async ({ flags }) => {
    const f = fixture();
    await buildUpgradeCommand().parseAsync([...flags, "--json"], { from: "user" });
    expect(JSON.parse(f.lines.at(-1)!)).toMatchObject({ ok: false });
    expect(process.exitCode).toBe(1);
    expect(existsSync(knowledgeProject({ projectPath: f.root }).location.record)).toBe(false);
  });
});
