import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { AGENT_VARIABLES } from "../../src/repo-start/caller.js";

/**
 * Delete a vitest temp root without following a link.
 * A junction left by a package install points at real files; removing the
 * link drops the install from this root and leaves those files where they are.
 * Anything that cannot be removed stops the walk. One line names the folder
 * and the run still finishes, so a locked file does not fail the suite.
 */
export function releaseTempRoot(root: string): void {
  let info;
  try {
    info = lstatSync(root);
  } catch (error) {
    if (isMissing(error)) return;
    warnLeft(root);
    return;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return;
  try {
    unlinkLinks(root);
    removeRemaining(root);
  } catch {
    warnLeft(root);
  }
}

function unlinkLinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) {
      unlinkSync(full);
      continue;
    }
    if (info.isDirectory()) unlinkLinks(full);
  }
}

function removeRemaining(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) {
      unlinkSync(full);
      continue;
    }
    if (info.isDirectory()) removeRemaining(full);
    else unlinkSync(full);
  }
  rmdirSync(dir);
}

function warnLeft(root: string): void {
  process.stderr.write(`mex-vitest left ${root}\n`);
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** Children and CLI subprocesses inherit one run-local discovery boundary. */
export default function setup(): () => void {
  const keys = ["TMPDIR", "TMP", "TEMP", "GIT_CEILING_DIRECTORIES", "MEX_HOME"] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  // Node and Go resolve the same record paths even when macOS supplies /var via TMPDIR.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-vitest-")));
  for (const key of ["TMPDIR", "TMP", "TEMP"]) process.env[key] = root;
  // Accounting in real fake-agent launches must never open the user's record.
  process.env.MEX_HOME = join(root, "user-home");
  process.env.GIT_CEILING_DIRECTORIES = [root, previous.GIT_CEILING_DIRECTORIES].filter(Boolean).join(delimiter);
  // A suite run from inside an agent must behave as it does in CI: tests that want an agent
  // caller set its variable themselves.
  const agents = Object.fromEntries(AGENT_VARIABLES.map((key) => [key, process.env[key]]));
  for (const key of AGENT_VARIABLES) delete process.env[key];
  return () => {
    for (const [key, value] of Object.entries(agents)) if (value !== undefined) process.env[key] = value;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    releaseTempRoot(root);
  };
}
