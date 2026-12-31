/**
 * `mex share`: commit the approved notes as team entries, with the config,
 * the sources read and the agents' rule files, to a new branch made in a
 * temporary worktree. Your branch and working tree are never touched. MEX
 * never pushes, except when you ask for a pull request with --pr.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runGit } from "../git-run.js";
import { localDateStamp } from "../shared/local-date.js";
import { MANIFEST_BYTES, MANIFEST_PATH, parseManifest, type SharedCoverage } from "../learn-deeper/coverage.js";
import { openRecordReadOnly } from "../record/index.js";
import { absolutePath } from "../record/project.js";
import { indexDirectory } from "../file-index/store.js";
import { networkProofKey, readNetworkGroups } from "../learn-deeper/network-proof.js";
import { knowledgeProject, type KnowledgeOptions } from "./context.js";
import { KNOWLEDGE_LIMITS, KnowledgeError } from "./contract.js";
import { isLearnedEntry, serializeEntry } from "./entry.js";
import { containedDirectory, readBoundedTextFile } from "./files.js";
import { currentVerdicts, registerLiterals } from "./check.js";
import { rebuildNative, type RebuildOptions } from "./native.js";
import { readRegularState } from "./personal-exclude-fast.js";
import { scanRuleFiles } from "./rule-files.js";
import { splitClockedRevision } from "./edit-revision.js";
import { git, prepareShare, requireGitIdentity, type SharePlan } from "./share-plan.js";
import { clearShareState, firstLink, readShareState, removeWorktree, saveShareState, type ShareState, type ShareStep } from "./share-state.js";
import { applyTeamWrite, prepareTeamWrite } from "./team.js";

export interface ShareResult { branch: string; commit: string; entries: string[]; files: string[]; pr?: string; }
export interface ShareRun {
  /** Open a pull request: pushes the share branch and runs `gh pr create`. */
  pr?: boolean;
  now?: Date;
  skip?: string[];
  /** The dashboard reviews the exact staged tree before committing it. */
  expectedTree?: string;
  /** The dashboard can continue even if Git had not made the worktree yet. */
  resumeStarted?: boolean;
  /** Tests only: stop as if killed after this step. */
  stopAfter?: ShareStep;
}

const ORDER: ShareStep[] = ["started", "worktree", "written", "committed"];

function projectDirectory(options: KnowledgeOptions): { dir: string; projectId: string; root: string } {
  const project = knowledgeProject(options);
  if (!existsSync(project.location.home)) throw new KnowledgeError("SHARE_NOTHING", "No personal notes on this machine to share.");
  return { dir: containedDirectory(project.location.home, ["projects", project.projectId], true)!, projectId: project.projectId, root: project.root };
}

/** Merge MEX's key into the repo's config, keeping everything else. */
function writeConfig(worktree: string): void {
  const file = join(worktree, ".mex", "config.json");
  let config: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      config = JSON.parse(readBoundedTextFile(file, 1024 * 1024)!) as Record<string, unknown>;
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
    }
    catch { throw new KnowledgeError("SHARE_CONFIG", ".mex/config.json isn't valid JSON; fix it before sharing."); }
  }
  const next = { ...config, knowledge: { version: 1, shared: true } };
  writeMetadata(file, next);
}

/** What was read to build the team's knowledge, so teammates don't pay to read it again. */
function sharedNetwork(options: KnowledgeOptions, approved: SharedCoverage[]): Array<{ id: string; url: string; hash: string; nodes: string[]; commentHashes?: Record<string, string> }> {
  if (!approved.length) return [];
  let project;
  try { project = knowledgeProject(options); } catch { return []; }
  let reader;
  try { reader = openRecordReadOnly(options); } catch { return []; }
  if (!reader) return [];
  try {
    const rows = [];
    for (const item of approved) {
      for (const group of readNetworkGroups(reader.setting(project.projectId, networkProofKey(item.id)) ?? "[]")) {
        rows.push({ id: item.id, url: group.url, hash: group.hash, nodes: group.nodes, ...(group.commentHashes ? { commentHashes: group.commentHashes } : {}) });
      }
    }
    return rows.slice(0, 2048);
  } finally { reader.close(); }
}

function writeSources(worktree: string, approved: SharedCoverage[], network: ReturnType<typeof sharedNetwork> = []): void {
  const scan = scanRuleFiles(worktree);
  const path = join(worktree, MANIFEST_PATH);
  const existing = parseManifest(readBoundedTextFile(path, MANIFEST_BYTES));
  const coverage = [...new Map([...(existing?.learn_deeper ?? []), ...approved].map(item => [item.id, item])).values()];
  const sources = { ...existing, version: 1, rule_files: scan.files.map(f => ({ path: f.path, hash: f.hash, agents: f.agents })),
    ...(coverage.length ? { learn_deeper: coverage } : {}),
    ...(network.length ? { learn_deeper_network: network } : {}) };
  parseManifest(`${JSON.stringify(sources, null, 2)}\n`);
  writeMetadata(path, sources);
}

/** Shared metadata and native files, also used by upgrade's reviewed worktree. */
export function writeSharedKnowledgeFiles(options: KnowledgeOptions, approved: SharedCoverage[] = [], scratch = false, evaluation?: RebuildOptions["evaluation"]): string[] {
  writeConfig(options.projectPath);
  writeSources(options.projectPath, approved, sharedNetwork(options, approved));
  const native = rebuildNative(options, { sharedOnly: true, force: true, scratch, evaluation });
  return [".mex/config.json", ".mex/sources.json", ...(existsSync(join(options.projectPath, ".mex/native.json")) ? [".mex/native.json"] : []), ...native.written ?? [], ...native.removed ?? [], ...native.unchanged ?? []];
}

/** A killed process leaves either the original metadata or its complete
 * replacement, never a partially overwritten config or source inventory. */
function writeMetadata(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o644 });
    renameSync(temporary, path);
  } finally { try { unlinkSync(temporary); } catch { /* renamed, or preserve the original error */ } }
}

const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function writeShare(worktree: string, plan: SharePlan, originalOptions: KnowledgeOptions, indexHome?: string): Record<string, string | null> {
  const options = { ...originalOptions, projectPath: worktree };
  const checkOptions = indexHome ? { ...options, home: indexHome, cache: undefined, isNetwork: () => false } : options;
  let evaluation: RebuildOptions["evaluation"];
  if (plan.entries.some(c => c.entry.mex.checks.length)) {
    const project = knowledgeProject(checkOptions);
    if (indexHome) {
      evaluation = { options: checkOptions, project };
      const notes = join(project.location.home, "projects", project.projectId, "notes");
      mkdirSync(notes, { recursive: true, mode: 0o700 });
      for (const { entry } of plan.entries) writeFileSync(join(notes, `${entry.mex.id}.md`), serializeEntry(entry), { mode: 0o600 });
    }
    const held = () => {
      const verdicts = currentVerdicts(checkOptions, project);
      return plan.entries.every(c => !c.entry.mex.checks.length || verdicts?.get(`personal/${c.entry.mex.id}`) === "held");
    };
    if (!held() && (!prepareShareIndex(worktree, plan, project, indexHome !== undefined) || !held())) {
      throw new KnowledgeError("SHARE_CHECKS", "A note's checks do not hold on the default branch; update the note or the default branch before sharing.");
    }
  }
  const paths = new Set([".mex/config.json", ".mex/sources.json"]);
  for (const c of plan.entries) {
    const { mex } = c.entry;
    const { quote, ...source } = mex.source;
    const learned = isLearnedEntry(mex);
    const entry = learned ? { ...c.entry, mex: { ...mex, source } } : c.entry;
    const preview = prepareTeamWrite(entry, options, learned ? undefined : quote);
    applyTeamWrite(preview, preview.revision, options, learned ? undefined : quote);
    paths.add(preview.path);
  }
  // The share worktree is removed after its commit: nothing for uninstall to restore.
  for (const path of writeSharedKnowledgeFiles(options, plan.coverage, true, evaluation)) paths.add(path);
  return Object.fromEntries([...paths].map(path => [path, existsSync(join(worktree, path)) ? digest(readFileSync(join(worktree, path))) : null]));
}

/** The temporary share worktree has a different index key from the editor checkout. */
function prepareShareIndex(worktree: string, plan: SharePlan, project: ReturnType<typeof knowledgeProject>, scratch = false): boolean {
  const checks = plan.entries.flatMap(c => isLearnedEntry(c.entry.mex) ? c.entry.mex.checks : []);
  if (!checks.some(c => c.kind === "scope" || c.kind === "pattern" || c.kind === "symbol")) return false;
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  if (!existsSync(cli)) return false;
  try {
    if (git(worktree, "rev-parse", "HEAD") !== plan.base || git(worktree, "status", "--porcelain", "--untracked-files=all")) return false;
    const literals = checks.flatMap(c => c.kind === "pattern" && (c.target.match ?? "literal") === "literal" ? [c.target.pattern] : []);
    if (literals.length) {
      if (scratch) mkdirSync(indexDirectory(project.location.directory, project.projectId), { recursive: true, mode: 0o700 });
      registerLiterals(project.location.directory, project.projectId, literals);
    }
    execFileSync(process.execPath, [cli, "index", "--json", "--workers", "0"], {
      cwd: worktree, env: { ...process.env, MEX_HOME: dirname(project.location.home), MEX_BACKGROUND: "1" },
      stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    return true;
  } catch { return false; }
}

/** Digest of one output on disk: null when absent, undefined when it isn't a readable regular file. */
function outputDigest(worktree: string, path: string): string | null | undefined {
  const found = readRegularState(join(worktree, ...path.split("/")), KNOWLEDGE_LIMITS.scanBytes);
  return found.kind === "bytes" ? digest(found.bytes) : found.kind === "missing" ? null : undefined;
}

function checkOutputs(worktree: string, files: ShareState["files"]): Map<string, string | null> {
  if (!files || !Object.keys(files).length) throw new KnowledgeError("SHARE_LOST", "The share has no recorded output; discard it and preview again.");
  const outputs = new Map(Object.entries(files));
  for (const [path, expected] of outputs) {
    if (!ownedPath(path)) throw new KnowledgeError("SHARE_CHANGED", "The share's recorded paths changed.");
    if (outputDigest(worktree, path) !== expected) throw new KnowledgeError("SHARE_CHANGED", `The share's ${path} changed after writing; its worktree was kept for review.`);
  }
  return outputs;
}

function stage(worktree: string, files: ShareState["files"]): void {
  for (const [path, expected] of checkOutputs(worktree, files)) {
    // An interrupted run may have staged this removal already: git add rejects a path found nowhere.
    if (expected === null && !git(worktree, "ls-files", "-z", "--", path)) continue;
    // Excludes are shared by worktrees. Stage only the exact share outputs,
    // explicitly, even when solo setup hides .mex or a generated AGENTS.md.
    git(worktree, "add", "--force", "--", path);
  }
}

const noHooks = (worktree: string) => ["-c", `core.hooksPath=${join(worktree, ".git", "mex-disabled-hooks")}`];

export interface ShareFileDiff { path: string; patch: string }

/** A private Git checkout with the same base objects, without registering a
 * worktree, changing refs, running checkout hooks or contacting a remote. */
export function renderShare(options: KnowledgeOptions, plan: SharePlan, scratch: string): { tree: string; files: ShareFileDiff[] } {
  mkdirSync(scratch, { mode: 0o700 });
  try {
    const worktree = join(scratch, "repo");
    git(plan.root, "clone", "--local", "--shared", "--no-checkout", "--", plan.root, worktree);
    git(worktree, ...noHooks(worktree), "checkout", "--quiet", "--detach", plan.base);
    // Keep the preview's indexes and registrations apart from the real ones.
    const files = writeShare(worktree, plan, options, join(scratch, "home", ".mex"));
    stage(worktree, files);
    const args = ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
    const paths = git(worktree, ...args, "--name-only", "-z").split("\0").filter(Boolean);
    let bytes = 0;
    const output = paths.map(path => {
      const patch = git(worktree, ...args, "--", path);
      bytes += Buffer.byteLength(patch);
      if (bytes > 512 << 10) throw new KnowledgeError("SHARE_PREVIEW_LIMIT", "These changes are too large to review together. Choose fewer notes.");
      return { path, patch };
    });
    return { tree: git(worktree, "write-tree"), files: output };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export function cleanShareScratch(scratch: string): Promise<void> {
  return rm(scratch, { recursive: true, force: true });
}

function openShareWorktree(root: string, state: ShareState, dashboard: boolean): void {
  git(root, ...(dashboard ? noHooks(state.worktree) : []), "worktree", "add", "-q", "-b", state.branch, state.worktree, state.base);
}

function step(dir: string, state: ShareState, next: ShareStep, stopAfter?: ShareStep): void {
  state.step = next;
  saveShareState(dir, { ...state, pid: process.pid });
  if (stopAfter === next) throw new KnowledgeError("SHARE_STOPPED", `Stopped after ${next}.`);
}

function openPr(root: string, plan: { branch: string; baseName: string; commit: string }, count: number): string {
  // The immutable SHA, so a branch moved after the last check can't ship unreviewed changes.
  git(root, "push", "--no-follow-tags", "origin", `${plan.commit}:refs/heads/${plan.branch}`);
  // `push -u` records no upstream when the source is a SHA.
  try { git(root, "branch", "-q", `--set-upstream-to=refs/remotes/origin/${plan.branch}`, plan.branch); } catch { /* tracking only */ }
  try {
    return execFileSync("gh", ["pr", "create", "--base", plan.baseName.replace(/^origin\//u, ""), "--head", plan.branch, "--title", "Share team knowledge",
      "--body", `${count} ${count === 1 ? "entry" : "entries"} from MEX, with the agents' rule files.`],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
  } catch {
    throw new KnowledgeError("SHARE_PR", `Pushed ${plan.branch}, but couldn't open the pull request; open it yourself, or install and log in to gh.`);
  }
}

/** Run an approved share. `expected` is the revision the preview printed. */
export function runShare(options: KnowledgeOptions, expected: string, run: ShareRun = {}): ShareResult {
  const { dir } = projectDirectory(options);
  const waiting = readShareState(dir);
  if (waiting) throw new KnowledgeError("SHARE_IN_PROGRESS", `A share to ${waiting.branch} didn't finish. Run mex share --finish or mex share --discard.`);
  // The printed token carries the preview's instant. The branch name is that
  // UTC day, so a clock that has crossed midnight must not pick a new one.
  const stamped = splitClockedRevision(expected);
  const now = stamped?.at ?? run.now ?? new Date();
  const plan = prepareShare(options, { now, skip: run.skip });
  if (plan.revision !== (stamped?.revision ?? expected)) throw new KnowledgeError("STALE_PREVIEW", "What would be shared changed; run mex share again to see it.");
  if (!plan.entries.length) throw new KnowledgeError("SHARE_NOTHING", "Nothing to share.");
  requireGitIdentity(plan.root);
  const state: ShareState = {
    version: 1, branch: plan.branch, base: plan.base, step: "started", ids: plan.entries.map(e => e.entry.mex.id),
    worktree: join(dir, `share-${randomBytes(4).toString("hex")}`), started: localDateStamp(now),
    baseName: plan.baseName, expectedTree: run.expectedTree, entryHashes: Object.fromEntries(plan.entries.map(e => [e.entry.mex.id, digest(serializeEntry(e.entry))])),
    coverageHash: digest(JSON.stringify(plan.coverage)),
  };
  saveShareState(dir, { ...state, pid: process.pid }, true);
  return ownShare(dir, state, () => {
    if (run.stopAfter === "started") throw new KnowledgeError("SHARE_STOPPED", "Stopped after started.");
    openShareWorktree(plan.root, state, run.expectedTree !== undefined);
    step(dir, state, "worktree", run.stopAfter);
    return complete(dir, plan.root, state, plan, run, options);
  });
}

function complete(dir: string, root: string, state: ShareState, plan: SharePlan | undefined, run: ShareRun, options: KnowledgeOptions): ShareResult {
  validateWorktree(dir, root, state);
  const expectedTree = state.expectedTree;
  const unwritten = ORDER.indexOf(state.step) < ORDER.indexOf("written");
  if (unwritten && !plan) throw new KnowledgeError("SHARE_LOST", "The share's notes changed since it started; discard it and share again.");
  let sha = existsSync(state.worktree) ? guardWorktree(state, "finish").head : branchTip(root, state);
  if (state.step === "committed" || state.step === "written" && (sha !== state.base || state.commit !== undefined)) {
    const tree = approvedCommit(root, state, sha);
    if (!tree) throw commitChanged(state);
    // A kill can land after git commit but before saving the committed step.
    // Older records gain the same pins here, so a retry accepts only this commit.
    if (state.step === "written" || state.commit === undefined) {
      state.stagedTree = tree;
      state.commit = sha;
      if (state.step === "written") step(dir,state,"committed",run.stopAfter);
      else saveShareState(dir, { ...state, pid: process.pid });
    }
  }
  if (unwritten) {
    state.files = writeShare(state.worktree, plan!, options);
    step(dir, state, "written", run.stopAfter);
    guardWorktree(state, "stage");
  }
  if (ORDER.indexOf(state.step) < ORDER.indexOf("committed")) {
    stage(state.worktree, state.files);
    const staged = guardWorktree(state, "commit");
    const tree = git(state.worktree, "write-tree");
    if (expectedTree !== undefined && tree !== expectedTree) {
      undoOwnWrites(state.worktree, staged.changes);
      removeWorktree(root, state.worktree);
      git(root, "branch", "-d", state.branch);
      clearShareState(dir);
      throw new KnowledgeError("STALE_PREVIEW", "What would be shared changed.");
    }
    // Pin the tree before committing, so recovery knows what the commit must hold.
    if (state.stagedTree !== undefined && state.stagedTree !== tree
      || changedPaths(state.worktree, state.base, tree).some(path => !Object.hasOwn(state.files!, path))) {
      throw new KnowledgeError("SHARE_CHANGED", `The share's staged changes differ from what was approved; its worktree was kept for review: ${state.worktree}`);
    }
    state.stagedTree = tree;
    saveShareState(dir, { ...state, pid: process.pid });
    const count = state.ids.length;
    git(state.worktree, ...(expectedTree !== undefined ? noHooks(state.worktree) : []),
      "commit", "-q", "-m", `Share team knowledge: ${count} ${count === 1 ? "entry" : "entries"}`);
    sha = branchTip(root, state);
    if (!approvedCommit(root, state, sha)) throw commitChanged(state);
    state.commit = sha;
    step(dir, state, "committed", run.stopAfter);
  }
  const files = changedPaths(root, state.base, sha);
  if (branchTip(root, state) !== sha) throw commitChanged(state);
  removeWorktree(root, state.worktree);
  const result: ShareResult = { branch: state.branch, commit: sha, entries: state.ids, files };
  if (run.pr) {
    if (branchTip(root, state) !== sha) throw commitChanged(state);
    result.pr = openPr(root, { branch: state.branch, baseName: state.baseName ?? plan?.baseName ?? "main", commit: sha }, state.ids.length);
  }
  clearShareState(dir);
  return result;
}

/** Finish a share that was killed: rewrite what's missing, commit, clean up. */
export function finishShare(options: KnowledgeOptions, run: ShareRun = {}): ShareResult {
  const { dir, root } = projectDirectory(options);
  const state = readShareState(dir);
  if (!state) throw new KnowledgeError("SHARE_NONE", "No unfinished share.");
  validateState(dir, state);
  requireStopped(state);
  const needsWorktree = state.step === "started" && !existsSync(state.worktree);
  if (needsWorktree && !run.resumeStarted) {
    clearShareState(dir);
    throw new KnowledgeError("SHARE_NONE", "That share had created nothing yet; run mex share again.");
  }
  if (state.step !== "committed") requireGitIdentity(root);
  // Rebuild the plan from the same notes, minus any that changed since.
  let plan: SharePlan | undefined;
  if (ORDER.indexOf(state.step) < ORDER.indexOf("written")) {
    plan = prepareShare(options, { now: run.now });
    plan.entries = plan.entries.filter(e => state.ids.includes(e.entry.mex.id));
    plan.coverage = state.coverageHash ? plan.coverage.filter(item => state.ids.includes(item.id)) : [];
    if (plan.base !== state.base || plan.entries.length !== state.ids.length || !state.entryHashes
      || state.coverageHash && state.coverageHash !== digest(JSON.stringify(plan.coverage))
      || plan.entries.some(e => state.entryHashes![e.entry.mex.id] !== digest(serializeEntry(e.entry)))) plan = undefined;
  }
  return ownShare(dir, state, () => {
    if (needsWorktree) {
      if (!plan) throw new KnowledgeError("SHARE_LOST", "The share’s notes changed. Discard it and check them again.");
      openShareWorktree(root, state, true);
      step(dir, state, "worktree");
    }
    return complete(dir, root, state, plan, run, options);
  });
}

/** Files a share writes; nothing else in its worktree is ever deleted. */
const OWN = /^(?:\.mex\/(?:learned\/(?:[a-z]+\/)?mx_[a-z0-9]{6,64}\.md|config\.json|sources\.json|native\.json)|\.claude\/rules\/mex[\w-]*\.md|(?:[\w.-]+\/)*AGENTS\.md)$/u;

function ownedPath(path: string): boolean {
  return OWN.test(path) && path.split("/").every(part => part !== "." && part !== ".." && part !== "");
}

function validateState(dir: string, state: ShareState): void {
  if (!/^mex\/share-\d{4}-\d{2}-\d{2}(?:-\d+)?$/u.test(state.branch) || !/^[a-f0-9]{40,64}$/u.test(state.base)
    || !Array.isArray(state.ids) || state.ids.length > 10_000 || !state.ids.every(id => /^mx_[a-z0-9]{6,64}$/u.test(id))
    || [state.expectedTree, state.stagedTree, state.commit].some(id => id !== undefined && !/^[a-f0-9]{40,64}$/u.test(id))
    || !ORDER.includes(state.step) || dirname(resolve(state.worktree)) !== resolve(dir) || !/^share-[a-f0-9]{8}$/u.test(basename(state.worktree))) {
    throw new KnowledgeError("SHARE_CHANGED", "The recorded share does not name an owned temporary worktree; it was kept for review.");
  }
}

function validateWorktree(dir: string, root: string, state: ShareState): void {
  validateState(dir, state);
  if (!existsSync(state.worktree)) {
    if (state.step === "committed") return; // cleanup finished before the caller was killed
    throw new KnowledgeError("SHARE_CHANGED", "The share's temporary worktree is missing.");
  }
  const link = firstLink(state.worktree);
  if (link) throw new KnowledgeError("SHARE_LINK", `The share's worktree holds a link (${link}); check it yourself before continuing.`);
  // Git prints the main checkout's common dir relative (".git") and a linked worktree's as its own
  // absolute spelling; compare both in MEX's form, where Windows paths are lowercased.
  const common = (cwd: string) => absolutePath(resolve(cwd, git(cwd, "rev-parse", "--git-common-dir")));
  if (common(state.worktree) !== common(root) || git(state.worktree, "symbolic-ref", "--quiet", "HEAD") !== `refs/heads/${state.branch}`)
    throw new KnowledgeError("SHARE_CHANGED", "The share's worktree identity changed.");
}

function changedPaths(cwd: string, from: string, to: string): string[] {
  return git(cwd, "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", from, to, "--").split("\0").filter(Boolean);
}

/** The blob ids `git add` would store, after Git's clean filters and CRLF conversion. */
function storedBlobs(worktree: string, paths: string[]): string[] {
  const blobs: string[] = [];
  // Bounded batches stay inside Windows' command-line limit.
  for (let i = 0; i < paths.length; i += 64) blobs.push(...git(worktree, "hash-object", "--", ...paths.slice(i, i + 64)).split(/\r?\n/u));
  return blobs;
}

/** Whether `head` is the one commit a share makes on its base. */
function ownCommit(state: ShareState, head: string, outputs?: Map<string, string | null>): boolean {
  if (head === state.base) return false;
  const [tree, ...parents] = git(state.worktree, "rev-parse", `${head}^{tree}`, `${head}^@`).split(/\r?\n/u);
  if (parents.length !== 1 || parents[0] !== state.base) return false;
  if (!outputs) return true;
  return outputs.size > 0 && (state.expectedTree === undefined || tree === state.expectedTree)
    && changedPaths(state.worktree, state.base, head).every(path => outputs.has(path));
}

/** The share branch's tip, or "" when the branch is gone. */
function branchTip(root: string, state: ShareState): string {
  try { return git(root, "rev-parse", "--verify", "--quiet", `refs/heads/${state.branch}`); }
  catch (error) { if (error instanceof KnowledgeError) throw error; return ""; }
}

const commitChanged = (state: ShareState) => new KnowledgeError("SHARE_CHANGED",
  `The commit on ${state.branch} isn't the one this share approved; it was kept for review${existsSync(state.worktree) ? `: ${state.worktree}` : "."}`);

/** The tree of `head` when it is exactly the commit this share approved on its base. */
function approvedCommit(root: string, state: ShareState, head: string): string | undefined {
  if (!head || head === state.base || state.commit !== undefined && head !== state.commit) return undefined;
  const [tree, ...parents] = git(root, "rev-parse", `${head}^{tree}`, `${head}^@`).split(/\r?\n/u);
  if (parents.length !== 1 || parents[0] !== state.base) return undefined;
  const pinned = [state.stagedTree, state.expectedTree].filter(id => id !== undefined);
  return (pinned.length ? pinned.every(id => id === tree) : holdsOutputs(root, state, head)) ? tree : undefined;
}

/** Records from before trees were pinned prove a commit with the recorded outputs alone. */
function holdsOutputs(root: string, state: ShareState, head: string): boolean {
  const outputs = new Map(state.files && typeof state.files === "object" ? Object.entries(state.files) : []);
  if (!outputs.size || [...outputs].some(([path, hash]) => !ownedPath(path) || hash !== null && !/^[a-f0-9]{64}$/u.test(String(hash)))) return false;
  const diff = git(root, "diff", "--raw", "-z", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", state.base, head, "--").split("\0").filter(Boolean);
  for (let i = 0; i < diff.length; i += 2) {
    const [before, after] = diff[i]!.slice(1).split(" ");
    const expected = outputs.get(diff[i + 1]!);
    // Share writes keep a file's mode or make it 100644.
    if (expected === undefined || (expected === null ? after !== "000000" : !(after === "100644" || after === "100755" && before === "100755"))) return false;
  }
  const paths = [...outputs.keys()];
  const stored = new Map<string, string>();
  for (let i = 0; i < paths.length; i += 64) {
    for (const row of git(root, "ls-tree", "-r", "-z", "--full-tree", head, "--", ...paths.slice(i, i + 64)).split("\0")) {
      const found = /^\d+ \w+ ([0-9a-f]+)\t(.+)$/su.exec(row);
      if (found) stored.set(found[2]!, found[1]!);
    }
  }
  for (const [path, expected] of outputs) {
    const blob = stored.get(path);
    if (expected === null || blob === undefined) {
      if ((blob ?? null) !== expected) return false;
      continue;
    }
    const read = runGit({ args: ["-C", root, "cat-file", "blob", blob], maxBuffer: KNOWLEDGE_LIMITS.scanBytes + 1 });
    if (read.kind === "unanswered" || read.kind === "missing") throw new KnowledgeError("GIT_SLOW", "Git didn't finish, so MEX didn't finish the share. Run this again.");
    if (read.kind !== "ok") return false;
    // A checkout with CRLF conversion recorded the converted bytes of the same content.
    if (digest(read.stdout) !== expected && digest(read.stdout.replace(/\r?\n/gu, "\r\n")) !== expected) return false;
  }
  return true;
}

interface OwnChange { path: string; expected: string | null; tracked: boolean; indexed: boolean; }

/**
 * Prove, before anything is written, staged, committed or undone, that the
 * worktree holds only the share's own work. Unmerged entries, unrelated
 * changes and untracked or ignored files stop it. A staged output must be
 * exactly what staging the recorded bytes stores; staging may be partial.
 */
function guardWorktree(state: ShareState, action: "finish" | "stage" | "commit" | "discard"): { head: string; changes: OwnChange[] } {
  const { worktree } = state;
  const discard = action === "discard";
  const refuse: (what: string) => never = what => {
    throw new KnowledgeError(discard ? "SHARE_CLEANUP" : "SHARE_CHANGED", `${what}; the share's worktree was kept for review: ${worktree}`);
  };
  // One listing of HEAD, the index and the worktree; ignored files count as much as untracked ones.
  const records = git(worktree, "status", "--porcelain=v2", "--branch", "-z", "--no-renames",
    "--untracked-files=all", "--ignored=traditional", "--ignore-submodules=none").split("\0").filter(Boolean);
  const header = (name: string) => records.find(record => record.startsWith(`# branch.${name} `))?.slice(name.length + 10) ?? "";
  const head = header("oid");
  if (!/^[a-f0-9]{40,64}$/u.test(head) || header("head") !== state.branch) refuse("The share's worktree identity changed");
  const entries = records.filter(record => !record.startsWith("# "));

  const recorded = state.step === "written" && state.files && typeof state.files === "object" ? Object.entries(state.files) : [];
  const moved = head !== state.base;
  let outputs = new Map<string, string | null>();
  if (state.step === "committed") {
    if (!ownCommit(state, head)) refuse("The share branch changed after its commit");
  } else if (moved) {
    outputs = new Map(recorded.filter(([path]) => ownedPath(path)));
    if (state.step !== "written" || action === "stage" || action === "commit" || outputs.size !== recorded.length || !ownCommit(state, head, outputs))
      refuse("The share branch changed after it started");
  } else if (state.step === "written") {
    outputs = discard ? new Map(recorded.filter(([path]) => ownedPath(path))) : checkOutputs(worktree, state.files);
  }
  if (moved) {
    if (entries.length) refuse("The share's worktree changed after its commit");
    // The worktree equals the commit here, so matching outputs prove the commit's content.
    if (!discard) for (const [path, expected] of outputs) if (outputDigest(worktree, path) !== expected) refuse(`The share's ${path} changed after writing`);
    return { head, changes: [] };
  }

  const changes: OwnChange[] = [];
  const staged: Array<{ path: string; blob: string }> = [];
  for (const entry of entries) {
    if (entry.startsWith("u ")) refuse("The share's worktree has unmerged files");
    const loose = /^[?!] (.+)$/su.exec(entry);
    const row: string[] | null = loose ? ["", ".", "?", "000000", "000000", "", loose[1]!]
      : /^1 ([.ADMT])([.ADMT]) N\.\.\. (\d{6}) (\d{6}) \d{6} [0-9a-f]+ ([0-9a-f]+) (.+)$/su.exec(entry);
    if (!row) refuse("The share's worktree has unexpected changes");
    const [, x, y, baseMode, indexMode, blob, path] = row as [string, string, string, string, string, string, string];
    const expected = outputs.get(path);
    if (expected === undefined) refuse(`The share's worktree has unrelated changes in ${path}`);
    // On discard an output already back at its base, as after an interrupted discard, needs nothing.
    if (discard && outputDigest(worktree, path) !== expected) refuse(`The share's ${path} changed after writing`);
    if (x === "T" || y === "T") refuse(`The share's ${path} changed after writing`);
    if (action === "commit" && y !== ".") refuse(`The share's ${path} was not staged as written`);
    if (x !== ".") {
      // Share writes keep a file's mode or make it 100644.
      if (expected === null ? x !== "D" : x === "D" || !(indexMode === "100644" || indexMode === "100755" && baseMode === "100755"))
        refuse(`The share's ${path} has other staged changes`);
      if (expected !== null) staged.push({ path, blob });
    }
    changes.push({ path, expected, tracked: baseMode !== "000000", indexed: indexMode !== "000000" });
  }
  const blobs = storedBlobs(worktree, staged.map(item => item.path));
  staged.forEach(({ path, blob }, i) => { if (blobs[i] !== blob) refuse(`The share's ${path} has other staged changes`); });
  return { head, changes };
}

/** Undo the share's own guarded writes in its temporary worktree, so git removes it without forcing. */
function undoOwnWrites(worktree: string, changes: OwnChange[]): void {
  for (const { path, expected, tracked, indexed } of changes) {
    if (outputDigest(worktree, path) !== expected) continue;
    if (tracked) git(worktree, "restore", "--source=HEAD", "--staged", "--worktree", "--", path);
    else {
      if (indexed) git(worktree, "rm", "--cached", "--ignore-unmatch", "--", path);
      if (expected !== null) unlinkSync(join(worktree, ...path.split("/")));
    }
  }
}

/** Drop an unfinished share: remove its worktree without forcing, and its branch only if it holds nothing. */
export function discardShare(options: KnowledgeOptions): { branch: string; branchKept: boolean } {
  const { dir, root } = projectDirectory(options);
  const state = readShareState(dir);
  if (!state) throw new KnowledgeError("SHARE_NONE", "No unfinished share.");
  validateState(dir, state);
  requireStopped(state);
  if (existsSync(state.worktree)) {
    validateWorktree(dir, root, state);
    // A kill during writing has no complete ownership record. Keep any
    // partial files for review rather than guessing which edits are ours.
    undoOwnWrites(state.worktree, guardWorktree(state, "discard").changes);
  }
  removeWorktree(root, state.worktree);
  let branchKept = false;
  try {
    const tip = git(root, "rev-parse", "--verify", "--quiet", `refs/heads/${state.branch}`);
    if (tip === state.base) git(root, "branch", "-d", state.branch);
    else branchKept = true;
  } catch { /* no branch was made */ }
  clearShareState(dir);
  return { branch: state.branch, branchKept };
}

/** An unfinished share, if one was killed. */
export function pendingShare(options: KnowledgeOptions): ShareState | undefined {
  const project = knowledgeProject(options);
  if (!existsSync(project.location.home)) return undefined;
  const directory = containedDirectory(project.location.home, ["projects", project.projectId]);
  return directory ? readShareState(directory) : undefined;
}

export function shareRunning(state: ShareState): boolean {
  if (!Number.isSafeInteger(state.pid) || state.pid! <= 0) return false;
  try { process.kill(state.pid!, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function requireStopped(state: ShareState): void {
  if (shareRunning(state)) throw new KnowledgeError("SHARE_RUNNING", "A share is still running. Wait for it to finish.");
}

function ownShare<T>(dir: string, state: ShareState, action: () => T): T {
  saveShareState(dir, { ...state, pid: process.pid });
  try { return action(); }
  finally {
    const current = readShareState(dir);
    if (current?.pid === process.pid && current.worktree === state.worktree) {
      delete current.pid;
      saveShareState(dir, current);
    }
  }
}

export interface ShareDestination {
  /** Hash both URLs. The push destination can differ from the fetch URL. */
  revision: string;
  present: boolean;
  github?: string;
  push?: string;
  separatePush?: boolean;
}

export function shareDestination(root: string): ShareDestination {
  if (!git(root, "remote").split("\n").includes("origin")) return { revision: digest(""), present: false };
  const fetch = git(root, "remote", "get-url", "origin");
  const push = git(root, "remote", "get-url", "--push", "--all", "origin");
  const slug = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/u.exec(fetch)?.[1];
  return {
    revision: digest(JSON.stringify([fetch, push])), present: true,
    github: push === fetch && slug ? `https://github.com/${slug}` : undefined,
    push: push.includes("\n") ? undefined : push,
    separatePush: push !== fetch,
  };
}

export interface PublishedShare {
  status: "opened" | "pushRejected" | "pushed";
  detail?: string;
  url?: string;
  command?: string;
}

/** Dashboard-only follow-up with the exact commit and destination it approved. */
export function publishShareBranch(root: string, approved: {
  branch: string; commit: string; base: string; baseName: string; count: number; destination: string;
}): PublishedShare {
  const { branch, commit, base, baseName, count } = approved;
  if (!/^mex\/share-\d{4}-\d{2}-\d{2}(?:-\d+)?$/u.test(branch) || !/^[a-f0-9]{40,64}$/u.test(commit)) {
    throw new KnowledgeError("SHARE_CHANGED", "The share branch changed.");
  }
  const branchTip = runGit({ args: ["-C", root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`] });
  const destination = shareDestination(root);
  if (branchTip.kind !== "ok" || branchTip.stdout.trim() !== commit
    || git(root, "rev-list", "--parents", "-n", "1", commit) !== `${commit} ${base}`
    || destination.revision !== approved.destination) {
    throw new KnowledgeError("SHARE_CHANGED", "The share branch or its remote changed. Review it in Git before pushing.");
  }
  if (!destination.push) throw new KnowledgeError("SHARE_REMOTE", "This repo needs one push address for origin. Check its Git remotes.");
  const baseRef = baseName.replace(/^origin\//u, "");
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" };
  // The immutable source SHA ensures a concurrent branch edit cannot ship
  // unreviewed changes. Publish exactly one ref and never force it.
  const push = runGit({ args: ["-C", root, "push", "--no-follow-tags", "--",
    destination.push, `${commit}:refs/heads/${branch}`], mode: "once", timeoutMs: 45_000, env, maxBuffer: 128 << 10 });
  if (push.kind !== "ok") {
    const detail = /protected|GH006|GH013/iu.test(push.stderr)
      ? "The remote protects that branch or refused the update."
      : /permission|denied|access rights|403|authentication|not authorized/iu.test(push.stderr)
        ? "Git couldn’t push with your current permissions."
        : /non-fast-forward|fetch first|already exists/iu.test(push.stderr)
          ? "The remote branch already has different changes."
          : /pre-receive hook declined|remote rejected/iu.test(push.stderr)
            ? "The remote refused the update."
            : "Git couldn’t push the branch. Run the push command to see what Git reports.";
    return { status: "pushRejected", detail };
  }
  const prArgs = ["pr", "create", "--base", baseRef, "--head", branch, "--title", "Share team knowledge",
    "--body", `${count} ${count === 1 ? "entry" : "entries"} from MEX, with the agents’ rule files.`];
  if (destination.github) prArgs.push("--repo", destination.github);
  const recovery = {
    status: "pushed" as const,
    detail: "The branch was pushed. Open the pull request yourself, or sign in to GitHub CLI and try again.",
    ...(destination.github && baseRef !== "HEAD" ? {
      url: `${destination.github}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(branch)}?expand=1`,
    } : { command: `gh pr create --head ${branch}` }),
  };
  // An origin we cannot identify must not let gh guess another repository.
  // A local origin can still give the person the manual command after a push.
  if (!destination.github || baseRef === "HEAD") return recovery;
  try {
    const result = execFileSync("gh", prArgs, { cwd: root, env, encoding: "utf8", timeout: 20_000,
      maxBuffer: 64 << 10, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
    const prefix = `${destination.github}/pull/`;
    if (result.startsWith(prefix) && /^\d+$/u.test(result.slice(prefix.length))) return { status: "opened", url: result };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === "ENOENT") {
      return { ...recovery, detail: "The branch was pushed. GitHub CLI isn’t installed. Open the pull request on GitHub." };
    }
    if (/auth login|authentication|not logged|sign in|not authenticated/iu.test(failure.stderr ?? "")) {
      return { ...recovery, detail: "The branch was pushed. Sign in with gh auth login, or open the pull request on GitHub." };
    }
  }
  return recovery;
}
