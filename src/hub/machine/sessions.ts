import { lstatSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";
import { MachineAgentSessionDetailSchema, MachineAgentSessionsSchema,
  type MachineAgentSession, type MachineAgentSessionDetail, type MachineAgentSessions } from "@mex/hub-contracts/machine";
import { checkoutOn } from "../../controls/index.js";
import { containedDirectory, readBoundedTextFile } from "../../knowledge/files.js";
import { assertNoSecrets, stripHidden } from "../../knowledge/gates.js";
import { readHookErrors } from "../../record/hook-errors.js";
import { openHooksReadOnly, openRecordReadOnly, type RecordReader, type SessionRow } from "../../record/index.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { shortHash } from "../../record/project.js";
import { machineBusy } from "./agent-repair.js";
import { checkoutCollation, readStore } from "./read.js";
import { readSessionSteps } from "./sessions-steps.js";
import { HubRequestError } from "./security.js";

export const ACTIVITY_DAY_MS = 86_400_000;
const TEN_MINUTES = 600_000;
const SCAN_LIMIT = 1_600;
const COUNT_LIMIT = 400; // Same window as the terminal session report.
const PROJECT_SCAN_LIMIT = 2_000;
const SESSION_SCAN_LIMIT = 2_000;

export const invalidActivity = () => new HubRequestError(400, "INVALID_REQUEST", "Invalid activity request", "Open Activity again and try the request.");
const missingSession = () => new HubRequestError(404, "INVALID_REQUEST", "Session not found", "Open a session from the list.");
export const activityUnavailable = () => new HubRequestError(503, "RECORD_UNAVAILABLE", "MEX couldn’t read its activity",
  "Try again. If it keeps happening, run mex doctor.");

export function readActivityHooks<T>(location: LocationOptions, use: (hooks: RecordReader | undefined) => T): T {
  const record = recordLocation({ ...location, create: false });
  try {
    for (const path of [record.hooks, record.hooks + "-wal", record.hooks + "-shm"]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw activityUnavailable();
    }
    return readStore(openHooksReadOnly, location, use);
  } catch (error) {
    if (error instanceof HubRequestError) throw error;
    if (error instanceof Error && error.message.startsWith("hooks.db schema version ")) {
      throw new HubRequestError(409, "NEEDS_NEWER_MEX", "MEX needs an upgrade", "Update MEX to read the activity saved by a newer version.");
    }
    throw machineBusy(error) ?? activityUnavailable();
  }
}

export function activityText(value: string, max: number): string | undefined {
  try { assertNoSecrets(value); } catch { return undefined; }
  return stripHidden(value).replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, max) || undefined;
}

export function activityPath(value: string): string | undefined {
  if (!value || /[\p{Cc}]/u.test(value) || value.length > 4096 || stripHidden(value) !== value) return undefined;
  try { assertNoSecrets(value); return value; } catch { return undefined; }
}

export function activityAgent(raw: string) {
  const id = raw === "claude" ? "claude-code" : raw;
  const name = id === "claude-code" ? "Claude Code" : id === "codex" ? "Codex" :
    /^[a-z0-9_-]{1,64}$/u.test(id) ? id.replace(/[-_]+/gu, " ").replace(/(^|\s)[a-z]/gu, part => part.toUpperCase()).trim() : "";
  return name ? { id, name } : { id: "other", name: "Other agent" };
}

const repoPattern = /^[A-Za-z0-9._-]{1,128}$/u;
export function activityRepo(repo: string | undefined) {
  if (repo && !repoPattern.test(repo)) throw invalidActivity();
  return repo || undefined;
}

function validSession(id: string) {
  return id.length > 0 && Buffer.byteLength(id) <= 512 && !/[\p{Cc}]/u.test(id)
    && activityText(id, 512) === id;
}

export function sessionId(id: string) {
  if (!validSession(id)) throw invalidActivity();
  return id;
}

function recentCursor(text: string | undefined): { at: string; row: number } | undefined {
  if (text === undefined) return undefined;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z)~(\d{1,16})$/u.exec(text);
  if (!match || !Number.isFinite(Date.parse(match[1])) || !Number.isSafeInteger(Number(match[2]))) throw invalidActivity();
  return { at: match[1], row: Number(match[2]) };
}

type StoredSession = SessionRow & { row: number; branch: string | null; agent_home: string | null };
const profileColumns = (hooks: RecordReader) => hooks.version >= 19 ? "p.branch,p.agent_home" : "NULL branch,NULL agent_home";
const profileJoin = (hooks: RecordReader) => hooks.version >= 19 ? "LEFT JOIN session_profiles p USING(session_id)" : "";

function ownErrors(directory: string, row: StoredSession, errors = readHookErrors(directory)) {
  return errors?.recent.filter(error => error.activity?.session === row.session_id && error.activity.project === row.project_id
    && error.agent === row.agent) ?? [];
}

function validBeat(home: string, row: StoredSession) {
  const leaf = Buffer.from(row.session_id).map(byte => byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122 ||
    byte >= 48 && byte <= 57 || byte === 46 || byte === 95 || byte === 45 ? byte : 95).toString();
  const directory = /^[A-Za-z0-9_-]{1,64}$/u.test(row.agent) && containedDirectory(home, ["heartbeats", row.agent]);
  if (!directory) return undefined;
  const file = join(directory, leaf === "." || leaf === ".." ? "_" : leaf);
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile()) return undefined;
    const beat = JSON.parse(readBoundedTextFile(file, 64 << 10) ?? "null");
    if (beat?.session_id !== row.session_id || beat?.agent !== row.agent) return undefined;
    return { seen: info.mtimeMs, endedAt: typeof beat.ended === "string" && Number.isFinite(Date.parse(beat.ended)) ? beat.ended as string : undefined };
  } catch { return undefined; }
}

function counts(hooks: RecordReader, row: StoredSession) {
  if (hooks.version < 2) return { gave: 0, heldBack: 0, partial: false };
  const index = hooks.version >= 19 ? "INDEXED BY deliveries_session_record" : "INDEXED BY deliveries_presence";
  const scope = [row.session_id, row.project_id, row.checkout] as const;
  const source = hooks.version >= 19 ? "session_delivery_counts d" : "deliveries d";
  const clauses = hooks.version >= 19
    ? ["d.receipt_order", "d.gave", "d.held_back", "1"]
    : ["d.rowid", "d.action IN ('given','replaced')", "d.action='withheld'" + (hooks.version >= 5 ? " AND d.detail=''" : ""),
      "d.moment<>'correction' AND substr(d.entry_id,1,4)<>'mex:'"];
  const [key, gave, held, eligible] = clauses;
  const result = hooks.get<{ scanned: number; n: number; gave: number; heldBack: number }>(`
    WITH scan AS MATERIALIZED (
      SELECT rowid FROM deliveries ${index}
      WHERE session_id=? AND project_id=? AND checkout=? LIMIT ?
    ), knowledge AS (
      SELECT ${gave} gave,${held} held FROM scan
      CROSS JOIN ${source} ON ${key}=scan.rowid
      WHERE ${eligible} ORDER BY scan.rowid LIMIT ?
    )
    SELECT (SELECT count(*) FROM scan) scanned,count(*) n,
      coalesce(sum(CASE WHEN row<=${COUNT_LIMIT} THEN gave END),0) gave,
      coalesce(sum(CASE WHEN row<=${COUNT_LIMIT} THEN held END),0) heldBack
    FROM (SELECT *,row_number() OVER () row FROM knowledge)
  `, ...scope, SCAN_LIMIT + 1, COUNT_LIMIT + 1)!;
  return { gave: result.gave, heldBack: result.heldBack, partial: result.n > COUNT_LIMIT || result.scanned > SCAN_LIMIT };
}

function profileHome(hooks: RecordReader, row: StoredSession): string | undefined {
  const home = row.agent_home && activityPath(row.agent_home);
  if (!home || !(isAbsolute(home) || win32.isAbsolute(home))) return undefined;
  const other = hooks.get(`SELECT 1 FROM session_profiles WHERE agent=? AND agent_home>? LIMIT 1`, row.agent, home)
    ?? hooks.get(`SELECT 1 FROM session_profiles WHERE agent=? AND agent_home>'' AND agent_home<? LIMIT 1`, row.agent, home);
  return other ? home : undefined;
}

function projectSession(hooks: RecordReader, location: ReturnType<typeof recordLocation>, row: StoredSession,
  now: number, errors: ReturnType<typeof readHookErrors>) {
  const activity = counts(hooks, row);
  const beat = validBeat(location.home, row);
  const paused = !!row.paused || !!lstatSync(join(location.directory, "hook-paused", shortHash(row.agent + "\0" + row.session_id)), { throwIfNoEntry: false });
  const lastSeen = Math.max(Date.parse(row.last_seen_at), beat?.seen ?? 0);
  const problems = ownErrors(location.directory, row, errors);
  // The page shows the timestamp of the newest saved activity, and uses the
  // heartbeat too for its liveness decision when a hook writes no activity.
  const session: MachineAgentSession = {
    id: row.session_id, repoId: row.project_id, agent: activityAgent(row.agent),
    checkout: activityPath(row.checkout) ?? "Private folder",
    branch: row.branch ? activityText(row.branch, 255) : undefined,
    agentHome: profileHome(hooks, row),
    startedAt: new Date(row.started_at).toISOString(), lastSeenAt: new Date(row.last_seen_at).toISOString(),
    running: !beat?.endedAt && lastSeen >= now - TEN_MINUTES, paused,
    gave: activity.gave, heldBack: activity.heldBack, problems: problems.length,
  };
  return { session, partial: activity.partial, endedAt: beat?.endedAt, problems };
}

export function readAgentSessions(location: LocationOptions, query: Record<string, string>, now: number): MachineAgentSessions {
  const repo = activityRepo(query.repo), limit = query.limit ?? "30", days = query.days ?? "7";
  const agent = query.agent === "claude" ? "claude-code" : query.agent || undefined;
  if (!/^([1-9]|[1-9][0-9]|100)$/u.test(limit) || days !== "7" && days !== "30" ||
    agent && !/^[a-z0-9_-]{1,64}$/u.test(agent)) throw invalidActivity();
  const before = recentCursor(query.before);
  const projects = readStore(openRecordReadOnly, location, record => record?.all<{ id: string; created_at: string }>(
    `SELECT id,created_at FROM projects ${repo ? "WHERE id=?" : ""} ORDER BY created_at,id LIMIT ${PROJECT_SCAN_LIMIT + 1}`, ...(repo ? [repo] : [])) ?? []);
  const setUpAt = projects.length ? new Date(projects[0].created_at).toISOString() : undefined;
  const store = recordLocation({ ...location, create: false });
  return readActivityHooks(location, hooks => {
    if (!hooks || projects.length === 0) return MachineAgentSessionsSchema.parse({ sessions: [], setUpAt });
    hooks.get("BEGIN");
    const since = new Date(now - Number(days) * ACTIVITY_DAY_MS).toISOString().slice(0, 19);
    // Filter registered projects within an indexed, bounded slice. Carry the
    // scan position across a page even if some of the rows have been removed.
    const clock = hooks.version >= 19 ? "rtrim(last_seen_at,'Z')" : "last_seen_at";
    const cursorAt = before && (hooks.version >= 19 ? before.at.slice(0, -1) : before.at);
    const scanned = hooks.all<StoredSession & { edge: number }>(`
      WITH scan AS MATERIALIZED (
        SELECT rowid row,*,${clock} activity_at FROM sessions
        WHERE ${clock}>=? ${repo ? "AND project_id=?" : ""} ${agent ? "AND agent=?" : ""}
          ${before ? `AND ${clock}<=? AND (${clock},rowid)<(?,?)` : ""}
        ORDER BY ${clock} DESC,rowid DESC LIMIT ${SESSION_SCAN_LIMIT + 1}
      ), page AS (
        SELECT * FROM scan WHERE project_id IN (SELECT value FROM json_each(?))
          AND length(CAST(session_id AS BLOB)) BETWEEN 1 AND 512
        ORDER BY activity_at DESC,row DESC LIMIT ?
      ), edge AS (
        SELECT * FROM scan ORDER BY activity_at DESC,row DESC LIMIT 1 OFFSET ${SESSION_SCAN_LIMIT - 1}
      )
      SELECT s.*,${profileColumns(hooks)},0 edge FROM page AS s ${profileJoin(hooks)}
      UNION ALL SELECT edge.*,NULL,NULL,1 FROM edge
      ORDER BY edge,activity_at DESC,row DESC`,
      since, ...(repo ? [repo] : []), ...(agent ? [agent] : []), ...(before ? [cursorAt!, cursorAt!, before.row] : []),
      JSON.stringify(projects.slice(0, PROJECT_SCAN_LIMIT).map(row => row.id)), Number(limit) + 1);
    const rows = scanned.filter(row => !row.edge);
    const errors = readHookErrors(store.directory);
    const selected = rows.slice(0, Number(limit)).filter(row => validSession(row.session_id))
      .map(row => projectSession(hooks, store, row, now, errors));
    const edge = scanned.find(row => row.edge);
    const cursor = rows.length > Number(limit) ? rows[Number(limit) - 1] : edge;
    return MachineAgentSessionsSchema.parse({
      sessions: selected.map(result => result.session), setUpAt,
      next: cursor && `${cursor.last_seen_at}~${cursor.row}`,
      partial: !!edge || projects.length > PROJECT_SCAN_LIMIT || selected.some(result => result.partial) || undefined,
    });
  });
}

export function agentSession(location: LocationOptions, id: string, now: number, before?: string, env = process.env, includeSteps = true) {
  sessionId(id);
  const store = recordLocation({ ...location, create: false });
  return readStore(openRecordReadOnly, location, record => readActivityHooks(location, hooks => {
    hooks?.get("BEGIN");
    const row = hooks?.get<StoredSession>(`SELECT s.rowid row,s.*,${profileColumns(hooks)}
      FROM sessions s ${profileJoin(hooks)} WHERE s.session_id=?`, id);
    if (!hooks || !row || !record?.project(row.project_id)) throw missingSession();
    const projected = projectSession(hooks, store, row, now, readHookErrors(store.directory));
    const checkout = record.get<{ state: string; off_until: string | null }>(`SELECT state,off_until FROM checkouts WHERE project_id=? AND path=? ${checkoutCollation}`, row.project_id, row.checkout);
    const { session, endedAt } = projected;
    const pauseBlocked = env.MEX_OFF === "1" || record.setting("global", "enabled") === "false" ? "MEX is off everywhere. Turn it on in Settings."
      : !checkout || !checkoutOn(checkout, now) ? "MEX is off here. Turn it on in Settings for this repo."
      : endedAt ? "This session has ended."
      : !session.running && !session.paused ? "This session is no longer active." : undefined;
    return {
      checkout: row.checkout, agent: row.agent, detail: MachineAgentSessionDetailSchema.parse({
        session, pauseBlocked, ...(includeSteps ? readSessionSteps(hooks, row, projected.problems, before, endedAt) : { steps: [] }),
        ...(projected.partial ? { partial: true } : {}),
      }) satisfies MachineAgentSessionDetail,
    };
  }));
}
