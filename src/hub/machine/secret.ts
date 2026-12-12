import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * The per-home Hub secret. Every session cookie and CSRF token is derived from it, so
 * sessions survive a restart, and replacing the file signs every browser out.
 * Readable by this OS user only. Never logged, never sent anywhere.
 */
export const HUB_SECRET_FILE = "hub-secret";
const SECRET_BYTES = 32;

export interface HubSecret {
  readonly bytes: Buffer;
  /** Changes whenever the file is replaced, so a running Hub notices a sign-out. */
  readonly version: string;
}

export function hubSecretPath(home: string): string {
  return join(home, HUB_SECRET_FILE);
}

/** Read the secret, creating it on first use. Two racing creators agree on one file. */
export function loadHubSecret(home: string): HubSecret {
  const path = hubSecretPath(home);
  const existing = readHubSecret(home);
  if (existing) return existing;
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeSecretFile(temporary, randomBytes(SECRET_BYTES));
  try {
    // link() fails if another process created the secret first; theirs wins.
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    try { unlinkSync(temporary); } catch { /* already gone */ }
  }
  const created = readHubSecret(home);
  if (!created) throw new Error("MEX could not create its sign-in secret.");
  return created;
}

/** Replace the secret: every existing session and bootstrap link stops working. */
export function rotateHubSecret(home: string): HubSecret {
  const path = hubSecretPath(home);
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeSecretFile(temporary, randomBytes(SECRET_BYTES));
  try { renameSync(temporary, path); }
  finally { try { unlinkSync(temporary); } catch { /* already renamed */ } }
  const rotated = readHubSecret(home);
  if (!rotated) throw new Error("MEX could not replace its sign-in secret.");
  return rotated;
}

/** A cheap identity for the file on disk, compared on each request. */
export function hubSecretVersion(home: string): string | undefined {
  try {
    const stat = statSync(hubSecretPath(home), { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  } catch {
    return undefined;
  }
}

/** Read bytes and identity from one handle, including when sign-out races a request. */
export function readHubSecret(home: string): HubSecret | undefined {
  const path = hubSecretPath(home);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (stat.isFile() && stat.size === BigInt(SECRET_BYTES)) {
      const bytes = readFileSync(fd);
      if (bytes.byteLength === SECRET_BYTES) return { bytes, version: `${stat.ino}:${stat.mtimeNs}:${stat.size}` };
    }
    throw new Error(`The MEX sign-in secret at ${path} is damaged. Delete it to sign every browser out and start again.`);
  } finally { closeSync(fd); }
}

function writeSecretFile(path: string, bytes: Buffer): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
