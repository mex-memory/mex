import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkoutOn } from "../controls/index.js";
import { gitMissSentence, runGit as runSharedGit } from "../git-run.js";
import type { CheckoutRow, ProjectRow, RecordWriter } from "../record/index.js";
import { withGitCheckout } from "../record/git-checkout.js";
import { projectIdentity, realPath, UnresolvedProject, type GitRunner, type KnownRepository, type ProjectIdentity } from "../record/project.js";

export interface TurnOnResult {
  projectId: string;
  checkout: CheckoutRow;
  /** True when this run registered the checkout `mex` ran in. */
  registered: boolean;
  /** Other worktrees of the repository this run registered. */
  worktrees: number;
  /** Set when the other checkouts could not be listed. This checkout is still registered. */
  note?: string;
}

const runGit: GitRunner = (directory, args, timeoutMs = 1500) => withGitCheckout(directory, (checkout) =>
  checkout.rewrite(execFileSync("git", ["-C", checkout.path, ...args], {
    encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  })).trim());

const MAX_WORKTREES = 256;

/** Worktree paths from `git worktree list --porcelain`, without bare or prunable entries. */
export function parseWorktrees(porcelain: string): string[] {
  const paths: string[] = [];
  for (const record of porcelain.split(/\r?\n\r?\n/u)) {
    const lines = record.split(/\r?\n/u);
    const path = lines.find(line => line.startsWith("worktree "))?.slice("worktree ".length);
    if (!path || lines.some(line => line === "bare" || line.startsWith("prunable"))) continue;
    paths.push(path);
    if (paths.length >= MAX_WORKTREES) break;
  }
  return paths;
}

/** What `mex` already learned about the repository, so turning it on doesn't ask git again. */
export interface KnownPlace extends KnownRepository {
  /** The `.git` folder every worktree shares; without a `worktrees` folder in it there are no others. */
  commonDir?: string;
}

/**
 * The yes for a repository: register the checkout `mex` ran in and every other
 * worktree git lists. An existing registration keeps its state, so a checkout
 * someone turned off with `mex off` stays off.
 */
export function turnOnRepository(writer: RecordWriter, root: string, git: GitRunner = runGit, known: KnownPlace = {}): TurnOnResult {
  const existing = writer.checkout(root);
  let project: ProjectRow;
  let registered = false;
  if (existing && !existing.provisional) project = writer.project(existing.project_id)!;
  else {
    const identity = projectIdentity(root, git, known);
    if (identity.kind === "unknown") {
      // Keep a provisional id. A checkout that was never registered gets no guessed one.
      if (!existing) throw new UnresolvedProject(identity, "turn it on");
      project = writer.project(existing.project_id)!;
    } else {
      project = writer.register(identity);
      registered = true;
    }
  }
  const checkout = writer.checkout(root)!;
  // Setup in a disabled checkout reports that it is off. It must not
  // silently enable discovery and capture in a newly created worktree.
  if (!checkoutOn(checkout)) return { projectId: project.id, checkout, registered, worktrees: 0 };
  let worktrees = 0;
  let listed: string[] = [];
  // Git keeps each linked worktree under <common dir>/worktrees; with none there, skip the git start.
  const linked = known.commonDir === undefined || existsSync(join(known.commonDir, "worktrees"));
  let note: string | undefined;
  if (linked) {
    // Patient: a 1.5s miss must not drop the other checkouts without saying so.
    const result = runSharedGit({ args: ["-C", root, "worktree", "list", "--porcelain"], maxBuffer: 4 * 1024 * 1024 });
    if (result.kind === "ok") listed = parseWorktrees(result.stdout);
    else if (result.kind === "unanswered") note = "Git didn't finish, so MEX didn't list the other checkouts of this repo. They'll be added the next time you run this.";
    else if (result.kind === "exit" && /is not a git command|unknown option/i.test(result.stderr)) note = undefined;
    else note = gitMissSentence(result, "list the other checkouts of this repo");
  }
  for (const path of listed) {
    let real: string;
    try { if (!existsSync(path)) continue; real = realPath(path); } catch { continue; }
    if (real === checkout.path) continue;
    const row = writer.db.prepare("SELECT * FROM checkouts WHERE path=?").get(real) as unknown as CheckoutRow | undefined;
    if (row && !row.provisional) continue;
    try {
      const identity: ProjectIdentity = projectIdentity(real, git);
      if (identity.kind === "unknown") continue;
      writer.register(identity);
      worktrees++;
    } catch { /* one unreadable worktree doesn't stop the yes */ }
  }
  return { projectId: project.id, checkout: writer.checkout(root)!, registered, worktrees, ...(note ? { note } : {}) };
}
