/**
 * Puts a moved personal rule back on an exact exclude path.
 *
 * `info/exclude` can name the file MEX wrote. It cannot name every future
 * `AGENTS.md`: a bare pattern hides a file the person, their agent, or another
 * branch adds, and `git add -A` then leaves it out of the commit. `core.excludesFile`
 * would replace their global ignore list. `skip-worktree` and `assume-unchanged`
 * apply only to tracked index entries. Sparse checkout does not hide untracked
 * files. After a move, the file shows in `git status` until the next MEX touch
 * records its new exact path. A visible extra file is the failure we keep.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { absolutePath, realPath } from "../record/project.js";
import { bindGitCheckout } from "../record/git-checkout.js";
import { openRecord, type RecordWriter } from "../record/index.js";
import { readBoundedTextFile } from "./files.js";
import { GENERATED_MARK } from "./rule-files.js";
import { allowedExcludeLine, excludeFile, LOCAL_MANIFEST, writeExcludeBlockAt } from "./native-write.js";
import { nativeExcludeBlock, EXCLUDE_END } from "./native-journal.js";
import { readSnapshot, snapshotBytes } from "../install/files.js";
import {
  canonicalExcludeLine, commandNeedsPersonalExcludeHeal, decodePatternLine, exactAgentsRel, gitRoot, isSafeRel,
  locatePersonalFile, mexHomeFromEnv, personalExcludeNeedsWork, personalFileHashes, spelledPersonalPath,
} from "./personal-exclude-fast.js";

const GLOB = ["--", ":(glob)**/AGENTS.md", ":(glob)AGENTS.md"];
const SAID = "personal-exclude-said.json";
const PENDING = "personal-exclude-pending.json";
const SAID_LIMIT = 256;
/** Stop reading AGENTS.md files after this long and keep the old paths. A count hid the moved file once a repo had more of them than the cap. */
const SEARCH_BUDGET_MS = 2000;

export interface PersonalExcludeNote { key: string; note: string; }
export interface PersonalExcludeResult { notes: PersonalExcludeNote[]; changed: boolean; }

interface Match { path: string; kind: "untracked" | "ignored" | "staged" | "committed"; }

function contentHash(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** A plain path is left as it is. Anything a shell would split is wrapped so the command pastes as one argument. */
function commandPath(path: string): string {
  if (/^[A-Za-z0-9._/-]+$/u.test(path)) return path;
  return `"${path.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

function noteFor(path: string, kind: "staged" | "committed", hasCommit: boolean): string {
  const shown = commandPath(path);
  // `git restore --staged` compares the index with HEAD. A repository that has
  // never had a commit has nothing to restore from; `git rm --cached` unstages there.
  if (kind === "staged" && hasCommit) return `${path} is a personal rule and it is staged. Unstage it with: git restore --staged -- ${shown}`;
  if (kind === "staged") return `${path} is a personal rule and it is staged. Unstage it with: git rm --cached -- ${shown}`;
  return `${path} is a personal rule and it is already committed. To stop tracking it without deleting the file: git rm --cached -- ${shown}`;
}

function repositoryHasCommit(root: string): boolean {
  try {
    execFileSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", "HEAD"], {
      stdio: "ignore", windowsHide: true, timeout: 2000,
    });
    return true;
  } catch {
    // No HEAD, or Git did not answer. `git rm --cached` still unstages a new file.
    return false;
  }
}

/** Each Git call may take this long. `searchBudgetMs` lets a test raise it. */
function gitList(root: string, args: string[], timeoutMs: number): string[] | undefined {
  const checkout = bindGitCheckout(root, args);
  try {
    const out = checkout.rewrite(execFileSync("git", checkout.args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024,
    }));
    return out.split("\0").filter(Boolean);
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    // `git diff` exits 1 when it found differences. Any other failure leaves the old paths in place.
    if (failed.status === 1) return checkout.rewrite(String(failed.stdout ?? "")).split("\0").filter(Boolean);
    return undefined;
  } finally { checkout.close(); }
}

function gitRel(name: string): string | undefined {
  if (name.includes("\n") || name.includes("\r") || name.includes("\0") || name.includes("\uFFFD")) return undefined;
  if (!isSafeRel(name) || name.split("/").some(part => part.toLowerCase() === ".git")) return undefined;
  return name.endsWith("/AGENTS.md") || name === "AGENTS.md" ? name : undefined;
}

function insideRepo(root: string, rel: string): string | undefined {
  const parts = rel.split("/").slice(0, -1);
  const parent = parts.length ? join(root, ...parts) : root;
  try { if (realPath(parent) !== absolutePath(parent)) return undefined; }
  catch { return undefined; }
  return join(parent, "AGENTS.md");
}

function readAgents(root: string, rel: string): string | undefined {
  const full = insideRepo(root, rel);
  if (!full) return undefined;
  try { return readBoundedTextFile(full, 1024 * 1024); }
  catch { return undefined; }
}

/** Undefined when Git did not answer. An empty list means the search finished. */
function findAgents(root: string, timeoutMs: number): Map<string, Match["kind"]> | undefined {
  const untracked = gitList(root, ["ls-files", "-z", "--others", "--exclude-standard", ...GLOB], timeoutMs);
  const ignored = gitList(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", ...GLOB], timeoutMs);
  const cached = gitList(root, ["ls-files", "-z", "--cached", ...GLOB], timeoutMs);
  const staged = gitList(root, ["diff", "--cached", "--name-only", "-z", "--diff-filter=A", ...GLOB], timeoutMs);
  if (!untracked || !ignored || !cached || !staged) return undefined;
  const found = new Map<string, Match["kind"]>();
  const add = (names: string[], kind: Match["kind"]) => {
    for (const name of names) {
      const rel = gitRel(name);
      if (rel && !found.has(rel)) found.set(rel, kind);
    }
  };
  // Staged and committed win over an untracked listing of the same path.
  add(staged, "staged");
  add(cached, "committed");
  add(untracked, "untracked");
  add(ignored, "ignored");
  return found;
}

function sharedPaths(root: string): Set<string> | undefined {
  let text: string | undefined;
  try { text = readBoundedTextFile(join(root, ".mex", "native.json"), 128 * 1024); }
  catch { return undefined; }
  if (text === undefined) return new Set();
  try {
    const parsed = JSON.parse(text) as { files?: unknown };
    if (!parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) return new Set();
    return new Set(Object.keys(parsed.files));
  } catch { return undefined; }
}

function blockLines(file: string): string[] | undefined {
  let text: string;
  try { text = snapshotBytes(readSnapshot(file, 1024 * 1024))?.toString("latin1") ?? ""; }
  catch { return undefined; }
  const found = nativeExcludeBlock(text);
  if (!found) return undefined;
  const lines: string[] = [];
  for (const row of found[0].split(/\r?\n/u).slice(1)) {
    if (row === EXCLUDE_END) break;
    if (row !== "") lines.push(decodePatternLine(row));
  }
  return lines;
}

function readJsonFile(file: string): unknown {
  const st = lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

function loadSaid(directory: string | undefined): Set<string> {
  if (!directory) return new Set();
  try {
    const parsed = readJsonFile(join(directory, SAID)) as { version?: unknown; said?: unknown } | undefined;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.said)) return new Set();
    return new Set(parsed.said.filter((item): item is string => typeof item === "string").slice(-SAID_LIMIT));
  } catch { return new Set(); }
}

function writeJson(directory: string, name: string, body: unknown): void {
  const file = join(directory, name);
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; }
  const temporary = join(directory, `.${name}.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

function loadPending(directory: string | undefined): PersonalExcludeNote[] {
  if (!directory) return [];
  try {
    const parsed = readJsonFile(join(directory, PENDING)) as { version?: unknown; items?: unknown } | undefined;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items)) return [];
    return parsed.items.flatMap(item => {
      const row = item as { key?: unknown; note?: unknown };
      return typeof row.key === "string" && typeof row.note === "string" ? [{ key: row.key, note: row.note }] : [];
    }).slice(-SAID_LIMIT);
  } catch { return []; }
}

function unlinkPlain(file: string): void {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return;
    unlinkSync(file);
  } catch { /* already gone */ }
}

/** The sentence was shown. Keep it from being said again, and drop it from the queue. */
export function rememberPersonalExclude(directory: string, notes: readonly PersonalExcludeNote[]): void {
  if (!notes.length) return;
  const said = loadSaid(directory);
  for (const note of notes) said.add(note.key);
  try { writeJson(directory, SAID, { version: 1, said: [...said].slice(-SAID_LIMIT) }); } catch { /* a repeat is the safer failure */ }
  const left = loadPending(directory).filter(item => !said.has(item.key));
  try {
    if (left.length) writeJson(directory, PENDING, { version: 1, items: left });
    else unlinkPlain(join(directory, PENDING));
  } catch { /* the next command says the sentence again */ }
}

/** The hook could not show the sentence. The next `mex` command reads this. */
export function parkPersonalExclude(directory: string, notes: readonly PersonalExcludeNote[]): void {
  if (!notes.length) return;
  const said = loadSaid(directory);
  const pending = new Map<string, PersonalExcludeNote>();
  for (const item of loadPending(directory)) if (!said.has(item.key)) pending.set(item.key, item);
  for (const note of notes) if (!said.has(note.key)) pending.set(note.key, note);
  const items = [...pending.values()].slice(-SAID_LIMIT);
  if (!items.length) { unlinkPlain(join(directory, PENDING)); return; }
  try { writeJson(directory, PENDING, { version: 1, items }); } catch { /* the hook still returns the sentence */ }
}

export function takeParkedPersonalExclude(directory: string | undefined): PersonalExcludeNote[] {
  return loadPending(directory).filter(item => !loadSaid(directory).has(item.key));
}

function hashesFor(projectDirectory: string | undefined, root: string): Record<string, string> {
  if (!projectDirectory) return {};
  let text: string | undefined;
  try { text = readBoundedTextFile(join(projectDirectory, LOCAL_MANIFEST), 128 * 1024); }
  catch { return {}; }
  if (!text) return {};
  return personalFileHashes(text, root) ?? {};
}

/**
 * Record the exact path of a personal AGENTS.md that moved inside this repo,
 * drop lines for paths that are gone, and remove a bare name or a re-include.
 * A file that is already staged or committed is named once.
 */
export function healPersonalExclude(root: string, options: {
  projectDirectory?: string;
  writer?: RecordWriter;
  /** Stop the content check after this many milliseconds and keep the old paths. */
  searchBudgetMs?: number;
} = {}): PersonalExcludeResult {
  const resolved = realPath(root);
  const file = excludeFile(resolved);
  if (!file) return { notes: [], changed: false };
  const lines = blockLines(file);
  if (!lines) return { notes: [], changed: false };
  const owned = hashesFor(options.projectDirectory, resolved);
  const keep: string[] = [];
  const missing: string[] = [];
  for (const line of lines) {
    if (line === "AGENTS.md" || line.startsWith("!")) continue;
    const rel = exactAgentsRel(line);
    if (!rel || !Object.hasOwn(owned, rel)) { keep.push(line); continue; }
    if (locatePersonalFile(resolved, rel) === "here") keep.push(line);
    else missing.push(rel);
  }
  const matches = new Map<string, Match>();
  const resolvedMissing = new Set<string>();
  let searched = true;
  if (missing.length) {
    const wanted = new Set<string>();
    for (const rel of missing) {
      const digest = owned[rel];
      if (digest) wanted.add(digest);
    }
    const claim = (rel: string, kind: Match["kind"]) => {
      const text = readAgents(resolved, rel);
      if (!text?.includes(GENERATED_MARK)) return false;
      if (!wanted.has(contentHash(text))) return false;
      if (!matches.has(rel)) matches.set(rel, { path: rel, kind });
      return true;
    };
    // A case-only rename is the same file. Record it even if Git is slow to answer.
    for (const rel of missing) {
      const spelled = spelledPersonalPath(resolved, rel);
      if (spelled && spelled !== rel && claim(spelled, "untracked")) resolvedMissing.add(rel);
    }
    // The budget also bounds each Git call, so a slow machine cannot cut a search short.
    const budget = options.searchBudgetMs ?? SEARCH_BUDGET_MS;
    const found = budget > 0 ? findAgents(resolved, budget) : undefined;
    if (!found) searched = false;
    else {
      const shared = sharedPaths(resolved);
      if (!shared) searched = false;
      else {
        const deadline = Date.now() + budget;
        for (const [rel, kind] of found) {
          if (Date.now() >= deadline) { searched = false; break; }
          if (shared.has(rel)) continue;
          // Git knows when the case-only file is already staged or committed.
          if (matches.has(rel)) { matches.set(rel, { path: rel, kind }); continue; }
          claim(rel, kind);
        }
      }
    }
  }
  const lineFor = (rel: string) => canonicalExcludeLine(rel);
  if (!searched) {
    // Git did not finish. Keep the old exact paths; they hide nothing extra.
    // A case-only path already has its new line, so the old spelling can go.
    for (const rel of missing) {
      const line = lineFor(rel);
      if (!line || resolvedMissing.has(rel) || keep.includes(line)) continue;
      keep.push(line);
    }
  }
  for (const match of matches.values()) {
    const line = lineFor(match.path);
    if (line && !keep.includes(line)) keep.push(line);
  }
  const said = loadSaid(options.projectDirectory);
  const notes: PersonalExcludeNote[] = [];
  const hasCommit = [...matches.values()].some(match => match.kind === "staged") ? repositoryHasCommit(resolved) : true;
  for (const match of [...matches.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (match.kind !== "staged" && match.kind !== "committed") continue;
    const key = `${match.path}\t${match.kind}`;
    if (said.has(key)) continue;
    notes.push({ key, note: noteFor(match.path, match.kind, hasCommit) });
  }
  const next = [...new Set(keep.filter(allowedExcludeLine))].sort();
  const previous = [...lines].filter(allowedExcludeLine).sort();
  const dropped = lines.some(line => !allowedExcludeLine(line));
  const changed = next.join("\n") !== previous.join("\n") || dropped;
  if (changed) writeExcludeBlockAt(file, next, options.writer);
  return { notes, changed };
}

/** What every `mex` command runs. No Git call when the recorded files are still in place. */
/** searchBudgetMs is for tests that must not depend on machine speed. */
export function healPersonalRulesIn(cwd: string, options: { searchBudgetMs?: number } = {}): string[] {
  try {
    if (!commandNeedsPersonalExcludeHeal(cwd)) return [];
    const found = gitRoot(cwd);
    if (!found) return [];
    const root = realPath(found);
    const writer = openRecord({ existingOnly: true });
    try {
      const checkout = writer.checkout(root);
      if (!checkout) return [];
      const projectDirectory = join(writer.location.home, "projects", checkout.project_id);
      const parked = takeParkedPersonalExclude(projectDirectory);
      const fresh = personalExcludeNeedsWork(root, new Set(Object.keys(hashesFor(projectDirectory, root)).filter(path => path === "AGENTS.md" || path.endsWith("/AGENTS.md"))))
        ? healPersonalExclude(root, { projectDirectory, writer, searchBudgetMs: options.searchBudgetMs }).notes : [];
      const seen = new Set<string>();
      const notes = [...parked, ...fresh].filter(note => seen.has(note.key) ? false : (seen.add(note.key), true));
      rememberPersonalExclude(projectDirectory, notes);
      return notes.map(note => note.note);
    } finally { writer.close(); }
  } catch { return []; }
}

/** What the hook runs after a recorded personal file is no longer at its path. */
export function healPersonalRulesRequest(input: string): { notes: PersonalExcludeNote[] } {
  try {
    const request = JSON.parse(input) as { root?: unknown; projectId?: unknown };
    if (typeof request.root !== "string" || !request.root) return { notes: [] };
    const root = realPath(request.root);
    const projectId = typeof request.projectId === "string" && /^[gf]-[a-f0-9]{24}$/u.test(request.projectId)
      ? request.projectId : undefined;
    const writer = openRecord({ existingOnly: true });
    try {
      const projectDirectory = projectId ? join(mexHomeFromEnv(), "projects", projectId) : undefined;
      const notes = healPersonalExclude(root, { projectDirectory, writer }).notes;
      // Park before returning. If the hook cannot show the sentence, the next mex command still can.
      if (projectDirectory) parkPersonalExclude(projectDirectory, notes);
      return { notes };
    } finally { writer.close(); }
  } catch { return { notes: [] }; }
}

const MAX_INPUT = 64 * 1024;

export async function runHealPersonalRules(): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_INPUT) { console.log(JSON.stringify({ notes: [] })); return; }
    chunks.push(buf);
  }
  console.log(JSON.stringify(healPersonalRulesRequest(Buffer.concat(chunks).toString("utf8"))));
}
