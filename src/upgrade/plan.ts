/** Exact upgrade preview. Scratch worktrees never touch the invoking checkout. */
import { existsSync, mkdtempSync, rmdirSync } from "node:fs";
import { gitMissSentence, runGit } from "../git-run.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsDocument } from "../install/settings-document.js";
import { knowledgeProject, type KnowledgeOptions } from "../knowledge/context.js";
import { KnowledgeError, serializeEntry } from "../knowledge/entry.js";
import { assertNoSecrets, commandChecks, gateEntry, hasSecret } from "../knowledge/gates.js";
import { containedDirectory } from "../knowledge/files.js";
import { references } from "../knowledge/references.js";
import { defaultBase, git } from "../knowledge/share-plan.js";
import { localDateStamp } from "../shared/local-date.js";
import { firstLink, removeWorktree } from "../knowledge/share-state.js";
import { writeSharedKnowledgeFiles } from "../knowledge/share.js";
import { writeScratchTeamEntries } from "../knowledge/team.js";
import { upgradeDiff } from "./diff.js";
import { planLegacyCleanup, stockObsoleteDocument, type UpgradeFileChange } from "./cleanup-plan.js";
import { convertLegacy } from "./convert-legacy.js";
import { readLegacyScaffold, type LegacySnapshot } from "./legacy-reader.js";
import { markUpgraded, upgradedRepo } from "./marker.js";
import { addUpgradeWorktree, seedOwnedCheckout } from "./checkout.js";
import { oldAssets, type OldAssets, type UpgradeIssue } from "./local-plan.js";
import { applyChange, digest, readText, safePath } from "./safe-files.js";

/** An entry holds at most this many checks. */
const MAX_CHECKS = 32;

/** Files the upgrade branch may write besides its 0.8 sources (run.ts checks the same set). */
export const OUTPUT = /^(?:\.mex\/(?:AGENTS\.md|SETUP\.md|SYNC\.md|config\.json|sources\.json|native\.json|learned\/(?:[a-z]+\/)?mx_[a-z0-9]{6,64}\.md)|(?:\.agents|\.claude|\.codex)\/skills\/(?:mex-inbox|mex-relay)\/.+|\.claude\/rules\/mex[\w-]*\.md|(?:[^/]+\/)*(?:AGENTS|CLAUDE)\.md)$/u;

export interface UpgradePlan {
  root: string; projectId: string; home: string; head: string; base: string; baseName: string; branch: string; created: string;
  revision: string; ready: boolean; present: boolean;
  /** The repo's tracked config already records the upgrade (a merged upgrade branch): only local leftovers remain. */
  upgraded: boolean;
  /** The branch the checkout is on, when it isn't the default branch the upgrade branch is reviewed against. */
  from?: string;
  /** Complete source inventory, including preserved Inbox/Relay records. */
  sources: Record<string, string>;
  tracked: UpgradeFileChange[]; local: UpgradeFileChange[]; personal: UpgradeFileChange[];
  /** What the checkout held at each tracked path when previewed: a sha256, or null for no file. */
  seen: Record<string, string | null>;
  /** Uncommitted edits to 0.8 files that go on the upgrade branch with the rest. */
  carried: string[];
  assets: OldAssets; issues: UpgradeIssue[]; retained: string[]; entries: Array<{ id: string; level: "team" | "personal"; one_line: string }>;
  diff: string;
  /** Counts-only preview of `.mex/events/decisions.jsonl` when that log exists. */
  log?: UpgradeLogPreview;
}

const LOG_KINDS = ["decision", "note", "risk", "todo"] as const;
type LogKindBucket = typeof LOG_KINDS[number] | "other";
export interface UpgradeLogKindCount {
  rows: number; personal: number; existing: number; write: number; skipped: number; source: number;
}
export interface UpgradeLogPreview {
  path: string; tracked: boolean; complete: boolean; rows: number;
  kinds: Record<LogKindBucket, UpgradeLogKindCount>;
}

function emptyKindCount(): UpgradeLogKindCount {
  return { rows: 0, personal: 0, existing: 0, write: 0, skipped: 0, source: 0 };
}

/** Known 0.8 kinds, including case variants. Any other string stays in the other bucket. */
function logKindBucket(kind: unknown): LogKindBucket {
  if (typeof kind !== "string") return "other";
  const key = kind.toLowerCase();
  return (LOG_KINDS as readonly string[]).includes(key) ? key as LogKindBucket : "other";
}

function summarizeUpgradeLog(
  snapshot: LegacySnapshot,
  tracked: boolean,
  conversion: ReturnType<typeof convertLegacy>,
  plan: UpgradePlan,
): UpgradeLogPreview {
  const kinds = { decision: emptyKindCount(), note: emptyKindCount(), risk: emptyKindCount(), todo: emptyKindCount(), other: emptyKindCount() };
  const accepted = new Set(plan.entries.filter(entry => entry.level === "personal").map(entry => entry.id));
  const writes = new Set(plan.personal.map(change => change.path.replace(/\.md$/u, "")));
  const byLine = new Map(conversion.candidates.filter(candidate => candidate.source.line).map(candidate => [candidate.source.line!, candidate]));
  for (const row of snapshot.logRows) {
    const bucket = kinds[logKindBucket(row.value.kind)];
    bucket.rows++;
    const candidate = row.value.kind === "decision" ? byLine.get(row.line) : undefined;
    if (candidate && accepted.has(candidate.entry.mex.id)) {
      bucket.personal++;
      if (writes.has(candidate.entry.mex.id)) bucket.write++;
      else bucket.existing++;
    } else {
      if (row.value.kind === "decision") bucket.skipped++;
      bucket.source++;
    }
  }
  return { path: snapshot.log!.path, tracked, complete: snapshot.complete, rows: snapshot.logRows.length, kinds };
}

function headFile(root: string, commit: string, path: string): string | null {
  const result = runGit({
    args: ["-C", root, ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []), "cat-file", "blob", `${commit}:${path}`],
    mode: "once", timeoutMs: LIST_MS, maxBuffer: 16 * 1024 * 1024,
  });
  return result.kind === "ok" ? result.stdout : null;
}

const CONFIG_PATH = ".mex/config.json";

/** Strict JSON.parse remains the validity check. Malformed current config stays with the reader. */
function parseConfigObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/u, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** Duplicate keys, including escaped aliases and nested copies, make the document ambiguous. */
function configAmbiguous(text: string): boolean {
  try { settingsDocument(Buffer.from(text)); return false; }
  catch { return true; }
}

/** Existing detectors only: raw text, parsed keys/values, then decoded stringify. */
function configHoldsSecret(text: string, parsed: unknown): boolean {
  if (hasSecret(text) || hasSecret(JSON.stringify(parsed))) return true;
  try { assertNoSecrets(parsed); return false; }
  catch (error) {
    if (error instanceof KnowledgeError && error.code === "SECRET_FOUND") return true;
    throw error;
  }
}

function inspectUpgradeConfig(text: string): "ok" | "secret" | "ambiguous" | "invalid" {
  const parsed = parseConfigObject(text);
  if (!parsed) return "invalid";
  if (configAmbiguous(text)) return "ambiguous";
  return configHoldsSecret(text, parsed) ? "secret" : "ok";
}

function branch(root: string, date: string): string {
  const heads = new Set(list(root, "for-each-ref", "--format=%(refname)", "refs/heads/mex/"));
  for (let n = 1; n < 100; n++) {
    const value = `mex/upgrade-${date}${n === 1 ? "" : `-${n}`}`;
    if (!heads.has(`refs/heads/${value}`)) return value;
  }
  throw new KnowledgeError("UPGRADE_BRANCH", "Too many upgrade branches today; review the old ones first.");
}

/**
 * One git call for a whole path list. A full index can be slow, so the ceiling is
 * long and the command is not started twice. A miss throws: an empty list would
 * look like a repo with nothing in it.
 */
const LIST_MS = 30_000;
function list(root: string, ...args: string[]): string[] {
  const result = runGit({
    args: ["-C", root, ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []), ...args],
    mode: "once", timeoutMs: LIST_MS, maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.kind !== "ok") {
    const code = result.kind === "missing" ? "GIT_UNAVAILABLE" : result.kind === "unanswered" ? "GIT_SLOW" : "GIT_REFUSED";
    throw new KnowledgeError(code, gitMissSentence(result, "list this repo's files"));
  }
  return result.stdout.split(args.includes("-z") ? "\0" : "\n").filter(Boolean);
}

/**
 * The 0.8 files this checkout holds. Inside a tracked scaffold, what the person
 * keeps out of Git (agent scratch, nested worktrees) is not its knowledge; a
 * scaffold kept wholly out of Git is still theirs. A repo whose tracked config
 * records the upgrade has nothing left to convert.
 */
export function readScaffold(root: string, upgraded: boolean): LegacySnapshot {
  if (upgraded) return { present: true, complete: true, documents: [], logRows: [], retained: [], excluded: [], diagnostics: [] };
  const ignoredPaths = list(root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", ".mex");
  if (ignoredPaths.includes(".mex/")) return readLegacyScaffold(root);
  const files = new Set(ignoredPaths.filter(path => !path.endsWith("/")));
  const folders = ignoredPaths.filter(path => path.endsWith("/"));
  return readLegacyScaffold(root, { ignored: path => files.has(path) || folders.some(folder => `${path}/`.startsWith(folder)) });
}

export function headCommit(root: string): string {
  try { return git(root, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"); }
  catch { throw new KnowledgeError("UPGRADE_NO_COMMIT", "The upgrade starts from your current commit; make a first commit, then run mex upgrade again."); }
}

/** Scratch writes reuse team evidence/privacy gates and shared-file ownership. */
export function prepareUpgrade(options: KnowledgeOptions, now = new Date()): UpgradePlan {
  const project = knowledgeProject(options), root = project.root;
  // The upgrade starts from what the person has: their commit plus their
  // uncommitted 0.8 edits, never a default branch they may be ahead of or behind.
  const head = headCommit(root), baseName = defaultBase(root).name;
  // Entries keep the UTC day they already store. The branch name is the local day, which is what a person reads.
  const created = now.toISOString().slice(0, 10);
  const current = (() => { try { return git(root, "symbolic-ref", "--quiet", "--short", "HEAD"); } catch { return undefined; } })();
  const inHead = new Set(list(root, "ls-tree", "-r", "-z", "--name-only", head));
  const indexed = new Set(list(root, "ls-files", "-z"));
  const dirty = new Set(list(root, "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", head, "--"));
  const tracked = (path: string) => inHead.has(path) || indexed.has(path);
  const upgraded = upgradedRepo(root);
  const snapshot = readScaffold(root, upgraded), assets = oldAssets(root);
  // A merged upgrade already removed the tracked skills; untracked copies are this machine's.
  if (upgraded) assets.skills = assets.skills.filter(change => !tracked(change.path));
  const cleanup = planLegacyCleanup(snapshot), conversion = convertLegacy(snapshot, created);
  const cleanupChanges = cleanup.changes.filter(change => {
    if (change.path !== ".mex/SETUP.md" && change.path !== ".mex/SYNC.md") return true;
    if (!inHead.has(change.path)) return true;
    // A clean path matches the captured commit, and cleanup already judged those bytes.
    if (!dirty.has(change.path)) return true;
    const committed = headFile(root, head, change.path);
    if (committed !== null && stockObsoleteDocument(change.path, committed)) return true;
    cleanup.issues.push({ code: "OBSOLETE_DOCUMENT_REVIEW", path: change.path, blocking: false });
    return false;
  });
  const plan: UpgradePlan = { root, projectId: project.projectId, home: project.location.home, head, base: head, baseName,
    ...(current && current !== baseName.replace(/^origin\//u, "") ? { from: current } : {}),
    branch: branch(root, localDateStamp(now)), created, ready: snapshot.complete, present: snapshot.present, upgraded, revision: "", sources: {},
    tracked: [], local: [], personal: [], seen: {}, carried: [], assets, issues: [...snapshot.diagnostics.map(d => ({ code: d.code, path: d.path, blocking: d.severity !== "info" })), ...cleanup.issues, ...conversion.issues, ...assets.issues],
    retained: [...snapshot.retained.map(s => s.path), ...conversion.preserved, ...snapshot.excluded, ...(snapshot.log ? [snapshot.log.path] : [])], entries: [], diff: "" };
  for (const source of [...snapshot.documents, ...snapshot.retained, ...snapshot.config ? [snapshot.config] : [], ...snapshot.log ? [snapshot.log] : []]) plan.sources[source.path] = source.hash;
  for (const cache of assets.caches) if (tracked(cache.path)) plan.issues.push({ code: "TRACKED_CACHE_REVIEW", path: cache.path, blocking: true });
  for (const change of [...cleanupChanges, ...assets.skills]) (tracked(change.path) ? plan.tracked : plan.local).push(change);
  if (assets.hook) {
    // A hook is an explicit local change; its exact bytes are in the preview.
    plan.diff += upgradeDiff("post-commit (local Git hook)", assets.hook.before, assets.hook.after);
  }
  const team = [];
  const context = references(root);
  const notesRoot = existsSync(project.location.home) ? containedDirectory(project.location.home, ["projects", project.projectId, "notes"]) : undefined;
  for (const candidate of conversion.candidates) {
    const level = !candidate.source.line && tracked(candidate.source.path) ? "team" : "personal";
    if (project.retired.has(candidate.entry.mex.id)) { plan.issues.push({ code: "RETIRED_ENTRY", path: candidate.source.path }); continue; }
    try {
      // The team's 0.8 words stay as written. A command the whole checkout
      // defines gets a check, so the entry is flagged once that script goes.
      const checks = [...candidate.entry.mex.checks, ...commandChecks(candidate.entry.text, context)].slice(0, MAX_CHECKS);
      const entry = gateEntry({ ...candidate.entry, mex: { ...candidate.entry.mex, checks } }, context);
      // Old evidence may never be transformed by a gate while being imported.
      if (JSON.stringify(entry.mex.checks.filter(c => c.kind === "legacy-grounding")) !== JSON.stringify(candidate.entry.mex.checks.filter(c => c.kind === "legacy-grounding"))) throw new Error("altered grounding");
      // Any change to the words themselves is listed in the preview.
      if (entry.text !== candidate.entry.text || entry.mex.one_line !== candidate.entry.mex.one_line) plan.issues.push({ code: "ENTRY_TEXT_CHANGED", path: candidate.source.path });
      if (level === "team") team.push(entry);
      else {
        const path = `${entry.mex.id}.md`, after = serializeEntry(entry);
        const before = notesRoot ? readText(notesRoot, path) : null;
        if (before !== null && before !== after) { plan.issues.push({ code: "ENTRY_EXISTS", path: `personal/${path}`, blocking: true }); continue; }
        if (before === null) plan.personal.push({ path, before, after });
      }
      plan.entries.push({ id: entry.mex.id, level, one_line: entry.mex.one_line });
    } catch { plan.issues.push({ code: "ENTRY_GATE_REVIEW", path: candidate.source.path }); }
  }
  if (snapshot.log) plan.log = summarizeUpgradeLog(snapshot, tracked(snapshot.log.path), conversion, plan);
  if (plan.issues.some(i => i.blocking)) plan.ready = false;
  // Config that would enter the review branch is checked before any scratch worktree.
  if (plan.ready && (team.length || plan.tracked.length)) {
    const block = (code: "CONFIG_SECRET" | "CONFIG_AMBIGUOUS") => {
      plan.issues.push({ code, path: CONFIG_PATH, blocking: true });
    };
    const consider = (text: string, committed: boolean) => {
      const verdict = inspectUpgradeConfig(text);
      if (verdict === "secret") block("CONFIG_SECRET");
      else if (verdict === "ambiguous" || (committed && verdict === "invalid")) block("CONFIG_AMBIGUOUS");
    };
    if (snapshot.config) consider(snapshot.config.text, false);
    if (inHead.has(CONFIG_PATH)) {
      const committed = headFile(root, head, CONFIG_PATH);
      if (committed === null) block("CONFIG_AMBIGUOUS");
      else if (!snapshot.config || snapshot.config.text !== committed || dirty.has(CONFIG_PATH)) consider(committed, true);
    }
    if (plan.issues.some(i => i.blocking)) plan.ready = false;
  }
  if (plan.ready && (team.length || plan.tracked.length)) {
    const parent = mkdtempSync(join(tmpdir(), "mex-upgrade-preview-")), worktree = join(parent, "repo");
    let completed = false;
    const paths = new Set(plan.tracked.map(c => c.path));
    const disabled = ["-c", `core.hooksPath=${join(worktree, ".git", "upgrade-disabled")}`];
    try {
      // .git is a regular pointer file in a worktree, so this hook directory
      // cannot exist. Preview must never execute a repo's post-checkout hook.
      addUpgradeWorktree(root, worktree, ["--detach", worktree, head]);
      if (firstLink(worktree)) throw new KnowledgeError("UPGRADE_LINK", "The upgrade base contains a link; its scratch worktree was kept for review.");
      // An uncommitted file starts the branch from its committed bytes.
      const committed = new Map<string, string | null>();
      for (const path of dirty) if (tracked(path) && (path in plan.sources || paths.has(path) || OUTPUT.test(path))) committed.set(path, readText(worktree, path));
      for (const change of plan.tracked) {
        if (!committed.has(change.path)) continue;
        // The change is made to the person's uncommitted text, so their edit is in it too.
        if (readText(root, change.path) !== committed.get(change.path)) plan.carried.push(change.path);
        change.before = committed.get(change.path)!;
      }
      seedOwnedCheckout(worktree, head, plan.tracked);
      // The person's uncommitted 0.8 edits are what the entries were read
      // from, so they travel on the branch with them.
      const carried: UpgradeFileChange[] = [];
      for (const source of [...snapshot.documents, ...snapshot.config ? [snapshot.config] : []]) {
        if (paths.has(source.path) || !committed.has(source.path) || committed.get(source.path) === source.text) continue;
        // Obsolete SETUP.md / SYNC.md stay with the committed original. Stock copies are already a tracked deletion.
        if ("kind" in source && source.kind === "obsolete") continue;
        carried.push({ path: source.path, before: committed.get(source.path)!, after: source.text });
        plan.carried.push(source.path);
      }
      // 0.8 left its config out of Git here. The branch adds the 0.9 config
      // built on it, and this checkout's copy goes, or pulling the merged
      // branch would stop on an untracked file.
      const loose = snapshot.config && !tracked(snapshot.config.path) ? snapshot.config : undefined;
      if (loose) carried.push({ path: loose.path, before: null, after: loose.text });
      for (const change of carried) { applyChange(worktree, change); paths.add(change.path); }
      const shared = { ...options, projectPath: worktree };
      // An import never overwrites another stable identity, even if active.
      for (const path of writeScratchTeamEntries(team, shared, context)) paths.add(path);
      for (const change of plan.tracked) applyChange(worktree, change);
      // Source inventory/config and generated native files travel in the same
      // reviewed PR as the entries, exactly as they do for mex share. The
      // scratch worktree is thrown away, so nothing is journaled for uninstall.
      for (const path of writeSharedKnowledgeFiles(shared, [], true)) paths.add(path);
      // The merged branch tells every checkout, on every machine, that this repo is upgraded.
      markUpgraded(worktree); paths.add(".mex/config.json");
      const output: UpgradeFileChange[] = [];
      const before = new Map(carried.map(change => [change.path, change.before]));
      for (const change of plan.tracked) before.set(change.path, change.before);
      for (const path of [...paths].sort()) {
        if (!safePath(path)) throw new KnowledgeError("UPGRADE_PATH", "An upgrade output path is unsafe.");
        const after = readText(worktree, path);
        let from: string | null = null;
        if (before.has(path)) from = before.get(path)!;
        else if (inHead.has(path)) {
          // MEX regenerates this file; an uncommitted edit to it would be lost from the branch.
          if (dirty.has(path)) plan.issues.push({ code: "UNCOMMITTED_OUTPUT", path, blocking: true });
          from = committed.has(path) ? committed.get(path)! : readText(root, path);
        } else if (readText(root, path) !== null) plan.issues.push({ code: "DESTINATION_EXISTS", path, blocking: true });
        if (from !== after) output.push({ path, before: from, after });
      }
      plan.tracked = output;
      if (loose && output.some(change => change.path === loose.path)) plan.local.push({ path: loose.path, before: loose.text, after: null });
      for (const change of output) {
        const text = readText(root, change.path);
        plan.seen[change.path] = text === null ? null : digest(text);
      }
      // Restore only the exact output we just observed. Git itself removes
      // the worktree; extra files or redirects always stop cleanup.
      const restore: string[] = [];
      for (const change of [...output, ...carried.filter(c => !output.some(o => o.path === c.path))]) {
        const text = readText(worktree, change.path);
        if (text !== change.after && !(text === change.before)) throw new KnowledgeError("UPGRADE_CHANGED", "The upgrade scratch output changed.");
        if (text === change.before) continue;
        if (change.before === null) applyChange(worktree, { ...change, before: change.after, after: null });
        else restore.push(change.path);
      }
      if (restore.length) git(worktree, ...disabled, "restore", "--source=HEAD", "--worktree", "--", ...restore);
      completed = true;
    } catch (error) {
      // No broad cleanup after a partial write: the exact worktree is reviewable.
      throw Object.assign(new KnowledgeError("UPGRADE_PREVIEW", `${error instanceof KnowledgeError ? error.message : "Could not prepare the upgrade."} Scratch kept at ${worktree}`), { cause: error });
    } finally {
      if (completed) { removeWorktree(root, worktree); rmdirSync(parent); }
    }
  }
  if (plan.issues.some(i => i.blocking)) plan.ready = false;
  // A file the upgrade changes or removes is not also "left as it is".
  const changing = new Set([...plan.tracked, ...plan.local].map(change => change.path));
  plan.retained = [...new Set(plan.retained)].filter(path => !changing.has(path));
  // A source can fail the base check as an input and again as an output; report it once.
  plan.issues = plan.issues.filter((issue, index, all) => all.findIndex(other => JSON.stringify(other) === JSON.stringify(issue)) === index);
  for (const change of [...plan.tracked, ...plan.local]) plan.diff += upgradeDiff(change.path, change.before, change.after);
  for (const change of plan.personal) plan.diff += upgradeDiff(`personal/${change.path}`, null, change.after);
  for (const cache of assets.caches) plan.diff += `Remove local disposable cache ${cache.path} (${cache.bytes} bytes)\n`;
  if (Buffer.byteLength(JSON.stringify(plan)) > 16 * 1024 * 1024) throw new KnowledgeError("UPGRADE_LIMIT", "Upgrade preview exceeds its byte limit; no changes applied.");
  plan.revision = digest(JSON.stringify(plan));
  return plan;
}
