import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MachineDeepRun, MachineProject } from "@mex/hub-contracts/machine";
import { ArrowRight, BookOpen, Check, CircleHelp, CircleMinus, Clock, GitPullRequest, ScanLine } from "lucide-react";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import type { MachineJobActionRequest } from "@mex/hub-contracts/machine";
import { HubProblemError, postJobAction } from "./api";
import { queryOptions, type ControlConnection } from "./data";
import { deepOfferHref, minutesText } from "./deep-analysis-links";
import { JobStateBadge } from "./JobStatus";
import { dashboardPath } from "./routes";
import { getDeepRun } from "./setup-api";
import { knowledgeSaveError, retryKnowledgeBusy } from "./knowledge-write-state";
import { HubPageHeader } from "./ui";
import { resumeTime } from "./local-time";
import styles from "./deep-analysis.module.css";

const ruleStates = {
  checking: { icon: ScanLine, label: "Being checked" },
  trial: { icon: Check, label: "Live as a trial" },
  question: { icon: CircleHelp, label: "Needs your input" },
  dropped: { icon: CircleMinus, label: "Dropped" },
};

function Progress({ run, compact, children }: { run: MachineDeepRun; compact?: boolean; children?: React.ReactNode }) {
  const { state, progress, stage, current, seconds } = run;
  const active = state === "running" && !run.wait;
  const Icon = current?.subject.startsWith("PR #") ? GitPullRequest : BookOpen;
  return <>
    {active && !compact && <div className={styles.phaseHeading}><strong>{stage ?? "Starting Deep analysis"}</strong>
      {seconds !== undefined && <span><Clock aria-hidden="true" /> {minutesText(seconds)} left <span className={styles.estimate}>estimate</span></span>}</div>}
    {(progress || children) && <div className={styles.count}>
      {progress?.total ? <progress aria-label={`${progress.unit} progress`} max={progress.total} value={progress.done} /> : null}
      {progress && !compact && <p>{progress.done.toLocaleString()}{progress.total === undefined ? "" : ` of ${progress.total.toLocaleString()}`} {progress.unit} read</p>}
      {children}
    </div>}
    {current && !compact && <div className={styles.reading}><Icon aria-hidden="true" /><span>{current.subject}{current.title ? ` · ${current.title}` : ""}</span></div>}
  </>;
}

function statusOf(run: MachineDeepRun) {
  if (run.pending === "pause") return "Pausing after this batch.";
  if (run.pending === "cancel") return "Stopping and removing the rules added by this run.";
  if (run.wait?.ahead) {
    const { name, seconds } = run.wait.ahead;
    return `Waiting: ${name} ${seconds ? `finishes in ${minutesText(seconds).toLowerCase()} (estimate)` : "runs first"}.`;
  }
  if (run.wait) return run.wait.reason;
  if (run.error) return run.error;
  return run.state === "queued" ? "Queued to start." : run.state === "running" ? run.stage ?? "Starting Deep analysis" : "";
}

function RuleRows({ rows, repoId, search }: { rows: MachineDeepRun["rules"]; repoId: string; search: string }) {
  return <ul className={styles.ruleList} role="list">
    {rows.map(({ id, text, status, reason, entryId }) => {
      const { icon: Icon, label } = ruleStates[status];
      return <li key={id}>
        <div className={styles.ruleText}>
          {entryId && status !== "dropped" ?
            <Link to={`${dashboardPath("items", repoId)}/${encodeURIComponent(repoId + ":onlyYou:" + entryId)}${search}`}>{text}</Link> :
            <strong>{text}</strong>}
          {reason && <p>{reason}</p>}
        </div>
        <span className={styles.ruleState} data-state={status}><Icon aria-hidden="true" />{label}</span>
      </li>;
    })}
  </ul>;
}

export function DeepStopDialog({ open, afterBatch, onOpenChange, onConfirm, initialFocus, finalFocus }: {
  open: boolean;
  afterBatch: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  initialFocus: RefObject<HTMLButtonElement | null>;
  finalFocus: () => HTMLElement | null;
}) {
  return <AlertDialog open={open} onOpenChange={onOpenChange}>
    <AlertDialogContent initialFocus={initialFocus} finalFocus={finalFocus}>
      <AlertDialogHeader>
        <AlertDialogTitle>Stop Deep analysis?</AlertDialogTitle>
        <AlertDialogDescription>Stopping removes the rules this run added from Knowledge and your agents’ rule files.
          {afterBatch && " MEX will stop after the current batch."}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel ref={initialFocus}>Keep running</AlertDialogCancel>
        <AlertDialogAction className={styles.stopAction} variant="outline" type="button" onClick={onConfirm}>
          Stop and remove rules
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

export function LiveRun({ project, run, live, compact, showRepo, rulesFound, rulesHref }: {
  project: MachineProject; run: MachineDeepRun; live: ControlConnection;
  compact?: boolean; showRepo?: boolean; rulesFound?: number; rulesHref?: string;
}) {
  const { search } = useLocation();
  const client = useQueryClient();
  const [dialog, setDialog] = useState(false);
  const [busy, setBusy] = useState<MachineJobActionRequest["action"]>();
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const stop = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const statusId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const confirmed = useRef(false);
  const done = run.state === "done" || run.state === "done with gaps";
  const isStopped = run.state === "cancelled";
  const active = !done && !isStopped;
  const paused = run.state === "paused";
  const failed = run.state === "failed";
  const phase = done ? "done" : isStopped ? "stopped" : run.wait?.ahead ? "waiting" : run.state as "running" | "waiting" | "queued" | "paused" | "failed";
  const controlsLocked = !!busy || !!run.pending;
  const quietStatus = !message && !run.pending && !busy && (done || run.wait?.ahead || (run.state === "running" && !run.wait));
  const stableStatus = run.wait?.ahead ? run.wait.reason : statusOf(run);
  const shownRules = done ? run.rules.filter(rule => !run.questions.some(question => question.id === rule.id)) : run.rules;

  async function action(kind: MachineJobActionRequest["action"]) {
    if (inFlight.current || controlsLocked) return;
    inFlight.current = true;
    setBusy(kind);
    setMessage("");
    try {
      const key = crypto.randomUUID();
      await retryKnowledgeBusy(() => postJobAction(run.id, kind, run.state, live.csrfToken, key),
        () => setMessage("MEX is busy, retrying…"));
      setMessage("");
    } catch (error) {
      live.reportDataError(error);
      setMessage(error instanceof HubProblemError && error.status === 409 ?
        "The run changed. Check its current state." : knowledgeSaveError(error, "Couldn’t save. Try again."));
    } finally {
      await client.invalidateQueries({ queryKey: ["deep-run", project.id] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
      void client.invalidateQueries({ queryKey: ["setup"] });
      void client.invalidateQueries({ queryKey: ["knowledge"] });
      if (kind === "resume" || kind === "reset") title.current?.focus({ preventScroll: true });
      else if (kind === "pause") status.current?.focus({ preventScroll: true });
      setBusy(undefined);
      inFlight.current = false;
    }
  }

  const outcome = run.outcome;
  const heading = done ? `Deep analysis finished: ${outcome?.learned ?? 0} ${outcome?.learned === 1 ? "rule" : "rules"}` : compact && run.state === "running" && !run.wait ? "Deep analysis is learning your team’s rules" : "Deep analysis";
  const note = busy === "stop" ? "Stopping and removing the rules added by this run."
    : busy === "pause" ? "Pausing after this batch." : busy ? "Asking MEX to continue…" : "";
  const example = run.rules.find(rule => rule.status === "trial");
  const total = rulesFound ?? run.rules.filter(rule => rule.status === "trial").length;
  return <article className={styles.livePage} aria-label="Deep analysis">
    <HubPageHeader level={2} title={heading} titleRef={title} subtitle={compact && !showRepo ? "" : project.name}
      action={compact
        ? run.state === "running" && !run.wait && run.seconds !== undefined &&
          <span className={styles.muted}>about {Math.max(1, Math.ceil(run.seconds / 60))} min left (estimate)</span>
        : <Link className={styles.textButton} to={dashboardPath("jobs", project.id) + search}>View jobs <ArrowRight aria-hidden="true" /></Link>} />
    <section className={styles.runCard} aria-label="Run status">
      {!compact && <div className={styles.runTop}>
        <JobStateBadge phase={phase}>{done ? "Finished" : isStopped ? "Stopped" : run.wait?.ahead ? "Waiting in line" : {
          queued: "Queued", running: "Running", waiting: "Waiting", paused: "Paused", failed: "Failed",
        }[run.state as "queued" | "running" | "waiting" | "paused" | "failed"]}</JobStateBadge>
        {run.agent && <span className={styles.muted}>With {run.agent}</span>}
      </div>}
      {run.resumed && <p className={styles.recovered}>Resumed after sleep · 1 batch redone</p>}
      <p className={quietStatus ? styles.visuallyHidden : undefined} id={statusId} role="status" ref={status} tabIndex={-1}>{message || note || stableStatus ||
        (isStopped ? "Stopped. The rules added by this run were removed." : done ? "Finished." : "")}</p>
      {run.wait?.ahead && <p>{statusOf(run)} {run.wait.position ? `Place ${run.wait.position} in line.` : ""}</p>}
      {run.wait?.until && (() => {
        const { prefix, time, suffix } = resumeTime(new Date(run.wait.until), new Date());
        return <p className={styles.muted}>{prefix}<time dateTime={run.wait.until}>{time}</time>{suffix}</p>;
      })()}
      <Progress run={run} compact={compact}>
        {compact && <p>
          {run.progress && <>Read {run.progress.done.toLocaleString()}{run.progress.total === undefined ? "" : ` of ${run.progress.total.toLocaleString()}`} {run.progress.unit}. </>}
          <strong>{total.toLocaleString()} {total === 1 ? "rule" : "rules"} so far</strong>
          {example && <>. Live as a trial: “{example.text}”</>}
        </p>}
      </Progress>
      {done && <p>{outcome?.learned ? `${outcome.trials} live as trials · ${outcome.dropped} dropped · ${outcome.sources} sources read`
        : "Deep analysis finished without finding any rules to keep."}</p>}
      {(isStopped || done) && <Link to={deepOfferHref(project.id, search)}>Run Deep analysis again</Link>}
      {active && <div className={styles.actions}>
        {compact && rulesHref && <Link className={styles.primary} to={rulesHref}>See the rules</Link>}
        {failed ? run.canRetry && <button className={styles.primary} aria-describedby={controlsLocked ? statusId : undefined} disabled={controlsLocked} type="button" onClick={() => void action("reset")}>Try again</button>
          : <button className={styles.secondary} aria-describedby={controlsLocked ? statusId : undefined} disabled={controlsLocked} type="button"
            onClick={() => void action(paused ? "resume" : "pause")}>{paused ? "Resume" : "Pause"}</button>}
        <button ref={stop} className={styles.secondary} aria-haspopup="dialog" aria-describedby={controlsLocked ? statusId : undefined} disabled={controlsLocked} type="button"
          onClick={() => { confirmed.current = false; setDialog(true); }}>Stop</button>
      </div>}
    </section>
    {!compact && !!shownRules.length && <section aria-label="Rules from this run">
      <h3>{done ? "Rules from this run" : "Rules as MEX finds them"}</h3>
      <RuleRows rows={shownRules} repoId={project.id} search={search} />
    </section>}
    {!compact && done && !!run.questions.length && <section aria-label="Questions for you">
      <h3>Questions for you</h3>
      <RuleRows rows={run.questions} repoId={project.id} search={search} />
    </section>}
    {!compact && !!run.wouldFire?.length && <section aria-label="These would have fired on your last commits">
      <h3>These would have fired on your last commits</h3>
      <ul className={styles.ruleList} role="list">{run.wouldFire.map(({ entryId, path, commit, line }) => {
        const rule = run.rules.find(item => item.entryId === entryId)?.text;
        return <li key={entryId}><div className={styles.ruleText}>
          {rule && <strong>{rule}</strong>}
          <p><code>{commit} · {path}{line ? `:${line}` : ""}</code></p>
        </div></li>;
      })}</ul>
    </section>}
    <DeepStopDialog open={dialog} afterBatch={run.state === "running"} onOpenChange={setDialog} initialFocus={keep}
      finalFocus={() => confirmed.current ? title.current : stop.current} onConfirm={() => {
        confirmed.current = true;
        setDialog(false);
        void action("stop");
      }} />
  </article>;
}

function Empty({ project }: { project?: MachineProject }) {
  const { search } = useLocation();
  return <article className={styles.livePage}>
    <HubPageHeader level={2} title="Deep analysis" subtitle={project?.name ?? "Choose a repo to see its Deep analysis run."} />
    {project && <p>Deep analysis hasn’t started here. <Link to={deepOfferHref(project.id, search)}>Open the Deep analysis offer <ArrowRight aria-hidden="true" /></Link></p>}
  </article>;
}

export function useDeepRun(repoId: string | undefined, live: ControlConnection | undefined, jobId?: string, unopened?: boolean) {
  return useQuery({
    queryKey: ["deep-run", repoId, jobId, unopened], queryFn: ({ signal }) => getDeepRun(repoId!, signal, jobId, unopened),
    ...queryOptions(live?.events ?? "connecting"), placeholderData: undefined, enabled: !!repoId && !!live,
    refetchInterval: current => {
      const state = current.state.data?.run?.state;
      return state === "running" || state === "waiting" || state === "queued" ? 2_000 : queryOptions(live?.events ?? "connecting").refetchInterval;
    },
  });
}

function Connected({ project, live }: { project: MachineProject; live: ControlConnection }) {
  const { search } = useLocation();
  const jobId = new URLSearchParams(search).get("job") ?? undefined;
  const query = useDeepRun(project.id, live, jobId);
  useEffect(() => { if (query.error) live.reportDataError(query.error); }, [query.error, live.reportDataError]);
  // Seeing a finished run here is what clears it from Home, however the person got to it.
  const client = useQueryClient();
  const run = query.data?.run;
  const finished = run?.state === "done" || run?.state === "done with gaps" ? run : undefined;
  useEffect(() => {
    if (!finished) return;
    void postJobAction(finished.id, "openCompletion", finished.state, live.csrfToken)
      .then(() => client.removeQueries({ queryKey: ["deep-run"], type: "inactive" }), live.reportDataError);
  }, [finished?.id, finished?.state, live.csrfToken, live.reportDataError, client]);
  if (query.isPending) return <p className={styles.muted} role="status">Loading Deep analysis…</p>;
  if (query.isError) return <p role="status">Couldn’t load Deep analysis. <button className={styles.textButton} type="button" onClick={() => void query.refetch()}>Try again</button></p>;
  return query.data?.run ? <LiveRun key={query.data.run.id} project={project} run={query.data.run} live={live} /> : <Empty project={project} />;
}

export default function DeepAnalysis({ project, live }: { project?: MachineProject; live?: ControlConnection }) {
  return project && live ? <Connected project={project} live={live} /> : <Empty project={project} />;
}
