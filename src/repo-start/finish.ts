/**
 * Finishing the free step: `mex` waits for its own deterministic work (the file index and the
 * code facts from git history) with live progress, then shows what it found. Measured on a
 * Windows laptop: Hono 3 s, django 11 s, novu 21 s. The jobs stay in MEX's queue the whole
 * time, so stopping early (Ctrl+C, or the time cap) hands them to the background process and
 * nothing is lost.
 */
import type { RecordWriter } from "../record/index.js";
import type { JobRow } from "../record/jobs.js";
import { LiveLine, type Finding, type ScreenMode } from "./screen.js";
import type { CodeFactsFile } from "./history/job.js";

export interface FinishJob {
  id: string;
  kind: "file-index" | "code-facts" | "graph-build";
  /** Run here only when the file index found at most SMALL_MAP_FILES files; otherwise the background process builds it. */
  smallOnly?: true;
}
/**
 * The code map finishes on screen up to this many indexed files; a bigger repo keeps building
 * in the background and never holds the screen. Re-measured 29 Nov on the Rust engine, Windows
 * laptop: a cold novu map is about 52 s on its own (10,015 files) and about 160 s beside code
 * facts at setup; nest (2,468 files) 10 s; Hono 6 s. The limit below is about 12 s on screen.
 */
export const SMALL_MAP_FILES = 3_000;
/** Test-only: a lower bound, so a fixture counts as big. */
function smallMapFiles(): number {
  const value = Number(process.env.MEX_TEST_SMALL_MAP_FILES);
  return process.env.MEX_TEST_SMALL_MAP_FILES !== undefined && Number.isInteger(value) && value >= 0 ? value : SMALL_MAP_FILES;
}
export interface FinishOptions {
  writer: RecordWriter;
  projectId: string;
  jobs: readonly FinishJob[];
  /** Live terminal reservation while this runner waits for its children. */
  setupOwner?: string;
  mode: ScreenMode;
  /** Redraw a progress line in place (a colour terminal); otherwise print only the results. */
  live: boolean;
  /** Stop waiting after this long and leave the rest to the background process. */
  capMs: number;
  /** Test-only: called once the first job reports progress. */
  onFirstProgress?: () => void;
  /** Lets a caller stop waiting (Ctrl+C); resolves when it wants to stop. */
  interrupt?: Promise<void>;
  /** A folder that is not a git repo. An empty one is not "your code". */
  folder?: boolean;
  /** Checkout root. When set, the finish screen can point at pull request templates for a person to review. */
  checkout?: string;
}
export interface FinishResult {
  findings: Finding[];
  /** Stopped before the work was done; the background process takes it over. */
  handedOff: boolean;
  /** Stopped by the caller (Ctrl+C) rather than the time cap. */
  interrupted: boolean;
}

const STEP: Record<FinishJob["kind"], string> = { "file-index": "Indexing files", "code-facts": "Reading git history", "graph-build": "Building the code map" };
const WHAT: Record<FinishJob["kind"], string> = { "file-index": "The file index", "code-facts": "Git history", "graph-build": "The code map" };
const TERMINAL = new Set(["done", "done with gaps", "failed", "cancelled"]);
const POLL_MS = 200;
const count = (n: number) => n.toLocaleString("en-US");

/** The result lines for finished jobs, in the order they ran. */
export function stillRunningLine(kind: string): string {
  const what = WHAT[kind as FinishJob["kind"]] ?? "The rest";
  return `${what} finishes in the background (\`mex jobs\` shows it)`;
}

export function resultFindings(rows: readonly JobRow[], facts: CodeFactsFile | undefined, summaries: ReadonlyMap<string, string> = new Map(), options: { folder?: boolean } = {}): Finding[] {
  const findings: Finding[] = [];
  for (const row of rows) {
    if (row.state === "failed" || row.state === "cancelled") {
      const what = WHAT[row.kind as FinishJob["kind"]] ?? "Git history";
      findings.push({ state: "attention", text: `${what} didn't finish${row.reason ? `: ${row.reason}` : ""} (\`mex jobs\`)` });
      continue;
    }
    if (row.kind === "graph-build") {
      // The job's own summary: "Code map built: 640 files, 4,210 definitions; 12 notes now checked by code fingerprint".
      const summary = summaries.get(row.id);
      findings.push({ state: row.state === "done with gaps" ? "attention" : "ok", text: summary && /^(?:The )?[Cc]ode map/u.test(summary) ? summary : `Code map built${summary ? `: ${summary}` : ""}` });
      continue;
    }
    if (row.kind === "file-index") {
      findings.push({ state: "ok", text: indexLine(row, summaries.get(row.id), options.folder === true) });
    } else if (facts?.skipped === "no commits") {
      findings.push({ state: "ok", text: "Git history: no commits yet" });
    } else if (facts && !facts.skipped) {
      const together = Array.isArray(facts.change_together) ? facts.change_together : [];
      const layers = Array.isArray(facts.layer_rules) ? facts.layer_rules : [];
      const pairs = new Set(together.map(pair => [pair.a, pair.b].sort().join("\0"))).size;
      const generated = declaredGeneratedCount(facts);
      const parts = [
        pairs ? `${count(pairs)} file ${pairs === 1 ? "pair changes" : "pairs change"} together` : "no files change together often enough yet",
        ...(layers.length ? [`${count(layers.length)} layer ${layers.length === 1 ? "rule" : "rules"}`] : []),
        ...(generated ? [`${count(generated)} generated ${generated === 1 ? "file" : "files"}`] : []),
      ];
      const total = facts.commits_total;
      const commits = total && total > facts.commits_read
        ? `the newest ${count(facts.commits_read)} of ${count(total)} commits`
        : `${count(facts.commits_read)} ${facts.commits_read === 1 ? "commit" : "commits"}`;
      findings.push({ state: "ok", text: `Git history (${commits}): ${parts.join(", ")}` });
    }
  }
  return findings;
}

const TEMPLATE_PATH_CAP = 8;
const TEMPLATE_PATH_LEN = 120;

/**
 * A short finish-screen pointer: template paths and checkbox counts only.
 * Checklist text stays out of this line.
 */
export function templateReviewFinding(reviews: readonly { path: string; items?: readonly string[] }[]): Finding | undefined {
  const usable = reviews.flatMap(review => {
    const path = displayTemplatePath(review.path);
    if (!path) return [];
    const boxes = Array.isArray(review.items) ? review.items.length : 0;
    return [{ path, boxes }];
  }).slice(0, TEMPLATE_PATH_CAP);
  if (!usable.length) return;
  const boxes = usable.reduce((sum, item) => sum + item.boxes, 0);
  const files = usable.length === 1 ? "Pull request template" : "Pull request templates";
  const count = `${boxes.toLocaleString("en-US")} ${boxes === 1 ? "checkbox" : "checkboxes"}`;
  return { state: "ok", text: `${files} for you to review: ${usable.map(item => item.path).join(", ")} (${count})` };
}

function displayTemplatePath(path: string): string | undefined {
  const cleaned = path.replace(/[\p{Cf}\p{Cc}`]/gu, "").replace(/\\/gu, "/").trim();
  if (!cleaned || cleaned.length > TEMPLATE_PATH_LEN) return;
  if (cleaned.startsWith("/") || /^[A-Za-z]:/u.test(cleaned)) return;
  if (cleaned.split("/").some(part => !part || part === "." || part === "..")) return;
  return cleaned;
}

async function readTemplateFinding(checkout: string | undefined): Promise<Finding | undefined> {
  if (!checkout) return;
  try {
    const { templateReviews } = await import("./history/follow.js");
    return templateReviewFinding(templateReviews(checkout));
  } catch { return; }
}

/** Marker and `.gitattributes` only. Old caches may still list history-only hints. */
function declaredGeneratedCount(facts: CodeFactsFile): number {
  if (!Array.isArray(facts.generated)) return 0;
  return facts.generated.filter(item => item && (item.signal === "marker" || item.signal === "gitattributes")).length;
}

/** The bar counts every discovered file. The summary counts the ones kept, and says why the rest were left out. */
function indexLine(row: JobRow, summary: string | undefined, folder: boolean): string {
  const match = summary ? /^([\d,]+) of ([\d,]+) files indexed\b.*\([\d,]+ parsed, ([\d,]+) not indexed(?:: ([^)]*))?\)/u.exec(summary) : null;
  if (match && match[3] !== "0") {
    // Completed jobs from earlier versions stored counts without separators.
    const number = (digits: string) => Number(digits.replace(/,/gu, ""));
    const parts = (match[4] ?? "").split(", ").filter(Boolean);
    // Test inputs aren't code: they are skipped, not counted against the code that was left out.
    const testPart = parts.find(part => /^[\d,]+ test data files?$/u.test(part));
    const testData = testPart ? number(testPart.split(" ")[0]!) : 0;
    const others = parts.filter(part => part !== testPart).map(part => part.replace(/\d[\d,]*/gu, digits => count(number(digits))));
    const found = number(match[1]!), seen = number(match[2]!) - testData, left = number(match[3]!) - testData;
    const skipped = testData ? `test data skipped (${count(testData)} ${testData === 1 ? "file" : "files"})` : "";
    if (left > 0) return `Indexed ${count(found)} of ${count(seen)} files; ${count(left)} left out${others.length ? ` (${others.join(", ")})` : ""}${skipped ? `; ${skipped}` : ""}`;
    return `Indexed ${count(found)} ${found === 1 ? "file" : "files"}; ${skipped}`;
  }
  if (folder && row.results === 0) return "No code in this folder yet. MEX's own marker is not your code.";
  return `Indexed ${count(row.results)} ${row.results === 1 ? "file" : "files"}${row.state === "done with gaps" ? ", some couldn't be read" : ""}`;
}

export async function finishWork(options: FinishOptions): Promise<FinishResult> {
  const { ownerId, recoverInterruptedJobs, releaseJobs, requestJob, runOneBatch } = await import("../record/jobs.js");
  const { writer } = options;
  const self = ownerId("foreground");
  // Spare the live setup reservation during recovery. The children need their own
  // owner so handing them off on timeout doesn't release setup before its final update.
  recoverInterruptedJobs(writer, options.setupOwner ?? self);
  const only = new Set(options.jobs.map(job => job.id));
  /** Jobs this run leaves to the background process (a big repo's code map). */
  const background = new Set<string>();
  /** A code map with nothing indexed is cancelled, not reported as unfinished. */
  const skipped = new Set<string>();
  const summary = (id: string) => (writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC LIMIT 1")
    .get(id) as { summary: string } | undefined)?.summary;
  const indexed = () => {
    const index = options.jobs.find(job => job.kind === "file-index");
    const found = index && row(index.id);
    if (found?.state !== "done" && found?.state !== "done with gaps") return undefined;
    if (found.results > 0) return found.results;
    if (found.state === "done" && /^0 of 0 files indexed\b/u.test(summary(found.id) ?? "")) return 0;
    return undefined;
  };
  const row = (id: string) => writer.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as unknown as JobRow | undefined;
  const live = options.live ? new LiveLine(options.mode) : undefined;
  let stopped = false, interrupted = false;
  const stop = new Promise<"stop">(resolve => {
    const timer = setTimeout(() => resolve("stop"), options.capMs);
    timer.unref();
    void options.interrupt?.then(() => { interrupted = true; resolve("stop"); });
  });
  void stop.then(() => { stopped = true; });
  let shown: string | undefined, firstProgress = true;
  const show = (job: FinishJob) => { if (shown !== job.id) { shown = job.id; live?.start(STEP[job.kind]); } };
  try {
    for (;;) {
      if (stopped) break;
      const pending = options.jobs.filter(job => !TERMINAL.has(row(job.id)?.state ?? "done") && !background.has(job.id));
      if (!pending.length) break;
      // The code map waits for the index, which says how big the repo is: a big one goes to the background.
      if (pending[0]!.smallOnly && (indexed() ?? Infinity) > smallMapFiles()) {
        background.add(pending[0]!.id); only.delete(pending[0]!.id);
        continue;
      }
      const next = pending[0]!;
      // Only cancel work that another process hasn't picked up.
      if (next.kind === "graph-build" && indexed() === 0) {
        const graph = row(next.id);
        if (graph?.state === "queued" && requestJob(writer, next.id, "cancel", graph).state === "cancelled") {
          skipped.add(next.id); only.delete(next.id);
          continue;
        }
      }
      show(next);
      const ran = runOneBatch(writer, self, {
        only,
        onProgress: (job, text) => {
          if (stopped) return;
          if (firstProgress) { firstProgress = false; options.onFirstProgress?.(); }
          const match = /^([\d,]+) of ([\d,]+)/u.exec(text);
          const fraction = match ? Number(match[1]!.replace(/,/gu, "")) / Math.max(1, Number(match[2]!.replace(/,/gu, ""))) : undefined;
          show(options.jobs.find(item => item.id === job.id) ?? next);
          live?.update(text, fraction);
        },
      });
      const outcome = await Promise.race([ran, stop]);
      if (outcome === "stop") break;
      if (outcome === "idle") {
        // Held elsewhere (the background process) or waiting: show its progress until it finishes.
        live?.update(row(next.id)?.progress ?? (row(next.id)?.state === "running" ? "running in the background process" : "waiting"));
        await Promise.race([new Promise(resolve => setTimeout(resolve, POLL_MS)), stop]);
      }
    }
  } finally { await live?.stop(); }

  const summaries = new Map<string, string>();
  for (const job of options.jobs) {
    const found = summary(job.id);
    if (found) summaries.set(job.id, found);
  }
  const later: Finding[] = [];
  if (background.size) {
    const { ensureBackground } = await import("../record/background.js");
    const launch = ensureBackground();
    if (!launch.started && launch.reason === "disabled") {
      later.push({ state: "attention", text: "Code map: queued. Background work is off. Run `mex jobs run` to build it." });
    } else if (!launch.started && (launch.reason === "failed" || launch.reason === "no-entry")) {
      later.push({ state: "attention", text: "Code map: queued. Background work couldn't start. Run `mex jobs run` to build it." });
    } else {
      later.push({ state: "background", text: "Code map: building in the background (`mex jobs`)" });
    }
  }
  if (skipped.size) later.push({ state: "ok", text: "Code map: nothing to map yet" });
  const rows = options.jobs.filter(job => !background.has(job.id) && !skipped.has(job.id)).map(job => row(job.id)).filter((item): item is JobRow => !!item);
  const templates = await readTemplateFinding(options.checkout);
  const review = templates ? [templates] : [];
  if (rows.some(item => !TERMINAL.has(item.state))) {
    releaseJobs(writer, self);
    const { ensureBackground } = await import("../record/background.js");
    try { ensureBackground(); } catch { /* the next command starts it */ }
    const done = rows.filter(item => TERMINAL.has(item.state));
    const pending = rows.filter(item => !TERMINAL.has(item.state));
    const facts = await readFacts(options);
    return {
      findings: [
        ...resultFindings(done, facts, summaries, { folder: options.folder }), ...later, ...review,
        ...pending.map(item => ({ state: "background" as const, text: stillRunningLine(item.kind) })),
      ],
      handedOff: true, interrupted,
    };
  }
  return { findings: [...resultFindings(rows, await readFacts(options), summaries, { folder: options.folder }), ...later, ...review], handedOff: false, interrupted: false };
}

async function readFacts(options: FinishOptions): Promise<CodeFactsFile | undefined> {
  if (!options.jobs.some(job => job.kind === "code-facts")) return undefined;
  const { readFactFile } = await import("./facts.js");
  return readFactFile<CodeFactsFile>(options.writer.location, options.projectId, "code-facts.json");
}
