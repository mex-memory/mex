import { Fragment, useId } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { MachineProject, MachineRepoSetup, MachineSetup, MachineSetupRepoStatus, MachineSetupRun } from "@mex/hub-contracts/machine";
import { ArrowRight } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { Button } from "../components/primitives/button";
import type { ControlConnection } from "./data";
import { JobStateBadge } from "./JobStatus";
import { repoPrefix } from "./review-model";
import { SetupQuestions } from "./SetupQuestions";
import { SetupRunCard } from "./SetupRunCard";
import { currentSetup, useSetupRuns } from "./setup-runs";
import { setupInProgress, setupNeedsHelp } from "./setup-journey";
import { useLiveSetup } from "./setup-data";
import { SetupSteps } from "./SetupSteps";
import type { SetupControls, SetupPreview } from "./types";
import { HubPageHeader, PageRequestState } from "./ui";
import shared from "./machine.module.css";
import frame from "./choose-repos.module.css";
import styles from "./setup.module.css";

type SetupPhase = Parameters<typeof JobStateBadge>[0]["phase"];

/** The repo list uses the same badges as the step rows. */
function setupStatus(repo: MachineRepoSetup | undefined): [SetupPhase, string] {
  if (!repo) return ["stopped", "No setup run"];
  const steps = repo.steps.filter(({ kind }) => kind !== "learn-deeper");
  if (steps.some(({ state }) => state === "failed")) return ["failed", "Needs attention"];
  const questions = repo.questions.filter(({ outcome }) => !outcome).length;
  if (questions) return ["waiting", questions === 1 ? "1 question waiting" : `${questions} questions waiting`];
  if (steps.some(({ state }) => ["queued", "running", "paused", "waiting"].includes(state))) return ["running", "In progress"];
  if (repo.learnDeeper?.state === "offered") return ["queued", "Deep analysis available"];
  if (steps.some(({ state }) => state === "cancelled")) return ["stopped", "Stopped"];
  if (steps.some(({ state }) => state === "done with gaps")) return ["doneWithGaps", "Done with gaps"];
  return ["done", "Done"];
}

const repoStatuses: Record<MachineSetupRepoStatus["status"], [SetupPhase, string]> = {
  missing: ["failed", "Folder missing"],
  notStarted: ["stopped", "No setup run"],
  failed: ["failed", "Needs attention"],
  running: ["running", "In progress"],
  stopped: ["stopped", "Stopped"],
  doneWithGaps: ["doneWithGaps", "Done with gaps"],
  done: ["done", "Done"],
};

function chooseHref(search: string, path?: string) {
  const params = new URLSearchParams(search);
  if (path) params.set("folder", path);
  return "/setup/choose" + (params.size ? "?" + params : "");
}

function SetupCommand({ project, missing, checkout, search }: {
  project?: MachineProject; missing?: boolean; checkout?: string; search: string;
}) {
  return (
    <section className={styles.empty}>
      {missing ? <>
        <p>The repo folder is missing. Restore it{checkout && <> at <code>{checkout}</code></>} or choose its new location.</p>
        <Link className={frame.secondary} to={chooseHref(search)}>Choose a folder</Link>
      </> : <>
        <h2>{project ? "Setup hasn't run for this repo" : "Set up your first repo"}</h2>
        <Link className={frame.primary} to={chooseHref(search, checkout ?? project?.checkouts[0]?.path)}>
          {project ? "Set up now" : "Choose repos"}
        </Link>
      </>}
    </section>
  );
}

function SetupRepos({ projects, setup, repos, search }: {
  projects: MachineProject[]; setup?: MachineSetup; repos?: readonly MachineSetupRepoStatus[]; search: string;
}) {
  if (!projects.length) return <SetupCommand search={search} />;
  const fixture = new Map(setup?.repos.map(repo => [repo.repoId, repo]));
  const live = new Map(repos?.map(repo => [repo.repoId, repo]));

  return (
    <>
      <ul aria-label="Repos" className={styles.repoList} role="list">
        {projects.map((project) => {
          const row = live.get(project.id);
          const repo = fixture.get(project.id);
          const checkout = row?.checkout ?? repo?.checkout ?? project.checkouts[0]?.path;
          const [phase, text] = row ? repoStatuses[row.status] : setupStatus(repo);
          return (
            <li key={project.id}>
              <div className={styles.repoIdentity}>
                <Link className={shared.textLink} to={repoPrefix(project.id) + "/setup" + search}>
                  {project.name} <ArrowRight aria-hidden="true" />
                </Link>
                {checkout && <code>{checkout}</code>}
              </div>
              <span className={styles.repoStatus}><JobStateBadge phase={phase}>{text}</JobStateBadge></span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function FreeFindings({ repo }: { repo: MachineRepoSetup }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className={styles.freeFindings}>
      <header className={styles.sectionHeader}>
        <h2 id={titleId}>Free setup</h2>
        <code>{repo.checkout}</code>
      </header>
      {repo.summary.findings.length > 0 && (
        <dl className={styles.findings}>
          {repo.summary.findings.map(({ label, text }, index) => (
            <div key={index}><dt>{label}</dt><dd>{text}</dd></div>
          ))}
        </dl>
      )}
    </section>
  );
}

function SetupSummary({ project, repo }: { project: MachineProject; repo: MachineRepoSetup }) {
  const { elapsedMs } = repo.summary;
  if (elapsedMs === undefined) return null;
  return (
    <section className={styles.summary}>
      <div>
        <h2>Summary</h2>
        <p>Read {project.name} in {(elapsedMs / 1_000).toLocaleString("en-US", { maximumFractionDigits: 1 })} s.</p>
      </div>
    </section>
  );
}

function RepoSetup({ project, repo, run, search, controls, disabled, live, refresh }: {
  project: MachineProject; repo: MachineRepoSetup; run?: MachineSetupRun; search: string; controls: SetupControls; disabled?: boolean;
  live?: ControlConnection; refresh?: () => Promise<void>;
}) {
  if (repo.missingCheckout) return <SetupCommand missing project={project} checkout={repo.checkout} search={search} />;
  return (
    <Fragment key={repo.checkout}>
      {!run && <FreeFindings repo={repo} />}
      <SetupSteps deepOnly={!!run} disabled={disabled} repo={repo} search={search} setup={controls} />
      <SetupQuestions disabled={disabled} live={live} refresh={refresh} preview={controls}
        groups={[{ id: repo.repoId, name: project.name, questions: repo.questions }]} />
      {!run && <SetupSummary project={project} repo={repo} />}
    </Fragment>
  );
}

type Scope = { project?: MachineProject; projects: MachineProject[]; search: string };

function ConnectedSetup({ project, projects, search, live }: Scope & { live: ControlConnection }) {
  const client = useQueryClient();
  const { query, repo, controls, rerun, pending, feedback } = useLiveSetup(live, project?.id);
  const { repos, issue, updatingSince } = query.data ?? {};
  const runs = useSetupRuns(live);
  const rows = runs.data?.runs ?? [];
  const path = repo?.checkout ?? project?.checkouts[0]?.path;
  const run = project && rows.find(run => run.path === path && (run.repoId === null || run.repoId === project.id));
  const active = !project && currentSetup(rows).filter(run => setupInProgress(run) || setupNeedsHelp(run));
  const loaded = (project ? repo : repos) !== undefined;
  const canRepeat = run ? run.state === "done" || run.state === "doneWithGaps"
    : runs.isSuccess && repo && !repo.steps.some(step => step.kind !== "learn-deeper" &&
      ["queued", "running", "paused", "waiting"].includes(step.state));
  return (
    <>
      {(feedback || issue || loaded && updatingSince) && (
        <p className={shared.muted} role="status">{feedback || issue || "Updating setup…"}</p>
      )}
      {run && !repo?.missingCheckout && <SetupRunCard key={run.runId} run={run} repo={repo ?? undefined} live={live} />}
      {canRepeat && project && repo && !repo.missingCheckout && <section className={styles.summary}>
        <div>
          <h2>Refresh this checkout</h2>
          <p>Restore repo files and update the code map in <code>{repo.checkout}</code>.</p>
        </div>
        <Button type="button" variant="outline" disabled={pending || !!issue || live.events === "reconnecting"}
          onClick={() => rerun(project.kind === "folder")}>Run free setup again</Button>
      </section>}
      {active && active.length > 0 && <Link className={shared.textLink} to={"/setup/quick" + search}>Open Local scan <ArrowRight aria-hidden="true" /></Link>}
      {!loaded ? <PageRequestState name="Setup" error={query.isError} loading={!query.isError && !issue} retry={() => void query.refetch()} />
        : !project ? <SetupRepos projects={projects} repos={repos} search={search} />
        : repo ? <RepoSetup controls={controls} disabled={pending || !!issue} project={project} repo={repo} run={run || undefined} search={search} live={live}
          refresh={() => client.invalidateQueries({ queryKey: ["setup"] })} />
        : !run && <SetupCommand project={project} missing={project.checkouts[0]?.exists === false} search={search} />}
    </>
  );
}

export default function SetupPage({ project, projects, setup, live }: {
  project?: MachineProject; projects: MachineProject[]; setup?: SetupPreview; live?: ControlConnection;
}) {
  const { search } = useLocation();
  const repo = setup?.data.repos.find(({ repoId }) => repoId === project?.id);
  return (
    <div className={styles.page}>
      <HubPageHeader
        action={project
          ? <Link className={shared.textLink} to={"/setup" + search}>Show every repo <ArrowRight aria-hidden="true" /></Link>
          : <Link className={frame.secondary} to={chooseHref(search)}>Add repo</Link>}
        subtitle={project?.name ?? "Workspace"}
        title="Setup"
      />
      {live ? <ConnectedSetup key={project?.id ?? "all"} live={live} project={project} projects={projects} search={search} />
        : !project ? <SetupRepos projects={projects} search={search} setup={setup?.data} />
        : repo && setup ? <RepoSetup controls={setup} project={project} repo={repo} search={search} />
        : <SetupCommand project={project} missing={project.checkouts[0]?.exists === false} search={search} />}
    </div>
  );
}
