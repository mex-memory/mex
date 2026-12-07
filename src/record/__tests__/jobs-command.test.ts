import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRecord } from "../index.js";
import { describeJob, listJobs, registerJobKind } from "../jobs.js";
import { longPathLimitSentence } from "../git-checkout.js";
import { realPath } from "../project.js";
import { renderJobs, runCancel, runJobsAction, runJobsList } from "../jobs-command.js";
import { MEMORY_HOLD_REASON } from "../memory-restart.js";
import { Rich } from "../../repo-start/rich.js";
import { stripVTControlCharacters } from "node:util";

registerJobKind({ name: "test-cli", label: "Test work", scope: "project", sideEffects: "none", runBatch: () => ({ checkpoint: 1, done: true }),
  details: () => "Additional detail about this run.",
});

let lines: string[];
beforeEach(() => {
  vi.stubEnv("MEX_HOME", mkdtempSync(join(tmpdir(), "mex-jobs-cli-")));
  vi.stubEnv("MEX_BACKGROUND", "0");
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
  const writer = openRecord({ isNetwork: () => false });
  try {
    writer.db.prepare("INSERT INTO projects(id,root_path,kind,created_at) VALUES('f-a','/work/repo-a','folder','2026')").run();
    writer.db.prepare("INSERT INTO projects(id,root_path,kind,created_at) VALUES('f-b','/work/repo-b','folder','2026')").run();
    const insert = writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,reason,progress,results,tokens_used,created_at,updated_at)
      VALUES(?,?,'test-cli',?,?,?,?,0,?,?)`);
    insert.run("old", "f-a", "done", null, "12 / 12 parsed", 12, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    insert.run("mid", "f-b", "waiting", "Paused: Claude Code is logged out", "batch 2 of 5", 1, "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z");
    insert.run("new", "f-a", "queued", null, null, 0, "2026-01-03T00:00:00Z", "2026-01-03T00:00:00Z");
  } finally { writer.close(); }
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("mex jobs", () => {
  it("does not show an old off reason after the checkout is back on", async () => {
    const writer = openRecord({ projectPath: mkdtempSync(join(tmpdir(), "mex-jobs-enabled-")), isNetwork: () => false });
    try {
      const checkout = writer.db.prepare("SELECT project_id,path FROM checkouts").get()!;
      writer.db.prepare("UPDATE checkouts SET state='on' WHERE path=?").run(checkout.path!);
      writer.db.prepare("UPDATE jobs SET project_id=?,state='waiting',reason=? WHERE id='new'")
        .run(checkout.project_id!, "Waiting: MEX is off here");
      await runJobsList({});
      expect(lines.join("\n")).toContain("waiting · resumes when picked up");
      expect(lines.join("\n")).not.toContain("MEX is off here");
      writer.db.prepare("UPDATE checkouts SET state='off' WHERE path=?").run(checkout.path!);
      lines.length = 0;
      await runJobsList({});
      expect(lines.join("\n")).toContain("Waiting: MEX is off here");
    } finally { writer.close(); }
  });
  it("shows the latest run per repo, and keeps the original job number in history", async () => {
    await runJobsList({});
    const text = lines.join("\n");
    expect(lines[0]).toBe("Background: off · run waiting jobs here with mex jobs run");
    expect(text).toMatch(/repo-a  \/work\/repo-a\n\s+1 \.\. Test work\s+queued[\s\S]+repo-b/u);
    expect(text).toContain("waiting · Paused: Claude Code is logged out · batch 2 of 5 · 1 result so far");
    expect(text).not.toMatch(/\b3 ok Test work/u);
    expect(text).not.toContain("12 / 12 parsed");
    expect(text).not.toContain("Additional detail");
    await runJobsList({ all: true, details: true });
    const history = lines.join("\n");
    expect(history).toMatch(/repo-a  \/work\/repo-a\n\s+1 \.\. Test work\s+queued\n[^\n]+\n\s+3 ok Test work\s+\d+ h ago · 12 results/u);
    expect(history).toContain("Additional detail about this run.");
  });
  it("prints the same rows as JSON for tools, without internal ids", async () => {
    await runJobsList({ json: true });
    const out = JSON.parse(lines.join("\n"));
    expect(out.background).toMatchObject({ running: false, enabled: false });
    expect(out.jobs.map((job: { position: number; state: string }) => [job.position, job.state])).toEqual([[1, "queued"], [2, "waiting"], [3, "done"]]);
    expect(JSON.stringify(out)).not.toMatch(/"id"|"old"|"mid"|"new"/);
  });
  it("pauses, resumes and cancels by list number", () => {
    runJobsAction("pause", "1");
    expect(lines.at(-1)).toBe("Test work in repo-a is paused.");
    runJobsAction("resume", "#1");
    expect(lines.at(-2)).toBe("Test work in repo-a is queued.");
    runJobsAction("cancel", "2");
    expect(lines.at(-1)).toBe("Test work in repo-b is cancelled.");
    expect(() => runJobsAction("cancel", "9")).toThrow("There is no job 9 in `mex jobs`.");
  });
  it("says when restarting after a memory stop did not help", () => {
    const lines = renderJobs([], { enabled: true, running: false, hold: MEMORY_HOLD_REASON });
    expect(lines[0]).toContain("Out of memory, and restarting did not help.");
    expect(lines[0]).toContain("mex jobs run");
    const item = { position: 1, kind: "learn-deeper", label: "Deep analysis", state: "queued" as const,
      project: null, reason: MEMORY_HOLD_REASON, doing: null, batches: 1, results: 0,
      tokens: { used: 0, estimate: null }, createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z",
      finishedAt: null, pending: null };
    expect(describeJob(item)).toContain(MEMORY_HOLD_REASON);
    expect(describeJob(item)).not.toContain("last try");
    const failed = describeJob({ ...item, reason: "The disk was busy." });
    expect(failed).toContain("queued (last try: The disk was busy.)");
  });
  it("says so when there are no jobs yet", async () => {
    vi.stubEnv("MEX_HOME", mkdtempSync(join(tmpdir(), "mex-jobs-empty-")));
    await runJobsList({});
    expect(lines).toEqual(["Background: not started yet.", "No jobs yet."]);
  });
  it("shows running and queued work before newer ended jobs, and colours commands", () => {
    const writer = openRecord();
    try {
      const items = listJobs({ all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never }, -1, { latest: true });
      const [queued, waiting] = items;
      const running = { ...queued!, position: 5, state: "running" as const };
      const done = { ...queued!, position: 2, state: "done" as const, finishedAt: "2026-01-03T00:00:00Z", summary: "453 files" };
      const fresh = { ...done, position: 3, finishedAt: "2026-01-03T00:02:30Z", summary: "12 files" };
      const rich = new Rich();
      const lines = renderJobs([queued!, done, fresh, waiting!, running], { enabled: false, running: false }, {
        rich, now: Date.parse("2026-01-03T00:03:00Z"),
      });
      const rendered = lines.map(stripVTControlCharacters).join("\n");
      expect(lines[0]).toContain(rich.cmd("mex jobs run"));
      expect(rendered).toMatch(/MEX JOBS[\s\S]+repo-a  \/work\/repo-a[\s\S]+repo-b  \/work\/repo-b/u);
      expect(rendered).toMatch(/5 ◐ Test work\s+running[^\n]*\n\s+1 ◌ Test work\s+queued\n\s+3 ✓ Test work\s+just now · 12 files\n\s+2 ✓ Test work\s+3 min ago · 453 files/u);
      expect(lines.slice(-3, -1).map(stripVTControlCharacters)).toEqual([
        "   mex cancel stops running jobs in this repo · mex jobs cancel <n> stops one",
        "   --all shows history · --details shows notes",
      ]);
    } finally { writer.close(); }
  });
  it("requires --yes in a script and cancels every live job with it", async () => {
    expect(await runCancel({ all: true })).toBe(1);
    expect(lines.at(-1)).toBe("Pass --yes to confirm: mex cancel --all --yes");
    expect(await runCancel({ all: true, yes: true })).toBe(0);
    expect(lines).toContain("Stopped test work in repo-a.");
    expect(lines).toContain("Stopped test work in repo-b.");
    expect(await runCancel({ all: true, yes: true })).toBe(0);
    expect(lines.at(-1)).toBe("No live jobs on this computer.");
  });
  it("does not stop jobs when git does not answer", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "mex-cancel-"));
    try {
      const code = await runCancel({
        cwd,
        git: () => { throw Object.assign(new Error("slow"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null }); },
      });
      expect(code).toBe(1);
      expect(lines.join("\n")).toBe("Git didn't answer, so MEX didn't stop any jobs. Run `mex cancel` again.");
      expect(lines.join("\n")).not.toContain("--all");
      const writer = openRecord();
      try {
        expect(writer.db.prepare("SELECT id, state FROM jobs ORDER BY id").all()).toEqual([
          { id: "mid", state: "waiting" },
          { id: "new", state: "queued" },
          { id: "old", state: "done" },
        ]);
      } finally { writer.close(); }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  it("does not stop jobs when git refuses, and quotes what git said", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "mex-cancel-refused-"));
    const line = "fatal: detected dubious ownership in repository at 'C:/Keep/This Path'";
    let calls = 0;
    try {
      const code = await runCancel({
        cwd,
        git: () => {
          calls += 1;
          throw Object.assign(new Error(line), { status: 128, signal: null, stderr: `warning: extra\n${line}\nTo add an exception\n` });
        },
      });
      expect(code).toBe(1);
      expect(calls).toBe(1);
      expect(lines.join("\n")).toBe(`Git said "${line}". MEX didn't stop any jobs. Fix that, then run \`mex cancel\` again.`);
      expect(lines.join("\n")).not.toContain("Git didn't answer");
      expect(lines.join("\n")).not.toContain("--all");
      expect(lines.join("\n")).not.toContain("c:/keep/this path");
      const writer = openRecord();
      try {
        expect(writer.db.prepare("SELECT id, state FROM jobs ORDER BY id").all()).toEqual([
          { id: "mid", state: "waiting" },
          { id: "new", state: "queued" },
          { id: "old", state: "done" },
        ]);
      } finally { writer.close(); }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  it("does not stop jobs or call the checkout a folder when the path is too long", async () => {
    for (const stderr of [
      "fatal: Filename too long\n",
      "fatal: Invalid path 'C:/src/checkout': Filename too long\n",
      "fatal: cannot change to 'C:/src/checkout': Filename too long\n",
    ]) {
      lines.length = 0;
      const cwd = mkdtempSync(join(tmpdir(), "mex-cancel-long-"));
      try {
        const code = await runCancel({
          cwd,
          git: () => { throw Object.assign(new Error(stderr), { status: 128, signal: null, stderr }); },
        });
        expect(code).toBe(1);
        expect(lines.join("\n")).toBe(longPathLimitSentence(realPath(cwd).length));
        expect(lines.join("\n")).not.toContain("No live jobs");
        expect(lines.join("\n")).not.toContain("--all");
        expect(lines.join("\n")).not.toContain("isn't a git repo");
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    }
  });
  it("still points at cancel --all in a folder that is not a repo", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "mex-cancel-plain-"));
    try {
      expect(await runCancel({ cwd })).toBe(1);
      expect(lines.at(-1)).toBe("Run `mex cancel --all` to stop live jobs on this computer.");
      const writer = openRecord();
      try {
        expect(writer.db.prepare("SELECT state FROM jobs WHERE id=?").get("new")).toEqual({ state: "queued" });
      } finally { writer.close(); }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
});
