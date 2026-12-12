import { useId, useRef, useState } from "react";
import type { MachineRepoSetup, MachineSetupStep } from "@mex/hub-contracts/machine";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import { Badge } from "../components/primitives/badge";
import { Button } from "../components/primitives/button";
import { jobHash } from "./job-links";
import { JobStateBadge } from "./JobStatus";
import { repoPrefix } from "./review-model";
import { deepOfferHref, minutesText } from "./deep-analysis-links";
import { dashboardPath } from "./routes";
import { SetupText } from "./SetupText";
import type { HubJob, SetupControls } from "./types";
import shared from "./machine.module.css";
import styles from "./setup.module.css";

const kinds = ["file-index", "code-facts", "graph-build", "learn-deeper"] as const;
const labels = {
  "file-index": "File index",
  "code-facts": "Code facts",
  "graph-build": "Code map",
  "learn-deeper": "Deep analysis",
} as const;

const status: Record<MachineSetupStep["state"], [HubJob["state"]["phase"], string]> = {
  queued: ["queued", "Queued"],
  running: ["running", "Running"],
  paused: ["paused", "Paused"],
  waiting: ["waiting", "Waiting"],
  done: ["done", "Done"],
  "done with gaps": ["doneWithGaps", "Done with gaps"],
  failed: ["failed", "Failed"],
  cancelled: ["stopped", "Cancelled"],
};

function StepRow({ step, repo, search, changeStep, disabled }: {
  disabled?: boolean;
  step: MachineSetupStep;
  repo: MachineRepoSetup;
  search: string;
  changeStep: SetupControls["changeStep"];
}) {
  const [confirm, setConfirm] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  const statusId = useId();
  const { kind, jobId, state, pending, progress, estimate, summary, error, scope } = step;
  const label = labels[kind];
  const [phase, text] = status[state];
  const active = phase === "running" || phase === "queued" || phase === "paused" || phase === "waiting";
  const resume = phase === "paused";
  const requestText = pending === "pause" ? "Pausing after this batch. You can resume or cancel when it pauses."
    : pending === "cancel" ? "Cancelling after this batch. Wait for the job to finish stopping." : undefined;
  const progressText = progress?.message;
  const jobHref = repoPrefix(repo.repoId) + "/activity/jobs" + search + jobHash(jobId);

  return (
    <li className={styles.step}>
      <div className={styles.stepMain}>
        <div className={styles.stepTitle}>
          <h3 ref={heading} tabIndex={-1}>{label}</h3>
          <JobStateBadge phase={phase}>{text}</JobStateBadge>
        </div>
        {scope && scope !== repo.checkout && <p><code>{scope}</code></p>}
        {summary && <p>{summary}</p>}
        {error && <p>{error}</p>}
        <div aria-live="polite" className={styles.progressText} role="status">
          {progressText && <p>{progressText}</p>}
          {requestText && <p id={statusId}>{requestText}</p>}
        </div>
        {progress?.done !== undefined && progress.total ? (
          <progress aria-label={`${label} progress`} aria-valuetext={progress.message} max={progress.total} value={Math.min(progress.done, progress.total)} />
        ) : null}
        {estimate?.seconds !== undefined && <p>Estimated time is {minutesText(estimate.seconds).toLowerCase()}</p>}
      </div>
      <div className={styles.stepAside}>
        {active && (
          <div aria-label={`${label} controls`} className={styles.actions} role="group">
            <Button aria-describedby={requestText ? statusId : undefined} disabled={disabled || Boolean(pending)} focusableWhenDisabled
              onClick={() => changeStep(jobId, resume ? "resume" : "pause")} size="sm" type="button" variant="outline">
              {resume ? "Resume" : "Pause"}
            </Button>
            <Button aria-describedby={requestText ? statusId : undefined} aria-haspopup="dialog" disabled={disabled || Boolean(pending)} focusableWhenDisabled
              onClick={() => { cancelled.current = false; setConfirm(true); }} ref={cancel} size="sm" type="button" variant="ghost">
              Cancel
            </Button>
          </div>
        )}
        <Link aria-label={`View job for ${label}`} className={shared.textLink} to={jobHref}>View job <ArrowRight aria-hidden="true" /></Link>
      </div>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent className={styles.confirmation} finalFocus={() => cancelled.current ? heading.current : cancel.current} initialFocus={keep}>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel {label.toLowerCase()}?</AlertDialogTitle>
            <AlertDialogDescription>Finished work is kept.{state === "running" && " The job stops after the current batch."}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={keep}>Keep job</AlertDialogCancel>
            <AlertDialogAction onClick={() => { cancelled.current = true; changeStep(jobId, "cancel"); setConfirm(false); }} type="button">
              Cancel job
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

export function SetupSteps({ repo, search, setup, disabled, deepOnly }: {
  disabled?: boolean;
  deepOnly?: boolean;
  repo: MachineRepoSetup;
  search: string;
  setup: SetupControls;
}) {
  const titleId = useId();
  const visibleKinds = deepOnly ? kinds.slice(-1) : kinds;
  if (!repo.steps.some(step => visibleKinds.includes(step.kind)) && !repo.learnDeeper && !repo.offerRevision
    && !repo.unavailableSteps?.some(step => visibleKinds.includes(step.kind))) return null;
  return (
    <section aria-labelledby={titleId} className={styles.section}>
      <h2 id={titleId}>Setup steps</h2>
      <ol className={styles.steps} role="list">
        {visibleKinds.map((kind) => {
          const step = repo.steps.find((step) => step.kind === kind);
          if (kind === "learn-deeper") return (
            <li className={styles.step} key={kind}>
              <div className={styles.stepMain}>
                <div className={styles.stepTitle}>
                  <h3>Deep analysis</h3>
                  {step && <JobStateBadge phase={status[step.state][0]}>{step.state === "cancelled" ? "Stopped" : status[step.state][1]}</JobStateBadge>}
                </div>
                {!step && <p>{repo.learnDeeper?.state === "skipped" ? "Not started"
                  : repo.learnDeeper?.state === "unavailable" ? <SetupText text={repo.learnDeeper.reason} />
                    : repo.learnDeeper?.state === "no-review-remote" ? "Add a GitHub or GitLab remote to run Deep analysis."
                      : "Optional · Learn from your team’s reviews and contributor docs."}</p>}
              </div>
              <div className={styles.stepAside}>
                {step && <Link className={shared.textLink} to={dashboardPath("deep", repo.repoId) + search}>View Deep analysis <ArrowRight aria-hidden="true" /></Link>}
                {(!step || ["cancelled", "done", "done with gaps"].includes(step.state)) &&
                  <Link className={shared.textLink} to={deepOfferHref(repo.repoId, search)}>{step ? "Run again" : "Run Deep analysis"}</Link>}
              </div>
            </li>
          );
          if (step) return <StepRow changeStep={setup.changeStep} disabled={disabled} key={step.jobId} repo={repo} search={search} step={step} />;
          const unavailable = repo.unavailableSteps?.find((step) => step.kind === kind);
          return unavailable && (
            <li className={styles.step} key={kind}>
              <div className={styles.stepMain}>
                <div className={styles.stepTitle}>
                  <h3>{labels[kind]}</h3>
                  <Badge variant="outline">Skipped</Badge>
                </div>
                <p>{unavailable.reason}</p>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
