import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { MachineAgentSession, MachineProject } from "@mex/hub-contracts/machine";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { useSessions } from "./activity-data";
import { useAgents, type ControlConnection } from "./data";
import { restoreLine } from "./hook-cards";
import { formatLocalClock, fullDateTime, localShortDate } from "./local-time";
import { dashboardPath } from "./routes";
import { SessionsDetail } from "./SessionsDetail";
import shared from "./machine.module.css";
import styles from "./sessions.module.css";

const number = new Intl.NumberFormat();
const defaultAgents = new Map([["claude-code", "Claude Code"], ["codex", "Codex"]]);

function sessionTime(session: MachineAgentSession) {
  if (session.running) return "Now";
  const at = new Date(session.lastSeenAt);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const day = at.toDateString() === today.toDateString() ? "Today"
    : at.toDateString() === yesterday.toDateString() ? "Yesterday" : localShortDate.format(at);
  return day + " " + formatLocalClock(at);
}

export default function SessionsPage({ live, repoId, projects }: {
  live?: ControlConnection;
  repoId?: string;
  projects: readonly MachineProject[];
}) {
  if (!live) return <p className={shared.pageState}>No sessions since setup.</p>;
  return <SessionsList live={live} repoId={repoId} projects={projects} />;
}

const WEEK_MS = 7 * 86_400_000;

/** The quiet Activity lines for hooks mex put back by itself this week (at most 3; the agent page keeps the rest). */
function HookRestores({ live }: { live: ControlConnection }) {
  const activity = useAgents(live.events).data?.hookGuard?.activity ?? [];
  const recent = activity.filter(item => Date.now() - Date.parse(item.at) < WEEK_MS).slice(0, 3);
  if (!recent.length) return null;
  return <ul className={styles.restores} aria-label="Hooks mex put back">
    {recent.map(item => <li key={item.id}>{restoreLine(item, date => sessionTime({ running: false, lastSeenAt: date.toISOString() } as MachineAgentSession))}</li>)}
  </ul>;
}

function SessionsList({ live, repoId, projects }: {
  live: ControlConnection;
  repoId?: string;
  projects: readonly MachineProject[];
}) {
  const [params, setParams] = useSearchParams();
  const { pathname, search, state } = useLocation();
  const base = dashboardPath("sessions", repoId);
  const encodedId = pathname.slice(base.length + 1);
  const id = encodedId ? decodeSessionId(encodedId) : undefined;
  const rawAgent = params.get("agent") ?? "";
  const agent = /^[a-z0-9_-]{1,64}$/u.test(rawAgent) ? rawAgent : "";
  const days = params.get("days") === "30" ? 30 : 7;
  const query = useSessions({ repo: repoId, agent: agent || undefined, days }, live);
  const head = query.data?.pages[0];
  const checkOlder = !agent && days === 7 && !!head && !head.next && head.sessions.length === 0;
  const older = useSessions({ repo: repoId, days: 30 }, live, checkOlder);
  const [agentNames, setAgentNames] = useState(defaultAgents);
  const [paged, setPaged] = useState("");
  const agentLabel = useId();
  const daysLabel = useId();
  const filterKey = JSON.stringify([agent, days]);
  const previousId = useRef(id);
  const list = useRef<HTMLTableElement>(null);
  const sessions = useMemo(() => {
    const rows = new Map<string, MachineAgentSession>();
    for (const page of query.data?.pages ?? []) {
      for (const session of page.sessions) if (!rows.has(session.id)) rows.set(session.id, session);
    }
    return [...rows.values()];
  }, [query.data]);
  const repoNames = new Map(projects.map(({ id, name }) => [id, name]));

  useEffect(() => {
    setAgentNames(current => {
      const next = new Map(current);
      for (const { agent } of sessions) {
        if (next.size >= 64) break;
        next.set(agent.id, agent.name);
      }
      return next.size === current.size ? current : next;
    });
  }, [sessions]);

  useEffect(() => {
    const previous = previousId.current;
    previousId.current = id;
    if (id || !previous) return;
    const link = [...list.current?.querySelectorAll<HTMLAnchorElement>("a") ?? []]
      .find(node => node.dataset.session === previous);
    (link ?? list.current)?.focus();
  }, [id]);

  function changeFilter(name: "agent" | "days", value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    setParams(next, { replace: true });
  }

  const more = query.hasNextPage || (paged === filterKey && !!head);
  const olderHead = older.data?.pages[0];
  const earlierSessions = checkOlder && (olderHead?.sessions.length || olderHead?.next);
  return (
    <div className={styles.page}>
      <div className={styles.filters}>
        <label><span id={agentLabel}>Agent</span><select aria-labelledby={agentLabel} value={agent} onChange={event => changeFilter("agent", event.target.value)}>
          <option value="">All agents</option>
          {[...agentNames].map(([id, name]) => <option value={id} key={id}>{name}</option>)}
          {agent && !agentNames.has(agent) && <option value={agent}>Other agent</option>}
        </select></label>
        <label><span id={daysLabel}>When</span><select aria-labelledby={daysLabel} value={days} onChange={event => changeFilter("days", event.target.value === "7" ? "" : "30")}>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
        </select></label>
      </div>
      <HookRestores live={live} />
      <div className={styles.split} data-open={!!id}>
        <section className={styles.list} aria-label="Agent sessions">
          {query.isPending && <p className={styles.notice} role="status">Loading sessions…</p>}
          {query.isError && !head && <div className={styles.notice}>
            <p>Couldn’t load sessions.</p>
            <Button size="sm" type="button" variant="outline" onClick={() => void query.refetch()}>Try again</Button>
          </div>}
          {head && sessions.length === 0 && <div className={styles.notice}>
            {query.hasNextPage ? <p>No sessions on this page. Load more to keep looking.</p>
              : agent ? <><p>No sessions match these filters. Try another agent or time range.</p>
                  <Button size="sm" variant="outline" onClick={() => changeFilter("agent", "")}>Show all agents</Button></>
              : earlierSessions ? <><p>No sessions in the last 7 days. Earlier sessions are available.</p>
                  <Button size="sm" variant="outline" onClick={() => changeFilter("days", "30")}>Show the last 30 days</Button></>
              : checkOlder && older.isPending ? <p role="status">Loading sessions…</p>
              : checkOlder && older.isError ? <p>No sessions in the last 7 days. Try a longer time range.</p>
              : <>
                <p><strong>No recorded sessions in the last 30 days.</strong></p>
                <p>Start a new agent session {repoId ? "in this repository" : "in a repository you’ve set up"} to see the context mex provides.</p>
                <Link to={dashboardPath("agents")}>Check agent connections</Link>
              </>}
          </div>}
          {sessions.length > 0 && (
            <div className={styles.tableFrame}>
              <table className={styles.table} aria-label="Sessions" role="table" ref={list} tabIndex={-1}>
                <thead role="rowgroup"><tr role="row">
                  {["When", "Agent", "Branch", "Given", "Held back", "Problems"].map(label => (
                    <th key={label} role="columnheader" scope="col">{label}</th>
                  ))}
                </tr></thead>
                <tbody role="rowgroup">
                  {sessions.map(session => {
                    const when = sessionTime(session);
                    const repoName = repoNames.get(session.repoId);
                    return <tr key={session.id} role="row" data-selected={session.id === id}>
                      <td role="cell"><Link aria-current={session.id === id ? "true" : undefined}
                        aria-label={`${session.agent.name} session · ${when}${session.branch ? " · " + session.branch : ""}${!repoId && repoName ? " · " + repoName : ""}`}
                        data-session={session.id} state={{ focusSession: true }} to={base + "/" + encodeURIComponent(session.id) + search}>
                        {session.running && <span aria-hidden="true" className={styles.runningDot} />}
                        <time dateTime={session.lastSeenAt} title={fullDateTime.format(new Date(session.lastSeenAt))}>{when}</time>
                      </Link></td>
                      <td role="cell">{session.agent.name}
                        {session.paused && <small>Paused</small>}
                        {!repoId && repoName && <small><code>{repoName}</code></small>}
                      </td>
                      <td role="cell">{session.branch ? <code>{session.branch}</code> : <span className={styles.muted}>Unknown</span>}</td>
                      <td role="cell"><span className={styles.mobileLabel} aria-hidden="true">Given</span>{number.format(session.gave)}</td>
                      <td role="cell"><span className={styles.mobileLabel} aria-hidden="true">Held back</span>{number.format(session.heldBack)}</td>
                      <td role="cell"><span className={styles.mobileLabel} aria-hidden="true">Problems</span>
                        {session.problems > 0 ? number.format(session.problems) : "None"}
                      </td>
                    </tr>;
                  })}
                </tbody>
              </table>
            </div>
          )}
          {query.data?.pages.some(page => page.partial) && <p className={styles.footnote}>Some older activity may be missing from these counts.</p>}
          {more && <div className={styles.actions}>
            <Button aria-disabled={!query.hasNextPage || query.isFetchingNextPage} size="sm" type="button" variant="outline" onClick={() => {
              if (!query.hasNextPage || query.isFetchingNextPage) return;
              setPaged(filterKey);
              void query.fetchNextPage();
            }}>
              {query.isFetchingNextPage ? "Loading more sessions…" : query.isFetchNextPageError ? "Retry loading more sessions"
                : query.hasNextPage ? "Load more sessions" : "All matching sessions shown"}
            </Button>
          </div>}
        </section>
        {id && <SessionsDetail key={id} id={id} live={live} repoId={repoId}
          backHref={base + search} focusOnOpen={state?.focusSession === true} />}
      </div>
    </div>
  );
}

function decodeSessionId(segment: string) {
  try { return decodeURIComponent(segment); }
  catch { return segment; }
}
