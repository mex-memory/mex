import { createHash, randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { mexHomeDir } from "../global-config.js";
import { openRecord, readRecordSnapshot, type RecordReader, type RecordWriter } from "../record/index.js";
import { cacheRoot, recordLocation, type LocationOptions } from "../record/location.js";
import { shortHash } from "../record/project.js";
import { withContainedArtifactLock } from "../team/artifacts/filesystem.js";
import { installPath, samePath } from "./files.js";
import { incompatibleInstallData } from "./recovery.js";

/** Written by an uninstall that the background process itself served; that process deletes the data as it exits. */
export const PURGE_ON_EXIT = "purge-on-exit";

export interface PurgeLocation { home: string; directory: string }

const PURGE_SCOPE = "install";
const PURGE_KEY = "purge-on-exit";
const MAX_PURGE_AUTH_BYTES = 1024;
const PURGE_GENERATION = /^[a-f0-9]{32}$/u;
const PURGE_HOME_ID = /^[a-f0-9]{64}$/u;
const INSTALL_LOCK_DIR = "install";
const INSTALL_LOCK_NAME = ".install.lock";
const INSTALL_LOCK_WAIT_MS = 60_000;
const INSTALL_LOCK_POLL_MS = 50;
const INSTALL_LOCK_LIVE = /^Artifact lock \.install\.lock(?:\.recovery)? is held by live process [1-9][0-9]*\.$/u;
const INSTALL_LOCK_RECOVERY_BUSY = /^Artifact lock \.install\.lock is already being recovered by another writer\.$/u;

interface PurgeAuthorization { version: 1; generation: string; home: string; pid: number }

function newerSchema(error: unknown): boolean {
  return error instanceof Error && /schema version \d+ is newer than supported version \d+/u.test(error.message);
}

function readCompatibleStore(options: LocationOptions, kind: "record" | "hooks"): void {
  const name = `${kind}.db`;
  let diagnostic: string | undefined;
  try { diagnostic = readRecordSnapshot(options, kind, reader => reader?.diagnostic); }
  catch (error) {
    if (newerSchema(error)) throw incompatibleInstallData((error as Error).message);
    throw incompatibleInstallData(`${name} could not be read.`);
  }
  if (diagnostic) throw incompatibleInstallData(diagnostic);
}

/** Refuse newer or unreadable record.db and hooks.db before install, uninstall, or purge. */
export function assertCompatibleInstallStores(options: LocationOptions = {}): void {
  const location = recordLocation({ ...options, create: false });
  const stores = { ...options, home: location.home, create: false };
  readCompatibleStore(stores, "record");
  readCompatibleStore(stores, "hooks");
}

function pathPresent(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function redirectedPurgeLeaf(path: string): boolean {
  try { return lstatSync(resolve(path)).isSymbolicLink(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function refuseRedirectedPurge(): never {
  throw new Error("Refusing to purge a redirected MEX home or cache; data was kept.");
}

function resolvedHome(path: string): string {
  return recordLocation({ home: path, create: false }).home;
}

/**
 * lstat the requested home leaf, the default alias when it resolves to that home,
 * and the selected per-home cache leaf. Ancestors may be links; missing leaves are fine.
 */
export function assertPurgeLocation(options: LocationOptions = {}): void {
  const requested = options.home ?? mexHomeDir();
  if (redirectedPurgeLeaf(requested)) refuseRedirectedPurge();
  const fallback = mexHomeDir();
  if (options.home !== undefined && !samePath(resolve(requested), resolve(fallback)) && redirectedPurgeLeaf(fallback)
    && samePath(resolvedHome(requested), resolvedHome(fallback))) refuseRedirectedPurge();
  const location = recordLocation({ ...options, create: false });
  if (!samePath(location.directory, location.home)
    && redirectedPurgeLeaf(join(options.cache ?? cacheRoot(), shortHash(location.home)))) refuseRedirectedPurge();
}

function assertPurgeEntry(stat: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }): void {
  if (stat.isSymbolicLink()) throw new Error("Purge found a link or junction; data was kept.");
  if (!stat.isDirectory() && !stat.isFile()) throw new Error("Purge found an unexpected file type; data was kept.");
}

function assertPurgeSafe(path: string): void {
  if (!samePath(installPath(join(path, "placeholder")), join(path, "placeholder")) || samePath(path, homedir()) || dirname(path) === path) throw new Error("Refusing to purge a redirected or root directory.");
  let count = 0;
  const visit = (entry: string) => {
    if (++count > 100_000) throw new Error("Purge inspection exceeds its bound; data was kept.");
    const stat = lstatSync(entry);
    assertPurgeEntry(stat);
    if (stat.isDirectory()) for (const name of readdirSync(entry)) visit(join(entry, name));
  };
  if (pathPresent(path)) visit(path);
}

function assertPurgeCompatible(location: PurgeLocation): void {
  assertCompatibleInstallStores({ home: location.home, create: false });
  for (const path of new Set([location.directory, location.home])) assertPurgeSafe(path);
}

function homePresent(home: string): boolean {
  let stat;
  try { stat = lstatSync(home); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Refusing to purge a redirected or root directory.");
  return true;
}

function missingHome(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
    || (error instanceof Error && /project root does not exist/iu.test(error.message));
}

function installLockLiveContention(error: unknown): boolean {
  return error instanceof Error && (INSTALL_LOCK_LIVE.test(error.message) || INSTALL_LOCK_RECOVERY_BUSY.test(error.message));
}

/** Wait for the install lock so purge, install, and uninstall serialize instead of racing. */
export async function withInstallLock<T>(home: string, operation: () => Promise<T> | T): Promise<T> {
  const deadline = Date.now() + INSTALL_LOCK_WAIT_MS;
  for (;;) {
    let started = false;
    try {
      return await withContainedArtifactLock(home, INSTALL_LOCK_DIR, INSTALL_LOCK_NAME, async () => {
        started = true;
        return await operation();
      });
    } catch (error) {
      if (started || !installLockLiveContention(error) || Date.now() >= deadline) throw error;
      await setTimeout(INSTALL_LOCK_POLL_MS);
    }
  }
}

function lockFile(home: string): string {
  return join(home, INSTALL_LOCK_DIR, INSTALL_LOCK_NAME);
}

function keptDuringPurge(home: string, entry: string): boolean {
  return samePath(entry, home) || samePath(entry, join(home, INSTALL_LOCK_DIR)) || samePath(entry, lockFile(home));
}

/** Remove verified files and folders. Never follows links. Leaves the live install lock in place. */
function removeVerifiedEntries(root: string, home: string, keepLock: boolean): void {
  let count = 0;
  const visit = (entry: string) => {
    if (++count > 100_000) throw new Error("Purge inspection exceeds its bound; data was kept.");
    let stat;
    try { stat = lstatSync(entry); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    assertPurgeEntry(stat);
    if (keepLock && samePath(entry, lockFile(home))) return;
    if (stat.isDirectory()) {
      for (const name of readdirSync(entry)) visit(join(entry, name));
      if (keepLock && keptDuringPurge(home, entry)) return;
      rmdirSync(entry);
      return;
    }
    unlinkSync(entry);
  };
  if (pathPresent(root)) visit(root);
}

function removeEmptyDirectory(path: string): void {
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return;
  try { rmdirSync(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") return;
    throw error;
  }
}

/** After the install lock is released, drop empty leftovers without following links or removing new data. */
export function removeEmptyPurgeDirectories(location: PurgeLocation): void {
  removeEmptyDirectory(join(location.home, INSTALL_LOCK_DIR));
  removeEmptyDirectory(location.home);
  if (!samePath(location.directory, location.home)) removeEmptyDirectory(location.directory);
}

/** Caller holds the install lock and has closed every owned database handle. */
export function purgeKeepingInstallLock(location: PurgeLocation): void {
  assertPurgeCompatible(location);
  if (!samePath(location.directory, location.home) && pathPresent(location.directory)) {
    removeVerifiedEntries(location.directory, location.home, false);
  }
  if (pathPresent(location.home)) removeVerifiedEntries(location.home, location.home, true);
}

function markerPath(home: string): string {
  return join(home, PURGE_ON_EXIT);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function foldedHome(home: string): string {
  const resolved = resolve(home);
  return process.platform === "win32" ? resolved.replace(/[A-Z]/g, letter => letter.toLowerCase()) : resolved;
}

function homeIdentity(home: string): string {
  return createHash("sha256").update(foldedHome(home), "utf8").digest("hex");
}

function decodeAuthorization(value: string): PurgeAuthorization | undefined {
  if (!value || Buffer.byteLength(value, "utf8") > MAX_PURGE_AUTH_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const row = parsed as Record<string, unknown>;
    if (!exactKeys(row, ["version", "generation", "home", "pid"]) || row.version !== 1
      || typeof row.generation !== "string" || !PURGE_GENERATION.test(row.generation)
      || typeof row.home !== "string" || !PURGE_HOME_ID.test(row.home)
      || !Number.isSafeInteger(row.pid) || Number(row.pid) <= 0) return undefined;
    return { version: 1, generation: row.generation, home: row.home, pid: Number(row.pid) };
  } catch { return undefined; }
}

function encodeAuthorization(auth: PurgeAuthorization): string {
  const encoded = JSON.stringify({ version: 1, generation: auth.generation, home: auth.home, pid: auth.pid });
  if (Buffer.byteLength(encoded, "utf8") > MAX_PURGE_AUTH_BYTES) throw new Error("Purge authorization exceeds its bound.");
  return encoded;
}

function sameAuthorization(left: PurgeAuthorization, right: PurgeAuthorization): boolean {
  return left.generation === right.generation && left.pid === right.pid && left.home === right.home;
}

function privateRegularFile(stat: { isFile(): boolean; isSymbolicLink(): boolean; nlink: number }): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
}

function markerEntry(home: string): { path: string; stat: Stats } | undefined {
  const path = markerPath(home);
  try { if (!samePath(installPath(path), path)) return undefined; }
  catch { return undefined; }
  try { return { path, stat: lstatSync(path) }; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Read the marker without following a link or accepting an unbounded file. Empty legacy markers are inert. */
function readMarker(home: string): PurgeAuthorization | undefined {
  const entry = markerEntry(home);
  if (!entry) return undefined;
  const { path, stat } = entry;
  if (!privateRegularFile(stat) || stat.size <= 0 || stat.size > MAX_PURGE_AUTH_BYTES) return undefined;
  const fd = openSync(path, "r");
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > MAX_PURGE_AUTH_BYTES) return undefined;
    return decodeAuthorization(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

function legacyEmptyMarker(home: string): boolean {
  const entry = markerEntry(home);
  return !!entry && privateRegularFile(entry.stat) && entry.stat.size === 0;
}

/** Ordinary invalidation removes only a matching owned marker or a known legacy empty file. */
function removeOwnedOrLegacyMarker(home: string, owned?: PurgeAuthorization): void {
  const current = readMarker(home);
  if (owned && current && sameAuthorization(current, owned)) {
    unlinkSync(markerPath(home));
    return;
  }
  if (legacyEmptyMarker(home)) unlinkSync(markerPath(home));
}

function writeMarker(home: string, bytes: string): void {
  if (Buffer.byteLength(bytes, "utf8") > MAX_PURGE_AUTH_BYTES) throw new Error("Purge authorization exceeds its bound.");
  const path = markerPath(home);
  if (!samePath(installPath(path), path)) throw new Error("Refusing to write a redirected purge marker.");
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (stat) {
    if (!privateRegularFile(stat)) throw new Error("Refusing to overwrite a purge marker that is not a private regular file.");
    unlinkSync(path);
  }
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, bytes); }
  finally { closeSync(fd); }
}

function clearRequest(writer: RecordWriter): void {
  writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(PURGE_SCOPE, PURGE_KEY);
}

function readRequest(reader: Pick<RecordReader, "setting">): PurgeAuthorization | undefined {
  const value = reader.setting(PURGE_SCOPE, PURGE_KEY);
  return typeof value === "string" ? decodeAuthorization(value) : undefined;
}

function backgroundUninstalled(reader: Pick<RecordReader, "setting">): boolean {
  return reader.setting("background", "uninstalled") === "true";
}

function currentProcessAuthorization(auth: PurgeAuthorization, home: string): boolean {
  return auth.pid === process.pid && auth.home === homeIdentity(home);
}

/** Drop any previous deferred-purge authorization. Call under the install lock. */
export function invalidateDeferredPurge(writer: RecordWriter): void {
  const request = readRequest(writer);
  clearRequest(writer);
  removeOwnedOrLegacyMarker(writer.location.home, request);
}

function matchingLiveRequest(location: PurgeLocation, marker: PurgeAuthorization): boolean {
  return readRecordSnapshot({ home: location.home, create: false }, "record", reader => {
    if (!reader || reader.diagnostic) return false;
    const request = readRequest(reader);
    return !!request && sameAuthorization(marker, request) && currentProcessAuthorization(request, location.home)
      && backgroundUninstalled(reader);
  });
}

/** Consume the stored request exactly once. Restored marker bytes cannot revive it. */
function consumeAuthorization(location: PurgeLocation, marker: PurgeAuthorization): boolean {
  const writer = openRecord({ home: location.home, create: false, existingOnly: true });
  try {
    writer.db.exec("BEGIN IMMEDIATE");
    try {
      const request = readRequest(writer);
      const live = !!request && sameAuthorization(marker, request) && currentProcessAuthorization(request, location.home)
        && backgroundUninstalled(writer);
      if (!live) { writer.db.exec("COMMIT"); return false; }
      clearRequest(writer);
      writer.db.exec("COMMIT");
      removeOwnedOrLegacyMarker(location.home, marker);
      return true;
    } catch (error) {
      try { writer.db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
      throw error;
    }
  } finally { writer.close(); }
}

/** Check now, delete later: a process can't delete a database it still has open (Windows refuses). */
export function purgeOnExit(location: PurgeLocation, writer: RecordWriter): void {
  assertPurgeCompatible(location);
  const auth: PurgeAuthorization = {
    version: 1, generation: randomBytes(16).toString("hex"), home: homeIdentity(location.home), pid: process.pid,
  };
  const encoded = encodeAuthorization(auth);
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(PURGE_SCOPE, PURGE_KEY, encoded);
  writeMarker(location.home, encoded);
}

/** The background process calls this after it closed its record. True when the data was deleted. */
export async function purgeIfAsked(location: PurgeLocation): Promise<boolean> {
  if (!homePresent(location.home)) return false;
  if (!readMarker(location.home)) return false;
  let purged = false;
  try {
    await withInstallLock(location.home, async () => {
      const marker = readMarker(location.home);
      if (!marker) return;
      if (!matchingLiveRequest(location, marker)) {
        assertCompatibleInstallStores({ home: location.home, create: false });
        return;
      }
      if (!consumeAuthorization(location, marker)) {
        assertCompatibleInstallStores({ home: location.home, create: false });
        return;
      }
      const { assertCompatibleInstallData } = await import("./index.js");
      assertCompatibleInstallData({ home: location.home });
      purgeKeepingInstallLock(location);
      purged = true;
    });
  } catch (error) {
    if (missingHome(error)) return false;
    throw error;
  }
  if (purged) removeEmptyPurgeDirectories(location);
  return purged;
}
