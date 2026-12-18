import { useId, useRef, useState, type ReactNode } from "react";
import type { MachineRepoSetup, MachineSetupRun } from "@mex/hub-contracts/machine";
import { Check, Circle, CircleMinus, CirclePause, CircleX, LoaderCircle, TriangleAlert } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "../components/primitives/button";
import type { ControlConnection } from "./data";
import { knowledgeSaveError, retryKnowledgeBusy, useKnowledgeWrite } from "./knowledge-write-state";
import { changeSetupRun } from "./setup-api";
import { setupNeedsHelp } from "./setup-journey";
import { CodeText } from "./CodeText";
import { CopyButton } from "./ui";
import styles from "./setup-journey.module.css";

const stateText = {
  queued: "Queued", running: "Running", waiting: "Waiting", needsYou: "Needs attention",
  done: "Done", doneWithGaps: "Done with gaps", failed: "Failed",
} satisfies Record<MachineSetupRun["state"], string>;

const steps = {
  agents: "Agents", files: "Repo files", rules: "Commands and rule files", facts: "Code facts", codeMap: "Code map",
};

const markers = {
  pending: [Circle, "Pending"],
  running: [LoaderCircle, "Running"],
  waiting: [CirclePause, "Waiting"],
  done: [Check, "Done"],
  gaps: [TriangleAlert, "Done with gaps"],
  failed: [CircleX, "Failed"],
  skipped: [CircleMinus, "Skipped"],
} as const;

export function SetupRunCard({ run, live, repo, children }: {
  run: MachineSetupRun; live?: ControlConnection; repo?: MachineRepoSetup; children?: ReactNode;
}) {
  const client = useQueryClient();
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  const write = useKnowledgeWrite();
  const [feedback, setFeedback] = useState("");
  const count = run.steps.filter(step => ["done", "gaps", "skipped"].includes(step.state)).length;
  const disabled = !live || live.events === "reconnecting" || write.pending;
  const problem = run.problem;

  function act(action: "retry" | "skipFolder") {
    if (disabled || !live) return;
    const { csrfToken, reportDataError } = live;
    heading.current?.focus({ preventScroll: true });
    setFeedback("");
    void write.run(
      onRetry => retryKnowledgeBusy(() => changeSetupRun(run, action, csrfToken), onRetry),
      updated => {
        client.setQueryData<{ runs: readonly MachineSetupRun[] }>(["setup", "runs"], previous => previous && ({
          ...previous, runs: previous.runs.map(current => current.runId === run.runId ? updated : current),
        }));
        setFeedback("Setup will try again.");
        void client.invalidateQueries({ queryKey: ["setup"] });
      },
      error => {
        reportDataError(error);
        setFeedback(knowledgeSaveError(error, "Couldn't restart setup. Try again."));
        void client.invalidateQueries({ queryKey: ["setup"] });
      },
    );
  }

  return (
    <article aria-labelledby={id} className={styles.card} data-problem={setupNeedsHelp(run) || undefined}>
      <header className={styles.cardHeader}>
        <h2 id={id} ref={heading} tabIndex={-1}>{run.name}</h2>
        <p role="status">{stateText[run.state]}{run.state === "running" && ` · ${count} of ${run.steps.length} done`}</p>
      </header>
      {run.state === "queued" && <p className={styles.cardNote}>
        {run.ahead ? `${run.ahead} ${run.ahead === 1 ? "repo ahead of it" : "repos ahead of it"}` : "Next in line"}
      </p>}
      <ul className={styles.steps} role="list">
        {run.steps.map(step => {
          const state = run.state === "waiting" && step.state === "running" ? "waiting" : step.state;
          const [Icon, label] = markers[state];
          const progress = state === "running" && step.progress?.total ? step.progress : undefined;
          const skipped = step.kind === "facts" && state === "skipped" && repo?.checkout === run.path
            ? repo.unavailableSteps?.find(row => row.kind === "code-facts")?.reason : undefined;
          const files = step.kind === "rules" && (state === "done" || state === "gaps") && step.details?.length ? step.details : undefined;
          return <li key={step.kind} data-state={state}>
            <Icon aria-hidden="true" />
            <div>
              <span className={styles.srOnly}>{label}. </span>
              <CodeText text={skipped ?? step.text} />
              {files && <span className={styles.detail}> ({files.join(", ")})</span>}
              {progress && <span className={styles.progressCount}> · {progress.done.toLocaleString("en-US")} of {progress.total.toLocaleString("en-US")}</span>}
              {progress && <progress aria-label={steps[step.kind]} max={progress.total} value={Math.min(progress.done, progress.total)} />}
              {!files && step.details?.map((detail, index) => <p className={styles.detail} key={index}><CodeText text={detail} /></p>)}
            </div>
          </li>;
        })}
      </ul>
      {run.note && <p className={styles.cardNote} role="status">{run.note}</p>}
      {children}
      {problem && <div className={styles.problem}>
        <TriangleAlert aria-hidden="true" />
        <div>
          <p role="status"><CodeText text={problem.message} /></p>
          <div className={styles.cardActions}>
            {problem.actions.includes("retry") && <Button disabled={disabled} size="sm" type="button" onClick={() => act("retry")}>Try again</Button>}
            {problem.actions.includes("skipFolder") && <Button disabled={disabled} size="sm" type="button" variant="outline"
              onClick={() => act("skipFolder")}>Skip that folder</Button>}
            {setupNeedsHelp(run) && <CopyButton label="Copy details" text={problem.details ?? `${run.displayPath}\n${problem.message}`} />}
          </div>
        </div>
      </div>}
      <p className={styles.detail} role="status">{write.status ?? (write.pending ? "Starting setup again…" : feedback)}</p>
    </article>
  );
}
