import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { openRecord, type RecordWriter } from "../index.js";
import { backgroundReport, backgroundStatus, describeBackground, runBackground } from "../background.js";
import { renderJobs, runJobsList } from "../jobs-command.js";
import { encodeMemoryRestart, MEMORY_HOLD_REASON, MEMORY_RESTART_KEY, MEMORY_RESTART_LIMIT } from "../memory-restart.js";
import { formatStatus, readStatus, type StatusView } from "../../status.js";
import { Rich } from "../../repo-start/rich.js";

const IDLE_MS = 15 * 60_000;
let root: string;
let writer: RecordWriter;

function open(): void {
  root = mkdtempSync(join(tmpdir(), "mex-bg-status-"));
  vi.stubEnv("MEX_HOME", root);
  vi.stubEnv("MEX_TELEMETRY", "0");
  vi.stubEnv("DO_NOT_TRACK", "1");
  writer = openRecord({ isNetwork: () => false });
}

afterEach(() => {
  writer?.close();
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function lease(now: number, options: { live?: boolean; hubUntil?: number; startedAt?: number } = {}): void {
  const live = options.live !== false;
  writer.db.prepare("UPDATE background SET owner=?,pid=?,version='test',started_at=?,heartbeat_at=?,hub_until=? WHERE id=1")
    .run(live ? "background:test" : null, live ? process.pid : null,
      new Date(options.startedAt ?? now - 20 * 60_000).toISOString(),
      new Date(live ? now : now - 60_000).toISOString(),
      options.hubUntil === undefined ? null : new Date(options.hubUntil).toISOString());
}

function activity(at: number, busy?: "graph"): void {
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background','activity',?)")
    .run(JSON.stringify({ at: new Date(at).toISOString(), ...(busy ? { busy } : {}) }));
}

function job(id: string, state: string): void {
  writer.db.prepare("INSERT INTO projects(id,root_path,kind,created_at) VALUES('p','/work/repo','folder','2026')").run();
  writer.db.prepare(`INSERT INTO jobs(id,project_id,kind,state,tokens_used,created_at,updated_at)
    VALUES(?, 'p', 'test-cli', ?, 0, '2026-12-07T02:00:00Z', '2026-12-07T02:00:00Z')`).run(id, state);
}

describe("background status", () => {
  it("says an up helper with nothing to do is idle, and when it stops", () => {
    open();
    const now = Date.parse("2026-12-07T02:22:35.000Z");
    const lastWork = now - 12 * 60_000;
    lease(now);
    activity(lastWork);
    const status = backgroundStatus(writer, now);
    const text = describeBackground(status, now);
    expect(status.running).toBe(true);
    expect(status.activity).toBe("idle");
    expect(status.stopsAt).toBe(lastWork + IDLE_MS);
    expect(text).toBe(`Background: idle. It stops at ${new Date(status.stopsAt!).toLocaleTimeString()}.`);
    expect(text).not.toMatch(/running \(since/u);
    expect(text).not.toContain("running a job");
    const report = backgroundReport(status);
    expect(report).toMatchObject({ running: false, process: "up", activity: "idle", working: false, jobsRunning: 0 });
    expect(report.stopsAt).toBe(new Date(status.stopsAt!).toISOString());
    expect(JSON.stringify(report)).not.toContain("running a job");
    const plain = renderJobs([], status, { now }).join("\n");
    const rich = renderJobs([], status, { now, rich: new Rich() }).map(stripVTControlCharacters).join("\n");
    expect(plain).toContain(text);
    expect(plain).not.toContain("running since");
    expect(rich).toContain("Background: idle.");
    expect(rich).not.toMatch(/running \(since|running since/u);
  });

  it("says when a job is running, and when work is only waiting", () => {
    open();
    const now = Date.parse("2026-12-07T02:22:35.000Z");
    lease(now);
    activity(now - 12 * 60_000);
    job("run", "running");
    const running = backgroundStatus(writer, now);
    expect(describeBackground(running, now)).toBe("Background: running a job.");
    expect(describeBackground(running, now)).not.toContain("idle");
    expect(backgroundReport(running)).toMatchObject({ running: true, working: true, activity: "job", jobsRunning: 1 });
    writer.db.prepare("UPDATE jobs SET state='queued' WHERE id='run'").run();
    const waiting = backgroundStatus(writer, now);
    expect(describeBackground(waiting, now)).toBe("Background: up, with work waiting.");
    expect(describeBackground(waiting, now)).not.toContain("running a job");
    expect(describeBackground(waiting, now)).not.toContain("idle");
    expect(backgroundReport(waiting).running).toBe(false);
    writer.db.prepare("INSERT INTO jobs(id,project_id,kind,state,tokens_used,created_at,updated_at) VALUES('two','p','test-cli','running',0,'2026','2026')").run();
    writer.db.prepare("UPDATE jobs SET state='running' WHERE id='run'").run();
    expect(describeBackground(backgroundStatus(writer, now), now)).toBe("Background: running 2 jobs.");
  });

  it("keeps the Hub and the code map distinct from idle, and ignores a note after the helper stops", () => {
    open();
    const now = Date.parse("2026-12-07T02:22:35.000Z");
    lease(now, { hubUntil: now + 60_000 });
    activity(now - 12 * 60_000);
    expect(describeBackground(backgroundStatus(writer, now), now)).toBe("Background: up while the Hub is open.");
    writer.db.prepare("UPDATE background SET hub_until=NULL WHERE id=1").run();
    writer.db.prepare("UPDATE settings SET value=? WHERE scope='background' AND key='activity'")
      .run(JSON.stringify({ at: new Date(now).toISOString(), busy: "graph" }));
    const mapping = backgroundStatus(writer, now);
    expect(describeBackground(mapping, now)).toBe("Background: working on the code map.");
    expect(describeBackground(mapping, now)).not.toContain("idle");
    expect(backgroundReport(mapping).working).toBe(true);
    lease(now, { live: false });
    const down = backgroundStatus(writer, now);
    expect(down.running).toBe(false);
    expect(down.activity).toBeUndefined();
    expect(describeBackground(down, now)).toBe("Background: not running. It starts when work is waiting; `mex jobs run` runs it here.");
    expect(describeBackground(down, now)).not.toContain("code map");
    expect(backgroundReport(down)).toMatchObject({ running: false, process: "down", working: false, activity: "down" });
  });

  it("leaves off, not started, and a memory hold unchanged", () => {
    expect(describeBackground(undefined)).toBe("Background: not started yet.");
    expect(describeBackground({ enabled: false, running: false })).toBe("Background: off · run waiting jobs here with `mex jobs run`");
    const held = describeBackground({ enabled: true, running: false, hold: MEMORY_HOLD_REASON });
    expect(held).toContain(MEMORY_HOLD_REASON);
    expect(held).not.toContain("idle");
    open();
    const now = Date.parse("2026-12-07T02:22:35.000Z");
    lease(now);
    activity(now);
    vi.stubEnv("MEX_BACKGROUND", "0");
    const off = describeBackground(backgroundStatus(writer, now), now);
    expect(off).toBe("Background: off · run waiting jobs here with `mex jobs run`");
    expect(off).not.toContain("idle");
    writer.db.prepare("UPDATE background SET owner=NULL,pid=NULL,heartbeat_at=NULL WHERE id=1").run();
    writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES('background',?,?)").run(
      MEMORY_RESTART_KEY, encodeMemoryRestart({ count: MEMORY_RESTART_LIMIT, since: now, hold: true }));
    vi.stubEnv("MEX_BACKGROUND", "");
    const hold = describeBackground(backgroundStatus(writer, now), now);
    expect(hold).toContain("Out of memory, and restarting did not help.");
    expect(hold).not.toContain("idle");
    const bare = { version: "test", repository: null, agents: [], binary: { state: "unknown" as const }, hookErrors: null,
      knowledge: null, background: { waiting: 0, running: 0 }, modelUse: null } as StatusView;
    const printed = formatStatus(bare, { doctor: true, now });
    expect(printed).toContain("No jobs waiting");
    expect(printed).not.toContain("idle");
  });

  it("shows the same idle line in mex jobs, mex status and mex doctor", async () => {
    open();
    // `mex jobs` reads the lease against the real clock. A fixed instant falls outside the 15s lease later the same day.
    const now = Date.now();
    lease(now, { startedAt: now - 20 * 60_000 });
    activity(now - 12 * 60_000);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); });
    await runJobsList({ json: true });
    const listed = JSON.parse(lines.join("\n")) as { background: { running: boolean; activity: string; process: string } };
    expect(listed.background).toMatchObject({ running: false, activity: "idle", process: "up", working: false });
    expect(JSON.stringify(listed.background)).not.toMatch(/running \(since/u);
    const view = readStatus({ isNetwork: () => false, now, cwd: root });
    expect(view.background?.running).toBe(0);
    expect(view.background?.helper).toContain("Background: idle. It stops at");
    const doctor = formatStatus(view, { doctor: true, now });
    const status = formatStatus(view, { now });
    expect(doctor).toContain(view.background?.helper ?? "");
    expect(status).toContain(view.background?.helper ?? "");
    expect(doctor).toContain("No jobs waiting");
    expect(doctor).not.toMatch(/· \d+ running/u);
    expect(doctor).not.toMatch(/running \(since/u);
  });

  it("records the last moment of work, which is what a later status uses", async () => {
    open();
    const started = Date.parse("2026-12-07T02:10:00.000Z");
    let tick = 0;
    const clock = () => started + tick++ * 1000;
    const reason = await runBackground({
      home: writer.location.home, isNetwork: () => false,
      settings: { idleMs: 0, pollMs: 5, heartbeatMs: 60_000, memoryMb: 4096 },
      memory: () => 0, clock,
    });
    expect(reason).toBe("idle");
    const raw = writer.setting("background", "activity");
    expect(raw).toBeTruthy();
    const noted = JSON.parse(raw!) as { at: string; busy?: string };
    expect(noted.busy).toBeUndefined();
    const at = Date.parse(noted.at);
    expect(at).not.toBe(started);
    const now = at + 60_000;
    writer.db.prepare("UPDATE background SET owner='background:test',pid=?,version='test',heartbeat_at=?,started_at=? WHERE id=1")
      .run(process.pid, new Date(now).toISOString(), new Date(started).toISOString());
    const status = backgroundStatus(writer, now);
    expect(status.running).toBe(true);
    expect(status.activity).toBe("idle");
    expect(status.stopsAt).toBe(at + IDLE_MS);
    expect(status.stopsAt).not.toBe(started + IDLE_MS);
    expect(describeBackground(status, now)).not.toMatch(/running \(since/u);
  }, 20_000);
});
