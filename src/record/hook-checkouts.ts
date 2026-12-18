import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../file-index/store.js";
import { shortHash } from "./project.js";

/**
 * The hook decides whether MEX is on for a path without opening SQLite. For
 * every registered checkout, `<record directory>/hook-checkouts/<key>.json`
 * mirrors its `checkouts` row, keyed by shortHash of the real checkout path
 * (native/internal/hook reads it). The database stays the source of truth;
 * whoever changes a checkout row calls writeHookCheckouts afterwards.
 */
export const HOOK_CHECKOUT_VERSION = 1;
export const HOOK_CHECKOUTS_DIRECTORY = "hook-checkouts";

interface Row { project_id: string; path: string; state: string; off_until: string | null; provisional: string | null; }
interface Source { exec(sql: string): void; prepare(sql: string): { all(): unknown[] } }

export function hookCheckoutText(row: Row): string {
  return `${JSON.stringify({
    version: HOOK_CHECKOUT_VERSION, project_id: row.project_id, root: row.path,
    state: row.state, off_until: row.off_until ?? "", provisional: row.provisional !== null,
  })}\n`;
}

function checkoutMirrorDirectory(recordDirectory: string): string {
  const directory = join(recordDirectory, HOOK_CHECKOUTS_DIRECTORY);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("The hook checkout directory is redirected.");
  return directory;
}

/** Strict publication for commands which must report an off switch as saved. */
export function writeHookCheckout(row: Row, recordDirectory: string): void {
  const directory = checkoutMirrorDirectory(recordDirectory);
  const file = join(directory, `${shortHash(row.path)}.json`);
  const text = hookCheckoutText(row);
  try { if (readFileSync(file, "utf8") === text) return; } catch { /* publish below */ }
  writeAtomic(file, text);
}

/** Rewrites changed mirrors and removes mirrors of checkouts that are gone. Best effort: never throws. */
export function writeHookCheckouts(db: Source, recordDirectory: string): void {
  let held = false;
  try {
    // Serialize the read and publication with checkout mutations. Otherwise
    // an older registration snapshot can overwrite a newer off command.
    db.exec("BEGIN IMMEDIATE"); held = true;
    const directory = checkoutMirrorDirectory(recordDirectory);
    const rows = db.prepare("SELECT project_id,path,state,off_until,provisional FROM checkouts").all() as Row[];
    const keep = new Set<string>();
    for (const row of rows) {
      const name = `${shortHash(row.path)}.json`;
      keep.add(name);
      try { writeHookCheckout(row, recordDirectory); } catch { /* the next registration retries */ }
    }
    for (const name of readdirSync(directory)) {
      if (name.endsWith(".json") && !keep.has(name)) { try { unlinkSync(join(directory, name)); } catch { /* retried next time */ } }
    }
    db.exec("COMMIT"); held = false;
  } catch { /* an explicit control command uses strict publication instead */ }
  finally { if (held) { try { db.exec("ROLLBACK"); } catch { /* original failure */ } } }
}
