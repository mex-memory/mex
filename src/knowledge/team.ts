import { createHash } from "node:crypto";
import { opendirSync } from "node:fs";
import { runGit } from "../git-run.js";
import { join } from "node:path";
import { repositoryRoot } from "../record/project.js";
import { atomicCreateArtifact, atomicReplaceArtifact } from "../team/artifacts/filesystem.js";
import { revisionOf } from "../team/artifacts/revision.js";
import { canonicalFileDiff } from "../team/artifacts/unified-diff.js";
import type { RepoRelativePath } from "../team/contracts/shared.js";
import { ENTRY_KINDS, EntryIdSchema, KNOWLEDGE_LIMITS, KnowledgeError, assertPersonQuote, isLearnedEntry, parseEntry, serializeEntry, type KnowledgeEntry } from "./entry.js";
import { containedDirectory, readEntryFile, readEntryRevision } from "./files.js";
import { gateEntry, gateStoredEntry, sanitizeText, assertNoSecrets } from "./gates.js";
import { entryLabel } from "./labels.js";
import { references, repoFile, type References } from "./references.js";
import type { KnowledgeOptions } from "./store.js";

export interface TeamEntry { level: "team"; label: string; branch: "default" | "branch" | "unknown"; entry: KnowledgeEntry; }
export interface TeamPreview { id: string; path: string; revision: string; before: string | null; after: string; diff: string; }
const ROOT = ".mex/learned";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const rootFor = (options: KnowledgeOptions) => repositoryRoot(options.projectPath);

/** `answered` is false when git timed out, was stopped, or never started. A non-zero exit still answered. */
function gitText(root: string, args: string[], input?: string): { ok: true; stdout: string } | { ok: false; answered: boolean } {
  const result = runGit({ args: ["-C", root, ...args], input, maxBuffer: 2 * 1024 * 1024 });
  if (result.kind === "ok") return { ok: true, stdout: result.stdout };
  // A miss must not fall through to another ref, or the label would name the wrong branch.
  return { ok: false, answered: result.kind === "exit" };
}

function defaultEntries(root: string): Map<string, string> | undefined {
  for (const ref of ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]) {
    const result = gitText(root, ["ls-tree", "-r", "-z", ref, "--", ROOT]);
    // A timeout must not fall through to main: that ref may not be the default branch.
    if (!result.ok && !result.answered) return undefined;
    if (!result.ok) continue;
    return new Map(result.stdout.split("\0").flatMap(line => {
      const match = /^\d+ blob ([a-f0-9]{40,64})\t(.+)$/u.exec(line);
      return match ? [[match[2], match[1]]] : [];
    }));
  }
  return undefined;
}

/**
 * One `git hash-object --stdin-paths` for every path. Git applies the path's
 * eol and attribute clean filter, so a CRLF checkout still matches the blob.
 * Raw working-tree bytes do not, under Git for Windows' default autocrlf.
 */
function storedHashes(root: string, paths: readonly string[]): Map<string, string> | undefined {
  if (!paths.length) return new Map();
  const result = gitText(root, ["hash-object", "--stdin-paths"], `${paths.join("\n")}\n`);
  if (!result.ok) return undefined;
  const lines = result.stdout.split(/\r?\n/u).filter(line => line.length > 0);
  if (lines.length !== paths.length || lines.some(line => !/^[a-f0-9]{40,64}$/u.test(line))) return undefined;
  return new Map(paths.map((path, index) => [path, lines[index]!]));
}

function branchStatus(path: string, baseline: Map<string, string> | undefined, hashes: Map<string, string> | undefined): TeamEntry["branch"] {
  if (!baseline) return "unknown";
  const expected = baseline.get(path);
  if (!expected) return "branch";
  const actual = hashes?.get(path);
  if (!actual) return "unknown";
  return actual === expected ? "default" : "branch";
}

function branchOf(root: string, path: string): TeamEntry["branch"] {
  const baseline = defaultEntries(root);
  if (!baseline) return "unknown";
  if (!baseline.has(path)) return "branch";
  return branchStatus(path, baseline, storedHashes(root, [path]));
}

function teamFiles(root: string): Array<{ id: string; path: string }> {
  const directory = containedDirectory(root, [".mex", "learned"]);
  if (!directory) return [];
  const files: Array<{ id: string; path: string }> = [], ids = new Set<string>();
  let seen = 0;
  const scan = (folder: string, prefix: string, nested = false) => {
    const handle = opendirSync(folder);
    try {
      let child;
      while ((child = handle.readSync())) {
        if (++seen > KNOWLEDGE_LIMITS.entries) throw new KnowledgeError("STORE_LIMIT", "Team entries exceed the directory scan limit.");
        if (child.isSymbolicLink()) throw new KnowledgeError("UNSAFE_STORE", "Team entry storage contains a redirected file or directory.");
        if (child.isDirectory() && !nested && (ENTRY_KINDS as readonly string[]).includes(child.name)) {
          const inner = containedDirectory(root, [".mex", "learned", child.name])!;
          scan(inner, `${prefix}/${child.name}`, true); continue;
        }
        if (!/^mx_[a-z0-9]{6,64}\.md$/u.test(child.name)) continue;
        const id = child.name.slice(0, -3);
        if (ids.has(id)) throw new KnowledgeError("DUPLICATE_ID", "A team entry id appears in more than one file.");
        ids.add(id); files.push({ id, path: `${prefix}/${child.name}` });
      }
    } finally { handle.closeSync(); }
  };
  scan(directory, ROOT);
  return files.sort((a, b) => a.id.localeCompare(b.id));
}

function verifyEvidence(entry: KnowledgeEntry, root: string, typedText?: string): void {
  const { source, evidence } = entry.mex;
  if (source.type === "person" && evidence === "person") {
    if (typedText !== undefined) assertPersonQuote(entry, typedText);
    return;
  }
  if ((source.type === "ci" && evidence === "ci")
    || (["docs", "config", "rule-file"].includes(source.type) && evidence === "docs")) {
    if (source.type === "ci" && !/^\.github\/workflows\/.+\.ya?ml$/u.test(source.ref)) throw new KnowledgeError("TEAM_EVIDENCE", "CI evidence must name a repository workflow.");
    if (!repoFile(root, source.ref)) throw new KnowledgeError("TEAM_EVIDENCE", "Team evidence must name an existing repository source.");
    return;
  }
  if (source.type === "review" && evidence === "review") {
    const pulls = new Set(entry.mex.checks.filter(check => check.kind === "source" && "url" in check.target)
      .map(check => check.kind === "source" && "url" in check.target ? /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/u.exec(check.target.url)?.[0] : undefined).filter(Boolean));
    if (pulls.size >= 2) return;
  }
  throw new KnowledgeError("TEAM_EVIDENCE", "Unconfirmed observations cannot become team entries; use person or repository evidence.");
}

function readAt(root: string, item: { id: string; path: string }, exact = false): { entry: KnowledgeEntry; content: string } | undefined {
  const path = join(root, item.path);
  const stored = exact ? readEntryRevision(path) : undefined;
  const content = exact ? stored?.content : readEntryFile(path);
  if (content === undefined) return undefined;
  const entry = parseEntry(content);
  if (entry.mex.id !== item.id) throw new KnowledgeError("INVALID_ENTRY", "Team entry id does not match its filename.");
  // The safe decoder consumes a BOM; the preview and atomic replacement bind the original bytes.
  return { entry, content: stored && stored.size > Buffer.byteLength(content) ? "\ufeff" + content : content };
}
/** Active claims as written, for save-time comparison. An unreadable file is skipped and counted. */
export function teamClaims(root: string): { entries: KnowledgeEntry[]; invalid: number } {
  let bytes = 0, invalid = 0;
  const entries: KnowledgeEntry[] = [];
  for (const item of teamFiles(root)) {
    let found;
    try { found = readAt(root, item); }
    catch (error) {
      if (!(error instanceof KnowledgeError) || !["INVALID_ENTRY", "ENTRY_TOO_LARGE"].includes(error.code)) throw error;
      invalid++; continue;
    }
    if (!found) continue;
    bytes += Buffer.byteLength(found.content);
    if (bytes > KNOWLEDGE_LIMITS.scanBytes) throw new KnowledgeError("STORE_LIMIT", "Team entries exceed the byte scan limit.");
    if (found.entry.mex.status === "active") entries.push(found.entry);
  }
  return { entries, invalid };
}

/**
 * Tracked team files leave out producer, model and label. They are local
 * provenance, and readers with the older strict schema refuse unknown fields.
 * A learned entry's kept quote is personal too: teammates get the source link
 * and its hash, never the quoted text. Every team write goes through here.
 */
export function teamEntry(input: KnowledgeEntry): KnowledgeEntry {
  const { producer: _producer, model: _model, label: _label, ...source } = input.mex.source;
  if (isLearnedEntry(input.mex)) {
    if (source.type === "person") {
      throw new KnowledgeError("TEAM_EVIDENCE", "A rule learned from your own typed text stays personal: its quote can't be shared.");
    }
    delete source.quote;
  }
  return { ...input, mex: { ...input.mex, source } };
}

export function teamEntries(options: KnowledgeOptions, source?: References): { entries: TeamEntry[]; withheld: number } {
  const root = rootFor(options), files = teamFiles(root);
  if (!files.length) return { entries: [], withheld: 0 };
  const context = source ?? references(root);
  const baseline = defaultEntries(root);
  const hashes = baseline ? storedHashes(root, files.filter(item => baseline.has(item.path)).map(item => item.path)) : undefined;
  const entries: TeamEntry[] = [];
  let bytes = 0, withheld = 0;
  for (const item of files) {
    const found = readAt(root, item);
    if (!found) continue;
    bytes += Buffer.byteLength(found.content);
    if (bytes > KNOWLEDGE_LIMITS.scanBytes) throw new KnowledgeError("STORE_LIMIT", "Team entries exceed the byte scan limit.");
    if (found.entry.mex.status === "retired") continue;
    try {
      const entry = gateStoredEntry(found.entry, context);
      verifyEvidence(entry, root);
      entries.push({ level: "team", label: entryLabel(entry, "team"), branch: branchStatus(item.path, baseline, hashes), entry });
    } catch (error) {
      if (!(error instanceof KnowledgeError) || !["SECRET_FOUND", "TEAM_EVIDENCE", "UNVERIFIED_SOURCE"].includes(error.code)) throw error;
      withheld++;
    }
  }
  return { entries, withheld };
}
export function expandTeam(id: string, options: KnowledgeOptions): TeamEntry | undefined {
  if (!EntryIdSchema.safeParse(id).success) throw new KnowledgeError("INVALID_ID", "Invalid entry id.");
  const root = rootFor(options), item = teamFiles(root).find(item => item.id === id);
  const found = item && readAt(root, item);
  if (!found || found.entry.mex.status !== "active") return undefined;
  const entry = gateStoredEntry(found.entry, references(root));
  verifyEvidence(entry, root);
  return { level: "team", label: entryLabel(entry, "team"), branch: branchOf(root, item!.path), entry };
}

/**
 * Many entries into a throwaway scratch checkout (the upgrade preview), with
 * the same gates as prepareTeamWrite but one identity, reference and folder
 * read for the batch. Never replaces an existing entry; returns each path.
 */
export function writeScratchTeamEntries(inputs: readonly KnowledgeEntry[], options: KnowledgeOptions, context?: References): string[] {
  // The scratch may hold only part of the checkout; the caller passes the references of the whole one.
  const root = rootFor(options);
  context ??= references(root);
  const existing = new Map(teamFiles(root).map(item => [item.id, item]));
  const paths: string[] = [];
  for (const input of inputs) {
    const entry = gateEntry(teamEntry(input), context);
    verifyEvidence(entry, root);
    if (!existing.has(entry.mex.id) && entry.mex.source.type === "person") throw new KnowledgeError("UNVERIFIED_SOURCE", "A new person-sourced team entry requires the actual typed text.");
    const item = existing.get(entry.mex.id), path = item?.path ?? `${ROOT}/${entry.mex.id}.md`;
    const before = item ? readAt(root, item)?.content ?? null : null, after = serializeEntry(entry);
    if (before !== null && before !== after) throw new KnowledgeError("UPGRADE_COLLISION", `An entry already uses ${entry.mex.id}; review it before upgrading.`);
    if (before === null) atomicCreateArtifact(root, path as RepoRelativePath, after);
    paths.push(path);
  }
  return paths;
}

/** Pure preparation: callers must show the exact diff before applying it. */
export function prepareTeamWrite(input: KnowledgeEntry, options: KnowledgeOptions, typedText?: string): TeamPreview {
  const root = rootFor(options), context = references(root);
  const entry = gateEntry(teamEntry(input), context);
  // A person's own note keeps their exact words. A shared entry always passes the
  // write gates, so a change they make holds the share instead of publishing it.
  entry.text = sanitizeText(entry.text, context);
  entry.mex.one_line = sanitizeText(entry.mex.one_line, context);
  if (entry.mex.source.quote) entry.mex.source.quote = sanitizeText(entry.mex.source.quote, context);
  verifyEvidence(entry, root, typedText === undefined ? undefined : sanitizeText(typedText, context));
  const existing = teamFiles(root).find(item => item.id === entry.mex.id);
  const path = existing?.path ?? `${ROOT}/${entry.mex.id}.md`;
  const original = existing && readAt(root, existing, true);
  const before = original?.content ?? null;
  if (original) assertNoSecrets(original.entry);
  if (original?.entry.mex.status === "retired") throw new KnowledgeError("RETIRED_ENTRY", "A retired team entry cannot be restored.");
  if (!before && entry.mex.source.type === "person" && typedText === undefined) throw new KnowledgeError("UNVERIFIED_SOURCE", "A new person-sourced team entry requires the actual typed text.");
  const after = serializeEntry(entry);
  const revision = hash(JSON.stringify({ root, path, before, after }));
  return { id: entry.mex.id, path, revision, before, after, diff: canonicalFileDiff(path as RepoRelativePath, before, after) };
}

export function applyTeamWrite(preview: TeamPreview, expected: string, options: KnowledgeOptions, typedText?: string): TeamEntry {
  const root = rootFor(options);
  const fresh = prepareTeamWrite(parseEntry(preview.after), options, typedText);
  if (fresh.revision !== expected || preview.revision !== expected || fresh.path !== preview.path) throw new KnowledgeError("STALE_PREVIEW", "The entry or proposed change changed; preview it again.");
  try {
    if (fresh.before === null) atomicCreateArtifact(root, fresh.path as RepoRelativePath, fresh.after);
    else atomicReplaceArtifact(root, fresh.path as RepoRelativePath, revisionOf(fresh.before), fresh.after, KNOWLEDGE_LIMITS.entryBytes);
  } catch (error) {
    const code = (error as { problem?: { code?: string } }).problem?.code;
    if (code === "REVISION_CONFLICT") throw new KnowledgeError("STALE_PREVIEW", "The entry changed; preview it again.");
    throw error;
  }
  const entry = parseEntry(fresh.after);
  return { level: "team", label: entryLabel(entry, "team"), branch: branchOf(root, fresh.path), entry };
}
