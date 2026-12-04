/** Initialize only a fresh owned worktree, before its write checkpoint. */
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { KnowledgeError } from "../knowledge/contract.js";
import { git } from "../knowledge/share-plan.js";
import type { UpgradeFileChange } from "./cleanup-plan.js";
import { applyChange, readText } from "./safe-files.js";

/** Everything the upgrade reads or writes: the 0.8 scaffold, agent instruction
 * and rule files, and the old skills. A real repo's other files never matter. */
const SPARSE = ["/.mex/", "/.claude/", "/.agents/", "/.codex/", "/.github/", "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"];

/**
 * A scratch worktree holding only the upgrade's own files. Checking out a whole
 * large repository (and deleting it again) took most of a preview. The sparse
 * list lives in the worktree's own Git folder and is enabled per command, so
 * the repository's config is never changed. Repo hooks never run.
 */
export function addUpgradeWorktree(root: string, worktree: string, args: readonly string[]): void {
  const disabled = ["-c", `core.hooksPath=${join(worktree, ".git", "upgrade-disabled")}`];
  git(root, ...disabled, "worktree", "add", "--quiet", "--no-checkout", ...args);
  const file = resolve(worktree, git(worktree, "rev-parse", "--git-path", "info/sparse-checkout"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${SPARSE.join("\n")}\n`, { flag: "wx" });
  git(worktree, "-c", "core.sparseCheckout=true", ...disabled, "read-tree", "-mu", "HEAD");
}

/** Git may materialize CRLF even though the invoking checkout has reviewed LF
 * bytes. Prove the fresh target is still the base, then seed the exact approved
 * before image. Ordinary writes and recovery after initialization compare exact bytes. */
export function seedOwnedCheckout(root: string, base: string, changes: readonly UpgradeFileChange[]): void {
  if (!lstatSync(join(root, ".git")).isFile() || git(root, "rev-parse", "HEAD") !== base) {
    throw new KnowledgeError("UPGRADE_CHANGED", "The upgrade checkout is no longer the approved base.");
  }
  for (const change of changes) {
    const current = readText(root, change.path);
    if (current === change.before) continue;
    if (current === null || change.before === null || current.replace(/\r\n/gu, "\n") !== change.before.replace(/\r\n/gu, "\n")) {
      throw new KnowledgeError("UPGRADE_CHANGED", `Upgrade base bytes changed: ${change.path}`);
    }
    try {
      git(root, "diff", "--quiet", "--no-ext-diff", "--no-textconv", base, "--", change.path);
      git(root, "diff", "--quiet", "--no-ext-diff", "--no-textconv", "--cached", base, "--", change.path);
    } catch { throw new KnowledgeError("UPGRADE_CHANGED", `Upgrade base is not clean: ${change.path}`); }
    applyChange(root, { path: change.path, before: current, after: change.before });
  }
}
