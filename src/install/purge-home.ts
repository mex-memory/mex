import { existsSync, lstatSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { installPath, samePath } from "./files.js";

/** Written by an uninstall that the background process itself served; that process deletes the data as it exits. */
export const PURGE_ON_EXIT = "purge-on-exit";

export interface PurgeLocation { home: string; directory: string }

export function assertPurgeSafe(path: string): void {
  if (!samePath(installPath(join(path, "placeholder")), join(path, "placeholder")) || samePath(path, homedir()) || dirname(path) === path) throw new Error("Refusing to purge a redirected or root directory.");
  let count = 0;
  const visit = (entry: string) => {
    if (++count > 100_000) throw new Error("Purge inspection exceeds its bound; data was kept.");
    const stat = lstatSync(entry);
    if (stat.isSymbolicLink()) throw new Error("Purge found a link or junction; data was kept.");
    if (stat.isDirectory()) for (const name of readdirSync(entry)) visit(join(entry, name));
  };
  if (existsSync(path)) visit(path);
}

/** Delete MEX's data folder (and its cache copy) after checking each is safe to delete. */
export function purgeHome(location: PurgeLocation): void {
  for (const path of new Set([location.directory, location.home])) assertPurgeSafe(path);
  for (const path of new Set([location.directory, location.home])) rmSync(path, { recursive: true, force: true });
}

/** Check now, delete later: a process can't delete a database it still has open (Windows refuses). */
export function purgeOnExit(location: PurgeLocation): void {
  for (const path of new Set([location.directory, location.home])) assertPurgeSafe(path);
  writeFileSync(join(location.home, PURGE_ON_EXIT), "", { mode: 0o600 });
}

/** The background process calls this after it closed its record. True when the data was deleted. */
export function purgeIfAsked(location: PurgeLocation): boolean {
  if (!existsSync(join(location.home, PURGE_ON_EXIT))) return false;
  purgeHome(location);
  return true;
}
