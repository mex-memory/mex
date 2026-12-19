import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { setupUnfinished, type MachineHookGuard, type MachineProject, type MachineRepoSetup } from "@mex/hub-contracts/machine";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { Button } from "../components/primitives/button";
import type { DashboardSession } from "./api";
import { pageHash } from "./connection";
import { DashboardFrame, DashboardTabs } from "./DashboardFrame";
import { queryOptions, useAgents, useHome, useHookAnswers, useHubEvents, useJobActions, useJobs, useReviewCount, type ControlConnection, type HubEventState } from "./data";
import { jobIdFromHash } from "./job-links";
import { PageBoundary } from "./PageBoundary";
import type { KnowledgeConnection } from "./KnowledgePage";
import { FolderNotice, HomeAtRiskNotice, UnknownRepoPage } from "./pages";
import type { ReviewConnection } from "./ReviewPage";
import { reviewAttention, waitingAttention } from "./review-attention";
import { reviewCount } from "./review-model";
import { dashboardLocation, dashboardPath, dashboardRoutes, repoPrefix, routePattern, sectionPath, type DashboardPage } from "./routes";
import { getSetup, type ChooseRepoActions } from "./setup-api";
import { dashboardTitle } from "./title";
import type { AgentsPreview, HomeOverview, HubJob, HubPreview, JobAction, KnowledgePreview, MachineAgent, ReviewPreview, SettingsPreview, SetupPreview } from "./types";
import { ControlToast, HubBanners, type PageLoad } from "./ui";
import styles from "./machine.module.css";
import "./activity-header.css";

const AgentsPage = lazy(() => import("./AgentsPage"));
const ChooseRepos = lazy(() => import("./ChooseRepos"));
const loadHome = () => import("./HomePage");
const HomePage = lazy(loadHome);
const loadSetup = () => import("./SetupPage");
const SetupPage = lazy(loadSetup);

const IntroPage = lazy(() => import("./IntroPage"));
const JobsPage = lazy(() => import("./JobsPage"));
const KnowledgePage = lazy(() => import("./KnowledgePage"));
const ReviewPage = lazy(() => import("./ReviewPage"));
const SessionsPage = lazy(() => import("./SessionsPage"));
const UsagePage = lazy(() => import("./UsagePage"));
const SettingsPage = lazy(() => import("./SettingsPage"));
const StoragePage = lazy(() => import("./StoragePage"));
const HealthPage = lazy(() => import("./HealthPage"));
const UninstallPage = lazy(() => import("./UninstallPage"));
const SetupLearning = lazy(() => import("./SetupLearning"));
const DeepAnalysis = lazy(() => import("./DeepAnalysis"));
const SetupJourneyPage = lazy(() => import("./SetupJourneyPage"));

/** Start the route download alongside sign-in. Never fetch repository data here. */
export function preloadLanding(pathname: string) {
  const { repoId, page } = dashboardLocation(pathname, "");
  if (repoId && page === "home") void loadHome().catch(() => {});
  if (repoId && page === "setup") void loadSetup().catch(() => {});
}

interface ShellProps {
  session: DashboardSession;
  projects: MachineProject[] | undefined;
  projectsError: boolean;
  retryProjects: () => void;
  connectionLost: boolean;
  folder?: string | null;
  dismissFolder?: () => void;
}

type HubShellProps = ShellProps & (
  | { preview: HubPreview }
  | { preview?: undefined; checkSession: () => void; reportDataError: (error: unknown) => void }
);

interface HubData {
  agents?: AgentsPreview;
  detectedAgents?: readonly MachineAgent[];
  hookGuard?: MachineHookGuard;
  settings?: SettingsPreview;
  setup?: SetupPreview;
  chooseRepos?: ChooseRepoActions;
  repoSetup?: MachineRepoSetup | null;
  controlsLive?: ControlConnection;
  overview?: HomeOverview;
  jobs?: readonly HubJob[];
  knowledge?: KnowledgePreview;
  review?: ReviewPreview;
  reviewCount?: ReturnType<typeof useReviewCount>["data"];
  reviewLive?: ReviewConnection;
  knowledgeLive?: KnowledgeConnection;
  homeLoad?: PageLoad;
  jobsLoad?: PageLoad;
  changeJob: (job: HubJob, action: JobAction) => void | Promise<void>;
}

interface Scope {
  scopedId?: string;
  selected?: MachineProject;
  selectOnMachinePage: (id?: string) => void;
}

export function HubShell(props: HubShellProps) {
  const { pathname, search } = useLocation();
  const { repoId, page } = dashboardLocation(pathname, search);
  const [machineRepo, selectOnMachinePage] = useState<string>();
  const machinePage = page !== undefined && dashboardRoutes[page].machine;
  const selectedId = machinePage ? repoId ?? machineRepo : repoId;
  const selected = props.projects?.find(({ id }) => id === selectedId);
  const scope: Scope = { scopedId: repoId, selected, selectOnMachinePage };
  useEffect(() => {
    if (!machinePage || repoId) selectOnMachinePage(repoId);
  }, [machinePage, repoId]);

  if (props.preview) {
    const { agents, settings, setup, jobs, overview, knowledge, review, changeJob, chooseRepos } = props.preview;
    return <HubLayout {...props} scope={scope} data={{
      agents, detectedAgents: agents?.agents, settings, setup, jobs, overview, knowledge, review, chooseRepos,
      repoSetup: setup?.data.repos.find(({ repoId }) => repoId === selected?.id),
      changeJob: (job, action) => changeJob(job.id, action),
    }} fixture />;
  }
  return <LiveHubShell {...props} scope={scope} onHome={page === "home"} />;
}

function codexCheckMessage(agent?: MachineAgent) {
  if (agent?.state === "needsApproval") return; // The approval card stays visible with instructions.
  if (agent?.trust === "approved") return "Codex hooks approved for this profile.";
  if (agent?.problem?.code === "agent-hooks-disabled") return "Hooks are off in this Codex profile.";
  if (agent?.problem?.code === "codex-hook-disabled") return "A mex hook is off in this Codex profile.";
  if (agent?.problem?.code === "command-unavailable") return "The Codex hook command is unavailable.";
  return "mex couldn’t verify hook approval in this Codex profile.";
}

function LiveHubShell({ checkSession, reportDataError, scope, onHome, ...props }: ShellProps & {
  scope: Scope;
  onHome: boolean;
  checkSession: () => void;
  reportDataError: (error: unknown) => void;
}) {
  const events = useHubEvents(checkSession);
  const { pathname, hash } = useLocation();
  // Home needs the repo list before it can render. Leave the loopback connections
  // free for that lookup and the page assets, including on a fresh browser cache.
  const ready = !onHome || !!props.projects || props.projectsError;
  const home = useHome(events, onHome && !!props.projects?.length && (!scope.scopedId || !!scope.selected));
  const jobs = useJobs(events, pathname.endsWith("/jobs") ? jobIdFromHash(hash) : undefined, ready);
  const waiting = useReviewCount(events, ready);
  const agents = useAgents(events, ready);
  const repoId = scope.selected?.id;
  const setup = useQuery({
    ...queryOptions(events), queryKey: ["setup", repoId], queryFn: ({ signal }) => getSetup(repoId, signal),
    enabled: !!repoId, placeholderData: undefined,
  });
  const changeJob = useJobActions(props.session.csrfToken, reportDataError);
  // The approval card also disappears if a hook was disabled or couldn't be
  // verified. Announce the result outside the card while it still matches.
  const [checked, setChecked] = useState<string>();
  const codex = agents.data?.agents?.find(agent => agent.id === "codex");
  const warning = codex?.trust !== "approved";
  const current = checked && checked === codexCheckMessage(codex);
  const controlsLive = { events, csrfToken: props.session.csrfToken, reportDataError,
    onCodexChecked: (agent?: MachineAgent) => setChecked(codexCheckMessage(agent)) };
  useEffect(() => { setChecked(undefined); }, [pathname]);
  useEffect(() => {
    if (!checked || warning) return;
    const timer = setTimeout(() => setChecked(undefined), 5_000);
    return () => clearTimeout(timer);
  }, [checked, warning]);

  useEffect(() => {
    for (const error of [home.error, jobs.error, waiting.error, agents.error, setup.error]) {
      if (error) reportDataError(error);
    }
  }, [home.error, jobs.error, waiting.error, agents.error, setup.error, reportDataError]);

  return <><HubLayout {...props} events={events} scope={scope} data={{
    overview: home.data, jobs: jobs.data, changeJob, reviewCount: waiting.data,
    detectedAgents: agents.data?.agents, hookGuard: agents.data?.hookGuard, repoSetup: setup.data?.repo,
    controlsLive, reviewLive: controlsLive,
    knowledgeLive: { events, csrfToken: props.session.csrfToken, reportDataError },
    homeLoad: { loading: home.isPending, error: home.isError, retry: () => void home.refetch() },
    jobsLoad: { loading: jobs.isPending, error: jobs.isError, retry: () => void jobs.refetch() },
  }} />
    <ControlToast dismissLabel="Dismiss approval message" onDismiss={() => setChecked(undefined)} warning={warning}
      message={current && (warning ? !pathname.startsWith(dashboardPath("agents")) && <>
        {checked} <Link to={dashboardPath("agents") + "/codex"}>Review Codex settings</Link>
      </> : checked)} />
  </>;
}

function KnowledgeHeader({ title, action }: {
  title?: React.Ref<HTMLHeadingElement>;
  action?: ReactNode;
}) {
  return <header className={styles.knowledgeHeader}>
    <div>
      <h1 className={styles.pageTitle} ref={title} tabIndex={-1}>Knowledge</h1>
    </div>
    {action}
  </header>;
}

const sectionTitle = { knowledge: "Knowledge", activity: "Activity", settings: "Settings" } as const;

function HubLayout({ session, projects, projectsError, retryProjects, connectionLost, folder, dismissFolder, fixture, events, data, scope }: ShellProps & {
  fixture?: boolean;
  events?: HubEventState;
  data: HubData;
  scope: Scope;
}) {
  const main = useRef<HTMLElement>(null);
  const { pathname, hash, search } = useLocation();
  const previousPath = useRef(pathname);
  const navigate = useNavigate();
  const location = dashboardLocation(pathname, search);
  const { page = "home", path, redirect } = location;
  const { section, machine } = dashboardRoutes[page];
  const projectId = scope.scopedId;
  const project = machine ? undefined : scope.selected;
  const showSetup = !!scope.selected && setupUnfinished(data.repoSetup);
  const answered = useHookAnswers();
  const attention = fixture ? [] : reviewAttention(project ? [project] : projects ?? [], data.detectedAgents, data.hookGuard, answered);
  const waiting = (fixture ? reviewCount(data.overview, projectId)
    : (projectId ? data.reviewCount?.byRepo[projectId] : data.reviewCount?.total) ?? 0) + waitingAttention(attention);
  const running = data.jobs?.filter(job => job.state.phase === "running" && job.progress);
  const progress = (running?.find(job => job.kind === "learn-deeper" || job.kind === "learn-deeper-weekly") ?? running?.[0])?.progress;
  const title = connectionLost || events === "reconnecting" ? "mex"
    : dashboardTitle(waiting, progress ? progress.completed / progress.total * 100 : undefined);
  const params = new URLSearchParams(search);
  const variant = fixture && params.get("fixture");
  const fixtureSearch = variant ? "?" + new URLSearchParams({ fixture: variant }) : "";
  const addRepoHref = "/setup/choose" + fixtureSearch;
  const choosing = path === "/setup/choose";
  const safeHash = pageHash(hash);
  const showIntro = path === "/" && !projectId && projects?.length === 0;

  useEffect(() => { document.title = title; }, [title]);
  // Finish route focus before newly visible controls can receive keyboard input.
  useLayoutEffect(() => {
    if (previousPath.current === pathname) return;
    const previous = dashboardLocation(previousPath.current, "");
    previousPath.current = pathname;
    // The old page stays usable while the next one loads. Leave a menu opened meanwhile alone.
    if (document.querySelector('[aria-haspopup="menu"][aria-expanded="true"]') || document.activeElement?.closest('[role="menu"]')) return;
    const sessionsHandlesFocus = page === "sessions" && (path.length > dashboardRoutes.sessions.path.length
      || previous.page === "sessions" && previous.repoId === projectId);
    if (!safeHash && !sessionsHandlesFocus && !["items", "knowledge", "review"].includes(page)) {
      main.current?.focus({ preventScroll: true });
    }
  }, [page, path, pathname, projectId, safeHash]);

  if (redirect) return <Navigate replace to={redirect + location.search + safeHash} />;
  if (!location.page && !choosing) return <Navigate replace to={dashboardPath("home") + fixtureSearch} />;

  function switchRepo(id?: string) {
    if (id === scope.selected?.id) return;
    if (machine) {
      scope.selectOnMachinePage(id);
      return;
    }
    const next = new URLSearchParams(search);
    if (id && section === "knowledge") next.delete("repo");
    const tabPath = dashboardRoutes[page].path;
    const detail = (page === "items" || page === "review") && path.slice(tabPath.length + 1);
    // Item and review keys identify a repo. Stay on the tab if the new repo cannot show the detail.
    const keepDetail = page !== "sessions" && (!id || !detail || detail === "forgotten" || detail.startsWith(encodeURIComponent(id) + "%3A")
      || detail.startsWith(id + ":"));
    const nextPath = !keepDetail || path === "/" ? dashboardPath(page, id) : repoPrefix(id) + path;
    navigate(nextPath + (next.size ? "?" + next : "") + safeHash);
  }

  const folderNotice = folder && !choosing && path !== "/setup/quick" && <FolderNotice path={folder} setupHref={addRepoHref} dismiss={() => {
    dismissFolder?.();
    (main.current ?? document.getElementById("main-content"))?.focus({ preventScroll: true });
  }} />;
  const notices = <>
    <HubBanners events={events} stopped={connectionLost} terminal={session.mode === "terminal"}
      updatedTo={session.version !== __MEX_HUB_VERSION__ ? session.version : undefined} />
    {folderNotice}
  </>;
  const atRisk = session.home?.lostOnRebuild && <HomeAtRiskNotice path={session.home.path} />;
  const setupNotices = atRisk ? <>{notices}{atRisk}</> : notices;
  const loading = <p className={styles.pageState} role="status">Loading…</p>;

  if (choosing) return <Suspense fallback={loading}>
    <ChooseRepos csrfToken={session.csrfToken} initialFolder={params.get("folder") ?? folder}
      homeHref={dashboardPath("home") + fixtureSearch} quickHref={dashboardPath("quick") + fixtureSearch}
      main={main} notices={setupNotices} onStarted={dismissFolder} preview={data.chooseRepos} reportDataError={data.controlsLive?.reportDataError} />
  </Suspense>;
  if (page === "questions") return <Navigate replace to={dashboardPath("setup", projectId) + fixtureSearch} />;
  if ((page === "quick" || page === "ready") && data.controlsLive) return <Suspense fallback={loading}>
    <SetupJourneyPage live={data.controlsLive} notices={setupNotices} page={page} search={fixtureSearch} />
  </Suspense>;
  if (page === "setup" && (params.get("add") === "repo" || !projectId && params.has("folder"))) {
    params.delete("add");
    return <Navigate replace to={"/setup/choose" + (params.size ? "?" + params : "")} />;
  }

  if (page === "deepOffer") return <Suspense fallback={loading}>
    <SetupLearning live={data.controlsLive} preview={data.setup} projects={projects ?? []}
      scopedRepo={projectId ?? params.get("repo") ?? undefined} homeHref={dashboardPath("home") + fixtureSearch} main={main} notices={setupNotices} />
  </Suspense>;

  if (showIntro) return <Suspense fallback={loading}>
    <IntroPage main={main} notices={setupNotices} setupHref={addRepoHref} />
  </Suspense>;

  const available = projects ?? [];
  const tabs = section in sectionTitle ? <DashboardTabs section={section} page={page}
    href={tab => dashboardPath(tab, scope.selected?.id) + fixtureSearch} reviewCount={section === "knowledge" ? waiting : undefined} /> : undefined;
  const itemsPage = page === "knowledge" || page === "items";
  const knowledgeProps = data.knowledge ? { knowledge: data.knowledge } : { live: data.knowledgeLive! };
  const reviewProps = data.review ? { review: data.review } : { live: data.reviewLive! };
  const allJobsHref = dashboardPath("jobs") + fixtureSearch;
  const scopeKey = projectId ?? "all";
  // These pages show one repo. With only one there is nothing to choose.
  const oneRepo = project ?? (!projectId && available.length === 1 ? available[0] : undefined);
  const items = () => <KnowledgePage {...knowledgeProps} key={scopeKey} project={project} projects={available} tabs={tabs}
    renderHeader={(title, action) => <KnowledgeHeader title={title} action={action} />} />;
  const pages: Record<DashboardPage, () => ReactNode> = {
    home: () => <HomePage jobs={data.jobs} jobsHref={dashboardPath("jobs", projectId) + fixtureSearch}
      load={data.homeLoad} overview={data.overview} project={project} projects={available} live={data.controlsLive}
      setup={data.repoSetup} attention={attention} fixtureReview={fixture ? data.review : undefined} />,
    knowledge: items,
    items,
    review: () => <ReviewPage {...reviewProps} attention={attention} key={scopeKey} project={project} projects={available} />,
    rules: () => <KnowledgePage {...knowledgeProps} key={(oneRepo?.id ?? scopeKey) + ":rules"} project={oneRepo} projects={available} tool="rules" />,
    brief: () => <KnowledgePage {...knowledgeProps} key={(oneRepo?.id ?? scopeKey) + ":brief"} project={oneRepo} projects={available} tool="brief" />,
    sessions: () => <SessionsPage key={scopeKey} live={data.controlsLive} repoId={projectId} projects={available} />,
    jobs: () => <JobsPage allJobsHref={allJobsHref} changeJob={data.changeJob} jobs={data.jobs} load={data.jobsLoad}
      key={scopeKey} project={project} projects={available} />,
    usage: () => <UsagePage key={scopeKey} live={data.controlsLive} repoId={projectId} />,
    repo: () => <SettingsPage key={scopeKey} live={data.controlsLive} preview={data.settings} scope={project} tab="repo" />,
    general: () => <SettingsPage live={data.controlsLive} preview={data.settings} tab="general" />,
    privacy: () => <SettingsPage live={data.controlsLive} preview={data.settings} tab="privacy" />,
    storage: () => <StoragePage live={data.controlsLive} preview={data.settings} />,
    health: () => <HealthPage live={data.controlsLive} preview={data.settings} />,
    uninstall: () => <UninstallPage live={data.controlsLive} preview={data.settings} />,
    agents: () => <AgentsPage live={data.controlsLive} preview={data.agents} />,
    setup: () => <SetupPage live={data.controlsLive} project={project} projects={available} setup={data.setup} />,
    quick: () => <SetupPage live={data.controlsLive} project={project} projects={available} setup={data.setup} />,
    questions: () => <SetupPage live={data.controlsLive} project={project} projects={available} setup={data.setup} />,
    deepOffer: () => null,
    ready: () => <SetupPage live={data.controlsLive} project={project} projects={available} setup={data.setup} />,
    deep: () => <DeepAnalysis live={data.controlsLive} project={project} />,
  };
  const missingRepo = projects && projectId && !project && !machine;
  const content = missingRepo ? <UnknownRepoPage homeHref={dashboardPath("home") + fixtureSearch} /> : pages[page]();

  return (
    <DashboardFrame active={section} addRepo={() => navigate(addRepoHref)} main={main} project={scope.selected} projects={projects}
      sectionHref={target => sectionPath(target, scope.selected?.id) + fixtureSearch}
      setup={showSetup} switchRepo={switchRepo}>
      {page === "setup" ? setupNotices : notices}
      {projectsError && !connectionLost && (
        <div className={styles.pageState}>
          <p role="status">Couldn’t load repos.</p>
          <Button onClick={retryProjects} size="sm" type="button" variant="outline">Retry</Button>
        </div>
      )}
      {(projects || machine) ? (
        <>
          {!itemsPage && tabs && !missingRepo && <div className={styles.sectionHeader}
            data-activity-page={section === "activity" ? page : undefined}>
            {section === "knowledge" ? <KnowledgeHeader /> : <div>
              <h1 className={styles.pageTitle}>{sectionTitle[section as keyof typeof sectionTitle]}</h1>
            </div>}
            {tabs}
          </div>}
          <Suspense fallback={loading}>
            <PageBoundary path={pathname}>
              <Routes>
                <Route element={content} key={projectId ?? "all"} path={routePattern(page, !!projectId)} />
              </Routes>
            </PageBoundary>
          </Suspense>
        </>
      ) : !projectsError && !connectionLost && <p className={styles.pageState} role="status">Loading repos…</p>}
    </DashboardFrame>
  );
}
