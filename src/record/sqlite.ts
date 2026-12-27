import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Keep the builtin protocol through bundling and defer SQLite until an actual open. */
export function recordSqlite(): typeof import("node:sqlite") {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const message = typeof warning === "string" ? warning : warning.message;
    if (/SQLite is an experimental feature/i.test(message)) return;
    Reflect.apply(original, process, [warning, ...args]);
  }) as typeof process.emitWarning;
  try { return require("node:sqlite"); }
  finally { process.emitWarning = original; }
}

export function openSqlite(file: string, readOnly = false): DatabaseSync {
  const { DatabaseSync } = recordSqlite();
  return new DatabaseSync(file, { readOnly });
}
