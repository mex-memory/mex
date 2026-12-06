import { lstatSync, mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { RecordWriter } from "../record/index.js";
import { installPath, samePath } from "./files.js";

const KEY = "directory-v1:created";
const MANAGED_PARENT = /\/(?:\.claude\/rules|\.github\/instructions|\.copilot|opencode\/plugin)$/u;
const SCOPED_RULE = /\/(?:AGENTS\.md|\.gitignore)$/u;
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

function identity(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino || !stat.birthtimeNs
    || !samePath(realpathSync.native(path), path)) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/**
 * A successful mkdir claims the leaf only. An existing directory never conveys ownership.
 * Agent folders are a fixed list. A scoped rule can land in any source folder; that
 * folder is claimed only when this call creates it, so uninstall can remove it once empty.
 */
export function recordCreatedParent(writer: RecordWriter, file: string): void {
  const path = dirname(file);
  const portable = path.replace(/\\/gu, "/");
  if (!MANAGED_PARENT.test(portable) && !SCOPED_RULE.test(file.replace(/\\/gu, "/"))) return;
  if (!samePath(installPath(file), file)) throw new Error(`Installation path was redirected: ${file}`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (errno(error) === "EEXIST") return; throw error; }
  const created = identity(path);
  if (created) writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
    .run("mex", path, KEY, "null", created, new Date().toISOString());
}

/** A claimed path uninstall may remove. Metadata directories and a filesystem root stay. */
function removableCreated(db: RecordWriter["db"], path: string): boolean {
  const portable = path.replace(/\\/gu, "/");
  const parts = portable.split("/");
  if (!isAbsolute(path) || dirname(path) === path || parts.includes("..") || parts.includes(".git") || parts.includes(".mex")) return false;
  if (MANAGED_PARENT.test(portable)) return true;
  // A scoped folder is removable only when this install journaled a rule file in it.
  const linked = db.prepare("SELECT 1 AS ok FROM installs WHERE path IN (?, ?) AND key LIKE ? LIMIT 1")
    .get(join(path, "AGENTS.md"), join(path, ".gitignore"), "%native-v1:file");
  return linked !== undefined;
}

/** Called after restoring files. The database lock serializes with rule-file writes. */
export function restoreCreatedParents(writer: RecordWriter): string[] {
  const db = writer.db, conflicts: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT id,path,new_value FROM installs WHERE key=? ORDER BY id DESC").all(KEY);
    for (const row of rows) {
      const path = String(row.path);
      try {
        if (removableCreated(db, path) && identity(path) === row.new_value) {
          rmdirSync(path);
        }
      } catch (error) {
        const code = errno(error);
        // Still holding something else, so this is not ours to remove yet. Keep the
        // claim and try again on a later uninstall, once the folder is empty.
        if (code === "ENOTEMPTY" || code === "EEXIST") continue;
        if (code !== "ENOENT") { conflicts.push(path); continue; }
      }
      db.prepare("UPDATE installs SET key=? WHERE id=?").run("restored:" + KEY, row.id!);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return conflicts;
}
