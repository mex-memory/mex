import { once } from "node:events";
import { lstatSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";

const childCloses = new WeakMap();
const BUSY = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

/** @param {import("node:child_process").ChildProcess} child */
export function trackChildClose(child) {
  if (!childCloses.has(child)) childCloses.set(child, once(child, "close").then(() => undefined));
  return child;
}

/** @param {import("node:child_process").ChildProcess | null | undefined} child @param {number} [timeoutMs] */
export async function waitForChildClose(child, timeoutMs = 2_000) {
  if (!child) return;
  const pending = childCloses.get(child) ?? once(child, "close").then(() => undefined);
  let timer;
  try {
    await Promise.race([pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The fixture child did not close.")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/** @param {string} root @param {{ attempts?: number, delayMs?: number }} [options] */
export async function removeFixtureRoot(root, { attempts = 10, delayMs = 100 } = {}) {
  const resolved = resolve(root);
  if (!resolved || dirname(resolved) === resolved) throw new Error(`Refusing to remove an unsafe fixture root: ${root}`);
  if (isGone(resolved)) return;
  const tries = process.platform === "win32" ? attempts : 1;
  let lastError;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      unlinkLinks(resolved);
      if (!isGone(resolved)) rmSync(resolved, { recursive: true, force: true });
      if (isGone(resolved)) return;
      lastError = new Error(`The fixture root is still present: ${resolved}`);
    } catch (error) {
      lastError = error;
      if (process.platform !== "win32" || !isBusy(error)) throw error;
    }
    if (attempt + 1 < tries) await delay(delayMs);
  }
  throw lastError ?? new Error(`Could not remove fixture root ${resolved}.`);
}

function isGone(path) {
  try { lstatSync(path); return false; } catch (error) { return codeOf(error) === "ENOENT"; }
}
function isBusy(error) { return BUSY.has(codeOf(error)); }
function codeOf(error) { return typeof error === "object" && error !== null && "code" in error ? String(error.code) : ""; }

/** Unlink symlinks and junctions in this tree; never descend through them. */
function unlinkLinks(dir) {
  const info = lstatSync(dir);
  if (info.isSymbolicLink()) { unlinkLink(dir); return; }
  if (!info.isDirectory()) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    let child;
    try { child = lstatSync(full); } catch (error) { if (codeOf(error) === "ENOENT") continue; throw error; }
    if (child.isSymbolicLink()) unlinkLink(full);
    else if (child.isDirectory()) unlinkLinks(full);
  }
}

function unlinkLink(path) {
  try { unlinkSync(path); } catch (error) { if (codeOf(error) !== "ENOENT") rmdirSync(path); }
}
