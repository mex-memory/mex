/**
 * Whether a repo still has MEX 0.8 files to upgrade. The upgrade branch records
 * its own completion in the tracked `.mex/config.json`, so every checkout of the
 * merged branch, on any machine, is a 0.9 repo. A per-checkout receipt only
 * covers the checkout that ran the upgrade.
 */
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CONFIG = [".mex", "config.json"] as const;
const LIMIT = 1024 * 1024;

/** 0.8 left a router or context folder in `.mex`. */
export function hasLegacyFiles(root: string): boolean {
  return existsSync(join(root, ".mex", "ROUTER.md")) || existsSync(join(root, ".mex", "context"));
}

function readConfig(root: string): Record<string, unknown> | undefined {
  const file = join(root, ...CONFIG);
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > LIMIT) return undefined;
    const value: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/u, ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** The repo's own config says its 0.8 files were upgraded. */
export function upgradedRepo(root: string): boolean {
  const upgrade = readConfig(root)?.upgrade as { from?: unknown } | undefined;
  return upgrade?.from === "0.8";
}

/** 0.8 files that no upgrade has handled yet. */
export function legacyPending(root: string): boolean {
  return hasLegacyFiles(root) && !upgradedRepo(root);
}

/** Only for the upgrade's own scratch worktree, after the shared config is written. */
export function markUpgraded(worktree: string): void {
  const config = readConfig(worktree) ?? {};
  writeFileSync(join(worktree, ...CONFIG), `${JSON.stringify({ ...config, upgrade: { from: "0.8" } }, null, 2)}\n`);
}
