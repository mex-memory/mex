/**
 * Guarded reads and writes of `.mex/handoffs/<slug>.md`. Inspection never
 * writes. Mutation runs under an exclusive lock folder, publishes only with
 * no-clobber links, and claims an existing file before discarding it.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import { join, resolve } from "node:path";
import { gitMissingSentence, gitRefusedSentence, gitSlowSentence, runGit, type GitResult } from "../git-run.js";
import { absolutePath, realPath, type GitRunner } from "../record/project.js";
import { knowledgeProject, type KnowledgeOptions, type KnowledgeProject } from "./context.js";
import { KnowledgeError } from "./contract.js";
import { readEntryRevision } from "./files.js";
import { parseHandoff, wellFormed } from "./handoff-format.js";

const PARTS = [".mex", "handoffs"];
const DIR = PARTS.join("/");
const LOCK = ".handoff.lock";
const HEADS = "refs/heads/";
/** Same bound as parseHandoff. */
const MAX_BYTES = 16 << 10;
/** Edge whitespace as parseHandoff sees it: JavaScript's \s plus U+0085. */
const PADDED = /^[\s\x85]|[\s\x85]$/u;
const REDIRECTS = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_IMPLICIT_WORK_TREE",
  "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]);

function fail(code: string, message: string): never { throw new KnowledgeError(code, message); }
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fold = (name: string) => name.normalize("NFKC").toUpperCase().toLowerCase();
/** The exact name as a JSON string; hidden, bidirectional and line-breaking characters are escaped too. */
const quoted = (name: string) => JSON.stringify(name).replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu,
  char => char.split("").map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
function stale(path: string, what: string): never {
  fail("STALE_HANDOFF", `${what} changed since ${path} was checked. MEX left it alone; run mex handoff again.`);
}

// ── Git ──

/**
 * The checkout is the one named by path; inherited Git locations never apply.
 * As in native/capture/git.go, Git reads the objects it stores, ignoring replace
 * refs, and never fetches a missing object or prompts for credentials.
 */
export function handoffGitEnv(): NodeJS.ProcessEnv {
  const fixed: Record<string, string> = { GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C" };
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toUpperCase();
    if (!REDIRECTS.has(name) && !Object.hasOwn(fixed, name)) env[key] = value;
  }
  return { ...env, ...fixed };
}

/** Every Git read in this file; `timeoutMs` asks for a single bounded look. */
function readGit(root: string, args: string[], maxBuffer = 4 << 20, timeoutMs?: number): GitResult {
  return runGit({ args: ["-C", root, ...args], maxBuffer, env: handoffGitEnv(), ...(timeoutMs === undefined ? {} : { mode: "once" as const, timeoutMs }) });
}

/** Whether Git ignores `path`. A failed read counts as no: the answer only shapes advice after a write. */
export function handoffIgnored(root: string, path: string): boolean {
  return readGit(root, ["check-ignore", "-q", "--", path]).kind === "ok";
}

const projectGit: GitRunner = (directory, args, timeoutMs = 1500) => {
  const result = readGit(directory, args, 4 << 20, timeoutMs);
  if (result.kind === "ok") return result.stdout.trim();
  if (result.kind === "exit") throw Object.assign(new Error(result.stderr || `git exited ${result.status}`), { status: result.status, stderr: result.stderr });
  throw Object.assign(new Error(result.stderr || "git did not answer"), { code: result.kind === "missing" ? "ENOENT" : "ETIMEDOUT", stderr: result.stderr });
};

export function handoffProject(options: KnowledgeOptions): KnowledgeProject {
  return knowledgeProject({ ...options, git: projectGit });
}

function ask(root: string, ...args: string[]) { return askBounded(64 << 20, root, ...args); }
function askBounded(maxBuffer: number, root: string, ...args: string[]): Extract<GitResult, { kind: "ok" | "exit" }> {
  const result = readGit(root, args, maxBuffer);
  if (result.kind === "unanswered") fail("GIT_SLOW", gitSlowSentence("change the handoff"));
  if (result.kind === "missing") fail("GIT_SLOW", gitMissingSentence("change the handoff"));
  return result;
}
function refused(result: { status: number; stderr: string }): never {
  return fail("GIT_FAILED", gitRefusedSentence(result.stderr || `git exited ${result.status}`, "change the handoff"));
}
function answer(root: string, ...args: string[]): string {
  const result = ask(root, ...args);
  return result.kind === "ok" ? result.stdout : refused(result);
}
function line(out: string): string {
  if (!out.endsWith("\n") || out.length < 2) fail("GIT_FAILED", "Git gave an unexpected answer, so MEX didn't change the handoff.");
  return out.slice(0, -1);
}
function records(out: string): string[] {
  if (!out) return [];
  if (!out.endsWith("\0")) fail("GIT_FAILED", "Git gave an incomplete index listing, so MEX didn't change the handoff.");
  return out.slice(0, -1).split("\0");
}

function validBranch(root: string, name: unknown): name is string {
  if (typeof name !== "string" || !name || name.startsWith("-") || PADDED.test(name) || /[\p{Cc}\uFFFD]|@\{/u.test(name) || !wellFormed(name)) return false;
  const result = ask(root, "check-ref-format", `${HEADS}${name}`);
  if (result.kind === "ok") return true;
  return result.status === 1 ? false : refused(result);
}
function checkBranch(root: string, name: unknown): string {
  if (!validBranch(root, name)) fail("INVALID_INPUT", `${JSON.stringify(String(name))} is not a valid branch name.`);
  return name;
}

/** The checked-out branch, exactly as Git stores it; null when HEAD is detached. */
function currentBranch(root: string, noBranch?: string): string | null {
  // --no-recurse reads HEAD's own target, as the hook does.
  const result = ask(root, "symbolic-ref", "--quiet", "--no-recurse", "HEAD");
  if (result.kind === "exit") {
    if (result.status === 1) return null;
    if (noBranch && /not a git repository/iu.test(result.stderr)) fail("NO_BRANCH", noBranch);
    return refused(result);
  }
  const ref = line(result.stdout);
  if (!ref.startsWith(HEADS)) fail("NO_BRANCH", noBranch ?? "HEAD does not point at a local branch; check one out first.");
  return ref.slice(HEADS.length);
}

/** The folder the command started in must still belong to the checkout at `root`. */
function checkRoot(root: string, start: string): void {
  let top: string;
  try {
    if (realPath(root) !== root) fail("UNSAFE_PATH", `${root} is not the checkout's resolved folder.`);
    realPath(start);
    top = realPath(line(answer(start, "rev-parse", "--show-toplevel")));
  } catch (error) {
    if (error instanceof KnowledgeError) throw error;
    return fail("UNSAFE_PATH", `Cannot resolve the checkout for ${start}: ${reason(error)}`);
  }
  if (top !== root) fail("UNSAFE_PATH", `${start} is in the Git checkout at ${top}, which is not ${root}. MEX left the handoff alone.`);
}

/** Case aliases in the index collide only where the volume folds case. */
function foldsCase(root: string): boolean {
  if (process.platform === "win32" || process.platform === "darwin") return true;
  try { return sameId(lstatSync(join(root, ".git"), { bigint: true }), lstatSync(join(root, ".GIT"), { bigint: true })); }
  catch { return false; }
}

interface IndexEntry { readonly mode: string; readonly oid: string; }

/** The index entry for `path` alone. Conflicts, clashing paths and non-files stop here. */
function indexed(root: string, path: string): IndexEntry | null {
  const spec = `:(literal${foldsCase(root) ? ",icase" : ""})${path}`;
  let found: IndexEntry | null = null;
  for (const record of records(answer(root, "ls-files", "--stage", "-z", "--", spec))) {
    const match = /^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t([^\0]+)$/u.exec(record);
    if (!match) return fail("GIT_FAILED", "Git gave an unexpected index listing, so MEX didn't change the handoff.");
    const [, mode, oid, stageOf, entry] = match;
    if (stageOf !== "0") fail("GIT_CONFLICT", `${JSON.stringify(entry)} has an unresolved merge conflict in the Git index. Resolve it, then run mex handoff again.`);
    // Another spelling of the path, or a folder where the file belongs.
    if (entry !== path || found) fail("GIT_CONFLICT", `The Git index path ${JSON.stringify(entry)} conflicts with ${path}. MEX left both alone; resolve that path in Git first.`);
    if (mode !== "100644" && mode !== "100755") fail("UNSAFE_PATH", `${path} is not a plain file in the Git index (mode ${mode}). MEX left it alone; resolve that path in Git first.`);
    found = Object.freeze({ mode, oid });
  }
  return found;
}

/** The staged copy must be a v1 handoff of the same branch; its text may differ from the working copy. */
function checkStaged(root: string, oid: string, branch: string, path: string): void {
  const shown = `The staged Git copy of ${path}`;
  const result = askBounded(MAX_BYTES, root, "cat-file", "blob", oid);
  if (result.kind === "exit") {
    if (result.status === -1 || Buffer.byteLength(result.stdout) >= MAX_BYTES) invalid(shown, "it is larger than 16 KiB");
    refused(result);
  }
  const content = result.stdout;
  // Git's output is decoded leniently; only the blob id tells a real U+FFFD from invalid UTF-8.
  if (content.includes("\uFFFD")) {
    const bytes = Buffer.from(content, "utf8");
    const id = createHash(oid.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (id !== oid) invalid(shown, "it is not valid UTF-8");
  }
  owner(root, content, branch, shown, true);
}

// ── Files ──

interface FileState { readonly dev: bigint; readonly ino: bigint; readonly size: bigint; readonly mtimeNs: bigint; readonly ctimeNs: bigint; readonly revision: string; }
type Id = { readonly dev: bigint; readonly ino: bigint };

export interface HandoffState {
  readonly root: string; readonly branch: string;
  /** The checked-out branch when inspected; null when detached. */
  readonly head: string | null;
  readonly path: string; readonly file: string;
  /** root, .mex and .mex/handoffs; null when absent. */
  readonly parents: readonly (Id | null)[];
  readonly existing: FileState | null;
  readonly tracked: boolean;
  readonly index: IndexEntry | null;
  readonly verifyRoot: () => void;
  readonly pathFor: (branch: string) => string;
}

function look(path: string): BigIntStats | undefined {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) {
    if (errno(error) === "ENOENT") return undefined;
    return fail("UNREADABLE_HANDOFF", `Cannot inspect ${path} (${errno(error) ?? reason(error)}). MEX left it alone.`);
  }
}
const sameId = (a: Id | null | undefined, b: Id | null | undefined) => a && b ? a.dev === b.dev && a.ino === b.ino : !a && !b;
const sameFile = (a: FileState | null, b: FileState | null, claimed = false) => a && b
  ? sameId(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.revision === b.revision && (claimed || a.ctimeNs === b.ctimeNs)
  : !a && !b;
const idOf = (stat: Id): Id => Object.freeze({ dev: stat.dev, ino: stat.ino });

/** The entry named exactly `name`; another spelling of it is refused. */
function entry(dir: string, name: string, shown: string): BigIntStats | undefined {
  let names: string[];
  try { names = readdirSync(dir); }
  catch (error) { return fail("UNREADABLE_HANDOFF", `Cannot list ${dir} (${errno(error) ?? reason(error)}). MEX left it alone.`); }
  const alias = names.find(other => other !== name && fold(other) === fold(name));
  if (alias !== undefined) fail("UNSAFE_PATH", `${quoted(alias)} in ${dir} differs from ${shown} only by letter case. MEX left it alone. Preserve it, or make a backup and inspect it first; only then rename it yourself.`);
  const stat = look(join(dir, name));
  if (stat && !names.includes(name)) fail("UNSAFE_PATH", `${shown} resolves through another name or just appeared. MEX left it alone.`);
  return stat;
}

function folder(path: string, stat: BigIntStats, shown: string): Id {
  let actual: string | undefined;
  try { actual = realPath(path); } catch { /* reported below */ }
  if (!stat.isDirectory() || stat.isSymbolicLink() || actual !== absolutePath(path)) fail("UNSAFE_PATH", `${shown} is not a plain folder.`);
  return idOf(stat);
}

function parentsOf(root: string): (Id | null)[] {
  const top = look(root);
  if (!top) return fail("UNSAFE_PATH", `${root} no longer exists.`);
  const parents: (Id | null)[] = [folder(root, top, root)];
  let dir = root;
  for (const part of PARTS) {
    const stat = parents[parents.length - 1] ? entry(dir, part, DIR) : undefined;
    dir = join(dir, part);
    parents.push(stat ? folder(dir, stat, DIR) : null);
  }
  return parents;
}
function guardParents(root: string, parents: readonly (Id | null)[]): void {
  const now = parentsOf(root);
  if (now.some((id, i) => !sameId(id, parents[i]))) stale(DIR, `The folder ${join(root, DIR)}`);
}

const lockBusy = (lock: string): never => fail("HANDOFF_LOCKED",
  `${lock} exists: another mex handoff is running or was interrupted. MEX left it alone. If none is running, inspect that folder, move any saved handoff in it somewhere safe, then remove the folder and try again.`);

function invalid(path: string, problem: string): never {
  fail("INVALID_HANDOFF", `${path} is not a valid handoff: ${problem}. MEX left it untouched; inspect it and move or fix it yourself.`);
}

/**
 * The other branch may share this file name, or its handoff may be misplaced here,
 * so the advice concerns only this file and never sends the user to act on `found`.
 */
function owner(root: string, content: string, branch: string, path: string, staged = false): void {
  if (content.startsWith("\uFEFF")) invalid(path, "it starts with a byte order mark");
  const parsed = parseHandoff(content);
  if ("problem" in parsed) invalid(path, parsed.problem);
  const found = parsed.fields.branch;
  if (found === branch) return;
  if (!validBranch(root, found)) invalid(path, "its branch is invalid");
  const clash = `${path} records its owner as branch ${quoted(found)}, which differs from the requested branch ${quoted(branch)}. MEX left the original untouched.`;
  if (staged) fail("HANDOFF_COLLISION", `${clash} Preserve that staged copy as it is. To reconcile this path in the Git index, first make a backup of the staged copy and inspect its contents; only after that backup and inspection, update the index entry yourself and run mex handoff again.`);
  fail("HANDOFF_COLLISION", `${clash} Preserve this file in place. To use this path, first make a backup of the file and inspect its contents; only after that backup and inspection, move the file aside to an unused location and run mex handoff again.`);
}

export function checkNewHandoff(content: string, branch: string): void {
  const parsed = parseHandoff(content);
  if ("problem" in parsed) fail("INVALID_HANDOFF", `The new handoff is not valid: ${parsed.problem}. Nothing was written.`);
  if (parsed.fields.branch !== branch) fail("INVALID_HANDOFF", "The new handoff names another branch. Nothing was written.");
}

/** `links` is 2 only while a staged handoff is also linked at its published path. */
function readFile(file: string, path: string, before = look(file), links = 1n): { state: FileState; content: string } {
  if (!before) return stale(path, "The file");
  if (!before.isFile() || before.isSymbolicLink()) fail("UNSAFE_PATH", `${path} is not a plain file.`);
  if (before.nlink !== links) fail("UNSAFE_PATH", `${path} has ${links === 1n ? "other" : "unexpected"} hard links. MEX left it alone.`);
  let found;
  try { found = readEntryRevision(file, MAX_BYTES); }
  catch (error) {
    const code = error instanceof KnowledgeError ? error.code : "UNREADABLE_HANDOFF";
    return fail(code, `Cannot read ${path} (${reason(error).replace(/\.$/u, "")}). MEX left it untouched.`);
  }
  const after = look(file);
  if (!found || !after || !after.isFile() || after.nlink !== links || !sameId(before, after) || before.size !== after.size
    || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || BigInt(found.size) !== after.size) {
    return stale(path, "The file");
  }
  // The reader drops a leading BOM; the hook would not accept one.
  if (Buffer.byteLength(found.content, "utf8") !== found.size || found.content.startsWith("\uFEFF")) invalid(path, "it starts with a byte order mark");
  const { dev, ino, size, mtimeNs, ctimeNs } = after;
  return { state: Object.freeze({ dev, ino, size, mtimeNs, ctimeNs, revision: found.revision }), content: found.content };
}

function refuseRecreate(path: string): never {
  fail("GIT_CONFLICT", `${path} is tracked by Git but missing from the working tree (deleted or outside a sparse checkout). MEX left it alone. Commit the deletion, or restore the file by running \`git checkout -- ${path}\` from the repository root, then run mex handoff again.`);
}

/** Names Windows opens as devices, whatever extension follows. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00B9\u00B2\u00B3]) *(?:[.:]|$)/iu;

/** `seen` is the state being revalidated; `closing` lets an absent file stay a no-op. */
function observe(root: string, branch: string, path: string, closing: boolean, seen?: { index: IndexEntry | null; holding: boolean }) {
  // Before anything looks at the file: on Windows that look could open the device.
  if (process.platform === "win32" && path.split(/[\\/]/u).some(part => WINDOWS_DEVICE.test(part))) {
    fail("UNSAFE_PATH", `${path} uses a name Windows reserves for a device, so MEX can't keep a handoff there. MEX left it alone. Use a branch with another name.`);
  }
  const index = indexed(root, path);
  const parents = parentsOf(root);
  const file = join(root, path), dir = join(root, DIR);
  let existing: FileState | null = null;
  if (parents[2]) {
    if (!seen?.holding && look(join(dir, LOCK))) lockBusy(join(dir, LOCK));
    const stat = entry(dir, path.slice(DIR.length + 1), path);
    if (stat) {
      const read = readFile(file, path, stat);
      owner(root, read.content, branch, path);
      existing = read.state;
    }
  }
  if (seen) {
    // An unchanged blob id names the bytes already checked at inspection.
    if (index?.oid !== seen.index?.oid || index?.mode !== seen.index?.mode) stale(path, "The Git index entry");
  } else if (index) {
    checkStaged(root, index.oid, branch, path);
    if (!existing && !closing) refuseRecreate(path);
  }
  guardParents(root, parents);
  return { parents: Object.freeze(parents), file, existing, tracked: index !== null, index };
}

/** Read-only inspection shared by drafting, previewing and closing. */
export function inspectHandoff(options: KnowledgeOptions, project: KnowledgeProject, pathFor: (branch: string) => string,
  noBranch: string, explicit?: string, closing = false): HandoffState {
  const root = project.root;
  const head = currentBranch(root, explicit === undefined ? noBranch : undefined);
  if (explicit === undefined && head === null) fail("NO_BRANCH", noBranch);
  const start = resolve(options.projectPath);
  const verifyRoot = () => checkRoot(root, start);
  verifyRoot();
  if (head !== null) checkBranch(root, head);
  const branch = explicit === undefined || explicit === head ? head! : checkBranch(root, explicit);
  const path = pathFor(branch);
  return Object.freeze({ root, branch, head, path, ...observe(root, branch, path, closing), verifyRoot, pathFor });
}

function guardBranch(state: HandoffState): void {
  if (currentBranch(state.root) !== state.head) stale(state.path, "The checked-out branch");
}
function revalidate(state: HandoffState, parents: readonly (Id | null)[], holding: boolean): void {
  const path = state.pathFor(state.branch);
  if (path !== state.path || join(state.root, path) !== state.file) stale(state.path, "The handoff path");
  state.verifyRoot();
  const now = observe(state.root, state.branch, path, false, { index: state.index, holding });
  if (now.parents.some((id, i) => !sameId(id, parents[i]))) stale(path, `The folder ${DIR}`);
  if (!sameFile(now.existing, state.existing)) stale(path, "The file");
  guardBranch(state);
}

// ── Revision ──

const idParts = (id: Id) => [id.dev.toString(), id.ino.toString()];

/**
 * An opaque revision of one inspected change, for a later invocation to present.
 * As in applyHandoff, `content` undefined means closing.
 */
export function handoffRevision(state: HandoffState, content?: string): string {
  const { root, branch, head, path, parents, existing: file, index } = state;
  const snapshot = JSON.stringify([
    "mex-handoff-v1", content === undefined ? "close" : "write",
    root, parents.map(id => id && idParts(id)), branch, head, path,
    file && [...idParts(file), file.size.toString(), file.mtimeNs.toString(), file.ctimeNs.toString(), file.revision],
    index && [index.mode, index.oid],
    content === undefined ? null : digest(Buffer.from(content, "utf8")),
  ]);
  return `sha256:${digest(Buffer.from(snapshot, "utf8"))}`;
}

/** Refuses anything but the exact form handoffRevision prints. The given text is never echoed. */
export function checkHandoffRevision(expected: unknown): void {
  if (typeof expected !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(expected)) {
    fail("INVALID_INPUT", "--expect needs the exact sha256:<hex> revision that `mex handoff --dry-run` printed. Nothing was changed.");
  }
}

/** When `expected` is given, it must name this very snapshot and change. */
export function expectHandoffRevision(expected: string | undefined, state: HandoffState, content?: string): void {
  if (expected === undefined) return;
  checkHandoffRevision(expected);
  if (expected !== handoffRevision(state, content)) {
    fail("STALE_HANDOFF", `The --expect revision is stale or does not match this change to ${state.path}: the handoff, its checkout or the new content differs from the preview. MEX left it alone; run mex handoff --dry-run again.`);
  }
}

// ── Mutation ──

const unique = () => randomBytes(8).toString("hex");

/** Remove a name inside the lock only while it is still the inode we put there. */
function drop(path: string, id: Id): void {
  const stat = look(path);
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || !sameId(stat, id)) fail("STALE_HANDOFF", `${path} changed unexpectedly.`);
  unlinkSync(path);
}

/** The staged preview: the inode written and the digest of the previewed bytes. */
type Staged = Id & { readonly revision: string };

function expectStaged(file: string, path: string, staged: Staged, links: bigint): void {
  const now = readFile(file, path, look(file), links).state;
  if (!sameId(now, staged) || now.revision !== staged.revision) fail("STALE_HANDOFF", `${path} does not match the previewed handoff.`);
}

/** The claimed file, still owned by the branch and unchanged since `expected`. */
function expectClaimed(claim: string, state: HandoffState, expected: FileState, renamed = false): FileState {
  const read = readFile(claim, state.path);
  owner(state.root, read.content, state.branch, state.path);
  // Renaming updates ctime, so that one field may differ on the first look.
  if (!sameFile(read.state, expected, renamed)) stale(state.path, "The file");
  return read.state;
}

function stage(temp: string, bytes: Buffer, owned: (id: Id) => void): void {
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o644);
  let id: Id;
  try {
    id = idOf(fstatSync(fd, { bigint: true }));
    owned(id);
    for (let offset = 0; offset < bytes.length;) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) fail("HANDOFF_FAILED", "The handoff could not be written completely.");
      offset += written;
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

/** Prove hard links work inside the lock before an existing handoff is moved. */
function probeLink(temp: string, staged: Staged, path: string): void {
  const probe = `${temp}.link`;
  try { linkSync(temp, probe); }
  catch (error) {
    fail("HANDOFF_FAILED", `Cannot replace ${path} safely because hard links are unavailable here (${errno(error) ?? reason(error)}). MEX left it untouched.`);
  }
  const linked = look(probe);
  drop(probe, staged);
  if (linked?.nlink !== 2n) fail("HANDOFF_FAILED", `Cannot replace ${path} safely because hard links are unavailable here. MEX left it untouched.`);
}

function publish(temp: string, staged: Staged, state: HandoffState): void {
  expectStaged(temp, temp, staged, 1n);
  try { linkSync(temp, state.file); }
  catch (error) {
    if (errno(error) === "EEXIST") fail("STALE_HANDOFF", `${state.path} appeared while MEX was writing. MEX left that file untouched; run mex handoff again.`);
    throw error;
  }
}

/** Write `content` over the inspected state, or remove the inspected file when `content` is undefined. */
export function applyHandoff(state: HandoffState, content?: string): string {
  const { root, path, file, existing } = state;
  if (content !== undefined) {
    checkNewHandoff(content, state.branch);
    if (!existing && state.index) refuseRecreate(path);
  } else if (!existing) return file;
  // Touch nothing for a stale draft or another owner's file; the same full check runs again under the lock.
  guardParents(root, state.parents);
  revalidate(state, state.parents, false);

  const parents = [...state.parents];
  let dir = root;
  PARTS.forEach((part, i) => {
    dir = join(dir, part);
    if (parents[i + 1]) return;
    guardParents(root, parents);
    try { mkdirSync(dir); } catch (error) { if (errno(error) === "EEXIST") stale(path, `The folder ${DIR}`); throw error; }
    const stat = look(dir);
    parents[i + 1] = stat ? folder(dir, stat, DIR) : stale(path, `The folder ${DIR}`);
  });

  guardParents(root, parents);
  const lock = join(dir, LOCK);
  try { mkdirSync(lock, { mode: 0o700 }); } catch (error) { if (errno(error) === "EEXIST") lockBusy(lock); throw error; }
  const lockStat = look(lock);
  if (!lockStat) return stale(path, "The handoff lock");
  const lockId = folder(lock, lockStat, lock);
  const guardFolders = () => {
    guardParents(root, parents);
    const stat = look(lock);
    if (!stat || !sameId(folder(lock, stat, lock), lockId)) stale(path, "The handoff lock");
  };
  const guard = () => { guardBranch(state); guardFolders(); };
  const interrupted = (message: string): never => fail("HANDOFF_INTERRUPTED",
    `${message} The lock ${lock} was kept. Inspect it, move any saved handoff somewhere safe, then remove that folder before running mex handoff again.`);

  const temp = join(lock, `new-${unique()}.tmp`);
  let staged: Staged | undefined;
  const unstage = () => { if (staged) { guardFolders(); drop(temp, staged); staged = undefined; } };
  const release = () => { unstage(); guardFolders(); rmdirSync(lock); };
  const abort = (error: unknown): never => {
    try { release(); } catch (cleanup) { return interrupted(`${reason(error)} Cleanup stopped: ${reason(cleanup)}`); }
    throw error;
  };

  const name = path.slice(DIR.length + 1);
  const claim = join(lock, `claimed-${unique()}-${name}`);
  let claimed = false;
  try {
    if (content !== undefined) {
      const bytes = Buffer.from(content, "utf8"), revision = digest(bytes);
      stage(temp, bytes, id => { staged = { ...id, revision }; });
      if (existing) {
        probeLink(temp, staged!, path);
        expectStaged(temp, temp, staged!, 1n);
      }
    }
    revalidate(state, parents, true);
    guardFolders();
    if (existing) {
      if (!sameFile(readFile(file, path).state, existing)) stale(path, "The file");
      if (look(claim)) stale(path, "The handoff lock");
      try { renameSync(file, claim); }
      catch (error) { claimed = true; if (!look(claim)) claimed = false; throw error; }
      claimed = true;
    } else publish(temp, staged!, state);
  } catch (error) {
    if (claimed) return interrupted(`${reason(error)} The previous file may be at ${claim}.`);
    return abort(error);
  }

  const published = () => {
    if (staged) expectStaged(file, path, staged, 2n);
    else if (look(file)) stale(path, "The file");
  };
  const keep: (error: unknown) => never = error => {
    try { unstage(); } catch { /* keep the lock either way */ }
    return interrupted(`${reason(error)} The previous handoff is saved at ${claim}. Compare it with ${file} and recover the version you want to keep from ${claim}.`);
  };

  if (existing) {
    let held: FileState;
    try {
      guard();
      held = expectClaimed(claim, state, existing, true);
      if (staged) publish(temp, staged, state);
      else published();
    } catch (error) {
      let restored = false;
      try {
        guardFolders();
        const saved = look(claim);
        if (saved && saved.isFile() && !saved.isSymbolicLink()) {
          linkSync(claim, file);
          if (!sameId(look(file), saved)) fail("STALE_HANDOFF", `${path} changed during recovery.`);
          drop(claim, saved);
          restored = true;
        }
      } catch { /* the claim stays for recovery */ }
      if (!restored) return keep(new Error(`${reason(error)} MEX could not put the previous file back at ${file}.`));
      return abort(error);
    }
    try {
      guardFolders();
      published();
      // A writer still holding the old file open may have changed it since.
      expectClaimed(claim, state, held);
      unlinkSync(claim);
    } catch (error) { return keep(error); }
  } else {
    try { published(); }
    catch (error) { return interrupted(`${reason(error)} Inspect ${file} before using it.`); }
  }
  try { release(); }
  catch (error) { return interrupted(`${path} was ${content === undefined ? "removed" : "written"}, but cleanup stopped: ${reason(error)}`); }
  return file;
}
