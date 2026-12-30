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
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { absolutePath, realPath } from "../record/project.js";
import { bindGitCheckout } from "../record/git-checkout.js";
import { openRecord, type RecordWriter } from "../record/index.js";
import { readBoundedTextFile } from "./files.js";
import { GENERATED_MARK } from "./rule-files.js";
import {
  allowedExcludeLine, evaluateAddedSharedHides, excludeFile, journalOwnsCurrentPersonalFile, LOCAL_MANIFEST, readNativeManifest,
  releaseGeneratedScopeIgnore, retargetGeneratedScopeIgnore, writeExcludeBlockAt,
} from "./native-write.js";
import { changeNativeFile, nativeExcludeBlock, EXCLUDE_END } from "./native-journal.js";
import { readSnapshot, snapshotBytes } from "../install/files.js";
import {
  canonicalExcludeLine, commandNeedsPersonalExcludeHeal, decodePatternLine, exactAgentsRel, generatedIgnoreHides,
  generatedScopeIgnore, gitRoot, isSafeRel, locatePersonalFile, mexHomeFromEnv, personalAgentsState,
  personalAgentsStillHidden, personalExcludeNeedsWork, personalFileHashes, personalPathPresence, rawSha256,
  readGeneratedScopeIgnore, readRegularBytes, readRegularState, scopedIgnoreContained, sharesGitExclude, spelledPersonalPath,
} from "./personal-exclude-fast.js";

const GLOB = ["--", ":(glob)**/AGENTS.md", ":(glob)AGENTS.md"];
const SAID = "personal-exclude-said.json";
const PENDING = "personal-exclude-pending.json";
const SAID_LIMIT = 256;
const UNRESOLVED_KEY = "personal-exclude\tunresolved";
/** Stop reading AGENTS.md files after this long and keep the old paths. A count hid the moved file once a repo had more of them than the cap. */
const SEARCH_BUDGET_MS = 2000;

export interface PersonalExcludeNote { key: string; note: string; }
export interface PersonalExcludeResult { notes: PersonalExcludeNote[]; changed: boolean; partial: boolean; }

interface Match { path: string; kind: "untracked" | "ignored" | "staged" | "committed"; }

function contentHash(bytes: Buffer): string {
  return rawSha256(bytes);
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
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  return join(parent, "AGENTS.md");
}

function readAgents(root: string, rel: string): { kind: "bytes"; bytes: Buffer } | { kind: "missing" | "unknown" | "other" } {
  try {
    const full = insideRepo(root, rel);
    if (!full) return { kind: "other" };
    return readRegularState(full, 1024 * 1024);
  } catch { return { kind: "unknown" }; }
}

function agentsState(root: string, rel: string, digest: string | undefined): ReturnType<typeof personalAgentsState> | "missing" {
  return digest ? personalAgentsState(root, rel, digest) : "missing";
}

/** Latest journal bytes, generated marker, and a regular file. A symlink, edit, or other digest is not ownership. */
function journalOwnsCurrentPersonalAgents(writer: RecordWriter | undefined, root: string, rel: string): boolean {
  if (!writer || (rel !== "AGENTS.md" && !rel.endsWith("/AGENTS.md")) || !isSafeRel(rel)) return false;
  try {
    if (locatePersonalFile(root, rel) !== "here") return false;
    const full = insideRepo(root, rel);
    if (!full || !readRegularBytes(full, 1024 * 1024)) return false;
    return journalOwnsCurrentPersonalFile(writer, root, rel);
  } catch { return false; }
}

/** A stale manifest hash is not an edit when the latest journal still proves these generated bytes. */
function healAgentsState(root: string, rel: string, digest: string | undefined, writer?: RecordWriter): ReturnType<typeof agentsState> {
  const state = agentsState(root, rel, digest);
  if (state === "edited" && journalOwnsCurrentPersonalAgents(writer, root, rel)) return "owned";
  return state;
}

function unhideAgents(root: string, rel: string, originalRel: string, writer?: RecordWriter): boolean {
  if (!rel.endsWith("/AGENTS.md") || !scopedIgnoreContained(root, rel)) return false;
  const current = readGeneratedScopeIgnore(root, rel);
  const expected = current === generatedScopeIgnore(root, originalRel) || current === generatedScopeIgnore(root, rel)
    ? current : undefined;
  if (!expected) return false;
  return releaseGeneratedScopeIgnore(root, rel, expected, writer, undefined, originalRel);
}

/** Release a generated ignore at the recorded path and at the spelling actually on disk. */
function unhideRecordedAgents(root: string, rel: string, writer?: RecordWriter): boolean {
  const actual = spelledPersonalPath(root, rel);
  let changed = false;
  if (actual && actual !== rel) changed = unhideAgents(root, actual, rel, writer) || changed;
  return unhideAgents(root, rel, rel, writer) || changed;
}

function recordedStillHidden(root: string, rel: string): boolean {
  if (personalAgentsStillHidden(root, rel)) return true;
  const actual = spelledPersonalPath(root, rel);
  return !!actual && actual !== rel && personalAgentsStillHidden(root, actual, rel);
}

function unresolvedNote(): PersonalExcludeNote {
  return {
    key: UNRESOLVED_KEY,
    note: "MEX could not finish checking personal rule files. Run mex again.",
  };
}

function mergeHealResults(first: PersonalExcludeResult, retry: PersonalExcludeResult): PersonalExcludeResult {
  const seen = new Set<string>();
  const notes = [...first.notes, ...retry.notes].filter(note => {
    if (!retry.partial && note.key === UNRESOLVED_KEY) return false;
    if (seen.has(note.key)) return false;
    seen.add(note.key);
    return true;
  });
  return { notes, changed: first.changed || retry.changed, partial: retry.partial };
}

function siblingManifests(projectDirectory: string | undefined, root: string): { checkout: string; files: Record<string, string> }[] {
  if (!projectDirectory) return [];
  let parsed;
  try { parsed = readNativeManifest(join(projectDirectory, LOCAL_MANIFEST)); }
  catch { return []; }
  const found: { checkout: string; files: Record<string, string> }[] = [];
  for (const [checkout, files] of Object.entries(parsed.checkouts ?? {})) {
    try { if (realPath(checkout) === root) continue; } catch { continue; }
    if (!sharesGitExclude(root, checkout)) continue;
    found.push({ checkout, files });
  }
  return found;
}

function siblingStillPrivate(siblings: readonly { checkout: string; files: Record<string, string> }[], rel: string, writer?: RecordWriter): boolean {
  if (rel !== "AGENTS.md" && !rel.endsWith("/AGENTS.md")) return false;
  for (const sibling of siblings) {
    const digest = sibling.files[rel];
    if (!digest) continue;
    const state = personalAgentsState(sibling.checkout, rel, digest);
    if (state === "unknown") return true;
    const owned = state === "owned" || (state === "edited" && journalOwnsCurrentPersonalFile(writer, sibling.checkout, rel));
    if (owned && !generatedIgnoreHides(sibling.checkout, rel, rel)) return true;
  }
  return false;
}

function siblingEdited(siblings: readonly { checkout: string; files: Record<string, string> }[], rel: string, writer?: RecordWriter): boolean {
  for (const sibling of siblings) {
    const digest = sibling.files[rel];
    if (!digest || rel !== "AGENTS.md" && !rel.endsWith("/AGENTS.md")) continue;
    if (personalAgentsState(sibling.checkout, rel, digest) === "edited"
      && !journalOwnsCurrentPersonalFile(writer, sibling.checkout, rel)) return true;
  }
  return false;
}

function conflictNote(path: string): PersonalExcludeNote {
  return {
    key: `${path}\tlinked-conflict`,
    note: `${path} is still hidden because a linked worktree keeps a personal rule at that path. Change or remove the edited copy, or give each folder its own Git ignore, then run mex again.`,
  };
}

function visibleSiblingNote(path: string, unknown: boolean): PersonalExcludeNote {
  return {
    key: `${path}\tvisible-sibling`,
    note: unknown
      ? `${path} could be visible. Git didn't finish listing linked worktrees. Run mex again.`
      : `${path} could be visible because a linked worktree already has that file. Change or remove that copy, or give each folder its own Git ignore, then run mex again.`,
  };
}

function recordOwnedMoves(projectDirectory: string | undefined, root: string, moves: ReadonlyMap<string, string>, drop: ReadonlySet<string>, writer: RecordWriter | undefined, snapshotText: string): boolean {
  if (!projectDirectory || (!moves.size && !drop.size)) return false;
  const file = join(projectDirectory, LOCAL_MANIFEST);
  const before = readSnapshot(file, 128 * 1024);
  const currentText = snapshotBytes(before)?.toString("utf8");
  if (!currentText || currentText !== snapshotText) return false;
  let parsed;
  try { parsed = readNativeManifest(file); }
  catch { return false; }
  const hashes = personalFileHashes(currentText, root);
  if (!hashes) return false;
  const nextFiles = { ...hashes };
  for (const path of drop) delete nextFiles[path];
  for (const [from, to] of moves) {
    const digest = hashes[from];
    if (!digest || from === to) continue;
    delete nextFiles[from];
    nextFiles[to] = digest;
  }
  if (Object.keys(hashes).length === Object.keys(nextFiles).length && Object.entries(nextFiles).every(([path, digest]) => hashes[path] === digest)) return false;
  let checkoutKey = root;
  if (parsed.checkouts && !parsed.checkouts[root]) {
    for (const key of Object.keys(parsed.checkouts)) {
      try { if (realPath(key) === root) { checkoutKey = key; break; } } catch { /* that checkout is gone */ }
    }
  }
  const next = parsed.checkouts ? { ...parsed, checkouts: { ...parsed.checkouts, [checkoutKey]: nextFiles } } : { version: 1 as const, files: nextFiles };
  const body = `${JSON.stringify(next, null, 2)}\n`;
  if (Buffer.byteLength(body) > 128 * 1024) return false;
  const again = readSnapshot(file, 128 * 1024);
  if (again.data !== before.data || again.mode !== before.mode) return false;
  const after = { data: Buffer.from(body).toString("base64"), mode: before.data === null ? 0o600 : before.mode };
  try { changeNativeFile(writer, file, before, after, "file"); return true; }
  catch { return false; }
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
  return manifestSnapshot(projectDirectory, root).hashes;
}

function manifestSnapshot(projectDirectory: string | undefined, root: string): { text?: string; hashes: Record<string, string> } {
  if (!projectDirectory) return { hashes: {} };
  let text: string | undefined;
  try { text = readBoundedTextFile(join(projectDirectory, LOCAL_MANIFEST), 128 * 1024); }
  catch { return { hashes: {} }; }
  if (!text) return { hashes: {} };
  return { text, hashes: personalFileHashes(text, root) ?? {} };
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
  const lines = file ? blockLines(file) ?? [] : [];
  if (!file && !options.projectDirectory) return { notes: [], changed: false, partial: false };
  const snapshot = manifestSnapshot(options.projectDirectory, resolved);
  const owned = snapshot.hashes;
  const siblings = siblingManifests(options.projectDirectory, resolved);
  const keep: string[] = [];
  const missing: string[] = [];
  const relocated: string[] = [];
  const unknown: string[] = [];
  const seenMissing = new Set<string>();
  const seenRelocated = new Set<string>();
  const hiddenByExclude = new Set<string>();
  const conflicted = new Set<string>();
  let revealed = false;
  let partial = false;
  let unresolved = false;
  const markMissing = (rel: string) => {
    if (seenMissing.has(rel)) return;
    seenMissing.add(rel);
    missing.push(rel);
  };
  const markRelocated = (rel: string) => {
    if (seenRelocated.has(rel) || seenMissing.has(rel)) return;
    seenRelocated.add(rel);
    relocated.push(rel);
  };
  const keepSharedHide = (rel: string) => siblingStillPrivate(siblings, rel, options.writer);
  const noteConflict = (rel: string) => {
    if (!keepSharedHide(rel)) return false;
    conflicted.add(rel);
    partial = true;
    return true;
  };
  for (const line of lines) {
    if (line === "AGENTS.md" || line.startsWith("!")) continue;
    const rel = exactAgentsRel(line);
    if (!rel || !Object.hasOwn(owned, rel)) {
      // Keep a shared exclude line while a proven linked worktree still owns this path.
      if (rel && keepSharedHide(rel)) { keep.push(line); continue; }
      if (rel && siblingEdited(siblings, rel, options.writer)) continue;
      keep.push(line);
      continue;
    }
    hiddenByExclude.add(rel);
    const state = healAgentsState(resolved, rel, owned[rel], options.writer);
    if (state === "owned") {
      keep.push(line);
      if (siblingEdited(siblings, rel, options.writer)) noteConflict(rel);
      continue;
    }
    if (state === "unknown") {
      unknown.push(rel);
      keep.push(line);
      partial = true;
      unresolved = true;
      continue;
    }
    if (state === "edited") {
      revealed = unhideRecordedAgents(resolved, rel, options.writer) || revealed;
      if (noteConflict(rel)) keep.push(line);
      markRelocated(rel);
      continue;
    }
    markMissing(rel);
  }
  for (const [rel, digest] of Object.entries(owned)) {
    if (rel !== "AGENTS.md" && !rel.endsWith("/AGENTS.md")) continue;
    const state = healAgentsState(resolved, rel, digest, options.writer);
    if (state === "owned") {
      if (!personalAgentsStillHidden(resolved, rel) && !keepSharedHide(rel)) {
        const line = canonicalExcludeLine(rel);
        if (line && !keep.includes(line) && !generatedIgnoreHides(resolved, rel, rel)) keep.push(line);
      }
      continue;
    }
    if (state === "case") { markMissing(rel); continue; }
    if (state === "unknown") {
      if (!unknown.includes(rel)) unknown.push(rel);
      partial = true;
      unresolved = true;
      continue;
    }
    if (state === "edited") {
      if (recordedStillHidden(resolved, rel)) revealed = unhideRecordedAgents(resolved, rel, options.writer) || revealed;
      if (noteConflict(rel)) {
        const line = canonicalExcludeLine(rel);
        if (line && !keep.includes(line)) keep.push(line);
      }
      markRelocated(rel);
      continue;
    }
    markMissing(rel);
  }
  const matches = new Map<string, Match>();
  const resolvedMissing = new Set<string>();
  const claimedFrom = new Map<string, string>();
  let searched = true;
  let foundAgents: Map<string, Match["kind"]> | undefined;
  const digestSources = new Map<string, string[]>();
  const blocked = new Set<string>();
  const searchSources = [...missing, ...relocated];
  if (searchSources.length) {
    for (const rel of searchSources) {
      const digest = owned[rel];
      if (!digest) continue;
      digestSources.set(digest, [...digestSources.get(digest) ?? [], rel]);
    }
    const uniqueFrom = (digest: string) => {
      const sources = digestSources.get(digest) ?? [];
      return sources.length === 1 ? sources[0] : undefined;
    };
    const blockSource = (from: string | undefined) => {
      if (!from) return;
      blocked.add(from);
      partial = true;
      unresolved = true;
    };
    const claim = (rel: string, kind: Match["kind"]) => {
      const found = readAgents(resolved, rel);
      if (found.kind === "unknown") { searched = false; partial = true; unresolved = true; return false; }
      if (found.kind !== "bytes" || !found.bytes.includes(GENERATED_MARK)) return false;
      const digest = contentHash(found.bytes);
      const from = uniqueFrom(digest);
      if (!from) {
        for (const source of digestSources.get(digest) ?? []) blockSource(source);
        return false;
      }
      if (blocked.has(from) || agentsState(resolved, rel, digest) !== "owned") return false;
      if (claimedFrom.has(rel) && claimedFrom.get(rel) !== from) {
        blockSource(from);
        blockSource(claimedFrom.get(rel));
        return false;
      }
      const already = [...claimedFrom.entries()].find(([, source]) => source === from);
      if (already && already[0] !== rel) {
        blockSource(from);
        claimedFrom.delete(already[0]);
        matches.delete(already[0]);
        return false;
      }
      if (!matches.has(rel)) matches.set(rel, { path: rel, kind });
      claimedFrom.set(rel, from);
      return true;
    };
    // A case-only rename is the same file. Record it even if Git is slow to answer.
    for (const rel of searchSources) {
      const located = locatePersonalFile(resolved, rel);
      if (located === "unknown") { partial = true; unresolved = true; continue; }
      const spelled = spelledPersonalPath(resolved, rel);
      if (spelled && spelled !== rel && claim(spelled, "untracked")) resolvedMissing.add(rel);
    }
    // The budget also bounds each Git call, so a slow machine cannot cut a search short.
    const budget = options.searchBudgetMs ?? SEARCH_BUDGET_MS;
    const found = budget > 0 ? findAgents(resolved, budget) : undefined;
    foundAgents = found;
    if (!found) { searched = false; unresolved = true; }
    else {
      const shared = sharedPaths(resolved);
      if (!shared) { searched = false; unresolved = true; }
      else {
        const deadline = Date.now() + budget;
        for (const [rel, kind] of found) {
          if (Date.now() >= deadline) { searched = false; unresolved = true; break; }
          if (shared.has(rel)) continue;
          if (Object.hasOwn(owned, rel) && owned[rel] && agentsState(resolved, rel, owned[rel]) === "owned") continue;
          // Git knows when the case-only file is already staged or committed.
          if (matches.has(rel)) { matches.set(rel, { path: rel, kind }); continue; }
          claim(rel, kind);
        }
      }
    }
  }
  if (!searched) {
    unresolved = searchSources.length > 0 || unresolved;
    for (const [to, from] of [...claimedFrom]) {
      if (resolvedMissing.has(from)) continue;
      claimedFrom.delete(to);
      matches.delete(to);
    }
  }
  if (unknown.length) { partial = true; unresolved = true; }
  const lineFor = (rel: string) => canonicalExcludeLine(rel);
  if (!searched) {
    // Git did not finish. Keep the old exact paths and the old generated ignore.
    // A case-only path already has its new line, so the old spelling can go.
    for (const rel of missing) {
      const line = lineFor(rel);
      if (!line || resolvedMissing.has(rel) || keep.includes(line) || !hiddenByExclude.has(rel)) continue;
      keep.push(line);
    }
  }
  const protectedMoves = new Map<string, string>();
  for (const match of matches.values()) {
    const from = claimedFrom.get(match.path);
    if (!from || blocked.has(from)) continue;
    if (from !== match.path) {
      revealed = retargetGeneratedScopeIgnore(resolved, match.path, from, options.writer) || revealed;
    }
    const destHidden = generatedIgnoreHides(resolved, match.path, match.path) || generatedIgnoreHides(resolved, match.path, from);
    if (!destHidden) {
      const line = lineFor(match.path);
      if (line && !keep.includes(line)) keep.push(line);
    }
    protectedMoves.set(from, match.path);
  }
  // A successful scan in this checkout must not drop a shared exact line another linked worktree still needs.
  for (const rel of [...missing, ...relocated, ...protectedMoves.keys()]) {
    if (!keepSharedHide(rel)) continue;
    const line = lineFor(rel);
    if (line && !keep.includes(line)) keep.push(line);
  }
  let next = [...new Set(keep.filter(line => allowedExcludeLine(line)))].sort();
  const previous = [...lines].filter(allowedExcludeLine).sort();
  const dropped = lines.some(line => !allowedExcludeLine(line));
  const visibleSibling = new Set<string>();
  let unknownSiblings = false;
  const addedHides = next.flatMap(line => {
    if (previous.includes(line)) return [];
    const rel = exactAgentsRel(line);
    return rel ? [rel] : [];
  });
  // A missing hide is restored only after one sibling discovery. An authored
  // or edited linked copy, or an unfinished listing, must not get a new line.
  if (addedHides.length) {
    const gate = evaluateAddedSharedHides(resolved, options.projectDirectory, addedHides, options.writer);
    unknownSiblings = gate.unknown;
    next = next.filter(line => {
      if (previous.includes(line)) return true;
      const rel = exactAgentsRel(line);
      if (!rel || (!gate.unknown && !gate.blocked.has(rel))) return true;
      visibleSibling.add(rel);
      partial = true;
      return false;
    });
  }
  if (file && (next.join("\n") !== previous.join("\n") || dropped) && !writeExcludeBlockAt(file, next, options.writer)) {
    partial = true;
    unresolved = true;
  }
  const verifiedMoves = new Map<string, string>();
  for (const [from, to] of protectedMoves) {
    if (blocked.has(from)) continue;
    const digest = owned[from];
    const state = digest ? agentsState(resolved, to, digest) : "missing";
    if (!digest || state !== "owned" && state !== "case") {
      partial = true;
      unresolved = true;
      continue;
    }
    if (!personalAgentsStillHidden(resolved, to, from) && !generatedIgnoreHides(resolved, to, to)) {
      partial = true;
      unresolved = true;
      continue;
    }
    verifiedMoves.set(from, to);
  }
  if (searched && foundAgents) {
    const shared = sharedPaths(resolved) ?? new Set<string>();
    for (const rel of foundAgents.keys()) {
      if (matches.has(rel) || claimedFrom.has(rel) || shared.has(rel)) continue;
      if (owned[rel] && agentsState(resolved, rel, owned[rel]) === "owned") continue;
      for (const from of searchSources) {
        if (!generatedIgnoreHides(resolved, rel, from)) continue;
        const digest = owned[from];
        if (digest && agentsState(resolved, rel, digest) === "owned") continue;
        if (digest && agentsState(resolved, rel, digest) === "unknown") { partial = true; unresolved = true; continue; }
        revealed = unhideAgents(resolved, rel, from, options.writer) || revealed;
      }
    }
  }
  const claimedSources = new Set(claimedFrom.values());
  const ambiguous = new Set([...digestSources.values()].filter(sources => sources.length > 1).flat());
  for (const rel of ambiguous) blocked.add(rel);
  if (blocked.size) { partial = true; unresolved = true; }
  if (searched) {
    for (const rel of missing) {
      if (verifiedMoves.has(rel) || resolvedMissing.has(rel)) {
        if (verifiedMoves.has(rel) && personalPathPresence(resolved, rel) === "absent") {
          revealed = unhideRecordedAgents(resolved, rel, options.writer) || revealed;
        }
        continue;
      }
      if (claimedSources.has(rel) || blocked.has(rel) || ambiguous.has(rel)) { partial = true; unresolved = true; continue; }
      if (personalPathPresence(resolved, rel) === "absent") {
        revealed = unhideRecordedAgents(resolved, rel, options.writer) || revealed;
      }
    }
    for (const rel of relocated) {
      if (verifiedMoves.has(rel) || resolvedMissing.has(rel) || blocked.has(rel) || ambiguous.has(rel)) continue;
      if (recordedStillHidden(resolved, rel) && !keepSharedHide(rel)) {
        revealed = unhideRecordedAgents(resolved, rel, options.writer) || revealed;
      }
    }
  }
  const drop = new Set<string>();
  if (searched) {
    for (const rel of missing) {
      if (verifiedMoves.has(rel) || resolvedMissing.has(rel) || claimedSources.has(rel) || blocked.has(rel) || ambiguous.has(rel)) continue;
      drop.add(rel);
    }
  }
  const manifestChanged = snapshot.text
    ? recordOwnedMoves(options.projectDirectory, resolved, verifiedMoves, drop, options.writer, snapshot.text)
    : false;
  if ((verifiedMoves.size || drop.size) && snapshot.text && !manifestChanged) { partial = true; unresolved = true; }
  const said = loadSaid(options.projectDirectory);
  const notes: PersonalExcludeNote[] = [];
  const hasCommit = [...matches.values()].some(match => match.kind === "staged") ? repositoryHasCommit(resolved) : true;
  for (const match of [...matches.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const from = claimedFrom.get(match.path);
    if (!from || !verifiedMoves.has(from) && !resolvedMissing.has(from)) continue;
    if (match.kind !== "staged" && match.kind !== "committed") continue;
    const key = `${match.path}\t${match.kind}`;
    if (said.has(key)) continue;
    notes.push({ key, note: noteFor(match.path, match.kind, hasCommit) });
  }
  for (const rel of [...conflicted].sort()) {
    const note = conflictNote(rel);
    if (!said.has(note.key)) notes.push(note);
  }
  for (const rel of [...visibleSibling].sort()) {
    const note = visibleSiblingNote(rel, unknownSiblings);
    if (!said.has(note.key)) notes.push(note);
  }
  const incomplete = partial || (missing.length > 0 || relocated.length > 0) && !searched;
  if (unresolved && incomplete) {
    const note = unresolvedNote();
    if (!said.has(note.key)) notes.push(note);
  }
  const changed = next.join("\n") !== previous.join("\n") || dropped || revealed || manifestChanged;
  return { notes, changed, partial: incomplete };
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
      const owned = Object.fromEntries(Object.entries(hashesFor(projectDirectory, root)).filter(([path]) => path === "AGENTS.md" || path.endsWith("/AGENTS.md")));
      let healed = personalExcludeNeedsWork(root, owned)
        ? healPersonalExclude(root, { projectDirectory, writer, searchBudgetMs: options.searchBudgetMs }) : { notes: [], changed: false, partial: false };
      // An incomplete listing keeps unknown moves and asks the next look to finish them.
      if (healed.partial) {
        const retry = healPersonalExclude(root, { projectDirectory, writer, searchBudgetMs: options.searchBudgetMs });
        healed = mergeHealResults(healed, retry);
      }
      const fresh = healed.notes;
      const seen = new Set<string>();
      const notes = [...parked, ...fresh].filter(note => seen.has(note.key) ? false : (seen.add(note.key), true));
      rememberPersonalExclude(projectDirectory, notes);
      return notes.map(note => note.note);
    } finally { writer.close(); }
  } catch { return []; }
}

/** What the hook runs after a recorded personal file is no longer at its path. */
export function healPersonalRulesRequest(input: string): { notes: PersonalExcludeNote[]; partial: boolean } {
  try {
    const request = JSON.parse(input) as { root?: unknown; projectId?: unknown };
    if (typeof request.root !== "string" || !request.root) return { notes: [], partial: false };
    const root = realPath(request.root);
    const projectId = typeof request.projectId === "string" && /^[gf]-[a-f0-9]{24}$/u.test(request.projectId)
      ? request.projectId : undefined;
    const writer = openRecord({ existingOnly: true });
    try {
      const projectDirectory = projectId ? join(mexHomeFromEnv(), "projects", projectId) : undefined;
      let healed = healPersonalExclude(root, { projectDirectory, writer });
      if (healed.partial) {
        const retry = healPersonalExclude(root, { projectDirectory, writer });
        healed = mergeHealResults(healed, retry);
      }
      // Park before returning. If the hook cannot show the sentence, the next mex command still can.
      if (projectDirectory) parkPersonalExclude(projectDirectory, healed.notes);
      return { notes: healed.notes, partial: healed.partial };
    } finally { writer.close(); }
  } catch { return { notes: [], partial: false }; }
}

const MAX_INPUT = 64 * 1024;

export async function runHealPersonalRules(): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_INPUT) { console.log(JSON.stringify({ notes: [], partial: false })); return; }
    chunks.push(buf);
  }
  console.log(JSON.stringify(healPersonalRulesRequest(Buffer.concat(chunks).toString("utf8"))));
}
