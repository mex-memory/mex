/**
 * The `code-facts` job: one `git log` pass over the newest 2,000 commits,
 * then code-facts.json under the machine record, then those facts as entries
 * through the producer gate (entries.ts). One batch, idempotent: a run killed
 * at any point leaves the previous file (written atomically) and the runner
 * redoes the batch; the gate leaves unchanged entries as they are.
 */
import { setupPrerequisite } from "../setup-job-state.js";
import { nestedRepoMatcher } from "../nested-repos.js";
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { join } from "node:path";
import type { RecordWriter } from "../../record/index.js";
import { registerJobKind, type JobRow } from "../../record/jobs.js";
import type { RecordLocation } from "../../record/location.js";
import { ENTRIES_KEY, ENTRIES_VERSION, cacheReady, entriesProposedAt, newerEntriesProducer, readEntriesProposed } from "./freshness.js";
import { isTestDataPath } from "../../shared/code-corpus.js";
import { bindGitCheckout } from "../../record/git-checkout.js";

export interface CodeFactsParams { checkout: string; setupRun?: string }
export interface CodeFactsFile {
  version: 1;
  built_at: string;
  /** The checkout the history was read from; the background process re-reads it when its HEAD moves. */
  checkout?: string;
  head: string | null;
  commits_read: number;
  /** Set when the repo has more commits than the ones read. Those are the newest. */
  commits_total?: number;
  skipped: null | "shallow clone" | "no git" | "no commits";
  change_together: Array<{ a: string; b: string; confidence: number; support: number; kind: "test" | "mirror" | "related" }>;
  layer_rules: Array<{ from: string; to: string; imports: number }>;
  /** Near-rules the code breaks in a few places today; setup asks whether those imports are allowed. */
  layer_exceptions?: Array<{ from: string; to: string; imports: number; back: number; files: string[] }>;
  generated: Array<{ path: string; signal: "marker" | "gitattributes" | "history" }>;
  /** Generated files that commits changed on their own; setup asks whether that is allowed. */
  hand_edited?: Array<{ path: string; commits: number }>;
  /** Why layer rules are empty when they couldn't be computed. */
  layers_skipped?: "no file index" | "file index not refreshed";
  /** Set when a generated-file source could not be read; the list is not a complete observation. */
  generated_partial?: true;
}

const MAX_FILES = 50_000;
const HEAD_BYTES = 1024;
const GIT_TIMEOUT_MS = 120_000;

/**
 * The long git reads run without blocking, so a waiting `mex` keeps drawing its progress and
 * answers Ctrl+C at once.
 */
function gitAsync(root: string, args: string[], maxBuffer = 64 << 20): Promise<string> {
  const checkout = bindGitCheckout(root, ["-c", "core.quotePath=off", ...args]);
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, stdout: unknown) => {
      let text = "";
      try { text = checkout.rewrite(String(stdout ?? "")); }
      finally { checkout.close(); }
      if (error) reject(error);
      else resolve(text);
    };
    try {
      execFile("git", checkout.args, { encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer, windowsHide: true }, done);
    } catch (error) { done(error as Error, ""); }
  });
}
const breathe = () => new Promise<void>(resolve => setImmediate(resolve));

function git(root: string, args: string[], maxBuffer = 64 << 20): string {
  const checkout = bindGitCheckout(root, ["-c", "core.quotePath=off", ...args]);
  try {
    return checkout.rewrite(execFileSync("git", checkout.args, {
      encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }));
  } finally { checkout.close(); }
}

function readHead(path: string): string | undefined {
  let fd: number | undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Working-tree text of a tracked file, or undefined when it cannot be read. */
function readTrackedText(root: string, path: string, limit: number): string | undefined {
  const full = join(root, ...path.split("/"));
  let fd: number | undefined;
  try {
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) return undefined;
    fd = openSync(full, "r");
    const buffer = Buffer.alloc(stat.size);
    const read = readSync(fd, buffer, 0, stat.size, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Test-only: a smaller window, so a fixture can prove the "newest of" wording. */
function historyCap(limit: number): number {
  const value = Number(process.env.MEX_TEST_HISTORY_COMMITS);
  return process.env.MEX_TEST_HISTORY_COMMITS !== undefined && Number.isInteger(value) && value > 0 ? value : limit;
}

export function skippedFacts(skipped: NonNullable<CodeFactsFile["skipped"]>, head: string | null = null): CodeFactsFile {
  return { version: 1, built_at: new Date().toISOString(), head, commits_read: 0, skipped, change_together: [], layer_rules: [], generated: [] };
}


/** Build code facts for one checkout. Read-only git commands only. `progress` hears each step in plain words. */
export async function buildCodeFacts(root: string, projectId: string, location: RecordLocation, progress?: (text: string) => void,
  /** Hears the commits read, so the same walk also gives the working set its fix history. */
  onCommits?: (commits: Array<{ files: string[]; time: number; subject: string }>) => void): Promise<CodeFactsFile> {
  const mine = await import("./mine.js");
  let head: string;
  try {
    if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true") return skippedFacts("shallow clone");
    head = git(root, ["rev-parse", "--verify", "-q", "HEAD"]).trim();
  } catch {
    try { git(root, ["rev-parse", "--git-dir"]); return skippedFacts("no commits"); } catch { return skippedFacts("no git"); }
  }
  // Separate commits, not merged pull requests as one change: on flask, where pull requests land
  // as merges, pairs learned from the merges' whole diffs held 0.82 against 0.93 from the commits.
  const cap = historyCap(mine.HISTORY_LIMITS.commits);
  let total: number | undefined;
  try {
    const parsed = Number((await gitAsync(root, ["rev-list", "--count", "--no-merges", head])).trim());
    if (Number.isInteger(parsed) && parsed >= 0) total = parsed;
  } catch { /* the log still says how many commits it reads */ }
  progress?.(total !== undefined && total > cap
    ? `reading the newest ${cap.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} commits`
    : `reading the last ${cap.toLocaleString("en-US")} commits`);
  const history = mine.parseLog(await gitAsync(root, ["log", "--no-renames", "--no-merges", "--name-only", "--format=%x1e%H%x1f%ct%x1f%s", "-n", String(cap), head]));
  if (!history.length) return skippedFacts("no commits", head);
  const nested = nestedRepoMatcher(root);
  onCommits?.(history.map(commit => ({ files: commit.files.filter(path => !nested(path)), time: commit.time ?? 0, subject: commit.subject ?? "" })));
  const commits = history.map(commit => ({ ...commit, files: commit.files.filter(path => !nested(path) && !isTestDataPath(path)) }));
  const tracked = (await gitAsync(root, ["ls-files", "-z"])).split("\0")
    .filter(path => path && !nested(path) && !isTestDataPath(path)).slice(0, MAX_FILES);
  const current = new Set(tracked);
  const keep = (path: string) => current.has(path);

  const generated = new Map<string, CodeFactsFile["generated"][number]["signal"]>();
  let generatedPartial = false;
  for (let i = 0; i < tracked.length; i++) {
    if (i % 250 === 0) {
      progress?.(`${i.toLocaleString("en-US")} of ${tracked.length.toLocaleString("en-US")} files checked for generated code`);
      await breathe();
    }
    const path = tracked[i]!;
    const header = readHead(join(root, ...path.split("/")));
    // An unreadable header is not proof the marker is gone.
    if (header === undefined) { generatedPartial = true; continue; }
    if (mine.hasGeneratedMarker(header)) generated.set(path, "marker");
  }
  if (current.has(".gitattributes")) {
    let text: string | undefined;
    try { text = git(root, ["show", `${head}:.gitattributes`], 1 << 20); }
    catch { text = readTrackedText(root, ".gitattributes", 1 << 20); }
    // A failed read is not an empty .gitattributes: leave prior generated files unswept.
    if (text === undefined) generatedPartial = true;
    else for (const path of mine.attributeGenerated(text, tracked)) if (!generated.has(path)) generated.set(path, "gitattributes");
  }

  progress?.("finding files that change together, and layer rules");
  // Layer rules from the file index's import lists, at the package or top-level-folder grain.
  const { readFactFile } = await import("../facts.js");
  const recipes = readFactFile<{ version: number; packages?: Array<{ path: string; name: string }> }>(location, projectId, "recipes.json");
  // The root package is no unit: its path is "", or "." in recipes.json files written before pnpm's `packages: ['.']` was read as the root.
  const packages = (recipes?.packages ?? []).filter(pkg => pkg.path !== "" && pkg.path !== "." && !isTestDataPath(`${pkg.path}/`));
  let layerRules: CodeFactsFile["layer_rules"] = [];
  let layerExceptions: NonNullable<CodeFactsFile["layer_exceptions"]> = [];
  let layersSkipped: CodeFactsFile["layers_skipped"];
  const [{ openIndex }, { buildIndex }] = await Promise.all([import("../../file-index/read.js"), import("../../file-index/build.js")]);
  // The index can lag the checkout: a file the agent edited and git then reverted outside a session
  // keeps its edited imports until a refresh. Mining from that would retire a rule the code still
  // agrees with, so refresh first (a background job; unchanged files reuse their parse). Without a
  // refresh there are no layer rules this run, and the entries step keeps the existing ones.
  let index = openIndex({ recordDirectory: location.directory, projectId, checkout: root });
  if (index) {
    index.close();
    try { await buildIndex({ root, projectId, recordDirectory: location.directory }); index = openIndex({ recordDirectory: location.directory, projectId, checkout: root }); }
    catch { index = undefined; layersSkipped = "file index not refreshed"; }
  }
  if (!index) layersSkipped ??= "no file index";
  else {
    try {
      const edges = new Map<string, Map<string, number>>();
      const files = new Map<string, string[]>();
      for (const file of index.importsByFile(MAX_FILES)) {
        if (isTestDataPath(file.path)) continue;
        const from = mine.unitOf(file.path, packages.map(pkg => pkg.path));
        if (!from) continue;
        for (const source of file.from) {
          const to = mine.importTarget(file.path, source, packages);
          if (!to || to === from) continue;
          let row = edges.get(from);
          if (!row) edges.set(from, row = new Map());
          row.set(to, (row.get(to) ?? 0) + 1);
          const pair = files.get(`${from}\0${to}`);
          if (!pair) files.set(`${from}\0${to}`, [file.path]);
          else if (pair.length < 3 && !pair.includes(file.path)) pair.push(file.path);
        }
      }
      layerRules = mine.layerRules(edges);
      layerExceptions = mine.layerExceptions(edges, files);
    } finally { index.close(); }
  }

  return {
    version: 1, built_at: new Date().toISOString(), checkout: root, head, commits_read: commits.length, skipped: null,
    ...(total !== undefined && total > commits.length && commits.length >= cap ? { commits_total: total } : {}),
    change_together: mine.changeTogether(commits, keep, mine.PAIR_PARAMS, path => generated.has(path)),
    layer_rules: layerRules,
    layer_exceptions: layerExceptions,
    hand_edited: mine.handEdited(commits, generated),
    generated: [...generated].map(([path, signal]) => ({ path, signal })).sort((a, b) => a.path.localeCompare(b.path)).slice(0, mine.HISTORY_LIMITS.generated),
    ...(generatedPartial || generated.size > mine.HISTORY_LIMITS.generated ? { generated_partial: true as const } : {}),
    ...(layersSkipped ? { layers_skipped: layersSkipped } : {}),
  };
}

registerJobKind<CodeFactsParams, { builds: number }>({
  name: "code-facts",
  label: "Code facts from git history",
  scope: "project",
  // One atomic file write; running the batch twice gives the same file.
  sideEffects: "idempotent",
  blockedBy: setupPrerequisite,
  joins(open, params) {
    const current = JSON.parse(open.params) as typeof params;
    return params.setupRun === undefined || current.setupRun === params.setupRun && current.checkout === params.checkout;
  },
  async runBatch({ job, params, checkpoint, writer, progress }) {
    const { readFactFile, writeFactFile } = await import("../facts.js");
    const projectId = job.project_id!;
    const skipNewer = () => {
      const head = readEntriesProposed(writer, projectId)?.head;
      return {
        checkpoint: { builds: checkpoint?.builds ?? 0 }, done: true as const, results: 0,
        summary: typeof head === "string" && head ? `unchanged since ${head.slice(0, 7)}` : "left for a newer entries version",
      };
    };
    // A newer producer owns the project. Skip before the cache, a moved HEAD, or a queued job can rewrite it.
    if (newerEntriesProducer(writer, projectId)) return skipNewer();
    // HEAD hasn't moved since these facts were read from this checkout, and their entries were
    // proposed at that HEAD: nothing to re-read.
    const previous = readFactFile<CodeFactsFile>(writer.location, projectId, "code-facts.json");
    if (previous && !previous.skipped && previous.head && previous.checkout === params.checkout) {
      let head: string | undefined;
      try { head = git(params.checkout, ["rev-parse", "--verify", "-q", "HEAD"]).trim(); } catch { head = undefined; }
      // This version skips only a well-formed cache whose receipt HEAD matches the facts.
      if (head === previous.head && entriesProposedAt(writer, projectId) === previous.head && cacheReady(previous)) {
        return { checkpoint: { builds: checkpoint?.builds ?? 0 }, done: true, results: 0, summary: `unchanged since ${head.slice(0, 7)}` };
      }
    }
    const { writeFixTable } = await import("../../working-set/compute.js");
    let read: Array<{ files: string[] }> | undefined;
    const facts = await buildCodeFacts(params.checkout, projectId, writer.location, progress, commits => {
      read = commits;
      try { writeFixTable(writer.location.directory, projectId, params.checkout, commits); } catch { /* history notices wait for the next pass */ }
    });
    // A newer producer may have taken over while history was read.
    if (newerEntriesProducer(writer, projectId)) return skipNewer();
    // Test-only: prove a run killed mid-batch is redone and leaves no half-written file.
    if (process.env.MEX_REPO_START_KILL_AT === "code-facts") process.kill(process.pid, "SIGKILL");
    if (newerEntriesProducer(writer, projectId)) return skipNewer();
    writeFactFile(writer.location, projectId, "code-facts.json", facts);
    const entries = await proposeFactEntries(writer, job, params.checkout, facts, read, progress);
    return {
      checkpoint: { builds: (checkpoint?.builds ?? 0) + 1 },
      done: true,
      results: facts.change_together.length + facts.layer_rules.length + facts.generated.length,
      summary: facts.skipped
        ? `skipped: ${facts.skipped}`
        : `${facts.commits_read} commits read: ${facts.change_together.length} change-together pairs, ${facts.layer_rules.length} layer rules, ${facts.generated.length} generated files${entries ? `; ${entries}` : ""}`,
    };
  },
});

/** Record that this version tried to propose the entries at `head`, and whether it finished. */
function markEntriesProposed(writer: RecordWriter, projectId: string, head: string, complete: boolean): void {
  if (newerEntriesProducer(writer, projectId)) return;
  // Leave a newer receipt in place if a producer takes over between the check and the write.
  writer.db.prepare(`INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value
    WHERE NOT json_valid(settings.value)
       OR json_extract(settings.value, '$.version') IS NULL
       OR CAST(json_extract(settings.value, '$.version') AS REAL) <= ?`)
    .run(projectId, ENTRIES_KEY, JSON.stringify({ head, version: ENTRIES_VERSION, complete }), ENTRIES_VERSION);
}

/**
 * The facts as entries, through the producer gate, in the same run. The facts file is
 * already written: a failure here is reported in the summary and retried on the next run,
 * never a failed history read.
 */
async function proposeFactEntries(writer: RecordWriter, job: JobRow, checkout: string, facts: CodeFactsFile,
  commits: Array<{ files: string[] }> | undefined, progress?: (text: string) => void): Promise<string> {
  if (facts.skipped) return "";
  if (newerEntriesProducer(writer, job.project_id!)) return "";
  try {
    const { proposeCodeFacts } = await import("./entries.js");
    const result = await proposeCodeFacts({ checkout, projectId: job.project_id!, location: writer.location, facts, commits }, {
      progress,
      // The gate saves under the record's write lock; a job taken over meanwhile saves nothing.
      validate: gateWriter => {
        const row = gateWriter.db.prepare("SELECT state, owner FROM jobs WHERE id=?").get(job.id) as { state?: string; owner?: string | null } | undefined;
        if (row?.state !== "running" || row.owner !== job.owner) throw new Error("The code-facts job was taken over before its entries were saved.");
        if (newerEntriesProducer(gateWriter, job.project_id!)) throw new Error("A newer entries version owns this project.");
      },
    });
    // Incomplete is recorded too, so the next run retries at the same HEAD.
    if (facts.head) markEntriesProposed(writer, job.project_id!, facts.head, result.complete);
    return result.summary;
  } catch (error) {
    if (facts.head) { try { markEntriesProposed(writer, job.project_id!, facts.head, false); } catch { /* the next run retries */ } }
    return `entries not saved: ${(error instanceof Error ? error.message : String(error)).split(/\r?\n/u)[0]!.slice(0, 200)}`;
  }
}
