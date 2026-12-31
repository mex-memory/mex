import { useEffect, useId, useMemo, useRef } from "react";
import type { MachineAgentSessionStep } from "@mex/hub-contracts/machine";
import { AlertCircle, ArrowLeft } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { HubProblemError } from "./api";
import { useSessionDetail, useSessionPause } from "./activity-data";
import type { ControlConnection } from "./data";
import { formatLocalClock, fullDateTime } from "./local-time";
import { dashboardPath } from "./routes";
import shared from "./machine.module.css";
import styles from "./sessions.module.css";

const number = new Intl.NumberFormat();
const ruleCount = (count: number) => number.format(count) + (count === 1 ? " rule" : " rules");
const moments = {
  start: "Session started",
  message: "Agent received a message",
  read: "Agent opened a file",
  edit: "Agent edited a file",
  search: "Agent searched the repo",
  command: "Agent ran a command",
  compact: "Agent shortened the conversation",
  finish: "Agent was finishing",
  other: "mex checked which notes apply",
} satisfies Record<MachineAgentSessionStep["moment"], string>;
const outcomes = {
  followed: "The agent did what mex asked.",
  skipped: "The agent continued without doing it.",
  deliberate: "The agent chose to continue anyway.",
};

type StepItem = MachineAgentSessionStep["given"][number];

function KnowledgeItem({ item, repoId }: { item: StepItem; repoId: string }) {
  // Activity knows the recorded title but not the item's audience, which is part of its Knowledge key.
  const search = new URLSearchParams({ q: item.title.slice(0, 256) });
  return <Link to={dashboardPath("items", repoId) + "?" + search}>{item.title}</Link>;
}

function StepTime({ at }: { at: string }) {
  const time = new Date(at);
  return <time className={styles.footnote} dateTime={at} title={fullDateTime.format(time)}>{formatLocalClock(time)}</time>;
}

function Step({ step, repoId }: { step: MachineAgentSessionStep; repoId: string }) {
  const { at, moment, given, heldBack, stopped, sentBack, shortened, problem } = step;
  const files = step.files ?? [];
  const description = (moment === "read" || moment === "edit") && files.length > 0
    ? <>Agent {moment === "read" ? "opened" : "edited"} {files.map((file, index) => (
      <span key={file}>{index > 0 && ", "}<code>{file}</code></span>
    ))}</> : moments[moment];
  const mark = problem ? "problem" : heldBack.length || stopped?.length ? "held" : given.length ? "given" : "plain";
  const bytes = shortened?.bytes;

  return (
    <li className={styles.step} data-mark={mark}>
      <div className={styles.stepBody}>
        {(given.length > 0 || heldBack.length > 0 || !(problem && moment === "other" || sentBack?.length && moment === "finish")) && (
          <p>{moment === "start" ? <strong>Start.</strong> : <>{description}.</>}
            {given.length > 0 && (moment === "start" ? ` Gave the brief with ${ruleCount(given.length)}.` : ` Gave ${ruleCount(given.length)}.`)}
            {heldBack.length > 0 && ` Held back ${ruleCount(heldBack.length)}.`}
          </p>
        )}
        {given.length > 0 && <ul className={styles.stepItems}>
          {given.map((item, index) => <li key={item.id + ":" + index}><KnowledgeItem item={item} repoId={repoId} /></li>)}
        </ul>}
        {heldBack.map((item, index) => <p className={styles.stepNote} key={item.id + ":" + index}>
          Held back <KnowledgeItem item={item} repoId={repoId} />. {item.reason || "It’s out of date, so your agent didn’t get it."}
        </p>)}
        {stopped?.map((item, index) => <div className={styles.stepNote} key={item.id + ":" + index}>
          <p>{!item.outcome ? "mex stopped the edit to check this rule." : "mex flagged this rule during the edit."}
            {" "}<KnowledgeItem item={item} repoId={repoId} /></p>
          {item.reason && <p>{item.reason}</p>}
          {item.outcome && <p>{outcomes[item.outcome]}</p>}
        </div>)}
        {sentBack?.map((item, index) => <div className={styles.stepNote} key={item.id + ":" + index}>
          <p><strong>Before finishing,</strong> mex asked the agent to check this. <KnowledgeItem item={item} repoId={repoId} /></p>
          {item.reason && <p>{item.reason}</p>}
          <p>{item.outcome ? outcomes[item.outcome] : "No outcome was recorded."}</p>
        </div>)}
        {shortened && <details className={styles.disclosure}>
          <summary>mex shortened {shortened.path ? "a file" : "the output"}{bytes === undefined ? "" : ` (${number.format(bytes)} bytes)`}</summary>
          <p>{shortened.path && <><code>{shortened.path}</code>. </>}
            {bytes === undefined ? "The original size wasn’t recorded." : `Original size: ${number.format(bytes)} bytes.`}</p>
        </details>}
        {problem && <>
          <p className={styles.problem}><AlertCircle aria-hidden="true" /> <span>{problem.meaning} Your agent kept working.</span></p>
          <details className={styles.disclosure}>
            <summary>What this means</summary>
            <p>{problem.action ?? "If it keeps happening, run mex doctor."} <span>Code <code>{problem.code}</code></span></p>
          </details>
        </>}
        <StepTime at={at} />
      </div>
    </li>
  );
}

export function SessionsDetail({ id, live, repoId, backHref, focusOnOpen }: {
  id: string;
  live: ControlConnection;
  repoId?: string;
  backHref: string;
  focusOnOpen: boolean;
}) {
  const query = useSessionDetail(id, live);
  const pause = useSessionPause(id, live);
  const updating = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const usedOlder = useRef(false);
  const reasonId = useId();
  const head = query.data?.pages[0];
  const detail = head && (!repoId || head.session.repoId === repoId) ? head : undefined;
  const session = detail?.session;
  const canShowPause = detail && (detail.session.running || detail.session.paused && !detail.pauseBlocked);
  const steps = useMemo(() => {
    const rows = new Map<string, MachineAgentSessionStep>();
    for (const page of [...query.data?.pages ?? []].reverse()) {
      for (const step of page.steps) rows.set(step.id, step);
    }
    return [...rows.values()];
  }, [query.data]);

  useEffect(() => {
    if (focusOnOpen) heading.current?.focus();
  }, [focusOnOpen]);

  async function changePause() {
    if (!canShowPause || !detail || detail.pauseBlocked || updating.current) return;
    updating.current = true;
    try { await pause.mutateAsync(!detail.session.paused); }
    catch { /* The action shows the request error beside the button. */ }
    finally { updating.current = false; }
  }

  const pauseReason = detail?.pauseBlocked ?? (pause.isPending ? "Saving the change…" : undefined);
  const pauseError = pause.error instanceof HubProblemError ? pause.error.problem?.detail : undefined;
  const sessionStatus = session?.paused ? "mex paused" : session?.running ? "running now" : "not active";

  return (
    <aside aria-label="Selected session" className={styles.detail}>
      <Link className={styles.back} to={backHref} replace><ArrowLeft aria-hidden="true" /> Back to sessions</Link>
      <div className={styles.detailHeader}>
        <div>
          <h2 ref={heading} tabIndex={-1}>{session ? session.agent.name + " · " + sessionStatus : "Selected session"}</h2>
          {session && <>
            <p>Started <time dateTime={session.startedAt} title={fullDateTime.format(new Date(session.startedAt))}>
              {formatLocalClock(new Date(session.startedAt))}</time>{session.branch && <> on <code>{session.branch}</code></>}</p>
            <p><code>{session.checkout}</code></p>
            {session.agentHome && <p>Agent settings <code>{session.agentHome}</code></p>}
          </>}
        </div>
        {canShowPause && session && <div className={styles.pause}>
          <Button aria-describedby={pauseReason ? reasonId : undefined} aria-disabled={!!pauseReason}
            onClick={() => void changePause()} size="sm" type="button" variant="outline">
            {session.paused ? "Resume mex for this session" : "Pause mex for this session"}
          </Button>
          {pauseReason && <p id={reasonId}>{pauseReason}</p>}
          {pause.isError && <p role="status">{pauseError ?? "Couldn’t change this session. Try again."}</p>}
          {pause.isSuccess && <span role="status" className={shared.srOnly}>{pause.variables ? "mex paused." : "mex resumed."}</span>}
        </div>}
      </div>
      {query.isPending && <p role="status">Loading session…</p>}
      {query.isError && !head && <div className={styles.notice}>
        <p>{query.error instanceof HubProblemError && query.error.status === 404 ? "Session not found. Open one from the list." : "Couldn’t load the session."}</p>
        {!(query.error instanceof HubProblemError && query.error.status === 404) &&
          <Button size="sm" type="button" variant="outline" onClick={() => void query.refetch()}>Try again</Button>}
      </div>}
      {head && !detail && <p>This session belongs to another repo. Open a session from this repo or switch to Workspace.</p>}
      {detail && <>
        {query.data?.pages.some(page => page.partial) && <p className={styles.footnote}>Some older steps aren’t shown.</p>}
        {(query.hasNextPage || usedOlder.current) && <div>
          <Button aria-disabled={!query.hasNextPage || query.isFetchingNextPage} size="sm" type="button" variant="outline" onClick={() => {
            if (!query.hasNextPage || query.isFetchingNextPage) return;
            usedOlder.current = true;
            void query.fetchNextPage();
          }}>
            {query.isFetchingNextPage ? "Loading earlier steps…" : query.isFetchNextPageError ? "Retry loading earlier steps"
              : query.hasNextPage ? "Load earlier steps" : "All available steps shown"}
          </Button>
        </div>}
        {steps.length > 0 ? <ol className={styles.timeline} aria-label="Session steps" role="list">
          {steps.map(step => <Step key={step.id} step={step} repoId={detail.session.repoId} />)}
        </ol> : <p>No steps have been saved{query.hasNextPage ? " on this page" : " for this session"}.</p>}
      </>}
    </aside>
  );
}
