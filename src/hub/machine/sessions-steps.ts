import type { MachineAgentSessionStep } from "@mex/hub-contracts/machine";
import { HOOK_ERROR_CODES, type HookErrors } from "../../record/hook-errors.js";
import type { RecordReader, SessionRow } from "../../record/index.js";
import { shortHash } from "../../record/project.js";
import { activityPath, activityText, invalidActivity } from "./sessions.js";

const STEP_LIMIT = 50;
const ROW_LIMIT = 800;
type Step = MachineAgentSessionStep;
type Moment = Step["moment"];
type Context = Pick<SessionRow, "session_id" | "agent" | "project_id" | "checkout" | "started_at">;
type Hit = { tick: string; apply(step: Step): void };
type Source = { hits: Hit[]; frontier?: string; partial: boolean };
type Raw = { at: string; tick: string };
type Item = Step["given"][number];

const nativeTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u;
function tickOf(at: string) { return at.endsWith("Z") ? at.slice(0, -1).replace(/(\.\d*?[1-9])0+$/u, "$1").replace(/\.0+$/u, "") : at; }

function moment(raw: string): Moment {
  if (["SessionStart", "start", "start-brief", "brief", "carry", "resume", "recovery"].includes(raw)) return "start";
  if (["UserPromptSubmit", "Prompt", "typed", "prompt", "prompt-arm", "message"].includes(raw)) return "message";
  if (["read", "read-risk", "read-pitfall", "outline"].includes(raw)) return "read";
  if (["edit", "create", "rejected", "edit_stop", "crossing", "pre-edit"].includes(raw)) return "edit";
  if (["search", "grep", "glob", "search-answer", "search-vocabulary", "reference"].includes(raw)) return "search";
  if (["command", "command-recipe", "failure", "failure-fix", "shell-trim"].includes(raw)) return "command";
  if (["PreCompact", "PostCompact", "compact"].includes(raw)) return "compact";
  if (["Stop", "SessionEnd", "stop", "finish", "stop_send_back", "followup_asked"].includes(raw)) return "finish";
  return "other";
}
function name(step: Step, raw: string, subagent = false) {
  if (step.moment === "other") step.moment = moment(raw);
  if (subagent) step.subagent = true;
}
function item(id: string, title: string | null, fallback: string): Item {
  const cleanId = /^[\w.:-]{1,128}$/u.test(id) && activityText(id, 128) === id ? id : shortHash(id);
  return { id: cleanId, title: activityText(title ?? "", 400) ?? fallback };
}
function files(step: Step, paths: unknown) {
  if (!Array.isArray(paths)) return;
  const clean = paths.slice(0, 16).flatMap(path => typeof path === "string" ? activityPath(path) ?? [] : []);
  if (clean.length) step.files = [...new Set([...(step.files ?? []), ...clean])].slice(0, 16);
}
function jsonPaths(text: string) {
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

const pageProblem = new Map(HOOK_ERROR_CODES.map(([code, meaning, action]) => [code, { code, meaning, action }]));
pageProblem.get("parse")!.meaning = "MEX couldn’t read what its agent sent.";
pageProblem.get("speed-bump")!.meaning = "MEX couldn’t check an edit before it went ahead.";
pageProblem.get("stop-check")!.meaning = "MEX couldn’t run its checks before the agent finished.";
pageProblem.get("lever")!.meaning = "MEX couldn’t shorten something the agent received.";
pageProblem.get("notice")!.meaning = "MEX couldn’t prepare a message for you.";

function page<T extends Raw>(rows: T[], apply: (row: T, step: Step) => void, older = false): Source {
  const edge = rows.length > ROW_LIMIT ? rows[ROW_LIMIT - 1] : undefined;
  return { hits: rows.slice(0, ROW_LIMIT).flatMap(row => nativeTime.test(row.at) && Number.isFinite(Date.parse(row.at))
    ? [{ tick: tickOf(row.at), apply: step => apply(row, step) }] : []),
  frontier: edge && tickOf(edge.at), partial: older };
}

function deliveries(hooks: RecordReader, row: Context, before: string): Source {
  if (hooks.version < 2) return { hits: [], partial: false };
  const modern = hooks.version >= 19;
  const detail = hooks.version >= 5 ? "detail" : "''";
  const title = hooks.version >= 5 ? "substr(title,1,1024)" : "NULL";
  const detailJson = `CASE WHEN length(${detail})<=4096 AND json_valid(${detail}) THEN ${detail} END`;
  const tick = "rtrim(ts,'Z')";
  const scope = [row.session_id, row.project_id, row.checkout];
  const source = modern ? "deliveries INDEXED BY deliveries_session_activity" :
    "(SELECT * FROM deliveries INDEXED BY deliveries_presence WHERE session_id=? AND project_id=? AND checkout=? LIMIT 1601)";
  const rows = hooks.all<Raw & { entry_id: string; title: string | null; agent_id: string; moment: string;
    action: string; held: number; size: number | null; lever: string | null }>(`
      SELECT ts at,${tick} tick,substr(entry_id,1,512) entry_id,${title} title,agent_id,moment,action,
        (${detail}='') held,
        CASE WHEN moment='lever-observation' THEN json_extract(${detailJson},'$.original_bytes') END size,
        CASE WHEN moment='lever-observation' THEN json_extract(${detailJson},'$.lever') END lever
      FROM ${source}
      WHERE ${modern ? "session_id=? AND project_id=? AND checkout=? AND" : ""} ${tick}<?
      ORDER BY ${tick} DESC LIMIT ?`,
    ...scope, before, ROW_LIMIT + 1);
  const oldTruncated = !modern && !!hooks.get("SELECT 1 FROM deliveries INDEXED BY deliveries_presence WHERE session_id=? AND project_id=? AND checkout=? LIMIT 1 OFFSET 1600", ...scope);
  return page(rows, (entry, step) => {
    if (entry.moment === "lever-observation") {
      if (typeof entry.size === "number" && Number.isSafeInteger(entry.size) && entry.size > 0) {
        step.shortened = { bytes: entry.size };
        name(step, entry.lever === "outline" ? "read" : "command");
      }
      return;
    }
    if (entry.moment !== "start-brief" && (entry.moment === "correction" || entry.entry_id.startsWith("mex:") ||
      !(entry.action === "given" || entry.action === "replaced" || entry.action === "withheld" && entry.held))) return;
    name(step, entry.moment, !!entry.agent_id);
    if (entry.entry_id.startsWith("mex:")) return;
    if (entry.action === "given" || entry.action === "replaced") {
      step.given.push(item(entry.entry_id, entry.title, "Knowledge from MEX"));
    } else if (entry.held) {
      step.heldBack.push(item(entry.entry_id, entry.title, "Knowledge held back by MEX"));
    }
  }, oldTruncated);
}

function events(hooks: RecordReader, row: Context, before: string): Source {
  if (hooks.version < 17) return { hits: [], partial: false };
  const modern = hooks.version >= 19;
  const scope = [row.session_id, row.project_id, row.checkout, row.agent];
  const source = modern ? "session_events AS event INDEXED BY session_events_activity" :
    "(SELECT * FROM session_events INDEXED BY sqlite_autoindex_session_events_1 WHERE session_id=? AND project_id=? AND checkout=? AND agent=? LIMIT 1601) AS event";
  const rows = hooks.all<Raw & { kind: string; rule_id: string; title: string; files: string; agent_id: string; outcome: string | null }>(`
    SELECT created at,rtrim(created,'Z') tick,kind,substr(rule_id,1,512) rule_id,substr(title,1,1024) title,
      CASE WHEN length(files)<=16384 THEN files ELSE '[]' END files,agent_id,outcome FROM ${source}
    WHERE ${modern ? "session_id=? AND project_id=? AND checkout=? AND agent=? AND" : ""} rtrim(created,'Z')<?
      AND (kind<>'followup_asked' OR NOT EXISTS(SELECT 1 FROM session_events stop
        WHERE stop.agent=event.agent AND stop.session_id=event.session_id AND stop.agent_id=event.agent_id
          AND stop.checkout=event.checkout AND stop.epoch=event.epoch AND stop.kind='stop_send_back' AND stop.rule_id=event.rule_id))
    ORDER BY rtrim(created,'Z') DESC LIMIT ?`, ...scope, before, ROW_LIMIT + 1);
  return page(rows, (event, step) => {
    const stopped = event.kind === "edit_stop" || event.kind === "crossing";
    name(step, event.kind, !!event.agent_id);
    files(step, jsonPaths(event.files));
    const outcome: NonNullable<Step["stopped"]>[number]["outcome"] = event.outcome === "missed" ? "skipped" :
      event.outcome === "followed" || event.outcome === "deliberate" ? event.outcome : undefined;
    const entry = { ...item(event.rule_id, event.title, stopped ? "A rule about this edit" : "A check before finishing"), outcome };
    if (stopped) (step.stopped ??= []).push(entry);
    else (step.sentBack ??= []).push(entry);
  }, !modern && rows.length > ROW_LIMIT);
}

function compact(hooks: RecordReader, row: Context, before: string): Source {
  if (hooks.version < 2) return { hits: [], partial: false };
  const modern = hooks.version >= 19;
  const tick = "rtrim(started_at,'Z')";
  const source = modern ? "epochs INDEXED BY epochs_activity" :
    "(SELECT * FROM epochs WHERE session_id=? AND agent_id='' ORDER BY epoch DESC LIMIT 1601)";
  const rows = hooks.all<Raw>(`
    SELECT started_at at,${tick} tick FROM ${source}
    WHERE ${modern ? "session_id=? AND agent_id='' AND" : ""} reason='compact' AND ${tick}<?
    ORDER BY ${tick} DESC LIMIT ?`, row.session_id, before, ROW_LIMIT + 1);
  return page(rows, (_, step) => { if (step.moment === "other" || step.moment === "start") step.moment = "compact"; },
    !modern && rows.length > ROW_LIMIT);
}

function journal(hooks: RecordReader, row: Context, before: string): Source {
  const modern = hooks.version >= 19;
  const source = modern ? "journal INDEXED BY journal_activity" :
    "(SELECT * FROM journal INDEXED BY journal_session_id WHERE session_id=? ORDER BY id DESC LIMIT 1601)";
  const rows = hooks.all<Raw & { kind: string; path: string | null }>(`
    SELECT ts at,rtrim(ts,'Z') tick,kind,CASE WHEN kind='edit' AND length(text)<=4096 THEN text END path
    FROM ${source} WHERE ${modern ? "session_id=? AND" : ""} rtrim(ts,'Z')<?
    ORDER BY rtrim(ts,'Z') DESC LIMIT ?`, row.session_id, before, ROW_LIMIT + 1);
  return page(rows, (entry, step) => {
    name(step, entry.kind);
    if (entry.path) files(step, [entry.path]);
  }, !modern && rows.length > ROW_LIMIT);
}

export function readSessionSteps(hooks: RecordReader, row: Context, errors: HookErrors["recent"], before?: string, endedAt?: string) {
  if (before !== undefined && (!nativeTime.test(before) || !Number.isFinite(Date.parse(before)))) throw invalidActivity();
  const boundary = before ? tickOf(before) : "~";
  const sources = [deliveries(hooks, row, boundary), events(hooks, row, boundary), journal(hooks, row, boundary), compact(hooks, row, boundary)];
  const hits = sources.flatMap(source => source.hits);
  for (const [at, raw] of [[row.started_at, "start"], [endedAt, "finish"]]) {
    if (at && nativeTime.test(at) && tickOf(at) < boundary) hits.push({ tick: tickOf(at), apply: step => name(step, raw!) });
  }
  for (const error of errors) {
    if (!error.activity) continue;
    const at = tickOf(error.activity.step_at), problem = pageProblem.get(error.code ?? (error.kind === "busy" ? "locked" : error.kind));
    if (at < boundary && problem) hits.push({ tick: at, apply: step => {
      step.problem ??= problem;
      name(step, error.event, error.activity?.subagent);
    } });
  }

  // If a source filled its scan, stop at the newest incomplete timestamp.
  // The next page can still retrieve earlier calls without skipping that source.
  const frontier = sources.flatMap(source => source.frontier ?? []).sort().at(-1);
  const groups = new Map<string, Step>();
  let partial = sources.some(source => source.partial);
  for (const hit of hits) {
    if (frontier && hit.tick < frontier) continue;
    let step = groups.get(hit.tick);
    if (!step) {
      step = { id: shortHash(row.session_id + "\0" + hit.tick), at: new Date(hit.tick + "Z").toISOString(),
        moment: "other", given: [], heldBack: [] };
      groups.set(hit.tick, step);
    }
    hit.apply(step);
  }
  const keys = [...groups.keys()].sort().reverse();
  const selected = keys.slice(0, STEP_LIMIT);
  const steps = selected.map(key => groups.get(key)!).filter(step => step.moment !== "other" || step.given.length ||
    step.heldBack.length || step.problem).reverse();
  for (const step of steps) {
    for (const [key, limit] of [["given", 50], ["heldBack", 50], ["stopped", 20], ["sentBack", 20]] as const) {
      if ((step[key]?.length ?? 0) > limit) {
        step[key] = step[key]?.slice(0, limit) ?? [];
        partial = true;
      }
    }
  }
  return {
    steps, next: (keys.length > STEP_LIMIT || frontier) && selected.length ? selected.at(-1) + "Z" : undefined,
    partial: partial || (frontier && selected.includes(frontier)) || undefined,
  };
}
