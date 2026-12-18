import type { MachineProject } from "@mex/hub-contracts/machine";
import { ArrowRight } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import { Button } from "../components/primitives/button";
import { DeepStopDialog } from "./DeepAnalysis";
import { jobHash, runHref } from "./job-links";
import { jobIsActive, jobLabel, jobProgressPercent, JobStatus, jobResultAmount } from "./JobStatus";
import { formatLocalClock, localShortDate, relativeTime, resumeTime } from "./local-time";
import type { HubJob, JobAction } from "./types";
import { CopyButton, HubPageHeader, PageRequestState, type PageLoad } from "./ui";
import styles from "./jobs.module.css";

type ChangeJob = (job: HubJob, action: JobAction) => void | Promise<void>;
type ActionState = { action: JobAction; error?: boolean };
const running = (job: HubJob) => job.state.phase === "running";
const deep = (job: HubJob) => job.kind === "learn-deeper";
const number = new Intl.NumberFormat();
const stoppedByRequest = (job: HubJob) => job.state.phase === "running" && job.state.stopping;

function progressText(job: HubJob) {
  if (job.wait || !running(job)) return;
  const { activity, progress, progressUnit, seconds, result } = job;
  const reading = progress && progressUnit && `${progressUnit === "pull requests" ? "Reading reviews" : "Reading data"}: ${number.format(progress.completed)} of ${number.format(progress.total)} ${progressUnit}`;
  const estimate = seconds === undefined ? undefined : `about ${Math.max(1, Math.ceil(seconds / 60))} min left (estimate)`;
  const count = result ? jobResultAmount(job) + " so far" : undefined;
  return [reading ?? activity, estimate, count].filter(Boolean).join(" · ");
}

function ActionButtons({ job, state, submit, stop }: {
  job: HubJob; state?: ActionState; submit: ChangeJob; stop: (button: HTMLButtonElement) => void;
}) {
  const id = useId();
  if (job.schedule?.scheduledOnly) return null;
  const phase = job.state.phase;
  const failed = phase === "failed";
  const isPausing = job.pending === "pause" || (job.state.phase === "running" && job.state.pausing) || state?.action === "pause" && !state.error;
  const isStopping = job.pending === "cancel" || stoppedByRequest(job) || state?.action === "stop" && !state.error;
  const pending = isPausing ? "Pausing after this batch." : isStopping ? "Stopping after this batch." : state && !state.error ? "Asking MEX to continue…" : undefined;
  const unavailable = job.state.phase === "failed" && job.state.identicalFailures < 3
    ? "This job needs its cause fixed before it can run again. Check the details." : undefined;
  const waitReason = job.wait?.reason ?? (job.state.phase === "waiting" ? job.state.reason : "");
  const signIn = phase === "waiting" && /sign in/iu.test(waitReason);
  const action = failed ? "reset" : phase === "paused" || signIn ? "resume" : "pause";
  const label = failed ? "Try again" : action === "resume" ? "Resume" : "Pause";
  const blocked = pending ?? unavailable;
  return <div>
    <div className={styles.actions}>
      {(failed || phase !== "queued") && <Button size="sm" type="button" variant={failed ? "default" : "outline"}
        disabled={!!blocked} aria-describedby={blocked ? id : undefined} onClick={() => void submit(job, action)}>{label}</Button>}
      {!failed && <Button size="sm" type="button" variant="outline" aria-haspopup="dialog"
        disabled={!!pending} aria-describedby={pending ? id : undefined} onClick={event => stop(event.currentTarget)}>Stop</Button>}
      {failed && job.failure && <CopyButton text={job.failure.code + ": " + job.failure.meaning} label="Copy details" />}
    </div>
    {(blocked || state?.error) && <p className={styles.muted} id={id} role="status">{blocked ?? "Couldn’t update this job. Try again."}</p>}
  </div>;
}

function JobRow({ job, repo, linked, action, submit, confirm }: {
  job: HubJob; repo?: string; linked: boolean; action?: ActionState; submit: ChangeJob;
  confirm: (job: HubJob, button: HTMLButtonElement) => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const { search, key: locationKey } = useLocation();
  useLayoutEffect(() => {
    if (!linked) return;
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView?.({ block: "nearest" });
  }, [linked, locationKey]);
  const waiting = job.wait?.reason ?? (job.state.phase === "waiting" ? job.state.reason : undefined);
  const phase = job.state.phase;
  const finished = phase === "done" || phase === "doneWithGaps" || phase === "stopped";
  const titleText = <>{jobLabel(job)}{repo && <> · <code>{repo}</code></>}</>;
  if (finished) {
    const duration = job.started && job.finished ? Date.parse(job.finished) - Date.parse(job.started) : undefined;
    const detail = [jobResultAmount(job),
      duration === undefined || duration < 0 ? undefined : duration < 60_000 ? `${Math.floor(duration / 1000)} s` : `${Math.floor(duration / 60_000)} min`,
      job.finished && localShortDate.format(new Date(job.finished)),
    ].filter(Boolean).join(" · ");
    return <li className={styles.doneRow} id={jobHash(job.id).slice(1)}>
      <h3 ref={title} tabIndex={-1}>{deep(job) ? <Link to={runHref(job.repoId, search, job.id)}>{titleText}</Link> : titleText}</h3>
      <p>{phase !== "done" && <JobStatus job={job} />} {detail}</p>
    </li>;
  }
  const progress = jobProgressPercent(job);
  const timing = job.started ? relativeTime(new Date(job.started), new Date(), true) : undefined;
  const schedule = job.schedule;
  return <li className={styles.job} data-phase={phase} aria-label={jobLabel(job) + (repo ? " · " + repo : "")} id={jobHash(job.id).slice(1)}>
    <div className={styles.jobTop}>
      <div>
        <h3 ref={title} tabIndex={-1}>{titleText}</h3>
        {timing && phase !== "failed" && <p className={styles.muted}>
          {job.startedByYou ? "Started by you " : "Added "}<time dateTime={job.started}>{timing}</time>{job.agent && " · runs with " + job.agent}
        </p>}
      </div>
      {phase !== "queued" && <JobStatus job={job} />}
    </div>
    {job.resumed && <p>Resumed after sleep · 1 batch redone</p>}
    {progress !== undefined && jobIsActive(job) && <progress className={styles.progress} aria-label={jobLabel(job) + " progress"} max={100} value={progress} />}
    {phase === "failed" ? <>
      <p>{job.state.phase === "failed" && job.state.identicalFailures >= 3 && <strong>Stopped after 3 tries. </strong>}
        {job.state.phase === "failed" && job.state.cause}</p>
      <p className={styles.muted}>Everything else in this repo works.</p>
    </> : <>
      {schedule && <p>Reads pull requests merged since <time dateTime={schedule.since}>{localShortDate.format(new Date(schedule.since))}</time>.
        {" "}Due by <time dateTime={schedule.due}>{localShortDate.format(new Date(schedule.due))}</time>.
        {schedule.waitsForIdle && !waiting?.includes("10 minutes") && " Starts once you haven’t had a session for 10 minutes."}</p>}
      {waiting && <p>{waiting}
        {job.wait?.position && <> Place {number.format(job.wait.position)} in line.</>}
        {job.wait?.until && (() => {
          const { prefix, time, suffix } = resumeTime(new Date(job.wait.until), new Date());
          return <> {prefix}<time dateTime={job.wait.until}>{time}</time>{suffix}</>;
        })()}
      </p>}
      {phase === "queued" && !waiting && !schedule && <p>Next in line. Starts when the current work is done.</p>}
      {phase === "paused" && !waiting && <p>Paused. Finished work is kept. Press Resume to continue.</p>}
      {progressText(job) && <p>{progressText(job)}</p>}
    </>}
    <div className={styles.controls}>
      <ActionButtons job={job} state={action} submit={submit} stop={button => confirm(job, button)} />
      {deep(job) && <Link to={runHref(job.repoId, search, job.id)}>See its rules <ArrowRight aria-hidden="true" /></Link>}
    </div>
    {deep(job) && phase !== "failed" && <p className={styles.muted}>{running(job) ? "Stop takes effect after the current batch and removes" : "Stop removes"} the rules this run added.</p>}
  </li>;
}

interface JobsPageProps {
  project?: MachineProject;
  projects: MachineProject[];
  jobs?: readonly HubJob[];
  load?: PageLoad;
  changeJob: ChangeJob;
  allJobsHref: string;
}

export default function JobsPage({ project, projects, jobs, load, changeJob, allJobsHref }: JobsPageProps) {
  const { hash } = useLocation();
  const [stopTarget, setStopTarget] = useState<HubJob | null>(null);
  const [actions, setActions] = useState(new Map<string, ActionState>());
  const inFlight = useRef(new Set<string>());
  const pageTitle = useRef<HTMLHeadingElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const focused = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (focused.current && !focused.current.isConnected && document.activeElement === document.body) pageTitle.current?.focus();
  }, [jobs]);

  async function submit(job: HubJob, action: JobAction) {
    if (inFlight.current.has(job.id)) return;
    inFlight.current.add(job.id);
    setActions(previous => new Map(previous).set(job.id, { action }));
    try {
      await changeJob(job, action);
      setActions(previous => { const next = new Map(previous); next.delete(job.id); return next; });
    } catch {
      setActions(previous => new Map(previous).set(job.id, { action, error: true }));
    } finally { inFlight.current.delete(job.id); }
  }

  function stop() {
    if (!stopTarget) return;
    returnFocus.current = null;
    void submit(stopTarget, "stop");
    setStopTarget(null);
  }

  const scoped = jobs?.filter(({ repoId }) => !project || repoId === project.id) ?? [];
  const names = new Map(projects.map(({ id, name }) => [id, name]));
  const groups = [
    { title: "Now", kind: "now", items: scoped.filter(job => jobIsActive(job) || job.state.phase === "failed") },
    { title: "Coming up", kind: "soon", items: scoped.filter(job => job.state.phase === "queued") },
    { title: "Done", kind: "done", items: scoped.filter(job => ["done", "doneWithGaps", "stopped"].includes(job.state.phase))
      .sort((a, b) => (b.finished ?? "").localeCompare(a.finished ?? "")) },
  ];
  const close = (open: boolean) => { if (!open) setStopTarget(null); };
  const finalFocus = () => returnFocus.current?.isConnected ? returnFocus.current : pageTitle.current;

  return <div className={styles.page} onFocusCapture={event => { focused.current = event.target; }}
    onBlurCapture={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null; }}>
    <HubPageHeader title="Jobs" level={2} titleRef={pageTitle} subtitle=""
      action={project && <Link to={allJobsHref}>Show every repo <ArrowRight aria-hidden="true" /></Link>} />
    <PageRequestState name="jobs" {...load} />
    {jobs && (scoped.length === 0 ? <p className={styles.muted}>No jobs to show.</p> : groups.map(group => (
      <section key={group.kind} aria-labelledby={"jobs-" + group.kind} className={styles.section}>
        <h2 id={"jobs-" + group.kind}>{group.title}</h2>
        {group.items.length > 0 ? <ul className={group.kind === "done" ? styles.done : styles.jobs} role="list">
          {group.items.map(job => <JobRow key={job.id} job={job} repo={names.get(job.repoId)} action={actions.get(job.id)}
            linked={jobHash(job.id) === hash} submit={submit} confirm={(target, button) => {
              returnFocus.current = button; setStopTarget(target);
            }} />)}
        </ul> : <p className={styles.muted}>{group.kind === "now" ? "Nothing running." : group.kind === "soon" ? "Nothing in line." : "No finished jobs yet."}</p>}
      </section>
    )))}
    {stopTarget && deep(stopTarget) ? <DeepStopDialog open afterBatch={running(stopTarget)} initialFocus={keep}
      finalFocus={finalFocus} onOpenChange={close} onConfirm={stop} /> :
      <AlertDialog open={!!stopTarget} onOpenChange={close}>
        <AlertDialogContent finalFocus={finalFocus} initialFocus={keep}>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop {stopTarget && jobLabel(stopTarget)}?</AlertDialogTitle>
            <AlertDialogDescription>Finished work is kept.{stopTarget && running(stopTarget) && " MEX will stop after the current batch."}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={keep}>Keep running</AlertDialogCancel>
            <AlertDialogAction onClick={stop} type="button">Stop job</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
  </div>;
}
