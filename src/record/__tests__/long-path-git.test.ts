import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { discoverFiles, gitHead } from "../../file-index/discover.js";
import { readRemote, revision } from "../../learn-deeper/git.js";
import { runGit } from "../../git-run.js";
import { listRepositoryFilesAsync } from "../../knowledge/rule-files.js";
import { readGraphGitProvenance } from "../../graph/snapshot.js";
import { inspectRepoState } from "../../graph/status.js";
import { classifyPlace } from "../../repo-start/place.js";
import { turnOnRepository } from "../../repo-start/turn-on.js";
import { openRecord } from "../index.js";
import { projectIdentity, realPath } from "../project.js";

const scratches: string[] = [];
afterEach(() => {
  for (const scratch of scratches.splice(0)) rmSync(scratch, { recursive: true, force: true });
});

function removeJunction(link: string, parent: string): void {
  try { rmdirSync(link); } catch { /* already gone */ }
  try { rmdirSync(parent); } catch { /* not empty: do not follow a junction */ }
}

/** A directory whose path is past Windows' 260-character limit. */
function longDirectory(): { scratch: string; path: string } | undefined {
  const scratch = mkdtempSync(join(tmpdir(), "mex-long-id-"));
  let path = join(scratch, "checkout");
  while (path.length < 300) path = join(path, "a-folder-name-that-makes-the-root-long");
  try { mkdirSync(path, { recursive: true }); } catch {
    rmSync(scratch, { recursive: true, force: true });
    return undefined;
  }
  scratches.push(scratch);
  return { scratch, path };
}

/** Git cannot use the long path as its working folder, so the repo is created through a short junction. */
function git(cwd: string, ...args: string[]): void {
  const prefix = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
  execFileSync("git", [...prefix, ...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
}

/** Git prints `/` on every platform. Compare the checkout, not the slash it chose. */
function sameCheckout(shown: string, root: string): boolean {
  const slash = (value: string) => value.trim().replaceAll("\\", "/").toLowerCase();
  return slash(shown) === slash(root);
}

function gitFailureText(error: unknown): string {
  const err = error as { stderr?: unknown; message?: string };
  const stderr = typeof err.stderr === "string" ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : "";
  return `${stderr}\n${err.message ?? ""}`;
}

/** Skip text when this git cannot use a checkout past 260 characters. Other failures stay a plain skip. */
function longCheckoutSkip(error: unknown): string {
  const text = gitFailureText(error);
  if (!/filename too long|invalid path/i.test(text)) return "Git could not create a repository at this path.";
  let version = "git version unknown";
  try { version = execFileSync("git", ["version"], { encoding: "utf8", windowsHide: true }).trim(); } catch { /* keep the unknown line */ }
  return `${version}: current Git for Windows refuses a checkout past 260 characters even through a junction`;
}

function initRepo(path: string): true | string {
  const run = (cwd: string) => {
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "config", "user.email", "fixture@example.test");
    git(cwd, "config", "user.name", "Fixture");
    writeFileSync(join(path, "README"), "fixture\n");
    mkdirSync(join(path, "src"));
    writeFileSync(join(path, "src", "leaf.ts"), "export const leaf = 1;\n");
    git(cwd, "add", "README", "src/leaf.ts");
    git(cwd, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  };
  if (process.platform !== "win32") {
    try { run(path); return true; } catch (error) { return longCheckoutSkip(error); }
  }
  const parent = mkdtempSync(join(tmpdir(), "mex-git-init-"));
  const link = join(parent, "r");
  try {
    symlinkSync(path, link, "junction");
    run(link);
    return true;
  } catch (error) {
    return longCheckoutSkip(error);
  } finally {
    removeJunction(link, parent);
  }
}

it("gives a checkout past 260 characters its git id, and a non-repo stays a folder", async ({ skip }) => {
  const made = longDirectory();
  if (!made) return skip("This platform cannot create a path this long.");
  const { scratch, path } = made;
  const ready = initRepo(path);
  if (ready !== true) return skip(ready);
  const root = realPath(path);
  const identity = projectIdentity(root);
  expect(identity.kind).toBe("git");
  expect(identity.id.startsWith("g-")).toBe(true);
  expect(identity.id.startsWith("f-")).toBe(false);
  expect(identity.rootPath).toBe(root);
  expect(identity.rootPath.includes("mex-git-")).toBe(false);
  const nested = projectIdentity(join(root, "src"));
  expect(nested).toMatchObject({ kind: "git", id: identity.id, rootPath: root });
  const home = join(scratch, "home");
  mkdirSync(home);
  const place = classifyPlace(join(root, "src"), { home });
  expect(place).toMatchObject({ kind: "git", root, shallow: false });
  if (place.kind === "git") {
    expect(place.root.includes("mex-git-")).toBe(false);
    expect(place.excludeFile).toBe(realPath(join(root, ".git", "info", "exclude")));
    expect(place.commonDir).toBe(realPath(join(root, ".git")));
  }
  const writer = openRecord({ home, isNetwork: () => false });
  try {
    const turned = turnOnRepository(writer, root);
    expect(turned.projectId).toBe(identity.id);
    expect(turned.checkout.path).toBe(root);
    expect(turned.registered).toBe(true);
  } finally { writer.close(); }
  const observed = await inspectRepoState(root, "2026-12-07T00:00:00.000Z");
  expect(observed.complete).toBe(true);
  expect(observed.state.head).toMatch(/^[0-9a-f]{40}$/);
  expect(observed.state.branch).toBe("main");
  expect(observed.diagnostics.some(item => item.code === "GRAPH_REPO_PATH_TOO_LONG")).toBe(false);
  const provenance = readGraphGitProvenance(root);
  expect(provenance).toMatchObject({ branch: "main", head: observed.state.head });
  expect(provenance.unreadable).toBeUndefined();
  const notes = longDirectory();
  if (!notes) return skip("This platform cannot create a path this long.");
  const folder = projectIdentity(notes.path);
  expect(folder.kind).toBe("folder");
  expect(folder.kind).not.toBe("unknown");
  expect(folder.id.startsWith("f-")).toBe(true);
  expect(folder.id).not.toBe(identity.id);
});

it("runGit on a long checkout returns the real path and does not name the junction", async ({ skip }) => {
  const made = longDirectory();
  if (!made) return skip("This platform cannot create a path this long.");
  const ready = initRepo(made.path);
  if (ready !== true) return skip(ready);
  const root = realPath(made.path);
  const result = runGit({ args: ["-C", root, "rev-parse", "--show-toplevel"], mode: "once", timeoutMs: 10_000 });
  expect(result.kind).toBe("ok");
  if (result.kind !== "ok") return;
  expect(sameCheckout(result.stdout, root)).toBe(true);
  expect(result.stdout.includes("mex-git-")).toBe(false);
  expect(result.stderr.includes("mex-git-")).toBe(false);
  const fromFolder = runGit({ args: ["rev-parse", "--show-toplevel"], cwd: root, mode: "once", timeoutMs: 10_000 });
  expect(fromFolder.kind).toBe("ok");
  if (fromFolder.kind !== "ok") return;
  expect(sameCheckout(fromFolder.stdout, root)).toBe(true);
  expect(fromFolder.stdout.includes("mex-git-")).toBe(false);
});

it("lists a long checkout through git and does not name the junction", async ({ skip }) => {
  const made = longDirectory();
  if (!made) return skip("This platform cannot create a path this long.");
  const ready = initRepo(made.path);
  if (ready !== true) return skip(ready);
  const root = realPath(made.path);
  const listed = await listRepositoryFilesAsync(root);
  expect(listed.note).toBeUndefined();
  expect(listed.files).toContain("README");
  expect(listed.files).toContain("src/leaf.ts");
  expect(listed.files.join("\n").includes("mex-git-")).toBe(false);
  const discovered = await discoverFiles(root);
  expect(discovered.via).toBe("git");
  expect(discovered.via).not.toBe("walk");
  expect(discovered.paths).toContain("src/leaf.ts");
  expect(discovered.paths.join("\n").includes("mex-git-")).toBe(false);
  expect(await gitHead(root)).toMatch(/^[0-9a-f]{40}$/u);
});

it("reads a long checkout's remote and revision, and does not die when git cannot start", async ({ skip }) => {
  const made = longDirectory();
  if (!made) return skip("This platform cannot create a path this long.");
  const ready = initRepo(made.path);
  if (ready !== true) return skip(ready);
  const root = realPath(made.path);
  const crashes: string[] = [];
  const onUncaught = (error: Error) => { crashes.push(error.message); };
  process.on("uncaughtException", onUncaught);
  try {
    expect(await readRemote(root)).toEqual({ ok: true });
    expect(await revision(root)).toMatch(/^[0-9a-f]{40}$/u);
    expect(crashes).toEqual([]);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});

it("runGit does not junction a short checkout", () => {
  const scratch = mkdtempSync(join(tmpdir(), "mex-short-git-"));
  scratches.push(scratch);
  git(scratch, "init", "-q", "-b", "main");
  const result = runGit({ args: ["-C", scratch, "rev-parse", "--show-toplevel"], mode: "once", timeoutMs: 10_000 });
  expect(result.kind).toBe("ok");
  if (result.kind !== "ok") return;
  expect(result.stdout.includes("mex-git-")).toBe(false);
});
