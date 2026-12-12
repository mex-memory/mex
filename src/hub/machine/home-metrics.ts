import type { MachineHome } from "@mex/hub-contracts/machine";
import { setImmediate } from "node:timers/promises";
import { openHooksReadOnly, openRecordReadOnly, type RecordReader } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { readStore } from "./read.js";

const DAY_MS = 86_400_000;
const PROJECT_LIMIT = 1_000;
const ACTIVITY_SCAN_LIMIT = 500_000;
const ACTIVITY_BUCKET_LIMIT = 40_000;
export const HOME_METRICS_BUDGET_MS = 180;

type Activity = MachineHome["activity"][number];
type Counts = Pick<Activity, "gave" | "heldBack">;
type HomeMetrics = Pick<MachineHome, "activity" | "agents" | "setUpAt" | "byRepo">;
type HomeProject = { id: string; created_at: string };

function registeredProjects(reader: RecordReader | undefined): HomeProject[] {
  const rows = reader?.all<HomeProject>("SELECT id,created_at FROM projects ORDER BY id LIMIT ?", PROJECT_LIMIT + 1) ?? [];
  if (rows.length > PROJECT_LIMIT) throw new Error("Home project scan limit exceeded");
  return rows;
}

export function registeredProjectIds(reader: RecordReader | undefined): string[] {
  return registeredProjects(reader).map(({ id }) => id);
}

export function homeTimeZone(zone: string | undefined): string {
  if (!zone || zone.length > 100 || /^[+-]/u.test(zone)) return "UTC";
  try { return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone; }
  catch { return "UTC"; }
}

function agentName(agent: string): string {
  if (agent === "claude-code") return "Claude Code";
  return agent.toLowerCase().replace(/[-_]+/gu, " ").replace(/(^|\s)\p{L}/gu, (letter) => letter.toUpperCase());
}

function activityWindow(zone: string, now: number) {
  const date = new Intl.DateTimeFormat("en", {
    timeZone: zone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit",
  });
  const localDay = (stamp: number | Date) => {
    const parts = Object.fromEntries(date.formatToParts(stamp).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
  const today = Date.parse(localDay(now));
  const days = Array.from({ length: 7 }, (_, index) => new Date(today - (6 - index) * DAY_MS).toISOString().slice(0, 10));
  const offset = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longOffset" });
  // India and other half-hour zones fit ten-minute boundaries. Quarter-hour
  // zones need a split inside that bucket to keep both sides of midnight exact.
  const splitBucket = days.some((day) => offset.formatToParts(new Date(day)).some(
    ({ type, value }) => type === "timeZoneName" && /:[0-5]5$/u.test(value),
  ));
  // Compare whole-second prefixes: RFC3339Nano omits fractional digits at
  // exact seconds, so comparing to a fractional ISO endpoint can drop rows.
  const from = new Date(now - 8 * DAY_MS).toISOString().slice(0, 19);
  const through = new Date(now + 1000).toISOString().slice(0, 19);
  return { days, from, through, splitBucket, localDay: (bucket: string) => localDay(new Date(bucket + ":00Z")) };
}

function blankActivity(days: readonly string[]): Activity[] {
  return days.map((day) => ({ day, sessions: 0, gave: 0, heldBack: 0 }));
}

function bucketSql(column: "ts" | "last_seen_at", splitBucket: boolean): string {
  // Go writes UTC RFC3339Nano. The prefix ends before the minute's units digit.
  const minute = splitBucket ? `CASE WHEN substr(${column},16,1)<'5' THEN '0' ELSE '5' END` : "'0'";
  return `substr(${column},1,15) || ${minute}`;
}

const receiptCounts = `
  count(CASE WHEN action IN ('given','replaced') AND moment<>'correction'
             AND substr(entry_id,1,4)<>'mex:' THEN 1 END) AS gave,
  count(CASE WHEN action='withheld' AND detail='' AND moment<>'correction'
             AND substr(entry_id,1,4)<>'mex:' THEN 1 END) AS heldBack`;

function checkedBuckets<T extends { scanned: number }>(rows: T[]): T[] {
  if (rows.length > ACTIVITY_BUCKET_LIMIT || rows.reduce((total, row) => total + row.scanned, 0) > ACTIVITY_SCAN_LIMIT) {
    throw new Error("Home activity scan limit exceeded");
  }
  return rows;
}

async function readHookMetrics(hooks: RecordReader, projects: Map<string, { activity: Activity[]; agents: Set<string> }>, window: ReturnType<typeof activityWindow>, checkpoint: () => Promise<void>) {
  const { from, through, splitBucket, days, localDay } = window;
  const registered = JSON.stringify([...projects.keys()]);
  const dayIndices = new Map(days.map((day, index) => [day, index]));
  const bucketIndices = new Map<string, number | undefined>();
  function activityAt(project: string, bucket: string) {
    if (!bucketIndices.has(bucket)) bucketIndices.set(bucket, dayIndices.get(localDay(bucket)));
    const index = bucketIndices.get(bucket);
    return index === undefined ? undefined : projects.get(project)?.activity[index];
  }
  // The transaction is local to this read-only connection and holds one WAL
  // snapshot across the counts and latest list. Closing the reader releases it.
  hooks.get("BEGIN");
  await checkpoint();
  const sessions = checkedBuckets(hooks.all<{ project_id: string; agent: string; bucket: string; scanned: number }>(`
    WITH recent AS (
      SELECT project_id, agent, ${bucketSql("last_seen_at", splitBucket)} AS bucket FROM sessions
      WHERE last_seen_at>=? AND last_seen_at<? AND project_id IN (SELECT value FROM json_each(?)) LIMIT ?
    )
    SELECT project_id,agent,bucket,count(*) AS scanned FROM recent GROUP BY project_id,agent,bucket LIMIT ?`,
    from, through, registered, ACTIVITY_SCAN_LIMIT + 1, ACTIVITY_BUCKET_LIMIT + 1));
  for (const row of sessions) {
    const day = activityAt(row.project_id, row.bucket);
    if (!day) continue;
    day.sessions += row.scanned;
    projects.get(row.project_id)?.agents.add(agentName(row.agent));
  }

  if (hooks.version < 2) return;
  await checkpoint();
  const detail = hooks.version >= 5 ? "d.detail" : "''";
  const deliveries = checkedBuckets(hooks.all<Counts & { project_id: string; bucket: string; scanned: number }>(`
    WITH recent AS (
      SELECT project_id,${bucketSql("ts", splitBucket)} AS bucket,action,moment,entry_id,agent_id,${detail} AS detail
      FROM deliveries AS d WHERE ts>=? AND ts<? AND project_id IN (SELECT value FROM json_each(?)) LIMIT ?
    )
    SELECT project_id,bucket,${receiptCounts},count(*) AS scanned FROM recent GROUP BY project_id,bucket LIMIT ?`,
    from, through, registered, ACTIVITY_SCAN_LIMIT + 1, ACTIVITY_BUCKET_LIMIT + 1));
  for (const row of deliveries) {
    const day = activityAt(row.project_id, row.bucket);
    if (!day) continue;
    day.gave += row.gave;
    day.heldBack += row.heldBack;
  }
}

export function emptyHomeMetrics(zone: string, now: number): HomeMetrics {
  return { activity: blankActivity(activityWindow(zone, now).days), agents: [], byRepo: {} };
}

export async function readHomeMetrics(
  location: LocationOptions, zone: string, now: number, signal: AbortSignal, budget = HOME_METRICS_BUDGET_MS,
): Promise<HomeMetrics> {
  const deadline = performance.now() + budget;
  const checkpoint = async () => {
    await setImmediate(undefined, { signal });
    if (performance.now() >= deadline) throw new Error("Home activity read timed out");
  };
  await checkpoint();
  const rows = readStore(openRecordReadOnly, location, registeredProjects);
  const window = activityWindow(zone, now);
  const projects = new Map(rows.map(({ id }) => [id, { activity: blankActivity(window.days), agents: new Set<string>() }]));
  if (projects.size) {
    const hooks = openHooksReadOnly(location);
    try {
      if (hooks?.diagnostic) throw new Error("Home activity could not be read");
      if (hooks) await readHookMetrics(hooks, projects, window, checkpoint);
    } finally { hooks?.close(); }
  }
  await checkpoint();
  const activity = blankActivity(window.days);
  const agents = new Set<string>();
  const byRepo = Object.fromEntries(rows.map(({ id, created_at }) => {
    const project = projects.get(id)!;
    for (const agent of project.agents) agents.add(agent);
    project.activity.forEach((day, index) => {
      activity[index].sessions += day.sessions;
      activity[index].gave += day.gave;
      activity[index].heldBack += day.heldBack;
    });
    return [id, { activity: project.activity, agents: [...project.agents].sort(), setUpAt: created_at }];
  }));
  return { activity, agents: [...agents].sort(), byRepo };
}
