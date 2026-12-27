import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openRecord } from "../../record/index.js";
import type { EnqueueOptions } from "../../record/jobs.js";
import { formatStatus, readStatus, statusProblems } from "../../status.js";
import { NETWORK_KIND, networkRowKey } from "../network-proof.js";
import { DAY_MS, queueOverdueNetwork, SCHEDULE } from "../weekly-schedule.js";

const repo = { host: "github.com", slug: "example/repo" } as const;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-lapse-")));
  roots.push(root);
  const checkout = join(root, "repo"), home = join(root, "home");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  const writer = openRecord({ projectPath: checkout, home, create: true });
  const registered = writer.checkout(checkout)!;
  const project = registered.project_id;
  const now = Date.now();
  writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(project, SCHEDULE, JSON.stringify({
    checkout: registered.path, origin: repo, source: repo, visibility: "public", agent: "codex", setup: "best-only", preferred: [],
    head: "a".repeat(40), since: new Date(now - 30 * DAY_MS).toISOString(), due: now + 3 * DAY_MS,
  }));
  const observe = (url: string, daysAgo: number, state = "same") => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(project, networkRowKey(url, "sha256:" + "a".repeat(64)), JSON.stringify({ state, at: new Date(now - daysAgo * DAY_MS).toISOString() }));
  return { root, checkout, home, writer, project, now, observe };
}

it("queues the weekly link check alone once a source has gone two weeks unread, and retries a failing one daily", () => {
  const { writer, project, now, observe } = setup();
  const queued: EnqueueOptions[] = [];
  const queue = (_writer: unknown, options: EnqueueOptions) => { queued.push(options); return { id: queued.length } as never; };
  try {
    observe("https://github.com/example/repo/pull/1", 13);
    queueOverdueNetwork(writer, queue, now);
    expect(queued).toEqual([]);
    // Never read, or read and found unreadable: not a known state, so not the clock.
    observe("https://github.com/example/repo/pull/2", 40, "unavailable");
    queueOverdueNetwork(writer, queue, now);
    expect(queued).toEqual([]);
    observe("https://github.com/example/repo/pull/3", 15);
    queueOverdueNetwork(writer, queue, now);
    expect(queued.map(item => [item.kind, item.projectId])).toEqual([[NETWORK_KIND, project]]);
    // Offline: the pass ran and read nothing. Not again the same day.
    queueOverdueNetwork(writer, queue, now + 60_000);
    expect(queued).toHaveLength(1);
    queueOverdueNetwork(writer, queue, now + DAY_MS + 1);
    expect(queued).toHaveLength(2);
  } finally { writer.close(); }
});

it("says in status and doctor why learned rules are held back after 60 days without a link check", () => {
  const { checkout, home, writer, observe } = setup();
  try {
    observe("https://github.com/example/repo/pull/1", 59);
    expect(readStatus({ cwd: checkout, home }).lapsedSources).toBeUndefined();
    observe("https://github.com/example/repo/pull/2", 61);
    const view = readStatus({ cwd: checkout, home });
    expect(view.lapsedSources).toBe(1);
    const line = "1 learned rule source has not been checked on GitHub for 60 days, so MEX holds those rules back. Check that `gh auth status` works here; MEX checks them again at its next background run.";
    expect(formatStatus(view, { ascii: true })).toContain(line);
    expect(statusProblems(view)).toContain(line);
  } finally { writer.close(); }
});
