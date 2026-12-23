import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { MachineRepoSetup, MachineSetupRun } from "@mex/hub-contracts/machine";
import { ArrowRight, CircleAlert, CircleCheck, CirclePause, Clock3, GitPullRequest } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { useAgents, useCheckAgentsAgain, type ControlConnection } from "./data";
import { dashboardPath } from "./routes";
import { runHref } from "./job-links";
import { SetupFrame } from "./SetupFrame";
import { SetupRunCard } from "./SetupRunCard";
import { scanResult, setupAdvancing, setupBlocked, setupInProgress } from "./setup-journey";
import { currentSetup, latestSelection, useScanSelection, useSetupRunDetails, useSetupRuns } from "./setup-runs";
import { PageRequestState } from "./ui";
import frame from "./choose-repos.module.css";
import styles from "./setup-journey.module.css";

type Page = "quick" | "ready";
const quantity = (count: number, word: string) => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;

function findings(run: MachineSetupRun) {
  if (setupBlocked(run)) return run.problem?.message ?? "Setup needs your attention.";
  const words: string[] = [];
  if (run.findings) words.push(quantity(run.findings.commands, "command"), quantity(run.findings.ruleFiles, "rule file"));
  const facts = run.steps.find(step => step.kind === "facts")?.count;
  if (facts !== undefined) words.push(quantity(facts, "code fact"));
  const map = run.steps.find(step => step.kind === "codeMap");
  if (map?.state === "done") words.push("code map ready");
  if (map?.state === "running") words.push("mapping code");
  if (map?.state === "gaps") words.push("code map has gaps");
  if (setupInProgress(run) && map?.state !== "running") words.push("scan in progress");
  return words.join(" · ") || (run.state === "done" ? "Your agents can use the project files mex found." : "View the local scan for details.");
}

function AnalysisResult({ repo, checking, unread, search }: {
  repo?: MachineRepoSetup; checking: boolean; unread: boolean; search: string;
}) {
  const step = repo?.steps.find(step => step.kind === "learn-deeper");
  const state = step?.state;
  const finished = state === "done" || state === "done with gaps";
  const blocked = state === "waiting" || state === "paused" || state === "failed";
  const Icon = finished ? CircleCheck : state === "paused" ? CirclePause : state === "failed"
    ? CircleAlert : state === "running" ? GitPullRequest : Clock3;
  const status = {
    queued: "Queued · Starts automatically", running: "In progress", paused: "Paused · Resume when you’re ready",
    waiting: "Waiting to continue", done: "Finished", "done with gaps": "Finished", failed: "Needs attention", cancelled: "Stopped",
  };
  const detail = step?.pending === "cancel" ? "Stopping…" : step?.pending === "pause" ? "Pausing…"
    : state ? status[state] : unread ? "Status unavailable" : checking ? "Checking status…" : "Not started";
  return <div className={styles.resultRow} data-state={finished ? "done" : state}>
    <Icon aria-hidden="true" />
    <div><strong>Deep analysis</strong><p>{detail}</p></div>
    {repo && step && <Link to={runHref(repo.repoId, search, step.jobId)}>
      {finished ? "View results" : blocked || state === "cancelled" ? "Review run" : "View progress"} <ArrowRight aria-hidden="true" />
    </Link>}
  </div>;
}

/** A quiet stream can still be connected. Offer recovery without restarting work. */
function useStalledScan(progress: string) {
  const [quiet, setQuiet] = useState("");
  useEffect(() => {
    if (!progress) return;
    const timer = window.setTimeout(() => setQuiet(progress), 60_000);
    return () => window.clearTimeout(timer);
  }, [progress]);
  return !!progress && progress === quiet;
}

export default function SetupJourneyPage({ page, live, notices, search }: {
  page: Page;
  live: ControlConnection;
  notices: ReactNode;
  search: string;
}) {
  const main = useRef<HTMLElement>(null);
  useEffect(() => { main.current?.focus({ preventScroll: true }); }, [page]);
  const client = useQueryClient();
  const navigate = useNavigate();
  const selection = useScanSelection();
  const [observed, setObserved] = useState<{ scanIds: string[]; group: string[] }>();
  const advanced = useRef(false);
  const query = useSetupRuns(live);
  const scanIds = selection?.scanIds ?? observed?.scanIds;
  const runs = currentSetup(query.data?.runs ?? [], scanIds);
  const details = useSetupRunDetails(runs, live.events);
  const agents = useAgents(live.events, page === "ready");
  const approval = useCheckAgentsAgain(live);
  useEffect(() => {
    if (agents.error) live.reportDataError(agents.error);
  }, [agents.error, live.reportDataError]);

  const href = (page: Parameters<typeof dashboardPath>[0]) => dashboardPath(page) + search;
  const goOn = href("deepOffer");
  const rows = runs.map(run => {
    const detail = run.repoId ? details.get(run.repoId) : undefined;
    const snapshot = detail?.data?.repo;
    const repo = snapshot?.checkout === run.path && snapshot.repoId === run.repoId ? snapshot : undefined;
    const checking = !!(detail?.isPending || detail?.data?.updatingSince && !detail.isError);
    const unread = !!(detail?.isError || detail?.data?.issue);
    return { run, repo, checking, unread, result: scanResult(run, repo, checking, unread) };
  });
  const lost = query.isSuccess && !!scanIds && runs.length !== scanIds.length;
  const unread = rows.some(row => row.result === "unavailable");
  const needsHelp = lost || unread || rows.some(row => row.result === "blocked" || row.result === "missing");
  const needsApproval = agents.data?.agents?.some(agent => agent.id === "codex" && agent.detected && agent.state === "needsApproval" && agent.trust === "needsApproval");
  const active = runs.some(setupAdvancing);
  const checking = rows.some(row => row.result === "checking");
  const fetching = query.isFetching || [...details.values()].some(detail => detail.isFetching);
  const ready = runs.length > 0 && query.isSuccess && !needsHelp && !active && !checking;
  const gaps = rows.some(row => row.result === "gaps");
  const stalled = useStalledScan(page === "quick" ? rows
    .filter(({ run, result }) => setupInProgress(run) || result === "checking")
    .map(({ run }) => run.runId + run.revision).join(",") : "");
  const paused = rows.some(({ run, repo }) => setupAdvancing(run) &&
    repo?.steps.some(step => step.kind !== "learn-deeper" && (step.state === "paused" || step.state === "waiting")));
  const group = selection?.scanIds ?? observed?.group ?? latestSelection(runs).map(run => run.runId);
  // A direct visit can also show older scans still running in the background.
  // Their completion must never redirect to an unrelated, newer offer.
  const mixed = runs.some(run => !group.includes(run.runId));
  const offers = rows.filter(({ run, result }) => group.includes(run.runId) && (result === "done" || result === "gaps"));
  const next = { scanIds: group, offerIds: offers.map(({ run }) => run.runId) };
  const auto = page === "quick" && (selection?.advance || !!observed) && ready && !gaps && !mixed;
  const continueLabel = mixed && offers.length === 1 ? `Continue with ${offers[0]!.run.name}`
    : mixed ? "Continue with the latest group" : needsHelp ? "Continue with ready repositories" : "Continue";
  useEffect(() => {
    // Direct visits to finished results (including Back) stay put. Pin a live
    // selection before it can disappear from the latest setup response.
    if (page === "quick" && !selection && !observed && query.isSuccess && runs.some(setupInProgress)) {
      setObserved({ scanIds: runs.map(run => run.runId), group });
    }
    if (auto && !advanced.current && !fetching && live.events !== "reconnecting") {
      advanced.current = true;
      void navigate(goOn, { replace: true, state: next });
    }
  });

  const quickTitle = active ? "Scanning repositories" : needsHelp ? "Local scan needs attention"
    : !ready ? "Local scan" : gaps ? "Local scan completed with gaps" : "Local scan complete";
  const summary = needsHelp ? "Some repositories need attention" : active ? "Setup is still running"
    : ready ? runs.length === 1 ? `${runs[0]!.name} is ready` : "Your workspace is ready" : "Setup summary";
  const background = rows.some(({ repo }) => repo?.steps.some(step =>
    step.kind === "learn-deeper" && !step.pending && (step.state === "running" || step.state === "queued")));

  return (
    <SetupFrame title={page === "quick" ? quickTitle : summary}
      description={page === "quick" ? active
        ? "mex is indexing files, reading available Git history and mapping your code."
        : ready ? "Your agents can use the project structure and commands found during the scan." : undefined
        : needsHelp ? "Review the local scan for each affected repository."
        : ready && background ? "You can start working now. Deep analysis will continue in the background."
        : ready ? "You can start working now. Manage your repositories from the dashboard." : undefined}
      homeHref={href("home")} main={main}>
      {notices}
      <PageRequestState name="Setup" loading={!query.data && query.isPending} error={query.isError} retry={() => void query.refetch()} />
      {query.data && !runs.length && !lost && <p className={styles.empty}>No setup is in progress. <Link to={"/setup/choose" + search}>Choose repositories</Link></p>}
      {lost && <p role="status" className={styles.empty}>mex couldn’t find every selected scan. <Link to={"/setup/choose" + search}>Choose repositories</Link></p>}
      {(stalled || paused) && <p className={styles.empty} role="status">
        {paused ? "A scan step is paused or waiting." : "No new scan progress in the last minute."} <Link to={href("jobs")}>View jobs</Link>
      </p>}
      {(lost || unread || stalled || paused) && <div className={styles.cardActions}>
        <Button type="button" size="sm" variant="outline" disabled={fetching}
          onClick={() => void client.invalidateQueries({ queryKey: ["setup"] })}>
          {page === "quick" ? "Check again" : "Check scans again"}
        </Button>
      </div>}
      {runs.length > 0 && (page === "quick" ? (
        <>
          {rows.map(({ run, repo, result }) => <SetupRunCard key={run.runId} run={run} live={live} repo={repo}>
            {result === "checking" && <p className={styles.cardNote} role="status">Checking the repository folder…</p>}
            {(result === "missing" || result === "unavailable" || result === "gaps" ||
              result === "done" && !group.includes(run.runId)) && <p className={styles.empty}>
              {result === "missing" ? "Repository folder missing. " : result === "unavailable" ? "Couldn’t verify this repository. " : ""}
              {run.repoId ? <Link to={dashboardPath("setup", run.repoId) + search}>Open repo Setup</Link>
                : <Link to={"/setup/choose" + search}>Choose repositories</Link>}
            </p>}
          </SetupRunCard>)}
          {!active && !checking && query.isSuccess && !auto && <div className={styles.footer}>
            {offers.length ? <Link className={frame.primary} replace to={goOn} state={next}>
              {continueLabel}
            </Link> : <Link to={href("home")}>Open dashboard</Link>}
          </div>}
        </>
      ) : (
        <>
          <ul className={styles.results} role="list" aria-label="Setup results">
            {rows.map(({ run, repo, checking, unread, result }) => {
              const Icon = result === "done" ? CircleCheck : result === "active" || result === "checking" ? Clock3 : CircleAlert;
              const local = result === "done" ? "Local scan complete" : result === "gaps" ? "Local scan finished with gaps"
                : result === "active" ? "Local scan in progress" : result === "checking" ? "Checking local scan…" : "Local scan needs attention";
              return <li className={styles.result} key={run.runId}>
                {(runs.length > 1 || !ready) && <h2 className={styles.repoName}>{run.name}</h2>}
                <div className={styles.resultRow} data-state={result}>
                  <Icon aria-hidden="true" />
                  <div>
                    <strong>{local}</strong>
                    <p>{result === "missing" ? "Repository folder missing." : result === "unavailable" ? "Couldn’t verify this repository." : findings(run)}</p>
                  </div>
                  {(result === "blocked" || result === "unavailable" || result === "gaps") && <Link replace to={href("quick")} state={selection}>View local scan</Link>}
                  {result === "missing" && repo && <Link to={dashboardPath("setup", repo.repoId) + search}>Open repo Setup</Link>}
                </div>
                <AnalysisResult repo={repo} checking={checking} unread={unread || result === "unavailable"} search={search} />
              </li>;
            })}
          </ul>
          {needsApproval && <div className={styles.notice} role="note">
            <CircleAlert aria-hidden="true" />
            <div>
              <p><strong>Approve hooks in Codex</strong><br />Type <code>/hooks</code> in Codex or use Review hooks in the app. Approve mex hooks in this profile.</p>
              <Button type="button" variant="outline" disabled={approval.isPending} onClick={() => approval.mutate()}>
                {approval.isPending ? "Checking…" : "Check again"}
              </Button>
              {approval.isSuccess && <p role="status">Approval is still missing in this Codex profile.</p>}
              {approval.isError && <p role="status">Couldn’t check Codex’s hooks. Try again.</p>}
            </div>
          </div>}
          <div className={styles.footer}>
            <Link className={frame.primary} replace to={href("home")}>Open dashboard <ArrowRight aria-hidden="true" /></Link>
          </div>
          <p className={styles.returnHint}>Run <code>mex</code> in a terminal to reopen your dashboard.</p>
        </>
      ))}
    </SetupFrame>
  );
}
