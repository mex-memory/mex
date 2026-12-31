import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { skippedByRule } from "../file-index/discover.js";
import { globToRegExp } from "../file-index/glob.js";
import { backgroundEnvironment } from "../filter/environment.js";
import { containedDirectory } from "../knowledge/files.js";
import { stripHidden } from "../knowledge/gates.js";
import { ruleFormat } from "../knowledge/rule-files.js";
import { safePath } from "./harvest/evidence.js";
import { shortHash } from "../record/project.js";
import { bindGitCheckout } from "../record/git-checkout.js";
import { repositoryFromRemote, type Repository } from "./source.js";

const FILE_READ_MS = 2500;
/**
 * Setup indexes the whole tree while Git reads the remote URL, HEAD, commit
 * counts and the pinned tree listing. On a busy disk
 * those reads take longer than a file-content limit: 2.5s turned "no answer"
 * into "no GitHub remote" on a large repo. 30s still finishes a cold
 * `rev-list --count` while the indexer is running, and a stuck git (prompts
 * are already disabled) cannot hold the offer open for a minute.
 */
export const GIT_METADATA_MS = 30_000;

function commandEnvironment(): NodeJS.ProcessEnv {
  return { ...backgroundEnvironment(), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0",
    GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_TERMINAL_PROMPT: "0" };
}

interface GitFailure { killed?: boolean; signal?: NodeJS.Signals | null; code?: string | number | null; message: string }
interface GitOutput { error?: GitFailure; stdout: string; stderr: string }

/** A spawn that cannot start emits this on a pipe after execFile has already reported the failure. Left alone, it ends the process. */
function quietPipes(child: ChildProcess): void {
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on("error", () => undefined);
}

function git(root: string, executable: string, args: string[], input: string | undefined, limit: number, timeout: number, signal?: AbortSignal): Promise<GitOutput> {
  // Windows cannot start a process whose working folder is past 260 characters,
  // and that failure is an unhandled socket error, not a git exit.
  const bound = executable === "git" ? bindGitCheckout(root, args) : undefined;
  return new Promise(resolve => {
    const child = execFile(executable, bound ? bound.args : args, {
      cwd: bound ? undefined : root, encoding: "utf8", timeout, maxBuffer: limit, signal,
      windowsHide: true, env: commandEnvironment(),
    }, (error, stdout, stderr) => {
      const rewrite = bound?.rewrite ?? ((text: string) => text);
      try {
        resolve({
          error: error ?? undefined, stdout: rewrite(String(stdout ?? "")), stderr: rewrite(String(stderr ?? "")),
        });
      } finally { bound?.close(); }
    });
    quietPipes(child);
    child.stdin?.end(input);
  });
}

export async function command(root: string, executable: string, args: string[], input?: string, limit = 64 << 10,
  timeout = FILE_READ_MS, requireQuiet = false, signal?: AbortSignal): Promise<string | undefined> {
  const result = await git(root, executable, args, input, limit, timeout, signal);
  return result.error || (requireQuiet && result.stderr) ? undefined : result.stdout;
}

/** A bounded Git history read can return complete records from the beginning of a page. */
export async function historyPrefix(root: string, args: string[], limit: number, timeout: number, signal?: AbortSignal):
Promise<{ text: string; truncated: boolean } | undefined> {
  const { error, stdout, stderr } = await git(root, "git", args, undefined, limit, timeout, signal);
  if (!error) return { text: stdout, truncated: false };
  if (!stderr && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error.message.startsWith("stdout ")) {
    return { text: stdout, truncated: true };
  }
  return undefined;
}

/** Get Git's hunk positions even when the blobs were read outside the object store. */
export async function diffText(root: string, before: string, after: string, limit: number): Promise<string | undefined> {
  const scratch = await mkdtemp(join(tmpdir(), "mex-history-")).catch(() => undefined);
  if (!scratch) return undefined;
  const left = join(scratch, "before"), right = join(scratch, "after");
  try {
    await writeFile(left, before, { flag: "wx", mode: 0o600 });
    await writeFile(right, after, { flag: "wx", mode: 0o600 });
    const result = await git(root, "git", ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "diff", "--no-index", "--no-ext-diff", "--no-textconv",
      "--no-color", "--no-renames", "-U0", "--", left, right], undefined, limit, FILE_READ_MS);
    // --no-index exits 1 when there is a difference.
    return !result.stderr && (!result.error || result.error.code === 1) ? result.stdout : undefined;
  } catch { return undefined; }
  finally {
    await Promise.all([unlink(left).catch(() => undefined), unlink(right).catch(() => undefined)]);
    await rmdir(scratch).catch(() => undefined);
  }
}

/** Git answered. `repo` is absent when no unique GitHub or GitLab remote is selected.
 * `unsupported` is a configured origin that is not a review host: do not substitute another remote. */
export type RemoteRead = { ok: true; repo?: Repository; name?: string; ambiguous?: true; unsupported?: true } | { ok: false };

/** A timeout or a git failure is not "no remote". Exit 2 is git saying that remote is not configured. */
function remoteIsMissing(error: GitFailure, stderr: string): boolean {
  if (error.killed || error.signal || error.code === "ETIMEDOUT") return false;
  return Number(error.code) === 2 || /no such remote/i.test(`${stderr}\n${error.message}`);
}

async function remoteUrl(root: string, name: string, signal?: AbortSignal): Promise<{ ok: true; url?: string } | { ok: false }> {
  const result = await git(root, "git", ["remote", "get-url", name], undefined, 64 << 10, GIT_METADATA_MS, signal);
  if (result.error) return remoteIsMissing(result.error, result.stderr) ? { ok: true } : { ok: false };
  const url = result.stdout.trim();
  return url ? { ok: true, url } : { ok: true };
}

async function remoteNames(root: string, signal?: AbortSignal): Promise<string[] | undefined> {
  const listed = await command(root, "git", ["remote"], undefined, 64 << 10, GIT_METADATA_MS, false, signal);
  if (listed === undefined) return undefined;
  return listed.split(/\r?\n/u).map(name => name.trim()).filter(Boolean);
}

/** Alternative remotes are inspected only when origin is missing. */
export const REMOTE_SCAN_LIMIT = 16;

/**
 * Prefer a valid `origin`. A configured origin that is not GitHub or GitLab is
 * unsupported: do not substitute another remote. Only when origin is missing,
 * use the single remaining GitHub or GitLab remote. Two or more alternatives
 * stay unresolved. A long remote list is not scanned.
 */
export async function readRemote(root: string, signal?: AbortSignal): Promise<RemoteRead> {
  const origin = await remoteUrl(root, "origin", signal);
  if (!origin.ok) return { ok: false };
  if (origin.url) {
    const originRepo = repositoryFromRemote(origin.url);
    return originRepo ? { ok: true, repo: originRepo, name: "origin" } : { ok: true, unsupported: true };
  }
  const names = await remoteNames(root, signal);
  if (!names) return { ok: false };
  if (names.length > REMOTE_SCAN_LIMIT) return { ok: true, ambiguous: true };
  const found: Array<{ name: string; repo: Repository }> = [];
  for (const name of names) {
    if (name === "origin") continue;
    const read = await remoteUrl(root, name, signal);
    if (!read.ok) return { ok: false };
    const repo = read.url ? repositoryFromRemote(read.url) : undefined;
    if (repo) found.push({ name, repo });
  }
  if (found.length > 1) return { ok: true, ambiguous: true };
  const only = found[0];
  return only ? { ok: true, repo: only.repo, name: only.name } : { ok: true };
}

export async function origin(root: string): Promise<Repository | undefined> {
  const read = await readRemote(root);
  return read.ok ? read.repo : undefined;
}

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
export async function revision(root: string): Promise<string | undefined> {
  const value = (await command(root, "git", ["rev-parse", "--verify", "HEAD^{commit}"], undefined, 64 << 10, GIT_METADATA_MS))?.trim();
  return value && SHA.test(value) ? value : undefined;
}

export type CheckoutRef = { head: string; branch: string; detached?: undefined } | { head: string; detached: true; branch?: undefined };

/** Branch name, or a detached HEAD, at the current revision. */
export async function checkoutRef(root: string): Promise<CheckoutRef | undefined> {
  const head = await revision(root);
  if (!head) return undefined;
  const branch = (await command(root, "git", ["symbolic-ref", "--quiet", "--short", "HEAD"], undefined, 64 << 10, GIT_METADATA_MS))?.trim();
  return branch ? { head, branch } : { head, detached: true };
}

export function repoPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 300 && !/[\\:*?"<>|\u0000-\u001f\u007f]/u.test(value)
    && value.split("/").every(part => part && !/[. ]$/u.test(part) && ![".git", ".mex"].includes(part.toLowerCase())
      && !/^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part));
}

/** A larger blob is not a contributor doc. `cat-file` over this limit is the same as an unread file. */
export const FILE_BYTES = 96 << 10;
const TREE_ENTRIES = 1_000_000;
// Even a 300-character path with a four-byte encoding plus a SHA-256 header fits.
const TREE_ROW_BYTES = 1_280;
// The gate reads a verification body up to 1 MB. Rule files get the same
// bound and a longer read, so a large AGENTS.md is still compared against.
const RULE_FILE_BYTES = 1 << 20;
const RULE_READ_MS = 10_000;
const STAGED_FILES = 512;
const STAGED_BYTES = 12 << 20;
// Match the native --pattern-check reader's per-file limit.
const PATTERN_FILE_BYTES = 512 << 10;
const PRIVATE_MARKER = /<\s*\/?\s*private\b/iu;

function knowledgePath(path: string): boolean {
  return repoPath(path) && /\.mdx?$/iu.test(path)
    && !path.split("/").some(part => part.startsWith(".") || part === "node_modules")
    && !/^(?:events|inbox|relays|team|workstreams)\//u.test(path)
    && !/^patterns\/(?:index|readme)\.md$/iu.test(path);
}

// SQLite can write a temporary index and still fail to open the immutable
// snapshot if the final path exceeds MAX_PATH. Leave room for the checkout
// digest and snapshot suffix, while keeping all source bytes inside MEX home.
const compactScratch = (home: string) => process.platform === "win32" && home.length > 98;

function scratchPath(home: string, jobId: string, create: boolean, compact = compactScratch(home)): string | undefined {
  if (!/^[a-f0-9-]{36}$/u.test(jobId)) throw new Error("Invalid learning job identity.");
  return containedDirectory(home, compact ? ["lc", shortHash(jobId)] : ["learn-checks", jobId], create);
}

const REMOVAL_BUSY = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

function removalCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/** Staged copies are the review text. Empty them even when the directory itself cannot be removed yet. */
async function scrubStagedText(dir: string): Promise<void> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { await scrubStagedText(path); continue; }
    if (!entry.isFile()) continue;
    try { await writeFile(path, Buffer.alloc(0)); } catch { /* still open */ }
    try { await unlink(path); } catch { /* still open */ }
  }
}

async function dropDirectory(dir: string): Promise<boolean> {
  // Our own handles are already closed. This wait is only the moment a scanner still has the new file.
  const deadline = Date.now() + 400;
  for (;;) {
    try { await rm(dir, { recursive: true, force: true }); return true; } catch (error) {
      const code = removalCode(error);
      if (code === "ENOENT") return true;
      if (!code || !REMOVAL_BUSY.has(code) || Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }
}

/** A file Windows still has open must not fail the job, and must not keep the staged review text. */
async function removeScratch(dir: string): Promise<void> {
  if (await dropDirectory(dir)) return;
  await scrubStagedText(dir);
  await dropDirectory(dir);
}

/** A resumed owner reclaims only the abandoned staging directories for its own job. */
export async function clearLearningChecks(home: string, jobId: string): Promise<void> {
  await clearBatches(scratchPath(home, jobId, false));
  // A previous version may have staged this job under its original UUID.
  if (compactScratch(home)) await clearBatches(scratchPath(home, jobId, false, false));
}

async function clearBatches(root: string | undefined): Promise<void> {
  if (!root) return;
  const entries = await readdir(root, { withFileTypes: true });
  if (entries.length > 16 || entries.some(item => !item.isDirectory() || !/^batch-[A-Za-z0-9]{6}$/u.test(item.name))) {
    throw new Error("Learning's temporary check directory contains unexpected files.");
  }
  for (const item of entries) await removeScratch(join(root, item.name));
  try { await rmdir(root); } catch (error) {
    const code = removalCode(error);
    if (code !== "ENOENT" && !REMOVAL_BUSY.has(code ?? "")) throw error;
  }
}

function gitBytes(root: string, args: string[], input: string, maxBuffer: number): Promise<Buffer | undefined> {
  const bound = bindGitCheckout(root, args);
  return new Promise(resolve => {
    const child = execFile("git", bound.args, {
      encoding: "buffer", timeout: GIT_METADATA_MS, maxBuffer,
      windowsHide: true, env: commandEnvironment(),
    }, (error, stdout: Buffer) => {
      bound.close();
      // Blob bytes are not paths. Rewriting them would change a file that happened to contain the junction's name.
      resolve(error ? undefined : stdout);
    });
    quietPipes(child);
    child.stdin?.end(input);
  });
}

async function blobSizes(root: string, hashes: readonly string[]): Promise<Map<string, number | undefined>> {
  const packed = await gitBytes(root, ["cat-file", "--batch-check"], hashes.join("\n") + "\n", Math.max(1 << 20, hashes.length * 160));
  if (!packed) throw new Error("check");
  const lines = packed.toString("utf8").replace(/\r/gu, "").replace(/\n$/u, "").split("\n");
  if (lines.length !== hashes.length) throw new Error("check");
  const sizes = new Map<string, number | undefined>();
  for (let i = 0; i < hashes.length; i++) {
    const line = lines[i]!;
    const hash = hashes[i]!;
    if (line === `${hash} missing`) { sizes.set(hash, undefined); continue; }
    const match = /^([a-f0-9]+) blob (\d+)$/u.exec(line);
    if (!match || match[1] !== hash) throw new Error("check");
    sizes.set(hash, Number(match[2]));
  }
  return sizes;
}

/** Consume NUL-delimited rows without holding a second copy of the tree in memory. */
async function listTree(root: string, head: string, visit: (row: string) => void): Promise<boolean> {
  const bound = bindGitCheckout(root, ["ls-tree", "-rz", "--full-tree", head]);
  const child = spawn("git", bound.args, {
    stdio: ["ignore", "pipe", "ignore"], timeout: GIT_METADATA_MS,
    windowsHide: true, env: commandEnvironment(),
  });
  quietPipes(child);
  const closed = once(child, "close").then(([code]) => code === 0, () => false);
  const empty = Buffer.alloc(0);
  let tail: Buffer = empty;
  let oversized = false;
  let entries = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(0, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        oversized ||= tail.length + part.length > TREE_ROW_BYTES;
        if (!oversized) {
          tail = tail.length ? Buffer.concat([tail, part]) : part;
        }
        if (end < 0) break;
        if (++entries > TREE_ENTRIES) throw new Error("Tree entry limit reached.");
        if (!oversized) visit(tail.toString("utf8"));
        tail = empty;
        oversized = false;
        start = end + 1;
      }
    }
    return await closed && !tail.length && !oversized;
  } catch {
    child.kill();
    await closed;
    return false;
  } finally {
    bound.close();
  }
}

function parseBatch(buffer: Buffer, hashes: readonly string[]): Map<string, Buffer> {
  const found = new Map<string, Buffer>();
  let offset = 0;
  for (const hash of hashes) {
    const newline = buffer.indexOf(0x0a, offset);
    if (newline < 0) throw new Error("short");
    let header = buffer.toString("utf8", offset, newline);
    if (header.endsWith("\r")) header = header.slice(0, -1);
    offset = newline + 1;
    if (header === `${hash} missing`) continue;
    const match = /^([a-f0-9]+) blob (\d+)$/u.exec(header);
    if (!match || match[1] !== hash) throw new Error("header");
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || offset + size > buffer.length) throw new Error("size");
    const body = Buffer.from(buffer.subarray(offset, offset + size));
    offset += size;
    if (buffer[offset] !== 0x0a) throw new Error("separator");
    offset += 1;
    found.set(hash, body);
  }
  if (offset !== buffer.length) throw new Error("trailing");
  return found;
}

/** Limited to regular files in the consented commit, without consulting the working tree. */
export class PinnedTree {
  constructor(readonly root: string, readonly head: string, private readonly blobs: ReadonlyMap<string, string>,
    private readonly knowledgeBlobs: ReadonlyMap<string, string> = new Map()) {}

  static async open(root: string, head: string): Promise<PinnedTree | undefined> {
    if (!SHA.test(head)) return undefined;
    const blobs = new Map<string, string>();
    const knowledge = new Map<string, string>();
    const listed = await listTree(root, head, row => {
      const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/u.exec(row);
      if (!match || !SHA.test(match[1])) return;
      const [, blob, path] = match;
      if (path.startsWith(".mex/")) {
        const relative = path.slice(5);
        if (knowledgePath(relative)) knowledge.set(relative, blob);
      } else if (repoPath(path)) blobs.set(path, blob);
    });
    return listed ? new PinnedTree(root, head, blobs, knowledge) : undefined;
  }

  has(path: string): boolean { return this.blobs.has(path); }

  paths(): Iterable<string> { return this.blobs.keys(); }

  /** Once per path, even when scopes overlap or two files have identical contents. */
  patternArea(scope: readonly string[]) {
    const globs = scope.map(globToRegExp);
    const blobs: string[] = [];
    const indexScopeMasks: number[] = [];
    for (const [path, blob] of this.blobs) {
      let mask = 0;
      for (const [i, glob] of globs.entries()) if (glob.test(path)) mask |= 1 << i;
      if (mask) {
        blobs.push(blob);
        indexScopeMasks.push(skippedByRule(path) ? 0 : mask);
      }
    }
    return { blobs, scope, indexScopeMasks };
  }

  /** Candidate files only. A matching word is not proof of a declaration. */
  async filesMentioning(identifier: string): Promise<string[]> {
    if (!/^[A-Za-z_$][\w$]{1,79}$/u.test(identifier)) return [];
    const output = await command(this.root, "git", ["grep", "-l", "-z", "-I", "-F", "-w", "--no-textconv", "-e", identifier, this.head, "--"],
      undefined, 256 << 10);
    const prefix = this.head + ":";
    return (output ?? "").split("\0").flatMap(item => item.startsWith(prefix) && this.has(item.slice(prefix.length))
      ? [item.slice(prefix.length)] : []);
  }

  hasWorkflows(): boolean { return [...this.blobs.keys()].some(path => /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path)); }

  async changedSince(path: string, original: string): Promise<boolean> {
    const current = this.blobs.get(path);
    if (!current || !SHA.test(original) || original === this.head) return false;
    const output = await command(this.root, "git", ["--literal-pathspecs", "ls-tree", "-rz", original, "--", path]);
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)\0$/u.exec(output ?? "");
    return !!match && match[2] === path && match[1] !== current;
  }

  docs(): string[] {
    return [...this.blobs.keys()]
      .filter(path => /(?:^|\/)(?:readme|contributing|architecture|development)\.(?:md|rst|adoc)$/iu.test(path)
        || /(?:^|\/)(?:docs?|adr|rfcs?|decisions)\/.+\.(?:md|rst|adoc)$/iu.test(path))
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b, "en"));
  }

  async read(path: string): Promise<string | undefined> {
    return this.readBlob(this.blobs.get(path));
  }

  /**
   * One `cat-file` for many blobs. Heading docs used to open a process per file, which
   * left the offer sitting still. A failed batch falls back to the single-file read so the
   * counts stay the same.
   */
  async readMany(paths: readonly string[]): Promise<Array<string | undefined>> {
    if (!paths.length) return [];
    try {
      return await this.readManyBatch(paths);
    } catch {
      return Promise.all(paths.map(path => this.read(path)));
    }
  }

  private async readManyBatch(paths: readonly string[]): Promise<Array<string | undefined>> {
    const hashes = paths.map(path => this.blobs.get(path));
    const unique = [...new Set(hashes.filter((hash): hash is string => !!hash))];
    if (!unique.length) return paths.map(() => undefined);
    const sizes = await blobSizes(this.root, unique);
    const readable = unique.filter(hash => {
      const size = sizes.get(hash);
      return size !== undefined && size <= FILE_BYTES;
    });
    const bodies = new Map<string, Buffer>();
    let chunk: string[] = [];
    let bytes = 0;
    const take = async () => {
      if (!chunk.length) return;
      const reading = chunk;
      chunk = [];
      bytes = 0;
      const payload = reading.reduce((sum, hash) => sum + (sizes.get(hash) ?? 0), 0);
      const packed = await gitBytes(this.root, ["cat-file", "--batch"], reading.join("\n") + "\n", payload + reading.length * 80 + (1 << 20));
      if (!packed) throw new Error("batch");
      for (const [hash, body] of parseBatch(packed, reading)) bodies.set(hash, body);
    };
    for (const hash of readable) {
      const size = sizes.get(hash) ?? 0;
      if (chunk.length && bytes + size > (8 << 20)) await take();
      chunk.push(hash);
      bytes += size;
    }
    await take();
    return hashes.map(hash => {
      if (!hash) return undefined;
      const body = bodies.get(hash);
      if (body === undefined || body.includes(0)) return undefined;
      return body.toString("utf8");
    });
  }

  // Keep canonical knowledge out of the admissible source and check paths.
  knowledgePaths(): string[] { return [...this.knowledgeBlobs.keys()]; }

  async readKnowledge(path: string): Promise<string | undefined> {
    return this.readBlob(this.knowledgeBlobs.get(path));
  }

  private async readBlob(blob: string | undefined, limit = FILE_BYTES, timeout?: number): Promise<string | undefined> {
    if (!blob) return undefined;
    const content = await command(this.root, "git", ["cat-file", "blob", blob], undefined, limit, timeout);
    return content?.includes("\0") ? undefined : content;
  }

  private async readPatternBlob(path: string, ruleFile: boolean): Promise<Buffer | undefined> {
    const blob = this.blobs.get(path);
    if (!blob || !safePath(path)) return undefined;
    return new Promise(resolve => {
      const bound = bindGitCheckout(this.root, ["cat-file", "blob", blob]);
      const child = execFile("git", bound.args, { encoding: "buffer",
        maxBuffer: ruleFile ? RULE_FILE_BYTES : PATTERN_FILE_BYTES,
        timeout: ruleFile ? RULE_READ_MS : FILE_READ_MS, windowsHide: true, env: commandEnvironment() }, (error, bytes) => {
        bound.close();
        // These bytes stay in the local check tree. The evidence pipeline
        // screens any excerpt separately before sending it to a model.
        resolve(error || bytes.includes(0) || PRIVATE_MARKER.test(stripHidden(bytes.toString("utf8"))) ? undefined : bytes);
      });
      quietPipes(child);
    });
  }

  async lastChanged(path: string): Promise<string | undefined> {
    if (!this.has(path)) return undefined;
    const date = (await command(this.root, "git", ["--literal-pathspecs", "log", "-1", "--format=%cI", this.head, "--", path]))?.trim();
    return date && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : undefined;
  }

  /** The native record-check command needs a directory. Stage only the declared dependencies. */
  async withCheckFiles<T>(home: string, jobId: string, paths: readonly string[], run: (checkout: string) => Promise<T>): Promise<T | undefined> {
    return this.withScratch(home, jobId, async dir => {
      for (const path of new Set(paths)) {
        if (!repoPath(path)) return undefined;
        const content = await this.read(path);
        if (content === undefined) return undefined;
        await stage(dir, path, content);
      }
      return run(dir);
    });
  }

  /**
   * Project the pinned regular files needed by the gate. Live or untracked files never enter it.
   * Rule files come first and are read with the gate's 1 MB bound. A rule file that still can't
   * be staged is reported to `run` instead of failing: the model call has already been paid for.
   */
  async withCheckTree<T>(home: string, jobId: string, paths: readonly string[],
    run: (checkout: string, files: ReadonlySet<string>, unreadRules: readonly string[]) => Promise<T>): Promise<T> {
    return this.stageCheckTree(home, jobId, paths, (checkout, files, unreadRules) => run(checkout, files, unreadRules));
  }

  /** Use the native reader's larger file bound for checks such as the reviewed fix. */
  async withPatternCheckTree<T>(home: string, jobId: string, paths: readonly string[], maxFiles: number,
    run: (checkout: string, files: ReadonlySet<string>, unreadRules: readonly string[]) => Promise<T>): Promise<T> {
    return this.stageCheckTree(home, jobId, paths, run, maxFiles);
  }

  private async stageCheckTree<T>(home: string, jobId: string, paths: readonly string[],
    run: (checkout: string, files: ReadonlySet<string>, unreadRules: readonly string[]) => Promise<T>,
    patternMaxFiles?: number): Promise<T> {
    const rules = [...this.paths()].filter(path => ruleFormat(path));
    const references = [...this.paths()].filter(path =>
      /(?:^|\/)(?:package\.json|pnpm-workspace\.yaml|pyproject\.toml|setup\.cfg|tox\.ini|Cargo\.toml|GNUmakefile|Makefile|(?:build|settings)\.gradle(?:\.kts)?|gradlew)$/iu.test(path)
      || /^(?:\.github\/workflows\/[^/]+|\.gitlab-ci)\.ya?ml$/u.test(path)
      || /^(?:docs\/.*|(?:readme|contributing|agents|claude)(?:[._-][^/]*)?)\.md$/iu.test(path));
    const ruleSet = new Set(rules);
    return this.withScratch(home, jobId, async dir => {
      const staged = new Set<string>();
      const files = [...new Set([...rules, ...paths, ...references])].slice(0, patternMaxFiles ?? STAGED_FILES);
      let bytes = 0;
      for (let offset = 0; offset < files.length && bytes < STAGED_BYTES; offset += 8) {
        const chunk = files.slice(offset, offset + 8);
        const bodies = await Promise.all(chunk.map(async path => {
          if (patternMaxFiles !== undefined) return this.readPatternBlob(path, ruleSet.has(path));
          if (ruleSet.has(path)) return this.readBlob(this.blobs.get(path), RULE_FILE_BYTES, RULE_READ_MS);
          return this.read(path);
        }));
        for (const [i, path] of chunk.entries()) {
          const body = bodies[i];
          if (body === undefined) continue;
          const size = Buffer.byteLength(body);
          if (bytes + size > STAGED_BYTES) continue;
          await stage(dir, path, body);
          staged.add(path);
          bytes += size;
        }
      }
      return run(dir, staged, rules.filter(path => !staged.has(path)));
    });
  }

  private async withScratch<T>(home: string, jobId: string, run: (dir: string) => Promise<T>): Promise<T> {
    // A sibling can remove the empty parent as it finishes. Create the child in the same turn.
    const parent = scratchPath(home, jobId, true)!;
    const dir = mkdtempSync(join(parent, "batch-"));
    try {
      return await run(dir);
    } finally {
      await removeScratch(dir);
      try { rmdirSync(parent); } catch { /* a sibling batch, or a file Windows still has open */ }
    }
  }
}

async function stage(dir: string, path: string, content: string | Buffer): Promise<void> {
  const file = join(dir, path);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, content, { flag: "wx", mode: 0o600 });
}
