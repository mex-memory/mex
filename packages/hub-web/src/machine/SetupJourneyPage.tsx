import { useEffect, useRef, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { MachineRepoSetup, MachineSetupRun } from "@mex/hub-contracts/machine";
import { ArrowRight, Check, CircleAlert } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { useAgents, type ControlConnection } from "./data";
import { dashboardPath } from "./routes";
import { SetupFrame } from "./SetupFrame";
import { SetupQuestions, type SetupQuestionGroup } from "./SetupQuestions";
import { SetupRunCard } from "./SetupRunCard";
import { setupAdvancing, setupBlocked, setupInProgress, setupJourney, type SetupStage } from "./setup-journey";
import { currentSetup, useSetupRunDetails, useSetupRuns } from "./setup-runs";
import { PageRequestState } from "./ui";
import frame from "./choose-repos.module.css";
import styles from "./setup-journey.module.css";

type Page = "quick" | "questions" | "ready";
const stages: Record<Page, SetupStage> = { quick: "Quick setup", questions: "Questions", ready: "Done" };
const names: Record<Page, string> = { quick: "Quick setup", questions: "Setup questions", ready: "Setup" };
const quantity = (count: number, word: string) => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;

function findings(run: MachineSetupRun) {
  if (setupBlocked(run)) return run.problem?.message ?? "Setup needs your attention.";
  const words: string[] = [];
  if (run.findings) words.push(quantity(run.findings.commands, "command"), quantity(run.findings.ruleFiles, "rule file"));
  const facts = run.steps.find(step => step.kind === "facts")?.count;
  if (facts !== undefined) words.push(quantity(facts, "code fact"));
  const map = run.steps.find(step => step.kind === "codeMap");
  if (map?.state === "done") words.push("code map ready");
  if (map?.state === "running") words.push("code map still drawing");
  if (map?.state === "gaps") words.push("code map has gaps");
  if (setupInProgress(run) && map?.state !== "running") words.push("quick setup still running");
  if (run.state === "doneWithGaps") words.push("setup finished with gaps");
  return words.join(" · ") || (run.state === "done" ? "Quick setup finished" : "Quick setup in progress");
}

function analysis(repo: MachineRepoSetup | undefined, waiting: boolean, unread: boolean) {
  const state = repo?.steps.find(step => step.kind === "learn-deeper")?.state;
  if (!state && unread) return "Deep analysis · status unavailable";
  if (!state && waiting) return "Deep analysis · checking status";
  const text = {
    queued: "next in line", running: "running", paused: "paused", waiting: "waiting",
    done: "finished", "done with gaps": "finished with gaps", failed: "needs attention", cancelled: "stopped",
  } as const;
  return "Deep analysis · " + (state ? text[state] : "not started");
}

export default function SetupJourneyPage({ page, live, notices, search }: {
  page: Page;
  live: ControlConnection;
  notices: ReactNode;
  search: string;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const main = useRef<HTMLElement>(null);
  useEffect(() => { main.current?.focus({ preventScroll: true }); }, [page]);
  const query = useSetupRuns(live);
  const runs = currentSetup(query.data?.runs ?? []);
  const details = useSetupRunDetails(runs, live.events);
  const agents = useAgents(live.events, page === "ready");
  useEffect(() => {
    if (agents.error) live.reportDataError(agents.error);
  }, [agents.error, live.reportDataError]);

  const repoFor = (run: MachineSetupRun) => {
    const repo = run.repoId ? details.get(run.repoId)?.data?.repo : null;
    return repo?.checkout === run.path ? repo : undefined;
  };
  const groups: SetupQuestionGroup[] = runs.map(run => {
    const query = run.repoId ? details.get(run.repoId) : undefined;
    return {
      id: repoFor(run)?.repoId ?? run.runId, name: run.name, questions: repoFor(run)?.questions ?? [],
      unread: !!(query?.isError || query?.data?.issue),
      waiting: !!query && query.data?.repo === undefined || setupInProgress(run) &&
        run.steps.some(step => (step.kind === "rules" || step.kind === "facts") && (step.state === "pending" || step.state === "running")),
    };
  });
  const questionCounts = groups.map(group => ({ name: group.name, count: group.questions.filter(q => !q.outcome).length }));
  const totalQuestions = questionCounts.reduce((total, group) => total + group.count, 0);
  const asking = questionCounts.filter(group => group.count);
  const journey = setupJourney(runs, questionCounts, search);
  const href = (page: Parameters<typeof dashboardPath>[0]) => dashboardPath(page) + search;
  const goOn = href("deepOffer");
  const needsHelp = runs.some(run => setupBlocked(run) || repoFor(run)?.missingCheckout);
  const stillPreparing = runs.some(run => setupInProgress(run) && !run.steps.some(step => step.kind === "rules" && (step.state === "done" || step.state === "gaps")));
  const ready = !!runs.length && !needsHelp && !stillPreparing;
  const needsApproval = agents.data?.agents?.some(agent => agent.id === "codex" && agent.detected === true && agent.trust === "needsApproval");
  const hooksReady = agents.data?.agents?.some(agent => (agent.id === "codex" || agent.id === "claude-code") && (agent.state === "working" || agent.state === "needsApproval"));
  const active = runs.some(setupAdvancing);
  const allBlocked = !!runs.length && runs.every(setupBlocked);
  const quickTitle = !runs.length ? names.quick
    : active ? `Setting up ${quantity(runs.length, "repo")}`
    : runs.some(setupBlocked) ? "Setup needs your attention"
    : runs.some(run => run.state === "doneWithGaps") ? "Quick setup finished with gaps" : "Quick setup complete";
  const questionsTitle = asking.length === 1 ? `${quantity(totalQuestions, "quick question")} about ${asking[0]!.name}`
    : asking.length ? quantity(totalQuestions, "quick question") : "Setup questions";

  return (
    <SetupFrame stage={stages[page]} title={page === "quick" ? quickTitle : questionsTitle}
      description={page === "quick" && active
        ? <>Setup runs on this computer. You can close this tab and run <code>mex</code> to come back.</>
        : page === "questions" && totalQuestions ? "Only you know these. MEX asks each one once." : undefined}
      journey={journey} homeHref={href("home")} main={main}
      heading={page === "ready" ? (
        <header className={styles.readyHeading}>
          <span className={styles.readyIcon} data-pending={!ready || undefined}>{ready ? <Check aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}</span>
          <h1>{ready ? "You’re set up" : needsHelp ? "Some setup needs your attention" : stillPreparing ? "Setup is still running" : names.ready}</h1>
          {ready && <p>{hooksReady ? "Your agents get MEX from their next session. Open one and work as usual."
            : "You can open MEX now and check your agent connections in Settings."}</p>}
          {needsHelp && <p>Open Quick setup to see what happened and try again.</p>}
        </header>
      ) : undefined}>
      {notices}
      <PageRequestState name="Setup" loading={!query.data && query.isPending} error={query.isError} retry={() => void query.refetch()} />
      {query.data && !runs.length && <p className={styles.empty}>No setup is in progress. <Link to={"/setup/choose" + search}>Choose repos</Link></p>}
      {runs.length > 0 && (page === "quick" ? (
        <>
          {runs.map(run => <SetupRunCard key={run.runId} run={run} live={live} />)}
          <div className={styles.footer}>
            {allBlocked && !totalQuestions ? (
              <Link to={"/setup/choose" + search}>Choose another repo</Link>
            ) : <>
              <Link className={frame.primary} to={totalQuestions ? href("questions") : goOn}>Continue</Link>
              {active && <p>You can continue while setup runs in the background.</p>}
            </>}
          </div>
        </>
      ) : page === "questions" ? (
        <SetupQuestions groups={groups} live={live} onContinue={() => navigate(goOn)}
          refresh={() => client.invalidateQueries({ queryKey: ["setup"] })}
          onRetry={() => { for (const detail of details.values()) void detail.refetch(); }} />
      ) : (
        <>
          <ul className={styles.results} role="list" aria-label="Setup results">
            {runs.map(run => {
              const repo = repoFor(run);
              const query = run.repoId ? details.get(run.repoId) : undefined;
              const loading = !!query && query.data?.repo === undefined;
              const missing = repo?.missingCheckout;
              return <li className={styles.result} key={run.runId}>
                <div>
                  <h2 className={styles.repoName}>{run.name}</h2>
                  <p>{missing ? "The repo folder is missing." : findings(run)}</p>
                  {setupBlocked(run) && <Link to={href("quick")}>Open Quick setup</Link>}
                  {missing && <Link to={dashboardPath("setup", repo.repoId) + search}>Open repo Setup</Link>}
                </div>
                <p className={styles.deepState} data-running={repo?.steps.some(step => step.kind === "learn-deeper" && step.state === "running") || undefined}>
                  {analysis(repo, loading, !!(query?.isError || query?.data?.issue))}
                </p>
              </li>;
            })}
          </ul>
          {needsApproval && <div className={styles.notice} role="note">
            <CircleAlert aria-hidden="true" />
            <p><strong>One thing left for Codex.</strong> Approve MEX’s hooks once. Type <code>/hooks</code> in Codex, or use Review hooks in the Codex app.</p>
          </div>}
          {totalQuestions > 0 && <p className={styles.empty}><Link to={href("questions")}>{quantity(totalQuestions, "setup question")} waiting</Link></p>}
          <div className={styles.centerAction}>
            <Link className={frame.primary} to={href("home")}>Go to MEX <ArrowRight aria-hidden="true" /></Link>
            <p>Next time, just type <code>mex</code> in any terminal.</p>
          </div>
        </>
      ))}
    </SetupFrame>
  );
}
