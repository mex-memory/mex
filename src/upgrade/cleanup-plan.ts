/** Exact tracked-file cleanup proposals. This module never writes a file. */
import { createHash } from "node:crypto";
import { runGit } from "../git-run.js";
import { planManagedBlockEdit } from "../managed-block.js";
import { MEX_ANCHOR_END, MEX_ANCHOR_START, MEX_INSTRUCTIONS_END, MEX_INSTRUCTIONS_START } from "../tool-config.js";
import { parseDocument } from "../wiki/markdown/parse.js";
import { readText } from "./safe-files.js";
import type { LegacySnapshot } from "./legacy-reader.js";
import { UPGRADE_TEAM_NOTICE } from "./team-notice.js";

export interface UpgradeFileChange { path: string; before: string | null; after: string | null; }
export interface CleanupPlan {
  changes: UpgradeFileChange[];
  issues: Array<{ code: "INCOMPLETE_LEGACY_INPUT" | "INSTRUCTION_BLOCK_REVIEW" | "OBSOLETE_DOCUMENT_REVIEW"; path: string; blocking?: boolean }>;
}

const OBSOLETE = [".mex/SETUP.md", ".mex/SYNC.md"];
const INSTRUCTIONS = ["AGENTS.md", "CLAUDE.md", ".mex/AGENTS.md"];

/**
 * SHA-256 of unmodified 0.8 SETUP.md / SYNC.md after CRLF is folded to LF.
 * Other bytes, including a BOM or trailing spaces, must match exactly.
 * Provenance is the 0.8 Git history of those two scaffold files.
 */
const STOCK_OBSOLETE: Record<string, readonly string[]> = {
  "SETUP.md": [
    // v0.8.0 and v0.8.1
    "13325d51d49c913a771a5197c02754ac8da64edc8dc6f8747d441f8509c5fbaa",
    // commit 80928c31
    "31d325bc8bc21a49c6d35fc76f425e3dbc341829f688048a87fa2bb952e85009",
    // v0.8.2 and v0.8.3
    "9f93605a635c45eca7428f5bc29a8336182cd086075d07ad39a9dd648fa25f5d",
    // v0.8.4
    "91806347d914a2ec8aa2a8af1cf0fb9edad61c0621739e061be339deaea4b5f9",
    // v0.8.5
    "9c82b6e3aa9f967b84e3616265fa2604019f458fdbb9be6a529fa6aba077a7e7",
  ],
  "SYNC.md": [
    // v0.8.0 through v0.8.3
    "5de6640cdd76c5bd9dfcf49136c4033e8bd3f653145d3529aa45d6f5dbb44c73",
    // v0.8.4 and v0.8.5
    "807881546b7046048a7ada826d84d942056f2c4f719fc5bc98ebcd028927e618",
  ],
};

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** True only for .mex/SETUP.md or .mex/SYNC.md whose LF-normalized bytes match a known 0.8 template. */
export function stockObsoleteDocument(path: string, text: string): boolean {
  const name = basenameOf(path);
  if (path !== `.mex/${name}`) return false;
  const allowed = STOCK_OBSOLETE[name];
  if (!allowed) return false;
  const hash = createHash("sha256").update(text.replace(/\r\n/gu, "\n"), "utf8").digest("hex");
  return allowed.includes(hash);
}

const SKILLS = { start: MEX_INSTRUCTIONS_START, end: MEX_INSTRUCTIONS_END };
const ANCHOR = { start: MEX_ANCHOR_START, end: MEX_ANCHOR_END };

function instructions(markers: typeof SKILLS, eol: string): string {
  return [markers.start, "## MEX project knowledge",
    "- Use `mex recall` to find relevant project knowledge.",
    "- Use `mex expand <id>` to read an entry and its evidence.",
    "- Follow the current request and repository instructions.",
    "- Check the entry's source and verdict before relying on it.",
    "- Use `mex note` for explicit personal notes and decisions.",
    "- Use `mex check` to verify repository knowledge against the code.",
    "- Use `mex wrong` to report incorrect knowledge.",
    markers.end].join(eol);
}

/** Replace actual managed HTML blocks, preserving every outside byte. */
export function planInstructionRewrite(text: string): { after?: string; review: boolean } {
  const html = parseDocument(text).htmlBlocks.map(block => text.slice(block.start, block.end));
  const present = (markers: typeof SKILLS) => html.some(block => block === markers.start || block === markers.end);
  const skills = present(SKILLS), anchor = present(ANCHOR);
  if (!skills && !anchor) return { review: false };
  let after = text;
  for (const markers of [SKILLS, ANCHOR]) {
    if (!(markers === SKILLS ? skills : anchor)) continue;
    const plan = planManagedBlockEdit({ ...markers, maxPreviewBytes: 32 * 1024,
      render: eol => markers === ANCHOR && skills ? "" : instructions(markers, eol) }, Buffer.from(after));
    if (plan.action === "conflict") return { review: true };
    if (plan.desiredBytes) after = Buffer.from(plan.desiredBytes).toString("utf8");
  }
  return { review: false, ...(after !== text ? { after } : {}) };
}

/** Setup can count known tracked cleanups without scanning or converting the old notes. */
export function upgradeSetupLines(root: string): string[] {
  let count = 0;
  const tracked = runGit({ args: ["-C", root, "ls-files", "-z", "--", ...OBSOLETE, ...INSTRUCTIONS], maxBuffer: 4096 });
  if (tracked.kind === "ok") {
    for (const path of tracked.stdout.split("\0").filter(Boolean)) {
      try {
        const text = readText(root, path);
        if (text !== null && (OBSOLETE.includes(path) ? stockObsoleteDocument(path, text) : planInstructionRewrite(text).after !== undefined)) count++;
      } catch { /* The full preview reports files that need review. */ }
    }
  }
  return [
    "This repo has MEX 0.8 files.",
    count ? `Upgrade changes at least ${count} tracked ${count === 1 ? "file" : "files"} on a new branch and pushes nothing.`
      : "Upgrade prepares changes on a new branch and pushes nothing.",
    "On this machine, it clears old caches, the old MEX commit hook, and unmodified Inbox and Relay skills where present.",
    // 0.8 rejects the commands the upgraded instructions name.
    UPGRADE_TEAM_NOTICE,
    "See the full preview with mex upgrade.",
  ];
}

export function planLegacyCleanup(snapshot: LegacySnapshot): CleanupPlan {
  const result: CleanupPlan = { changes: [], issues: [] };
  if (!snapshot.complete) return { changes: [], issues: [{ code: "INCOMPLETE_LEGACY_INPUT", path: ".mex" }] };
  for (const document of snapshot.documents) {
    if (document.kind === "obsolete") {
      if (stockObsoleteDocument(document.path, document.text)) {
        result.changes.push({ path: document.path, before: document.text, after: null });
      } else {
        result.issues.push({ code: "OBSOLETE_DOCUMENT_REVIEW", path: document.path, blocking: false });
      }
    } else if (document.kind === "instructions") {
      const planned = planInstructionRewrite(document.text);
      if (planned.review) result.issues.push({ code: "INSTRUCTION_BLOCK_REVIEW", path: document.path });
      else if (planned.after !== undefined) result.changes.push({ path: document.path, before: document.text, after: planned.after });
    }
  }
  return result;
}
