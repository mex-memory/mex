import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { shareRepo } from "../../knowledge/__tests__/share-fixtures.js";
import { planInstructionRewrite, planLegacyCleanup, upgradeSetupLines } from "../cleanup-plan.js";
import { UPGRADE_TEAM_NOTICE } from "../team-notice.js";
import { MEX_INSTRUCTIONS_END, MEX_INSTRUCTIONS_START } from "../../tool-config.js";
import type { LegacySnapshot } from "../legacy-reader.js";
import { parseWikiMarkdown } from "../../wiki/markdown/contract.js";

const old = `${MEX_INSTRUCTIONS_START}\nOld wiki query, logging and timeline instructions.\n${MEX_INSTRUCTIONS_END}`;
const templates = join(dirname(fileURLToPath(import.meta.url)), "../../../templates");
const stockSetup = readFileSync(join(templates, "SETUP.md"), "utf8");
const stockSync = readFileSync(join(templates, "SYNC.md"), "utf8");
function document(path: string, text: string, kind: "obsolete" | "router" | "context") {
  return { path, text, kind, hash: "sha256:" + "a".repeat(64), bytes: text.length, parsed: parseWikiMarkdown({ path: path.replace(/^\.mex\//u, ""), text }) };
}

describe("upgrade tracked cleanup preview", () => {
  it("rewrites exactly ten managed lines and preserves BOM, CRLF and human bytes", () => {
    const before = `\uFEFF# Human rules\r\nLeave these bytes alone.\r\n${old.replace(/\n/gu, "\r\n")}\r\nFooter\r\n`;
    const plan = planInstructionRewrite(before);
    expect(plan.review).toBe(false);
    expect(plan.after?.startsWith("\uFEFF# Human rules\r\nLeave these bytes alone.\r\n")).toBe(true);
    expect(plan.after?.endsWith("\r\nFooter\r\n")).toBe(true);
    expect(plan.after).not.toMatch(/(?<!\r)\n/u);
    expect(plan.after?.split(MEX_INSTRUCTIONS_START)[1].split(MEX_INSTRUCTIONS_END)[0].split("\r\n")).toHaveLength(10);
    expect(plan.after).not.toContain("wiki query");
    expect(plan.after).not.toContain("mex share");
    expect(plan.after).toContain("mex note");
    expect(planInstructionRewrite(plan.after!)).toEqual({ review: false });
  });

  it("keeps one guidance block when both old marker families exist", () => {
    const text = `${old}\n\nHuman middle.\n\n<!-- mex-anchor:start -->\nOld router pointer.\n<!-- mex-anchor:end -->\nHuman end.\n`;
    const plan = planInstructionRewrite(text);
    expect(plan.after).toContain("Human middle.");
    expect(plan.after).toContain("Human end.");
    expect(plan.after?.match(/## MEX project knowledge/gu)).toHaveLength(1);
    expect(plan.after).not.toContain("mex-anchor:");
  });

  it("leaves human instructions and fenced marker examples alone", () => {
    expect(planInstructionRewrite("# Human\nRun the checks.\n")).toEqual({ review: false });
    expect(planInstructionRewrite(`\`\`\`md\n${old}\n\`\`\`\n`)).toEqual({ review: false });
  });

  it("requires review for incomplete or repeated real markers", () => {
    expect(planInstructionRewrite(`${MEX_INSTRUCTIONS_START}\nHuman remainder.\n`)).toEqual({ review: true });
    expect(planInstructionRewrite(`${old}\n${old}\n`)).toEqual({ review: true });
  });

  it("requires review rather than rewriting an oversized previous managed block", () => {
    const oversized = [
      MEX_INSTRUCTIONS_START,
      "x".repeat(32 * 1024),
      MEX_INSTRUCTIONS_END,
    ].join("\n");
    expect(planInstructionRewrite(oversized)).toEqual({ review: true });
  });

  it("replaces only the managed block and keeps exact surrounding bytes", () => {
    const prefix = "\uFEFF# User heading\r\n\r\n";
    const suffix = "\r\n\r\nUser footer\r\n";
    const before = `${prefix}${old.replace(/\n/gu, "\r\n")}${suffix}`;
    const plan = planInstructionRewrite(before);
    expect(plan.review).toBe(false);
    expect(plan.after?.startsWith(prefix)).toBe(true);
    expect(plan.after?.endsWith(suffix)).toBe(true);
    expect(plan.after).not.toContain("Old wiki query");
    expect(plan.after).toContain("mex note");
  });

  it("only proposes existing obsolete files and preserves context and navigation", () => {
    const snapshot: LegacySnapshot = { present: true, complete: true, logRows: [], retained: [], excluded: [], diagnostics: [],
      documents: [
        document(".mex/SETUP.md", stockSetup, "obsolete"),
        document(".mex/SYNC.md", stockSync, "obsolete"),
        document(".mex/ROUTER.md", "navigation", "router"),
        document(".mex/context/rules.md", "human knowledge", "context"),
      ] };
    expect(planLegacyCleanup(snapshot)).toEqual({ changes: [
      { path: ".mex/SETUP.md", before: stockSetup, after: null },
      { path: ".mex/SYNC.md", before: stockSync, after: null },
    ], issues: [] });
    snapshot.complete = false;
    expect(planLegacyCleanup(snapshot).changes).toEqual([]);
  });

  it("still deletes stock templates whose only change is CRLF line endings", () => {
    const setup = stockSetup.replace(/\r\n/gu, "\n").replace(/\n/gu, "\r\n");
    const sync = stockSync.replace(/\r\n/gu, "\n").replace(/\n/gu, "\r\n");
    const snapshot: LegacySnapshot = { present: true, complete: true, logRows: [], retained: [], excluded: [], diagnostics: [],
      documents: [document(".mex/SETUP.md", setup, "obsolete"), document(".mex/SYNC.md", sync, "obsolete")] };
    expect(planLegacyCleanup(snapshot)).toEqual({ changes: [
      { path: ".mex/SETUP.md", before: setup, after: null },
      { path: ".mex/SYNC.md", before: sync, after: null },
    ], issues: [] });
  });

  it("leaves customized SETUP.md and SYNC.md in place and reports a non-blocking skip", () => {
    const setup = `${stockSetup.replace(/\r\n/gu, "\n")}Human setup note.\n`;
    const sync = `${stockSync.replace(/\r\n/gu, "\n")}Human sync note.\n`;
    const snapshot: LegacySnapshot = { present: true, complete: true, logRows: [], retained: [], excluded: [], diagnostics: [],
      documents: [document(".mex/SETUP.md", setup, "obsolete"), document(".mex/SYNC.md", sync, "obsolete")] };
    expect(planLegacyCleanup(snapshot)).toEqual({ changes: [], issues: [
      { code: "OBSOLETE_DOCUMENT_REVIEW", path: ".mex/SETUP.md", blocking: false },
      { code: "OBSOLETE_DOCUMENT_REVIEW", path: ".mex/SYNC.md", blocking: false },
    ] });
  });

  it("does not treat SETUP.md bytes as stock when they sit under the SYNC.md name", () => {
    const snapshot: LegacySnapshot = { present: true, complete: true, logRows: [], retained: [], excluded: [], diagnostics: [],
      documents: [document(".mex/SYNC.md", stockSetup, "obsolete")] };
    expect(planLegacyCleanup(snapshot).changes).toEqual([]);
    expect(planLegacyCleanup(snapshot).issues).toEqual([{ code: "OBSOLETE_DOCUMENT_REVIEW", path: ".mex/SYNC.md", blocking: false }]);
  });

  it("tells the team to update before the upgrade branch merges", () => {
    const lines = upgradeSetupLines(shareRepo().root);
    expect(lines).toContain(UPGRADE_TEAM_NOTICE);
    expect(lines.join("\n")).not.toContain("can keep using MEX 0.8");
  });

  it("counts a tracked stock SETUP.md and leaves a customized copy out of the count", () => {
    const stock = shareRepo();
    mkdirSync(join(stock.root, ".mex"));
    writeFileSync(join(stock.root, ".mex/SETUP.md"), stockSetup);
    stock.git("add", ".mex/SETUP.md"); stock.git("commit", "-qm", "stock setup");
    expect(upgradeSetupLines(stock.root).join("\n")).toContain("Upgrade changes at least 1 tracked file");
    const custom = shareRepo();
    mkdirSync(join(custom.root, ".mex"));
    writeFileSync(join(custom.root, ".mex/SETUP.md"), `${stockSetup}Human setup note.\n`);
    custom.git("add", ".mex/SETUP.md"); custom.git("commit", "-qm", "custom setup");
    expect(upgradeSetupLines(custom.root).join("\n")).toContain("Upgrade prepares changes on a new branch and pushes nothing.");
    expect(upgradeSetupLines(custom.root).join("\n")).not.toMatch(/at least \d+ tracked/u);
    const marked = shareRepo();
    mkdirSync(join(marked.root, ".mex"));
    writeFileSync(join(marked.root, ".mex/SETUP.md"), `${stockSetup}${MEX_INSTRUCTIONS_START}\nOld wiki instructions.\n${MEX_INSTRUCTIONS_END}\n`);
    marked.git("add", ".mex/SETUP.md"); marked.git("commit", "-qm", "custom setup with markers");
    expect(upgradeSetupLines(marked.root).join("\n")).toContain("Upgrade prepares changes on a new branch and pushes nothing.");
    expect(upgradeSetupLines(marked.root).join("\n")).not.toMatch(/at least \d+ tracked/u);
  });
});
