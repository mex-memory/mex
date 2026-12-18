import { useQueryClient } from "@tanstack/react-query";
import type { MachineDeepRun, MachineProject } from "@mex/hub-contracts/machine";
import { ArrowRight, ArrowUpRight, BookOpen, Check, CircleHelp, CircleMinus, GitPullRequest, ScanLine } from "lucide-react";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import type { MachineJobActionRequest } from "@mex/hub-contracts/machine";
import { HubProblemError, jobActionRequest, postJobAction } from "./api";
import type { ControlConnection } from "./data";
import { analysisResultDetail, analysisResultTitle, deepOfferHref, proposalSearch } from "./deep-analysis-links";
import { jobHash } from "./job-links";
import { JobStateBadge } from "./JobStatus";
import { dashboardPath } from "./routes";
import { useDeepRun } from "./useDeepRun";
import { knowledgeSaveError, retryKnowledgeBusy } from "./knowledge-write-state";
import { CodeText } from "./CodeText";
import { HubPageHeader } from "./ui";
import { resumeTime } from "./local-time";
import controls from "./analysis-actions.module.css";
import styles from "./deep-analysis.module.css";

const ruleStates = {
  checking: { icon: ScanLine, label: "Being checked" },
  trial: { icon: Check, label: "Live" },
  question: { icon: CircleHelp, label: "Needs your input" },
  dropped: { icon: CircleMinus, label: "Not added" },
};

function Progress({ run, compact, children }: { run: MachineDeepRun; compact?: boolean; children?: React.ReactNode }) {
  const { state, progress, stage, current } = run;
  const active = state === "running" && !run.wait;
  const Icon = current?.subject.startsWith("PR #") ? GitPullRequest : BookOpen;
  return <>
    {active && !compact && <strong className={styles.phaseHeading}>{stage ?? "Starting Deep analysis"}</strong>}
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
  if (run.wait?.ahead) return `Waiting for ${run.wait.ahead.name} to finish.`;
  if (run.wait) return run.wait.reason;
  if (run.error) return run.error;
  return run.state === "queued" ? "Queued to start." : run.state === "running" ? run.stage ?? "Starting Deep analysis" : "";
}

function SourceDetails({ run }: { run: MachineDeepRun }) {
  if (!run.gaps?.length) return null;
  const sections = [
    { cause: undefined, title: "Source availability" },
    { cause: "limit", title: "Reading limits" },
    { cause: "excluded", title: "Intentional exclusions" },
    { cause: "unverified", title: "Unverified details" },
  ].map(group => ({ ...group, items: run.gaps!.filter(item => item.cause === group.cause) }))
    .filter(group => group.items.length);
  return <details className={styles.coverage}>
    <summary>Source details</summary>
    {sections.map(({ title, items }) => <div key={title}>
      {sections.length > 1 && <h4>{title}</h4>}
      <dl>{items.map(({ label, detail }) => <div key={label}>
        <dt>{label}</dt>
        <dd>{detail}</dd>
      </div>)}</dl>
    </div>)}
  </details>;
}

function RuleRows({ rows, repoId, search }: { rows: MachineDeepRun["rules"]; repoId: string; search: string }) {
  return <ul className={styles.ruleList} role="list">
    {rows.map(({ id, text, status, reason, entryId }) => {
      const { icon: Icon, label } = ruleStates[status];
      return <li key={id}>
        <div className={styles.ruleText}>
          {entryId && status !== "dropped" ?
            <Link className={styles.ruleLink} to={`${dashboardPath("items", repoId)}/${encodeURIComponent(repoId + ":onlyYou:" + entryId)}${status === "question" ? proposalSearch(search) : search}`}>
              <CodeText text={text} />{" "}<ArrowUpRight aria-hidden="true" />
            </Link> :
            <strong><CodeText text={text} /></strong>}
          {reason && <p>{reason}</p>}
        </div>
        <span className={styles.ruleState} data-state={status}><Icon aria-hidden="true" />{status === "question" && !entryId ? "Unresolved" : label}</span>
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
          {afterBatch && " mex will stop after the current batch."}</AlertDialogDescription>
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
  const stoppedEarly = done && !!run.recovery;
  const phase = stoppedEarly ? "stopped" : run.state === "done with gaps" ? "done"
    : run.state === "cancelled" ? "stopped" : run.wait?.ahead ? "waiting" : run.state;
  const controlsLocked = !!busy || !!run.pending;
  const quietStatus = done || (!message && !run.pending && !busy && (run.wait?.ahead || (run.state === "running" && !run.wait)));
  const stableStatus = run.wait?.ahead ? run.wait.reason : statusOf(run);
  const questions = run.rules.filter(rule => rule.status === "question" && rule.entryId);
  const shownRules = run.rules.filter(rule => !(done && rule.status === "dropped") && !(rule.status === "question" && rule.entryId));
  const dropped = done && !compact ? run.rules.filter(rule => rule.status === "dropped") : [];

  async function action(kind: MachineJobActionRequest["action"]) {
    if (inFlight.current || controlsLocked) return;
    inFlight.current = true;
    setBusy(kind);
    setMessage("");
    try {
      await retryKnowledgeBusy(jobActionRequest(run.id, kind, run.state, live.csrfToken),
        () => setMessage("mex is busy, retrying…"));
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
  const missingDrops = done && !compact && outcome && outcome.dropped > dropped.length;
  const result = done && analysisResultDetail(run);
  const heading = done ? analysisResultTitle(run) : compact && run.state === "running" && !run.wait ? "Deep analysis is learning your team’s rules" : "Deep analysis";
  const note = busy === "stop" ? "Stopping and removing the rules added by this run."
    : busy === "pause" ? "Pausing after this batch." : busy ? "Asking mex to continue…" : "";
  const example = run.rules.find(rule => rule.status === "trial");
  const total = rulesFound ?? run.rules.filter(rule => rule.status === "trial").length;
  return <article className={styles.livePage} aria-label="Deep analysis">
    <HubPageHeader level={2} title={heading} titleRef={title} subtitle={compact && !showRepo ? "" : project.name}
      action={!compact && <Link className={controls.textButton} to={dashboardPath("jobs", project.id) + search + jobHash(run.id)}>View job <ArrowRight aria-hidden="true" /></Link>} />
    <section className={styles.runCard} aria-label="Run status">
      {!compact && <div className={styles.runTop}>
        <JobStateBadge phase={phase}>{stoppedEarly ? "Stopped early" : done ? "Finished" : isStopped ? "Stopped" : run.wait?.ahead ? "Waiting in line" : {
          queued: "Queued", running: "Running", waiting: "Waiting", paused: "Paused", failed: "Failed",
        }[run.state as "queued" | "running" | "waiting" | "paused" | "failed"]}</JobStateBadge>
        {run.agent && <span className={controls.muted}>With {run.agent}</span>}
      </div>}
      {run.resumed && <p className={styles.recovered}>Resumed after sleep · 1 batch redone</p>}
      <p className={quietStatus ? styles.visuallyHidden : undefined} id={statusId} role="status" ref={status} tabIndex={-1}>
        {active ? message || note || stableStatus : stoppedEarly ? "Stopped early." : isStopped ? "Stopped. The rules added by this run were removed." : "Finished."}
      </p>
      {run.wait?.ahead && <p>{statusOf(run)} {run.wait.position ? `Place ${run.wait.position} in line.` : ""}</p>}
      {run.wait?.until && (() => {
        const { prefix, time, suffix } = resumeTime(new Date(run.wait.until), new Date());
        return <p className={controls.muted}>{prefix}<time dateTime={run.wait.until}>{time}</time>{suffix}</p>;
      })()}
      {active && <Progress run={run} compact={compact}>
        {compact && <p>
          {run.progress && <>Read {run.progress.done.toLocaleString()}{run.progress.total === undefined ? "" : ` of ${run.progress.total.toLocaleString()}`} {run.progress.unit}. </>}
          <strong>{total.toLocaleString()} {total === 1 ? "rule" : "rules"} so far</strong>
          {example && <> · Live “<CodeText text={example.text} />”</>}
        </p>}
      </Progress>}
      {result && <p>{result}</p>}
      {done && run.recovery && <p role="alert">{run.recovery}</p>}
      {done && !compact && <SourceDetails run={run} />}
      {done && run.rulesIncomplete && <p>Only part of this run’s rule list is available. <Link to={dashboardPath("items", project.id) + search}>See current items in Knowledge</Link></p>}
      {missingDrops && !dropped.length && <p>mex didn’t save why these suggestions weren’t added.</p>}
      {(isStopped || done) && <Link to={deepOfferHref(project.id, search)}>Run Deep analysis again</Link>}
      {active && <div className={controls.actions}>
        {compact && rulesHref && <Link className={controls.primary} to={rulesHref}>{shownRules.length ? "See the rules" : "View progress"}</Link>}
        {failed ? run.canRetry && <button className={controls.primary} aria-describedby={controlsLocked ? statusId : undefined} disabled={controlsLocked} type="button" onClick={() => void action("reset")}>Try again</button>
          : <button className={controls.secondary} aria-describedby={controlsLocked ? statusId : undefined} disabled={controlsLocked} type="button"
            onClick={() => void action(paused ? "resume" : "pause")}>{paused ? "Resume" : "Pause"}</button>}
        <button ref={stop} className={controls.secondary} aria-haspopup="dialog" aria-describedby={controlsLocked ? statusId : undefined} disabled={controlsLocked} type="button"
          onClick={() => { confirmed.current = false; setDialog(true); }}>Stop</button>
      </div>}
    </section>
    {!compact && !!questions.length && <section aria-label="Questions for you">
      <h3>Questions for you</h3>
      <p className={styles.explainer}>Open a suggestion to use it, edit it or dismiss it. Your agents won’t use it until you approve it.</p>
      <RuleRows rows={questions} repoId={project.id} search={search} />
    </section>}
    {!compact && !!shownRules.length && <section aria-label="Rules from this run">
      <h3>{stoppedEarly ? "Rules saved before the interruption" : done ? "Rules when this run finished" : "Rules as mex finds them"}</h3>
      <RuleRows rows={shownRules} repoId={project.id} search={search} />
    </section>}
    {!compact && !!run.wouldFire?.length && <section aria-label="Where these rules would have applied">
      <h3>Where these rules would have applied</h3>
      <ul className={styles.ruleList} role="list">{run.wouldFire.map(({ entryId, path, commit, line }) => {
        const rule = run.rules.find(item => item.entryId === entryId)?.text;
        return <li key={entryId}><div className={styles.ruleText}>
          {rule && <strong><CodeText text={rule} /></strong>}
          <p><code>{commit} · {path}{line ? `:${line}` : ""}</code></p>
        </div></li>;
      })}</ul>
    </section>}
    {!!dropped.length && <details className={styles.dropped}>
      <summary>{missingDrops
        ? `Why suggestions weren’t added (${dropped.length.toLocaleString()} of ${outcome.dropped.toLocaleString()} shown)`
        : dropped.length === 1 ? "Why this suggestion wasn’t added" : `Why these suggestions weren’t added (${dropped.length.toLocaleString()})`}</summary>
      <RuleRows rows={dropped} repoId={project.id} search={search} />
    </details>}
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
  if (query.isPending) return <p className={controls.muted} role="status">Loading Deep analysis…</p>;
  if (query.isError) return <p role="status">Couldn’t load Deep analysis. <button className={controls.textButton} type="button" onClick={() => void query.refetch()}>Try again</button></p>;
  return query.data?.run ? <LiveRun key={query.data.run.id} project={project} run={query.data.run} live={live} /> : <Empty project={project} />;
}

export default function DeepAnalysis({ project, live }: { project?: MachineProject; live?: ControlConnection }) {
  return project && live ? <Connected project={project} live={live} /> : <Empty project={project} />;
}
