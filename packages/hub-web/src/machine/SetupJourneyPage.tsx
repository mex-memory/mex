import { useEffect, useRef, type ReactNode } from "react";
import type { MachineRepoSetup, MachineSetupRun } from "@mex/hub-contracts/machine";
import { ArrowRight, CircleAlert } from "lucide-react";
import { Link } from "react-router-dom";
import { useAgents, type ControlConnection } from "./data";
import { dashboardPath } from "./routes";
import { SetupFrame } from "./SetupFrame";
import { SetupRunCard } from "./SetupRunCard";
import { setupAdvancing, setupBlocked, setupInProgress } from "./setup-journey";
import { currentSetup, useSetupRunDetails, useSetupRuns } from "./setup-runs";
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
  if (run.state === "doneWithGaps") words.push("scan completed with gaps");
  return words.join(" · ") || (run.state === "done" ? "Local scan complete" : "Local scan in progress");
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
  const href = (page: Parameters<typeof dashboardPath>[0]) => dashboardPath(page) + search;
  const goOn = href("deepOffer");
  const needsHelp = runs.some(run => setupBlocked(run) || repoFor(run)?.missingCheckout);
  const needsApproval = agents.data?.agents?.some(agent => agent.id === "codex" && agent.detected === true && agent.trust === "needsApproval");
  const active = runs.some(setupAdvancing);
  const allBlocked = !!runs.length && runs.every(setupBlocked);
  const ready = runs.length > 0 && !needsHelp && !active;
  const gaps = runs.some(run => run.state === "doneWithGaps");
  const quickTitle = !runs.length ? "Local scan" : active ? "Scanning repositories"
    : needsHelp ? "Local scan needs attention" : gaps ? "Local scan completed with gaps" : "Local scan complete";
  const summary = needsHelp ? "Some repositories need attention" : active ? "Setup is still running"
    : ready ? "Your workspace is ready" : "Setup summary";

  return (
    <SetupFrame title={page === "quick" ? quickTitle : summary}
      description={page === "quick" ? active
        ? "mex is indexing files, reading available Git history and mapping your code. You can continue while the scan runs."
        : ready ? "Your agents can use the project structure and commands found during the scan." : undefined
        : needsHelp ? "Review the local scan for each affected repository."
        : runs.length ? "Track scans and manage deep analysis from your dashboard." : undefined}
      homeHref={href("home")} main={main}>
      {notices}
      <PageRequestState name="Setup" loading={!query.data && query.isPending} error={query.isError} retry={() => void query.refetch()} />
      {query.data && !runs.length && <p className={styles.empty}>No setup is in progress. <Link to={"/setup/choose" + search}>Choose repositories</Link></p>}
      {runs.length > 0 && (page === "quick" ? (
        <>
          {runs.map(run => <SetupRunCard key={run.runId} run={run} live={live} repo={repoFor(run)} />)}
          <div className={styles.footer}>
            {allBlocked ? <Link to={href("home")}>Open dashboard</Link>
              : <Link className={frame.primary} replace to={goOn}>Continue</Link>}
          </div>
        </>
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
                  <p>{missing ? "Repository folder missing." : findings(run)}</p>
                  {setupBlocked(run) && <Link replace to={href("quick")}>View local scan</Link>}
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
            <p><strong>Approve hooks in Codex</strong><br />To use mex in your next session, approve its hooks once. Type <code>/hooks</code> in Codex, or use Review hooks in the Codex app.</p>
          </div>}
          <div className={styles.footer}>
            <Link className={frame.back} replace to={href("deepOffer")}>Back</Link>
            <Link className={frame.primary} replace to={href("home")}>Open dashboard <ArrowRight aria-hidden="true" /></Link>
          </div>
          <p className={styles.returnHint}>Run <code>mex</code> in a terminal to reopen your dashboard.</p>
        </>
      ))}
    </SetupFrame>
  );
}
