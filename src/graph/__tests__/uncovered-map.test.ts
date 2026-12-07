/**
 * A repo whose sources the code map cannot read used to look finished.
 * These builds are the same paths setup, doctor and `mex graph` print.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { runOneBatch, type JobRow } from "../../record/jobs.js";
import "../../record/job-kinds.js";
import { formatStatus, type StatusView } from "../../status.js";
import { runGraph, runGraphStatus } from "../cli-graph.js";
import { readCodeMapLine } from "../doctor-line.js";
import { graphEngineBinary } from "../native-engine.js";
import { queueGraphBuild } from "../queue.js";

const roots: string[] = [];
const SENTENCE = "The code map doesn't cover Go yet. Agents use search there.";
afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "mex-uncovered-"));
  roots.push(root);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@example.test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "T"], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, text);
  }
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-qm", "sources"], { cwd: root });
  vi.stubEnv("MEX_HOME", join(root, "home"));
  return root;
}

function capture(run: () => Promise<void>): Promise<string[]> {
  const output: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation(line => { output.push(String(line)); });
  return run().finally(() => { log.mockRestore(); }).then(() => output);
}

const view = {
  version: "test",
  repository: { state: "on", capture: "on" },
  agents: [],
  binary: { state: "native", version: "test" },
  hookErrors: null,
  knowledge: { personal: 0, team: 0, hints: 0, checks: { held: 0, changed: 0, broken: 0, unknown: 0 } },
  background: { waiting: 0, running: 0 },
  modelUse: { runs: 0, percent: null, capPercent: 3, estimated: true },
} as StatusView;

it("says a Go repo is not covered, and a second run still says so", async () => {
  const root = repo({ "main.go": "package main\n\nfunc main() {}\n" });
  const writer: RecordWriter = openRecord({ projectPath: root });
  try {
    const projectId = writer.checkout(root)!.project_id;
    const id = queueGraphBuild(writer, projectId, root);
    await runOneBatch(writer, "test", { only: new Set([id]) });
    const job = () => writer.db.prepare("SELECT state FROM jobs WHERE id=?").get(id) as Pick<JobRow, "state">;
    const summary = () => (writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { summary: string }).summary;
    expect(job().state).toBe("done");
    expect(summary()).toBe("Code map: doesn't cover Go yet. Agents use search there.");
    expect(summary()).not.toContain("built");
    expect(summary()).not.toContain("0 files");
    const again = queueGraphBuild(writer, projectId, root);
    await runOneBatch(writer, "test", { only: new Set([again]) });
    const againSummary = (writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY rowid DESC LIMIT 1").get(again) as { summary: string }).summary;
    expect(againSummary).toBe("Code map: doesn't cover Go yet. Agents use search there.");
    expect(againSummary).not.toContain("built");
    expect(againSummary).not.toContain("already current");

    const line = await readCodeMapLine(root, false);
    expect(line).toEqual({ state: "fresh", detail: "doesn't cover Go yet. Agents use search there." });
    const doctor = formatStatus(view, { doctor: true, ascii: true, codeMap: line, now: Date.parse("2026-12-06T00:00:00Z") });
    expect(doctor).toContain("ok Code map: doesn't cover Go yet. Agents use search there.");
    expect(doctor).not.toContain("! Code map");
    expect(doctor).not.toContain("!!");
    expect(doctor).not.toContain("built and fresh");

    const graph = await capture(() => runGraph({ root }));
    expect(graph).toEqual([SENTENCE]);
    expect(process.exitCode ?? 0).toBe(0);
    const status = await capture(() => runGraphStatus({ root }));
    expect(status).toContain("Graph status: fresh");
    expect(status).toContain(SENTENCE);
    expect(status.join("\n")).not.toMatch(/!!|0 nodes|0 files/u);
    const json = JSON.parse((await capture(() => runGraph({ root, json: true }))).join(""));
    expect(json.operation).toBe("unchanged");
    expect(json.unindexedSources).toMatchObject({ total: 1, byExtension: { ".go": 1 }, truncated: false });
    expect(JSON.stringify(json)).not.toContain("doesn't cover");
    expect(process.exitCode ?? 0).toBe(0);
  } finally { writer.close(); }
}, 180_000);

it("keeps the count and names Go when most of the repo is Go", async () => {
  const root = repo({
    "src/a.ts": "export function ping(): number { return 1; }\n",
    "cmd/a.go": "package main\n",
    "cmd/b.go": "package main\n",
    "cmd/c.go": "package main\n",
  });
  const output = await capture(() => runGraph({ root }));
  const built = output.find(line => line.startsWith("Code graph built:"));
  expect(built).toMatch(/^Code graph built: \d+ nodes, \d+ edges across 1 files in \d+ms\. The code map doesn't cover Go yet\. Agents use search there\.$/u);
  expect(output.some(line => line.startsWith("Not indexed:"))).toBe(false);
  expect(output.join("\n")).not.toContain("!!");
  const line = await readCodeMapLine(root, false);
  const doctor = formatStatus(view, { doctor: true, ascii: true, codeMap: line, now: Date.parse("2026-12-06T00:00:00Z") });
  expect(doctor).not.toContain("!!");
  if (graphEngineBinary()) {
    expect(line).toEqual({ state: "fresh", detail: "built and fresh. It doesn't cover Go yet. Agents use search there." });
    expect(doctor).toContain("ok Code map: built and fresh. It doesn't cover Go yet. Agents use search there.");
    expect(doctor).not.toContain("! Code map");
  } else {
    // No native binary degrades a mixed map on its own. That mark is the engine, and the sentence stays off it.
    expect(line.detail).toContain("Node fallback");
    expect(line.detail).not.toContain("doesn't cover");
  }
}, 180_000);

it("leaves a covered repo's code map line unchanged", async () => {
  const root = repo({
    "src/a.ts": "export function ping(): number { return 1; }\n",
    "README.md": "Notes.\n",
  });
  const output = await capture(() => runGraph({ root }));
  const built = output.find(line => line.startsWith("Code graph built:"));
  expect(built).toMatch(/^Code graph built: \d+ nodes, \d+ edges across 1 files in \d+ms$/u);
  expect(output.some(line => /doesn't cover|Not indexed|Agents use search/u.test(line))).toBe(false);
  const line = await readCodeMapLine(root, false);
  if (graphEngineBinary()) expect(line).toEqual({ state: "fresh", detail: "built and fresh" });
  else expect(line.detail).not.toContain("doesn't cover");
  const status = await capture(() => runGraphStatus({ root }));
  expect(status.some(row => row.includes("doesn't cover") || row.includes("Agents use search"))).toBe(false);
}, 180_000);
