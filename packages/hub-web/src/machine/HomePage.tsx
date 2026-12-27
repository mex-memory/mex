import { useQuery } from "@tanstack/react-query";
import {
  MachineAgentSessionsSchema, type MachineAgentSession, type MachineDeepRun,
  type MachineProject, type MachineRepoSetup,
} from "@mex/hub-contracts/machine";
import { ArrowRight, BookOpen, Check, ChevronRight, CircleHelp, Plus } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Badge } from "../components/primitives/badge";
import { Button } from "../components/primitives/button";
import { getUsage } from "./activity-api";
import { requestJson } from "./api";
import { queryOptions, type ControlConnection } from "./data";
import { useDeepRun } from "./useDeepRun";
import { analysisResultDetail, analysisResultTitle, deepOfferHref, liveExamples, proposalSearch } from "./deep-analysis-links";
import { ActivityChart, KnowledgeChart } from "./HomeCharts";
import { jobHash, runHref } from "./job-links";
import { jobIsActive, jobLabel, jobProgressPercent, JobStatus, statusLabel } from "./JobStatus";
import { localShortDate, relativeTime } from "./local-time";
import { ReviewFocus } from "./ReviewFocus";
import { ReviewAttention } from "./ReviewAttention";
import { waitingAttention, type AttentionCard } from "./review-attention";
import { getReviewCard } from "./review-api";
import { useReviewActions, useReviewQueue, useReviewRefresh } from "./review-data";
import { reviewHref } from "./review-model";
import { dashboardPath } from "./routes";
import type { HomeOverview, HubJob, ReviewPreview } from "./types";
import { CommandCard, PageRequestState, type PageLoad } from "./ui";
import { ChartData } from "./ChartData";
import { UsageMeter } from "./UsageMeter";
import styles from "./home.module.css";
import shared from "./machine.module.css";

const number = new Intl.NumberFormat();
const limit = 3;
type Knowledge = HomeOverview["knowledge"][string];

/** C6: a repo without history yet, or with only part of it, still works; history-based results wait or are partial. */
const PROVISIONAL = {
  unborn: "No commits yet. Checks that use the repo’s history start after the first commit.",
  shallow: "Shallow clone. mex reads only the commits in this clone, so history-based results are partial.",
} as const;

const LiveRun = lazy(() => import("./DeepAnalysis").then(module => ({ default: module.LiveRun })));

function HomeCard({ title, action, children, className = "", href }: {
  title: string; action?: ReactNode; children: ReactNode; className?: string; href?: string;
}) {
  const id = useId();
  return <section aria-labelledby={id} className={className}>
    <div className={styles.cardHeading}><h2 id={id}>{href ? <Link to={href}>{title}</Link> : title}</h2>{action}</div>
    {children}
  </section>;
}

function NeedsYou({ overview, project, projects, live, fixture, attention = [], hasQuestions }: {
  overview?: HomeOverview; project?: MachineProject; projects: readonly MachineProject[];
  live?: ControlConnection; fixture?: ReviewPreview; attention?: readonly AttentionCard[]; hasQuestions: boolean;
}) {
  const { search } = useLocation();
  const queue = useReviewQueue(project?.id, live?.events ?? "connecting", !!live);
  const act = useReviewActions(live?.csrfToken ?? "", live?.reportDataError ?? (() => {}));
  const refresh = useReviewRefresh();
  const first = queue.data?.pages[0] ?? fixture?.queue;
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState("");
  const heading = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (focused.current && !focused.current.isConnected && document.activeElement === document.body) heading.current?.focus();
  });
  const queued = (project ? first?.byRepo[project.id] : first?.total) ??
    Object.entries(overview?.needsCount ?? {}).reduce((total, [id, entry]) => total + (!project || id === project.id ? entry.count : 0), 0);
  const count = queued + waitingAttention(attention);
  const normal = first?.cards.filter(row => (!project || row.repoId === project.id) && !removed.has(row.key)) ?? [];
  // An agent that needs repair must stay visible even when the repo has a long review queue.
  const rows = [...attention.filter(row => row.type !== "hook" || !row.answered), ...normal,
    ...attention.filter(row => row.type === "hook" && row.answered)].slice(0, limit);
  const legacy = first ? [] : overview?.needs.filter(row => !project || row.repoId === project.id).slice(0, limit - rows.length) ?? [];
  const pending = overview?.pending || first?.updatingSince || !!live && queue.isPending;
  const href = reviewHref(project?.id, undefined, search);
  const done = (key: string) => {
    setRemoved(previous => new Set(previous).add(key));
    setNotice("Review updated.");
    fixture?.removeCompleted(key);
    refresh();
  };
  if (hasQuestions && !pending && !queue.isError && !rows.length && !legacy.length && !count) return null;
  return <div ref={heading} tabIndex={-1} aria-label="Needs your attention"
    onFocusCapture={event => { focused.current = event.target; }}
    onBlurCapture={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null; }}>
    <HomeCard title="Needs your attention" className={!rows.length && !legacy.length ? styles.quiet : undefined}
      action={count > 0 && <Link to={href}>{count > limit ? `See all ${number.format(count)} in Review` : "Open Review"}</Link>}>
      {notice && <p role="status" className={shared.srOnly}>{notice}</p>}
      {(rows.length > 0 || legacy.length > 0) ? <div className={styles.needs}>
        {rows.map(row => {
          if ("type" in row) return <ReviewAttention key={row.key} card={row} live={live} home />;
          const card = fixture?.queue?.cards.find(({ key }) => key === row.key);
          const detail = reviewHref(project?.id, row.key, search);
          return <ReviewFocus key={row.key} card={card ?? { ...row, text: row.claim }} home href={detail} detailHref={detail}
            repo={!project ? projects.find(repo => repo.id === row.repoId)?.name : undefined}
            review={fixture ?? { act, removeCompleted: refresh }} leaving={false} live={!!live}
            loadCard={live && !card ? () => getReviewCard(row.key) : undefined} onApplied={() => done(row.key)} onHandled={() => done(row.key)} />;
        })}
        {legacy.map(row => <article key={row.repoId + ":" + row.id}><h3>{row.rule}</h3>
          <Link to={reviewHref(project?.id, row.repoId + ":" + row.id, search)}>Open in Review</Link></article>)}
      </div> : <p className={styles.muted} role="status">
        {queue.isError ? <>Couldn’t check Review. <Link to={href}>Try again in Review</Link></>
          : pending ? "Checking Review…" : count ? "More decisions in Review."
            : <><Check aria-hidden="true" />Nothing needs you right now.</>}
      </p>}
    </HomeCard>
  </div>;
}

export function Activity({ days, updating }: { days?: HomeOverview["activity"]; updating?: boolean }) {
  const [table, setTable] = useState(false);
  const totals = days?.reduce((sum, day) => ({
    sessions: sum.sessions + day.sessions, gave: sum.gave + day.gave, heldBack: sum.heldBack + day.heldBack,
  }), { sessions: 0, gave: 0, heldBack: 0 });
  const hasData = totals && totals.gave + totals.heldBack > 0;
  return <HomeCard title="What mex gave your agents, last 7 days" className={styles.panel}
    action={hasData && <Button size="sm" onClick={() => setTable(!table)} type="button" variant="outline">
      {table ? "Show chart" : "Show as table"}
    </Button>}>
    {updating && <p className={styles.refresh} role="status">Activity updating…</p>}
    {days && totals && (!hasData ? <div className={styles.empty}>
      <p>{totals.sessions ? `${number.format(totals.sessions)} ${totals.sessions === 1 ? "session" : "sessions"} with no items given or held back.` : "No agent sessions in the last 7 days."}</p>
      {!totals.sessions && <p className={styles.muted}>Start a session with a connected agent to see what it receives.</p>}
    </div> : <>
      <div className={styles.totals}>
        <span><strong>{number.format(totals.sessions)}</strong> {totals.sessions === 1 ? "session" : "sessions"}</span>
        <span className={styles.given}><strong>{number.format(totals.gave)}</strong> {totals.gave === 1 ? "item" : "items"} given</span>
        <span className={styles.held}><strong>{number.format(totals.heldBack)}</strong> held back</span>
      </div>
      {table ? <ChartData className={styles.table} caption="Daily agent activity" headers={["Day", "Sessions", "Given", "Held back"]}
        rows={days.map(day => [day.day, day.sessions, day.gave, day.heldBack])} /> : <ActivityChart days={days} totals={totals} />}
    </>)}
  </HomeCard>;
}

function sumKnowledge(repos: readonly Knowledge[]): Knowledge {
  const totals: Knowledge = { total: 0, upToDate: 0, limited: 0, codeChanged: 0, outOfDate: 0, notChecked: 0, noCheck: 0, onlyYou: 0, team: 0, onTrial: 0, byKind: {} };
  for (const repo of repos) {
    for (const key of ["total", "upToDate", "limited", "codeChanged", "outOfDate", "notChecked", "noCheck", "onlyYou", "team"] as const) totals[key] += repo[key] ?? 0;
    totals.onTrial! += repo.onTrial ?? 0;
    if (repo.updatingSince && !totals.updatingSince) totals.updatingSince = repo.updatingSince;
  }
  return totals;
}

function KnowledgePanel({ summary, updating, href }: { summary?: Knowledge; updating: boolean; href: string }) {
  return <HomeCard title="What mex knows" className={styles.panel}
    action={<Link to={href} aria-label="Open Knowledge">Open Knowledge <ArrowRight aria-hidden="true" /></Link>}>
    {(updating || summary?.updatingSince) && <p className={styles.refresh} role="status">Knowledge updating…</p>}
    {summary && (summary.total ? <>
      <p className={styles.knowledgeTotal}><strong>{number.format(summary.total)}</strong> {summary.total === 1 ? "item" : "items"}</p>
      <KnowledgeChart counts={summary} href={href} />
      <p className={styles.breakdown}>{[
        summary.onlyYou && `${number.format(summary.onlyYou)} personal`,
        summary.team && `${number.format(summary.team)} team`,
        summary.onTrial && `${number.format(summary.onTrial)} temporary`,
      ].filter(Boolean).join(" · ")}</p>
    </> : <div className={styles.empty}>
      <p>No knowledge saved yet.</p>
      <p className={styles.muted}>Add a note in Knowledge to give your agent a rule or a command.</p>
    </div>)}
  </HomeCard>;
}

function SessionRows({ sessions, repos, href, setUpAt }: {
  sessions?: readonly MachineAgentSession[]; repos?: ReadonlyMap<string, string>; href: string; setUpAt?: string;
}) {
  const now = new Date();
  const [base, search] = href.split("?");
  return sessions?.length ? <table className={styles.sessions}>
    <thead><tr>{["When", "Agent", ...(repos ? ["Repo"] : []), "Branch", "Given", "Held back"].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
    <tbody>{sessions.slice(0, limit).map(session => <tr key={session.id}>
      <td data-label="When"><Link state={{ focusSession: true }} to={{ pathname: base + "/" + encodeURIComponent(session.id), search }}
        aria-label={`Open ${session.agent.name} session${session.branch ? " on " + session.branch : ""} at ${new Date(session.lastSeenAt).toLocaleString()}`}>
        <time className={session.running ? styles.sessionNow : undefined} dateTime={session.lastSeenAt}>{session.running ? "Now" : relativeTime(new Date(session.lastSeenAt), now)}</time>
      </Link></td>
      <td data-label="Agent">{session.agent.name}{session.paused && <small>Paused</small>}</td>
      {repos && <td data-label="Repo"><code>{repos.get(session.repoId) ?? "Unknown"}</code></td>}
      <td data-label="Branch">{session.branch ? <code>{session.branch}</code> : <span className={styles.muted}>Unknown</span>}</td>
      <td data-label="Given">{number.format(session.gave)}</td>
      <td data-label="Held back">{number.format(session.heldBack)}</td>
    </tr>)}</tbody>
  </table> : sessions && <p className={styles.muted}>
    No sessions since setup{setUpAt ? " on " + localShortDate.format(new Date(setUpAt)) : ""}. Start a session in a connected agent to see it <Link to={href}>in Activity</Link>.
  </p>;
}

function FinishedRun({ run, repo, href }: { run: MachineDeepRun; repo?: string; href: string }) {
  const detail = analysisResultDetail(run);
  const examples = liveExamples(run);
  return <HomeCard className={styles.deep} title={analysisResultTitle(run)}>
    {repo && <p className={styles.muted}><code>{repo}</code></p>}
    {detail && <p>{detail}</p>}
    {run.recovery && <p>{run.recovery}</p>}
    {!!examples.length && <><h3>Where these rules would have applied</h3><ul>
      {examples.map(({ entryId, text, commit, path, line }) => <li key={entryId}>
        {text} <code>{commit} · {path}{line ? ":" + line : ""}</code></li>)}
    </ul></>}
    <Link to={href}>{run.outcome?.learned ? "See the rules" : "View results"} <ArrowRight aria-hidden="true" /></Link>
  </HomeCard>;
}

function JobsStrip({ jobs, names, href }: { jobs: readonly HubJob[]; names?: ReadonlyMap<string, string>; href: string }) {
  const items = jobs.filter(job => job.kind !== "learn-deeper" && (job.state.phase === "running" || job.state.phase === "failed")).slice(0, limit);
  if (!items.length) return null;
  return <div className={styles.jobsStrip} aria-label="Other jobs" role="region">
    {items.map(job => <Link key={job.id} to={href + jobHash(job.id)}>
      <strong>{jobLabel(job)}{names?.has(job.repoId) ? " · " + names.get(job.repoId) : ""}</strong>
      <JobStatus job={job} />
      {job.state.phase === "running" && job.progress && <span>{jobProgressPercent(job)}%</span>}
    </Link>)}
  </div>;
}

interface HomePageProps {
  projects: readonly MachineProject[];
  project?: MachineProject;
  overview?: HomeOverview;
  jobs?: readonly HubJob[];
  jobsHref: string;
  load?: PageLoad;
  live?: ControlConnection;
  fixtureReview?: ReviewPreview;
  attention?: readonly AttentionCard[];
  setup?: MachineRepoSetup | null;
}

// The Jobs snapshot is bounded and ordered by urgency, not by completion time.
// Missing history is a reason to link to the detailed view, never to claim a scan didn't run.
function currentJob(jobs: readonly HubJob[], kind: string) {
  let latest: HubJob | undefined;
  for (const job of jobs) {
    if (job.kind !== kind) continue;
    if (jobIsActive(job) || job.state.phase === "queued") return job;
    if (!latest || (job.finished ?? job.started ?? "") > (latest.finished ?? latest.started ?? "")) latest = job;
  }
  return latest;
}

function Workspace({ projects, jobs }: Pick<HomePageProps, "projects" | "jobs">) {
  const { search } = useLocation();
  const [expanded, setExpanded] = useState(false);
  const rows = (expanded ? projects : projects.slice(0, 5)).map(repo => {
    const related = jobs?.filter(job => job.repoId === repo.id) ?? [];
    const files = currentJob(related, "file-index");
    const scan = currentJob(related, "repo-setup");
    const deep = currentJob(related, "learn-deeper");
    const local = scan && scan.state.phase !== "done" ? scan : files ?? scan ?? currentJob(related, "graph-build");
    const count = local?.state.phase === "done" && local.result?.unit === "file" ? local.result.count : undefined;
    const missing = !repo.checkouts.some(checkout => checkout.exists);
    const scanText = missing ? "Folder missing" : count !== undefined
      ? `${number.format(count)} ${count === 1 ? "file" : "files"} ${local === files ? "indexed" : "mapped"}` : local ? statusLabel(local) : "View setup";
    const deepText = !deep ? "View details" : statusLabel(deep) === "Running" && deep.progressUnit === "pull requests"
      ? "Reading reviews" : statusLabel(deep);
    return <tr key={repo.id}>
      <th scope="row"><Link to={dashboardPath("home", repo.id) + search}><BookOpen aria-hidden="true" />{repo.name}</Link>
        {projects.some(item => item.id !== repo.id && item.name === repo.name) &&
          <small>{repo.checkouts.find(checkout => checkout.exists)?.path ?? repo.checkouts[0]?.path ?? repo.id}</small>}
      </th>
      <td data-label="Local scan"><Link to={dashboardPath("setup", repo.id) + search} data-phase={missing ? "failed" : local?.state.phase}
        aria-label={`${scanText} · Local scan for ${repo.name}`}>
        {scanText}
      </Link></td>
      <td data-label="Deep analysis"><Link to={runHref(repo.id, search, deep?.id)} data-phase={deep?.state.phase}
        aria-label={`${deepText} · Deep analysis for ${repo.name}`}>
        {deepText}<ChevronRight aria-hidden="true" />
      </Link></td>
    </tr>;
  });
  return <div>
    <table className={styles.repositories} aria-label="Repositories">
      <thead><tr><th scope="col">Repository</th><th scope="col">Local scan</th><th scope="col">Deep analysis</th></tr></thead>
      <tbody>{rows}</tbody>
    </table>
    {projects.length > 5 && <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "Show fewer" : `Show all ${projects.length} repositories`}
    </Button>}
  </div>;
}

export function HomePage({ projects, project, overview, jobs = [], jobsHref, load, live, fixtureReview, attention, setup }: HomePageProps) {
  const { search } = useLocation();
  const repoId = project?.id;
  const activity = useQuery({
    ...queryOptions(live?.events ?? "connecting"), placeholderData: undefined, enabled: !!live,
    queryKey: ["sessions", "home", repoId],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ limit: "3" });
      if (repoId) params.set("repo", repoId);
      return requestJson("/sessions?" + params, MachineAgentSessionsSchema, { signal });
    },
  });
  const usage = useQuery({
    ...queryOptions(live?.events ?? "connecting"), placeholderData: undefined, enabled: !!live,
    queryKey: ["usage", repoId], queryFn: ({ signal }) => getUsage(repoId, signal),
  });
  const scope = project ? [project] : projects;
  const names = new Map(projects.map(({ id, name }) => [id, name]));
  const scopedJobs = jobs.filter(job => !project || job.repoId === repoId);
  const deepJobs = scopedJobs.filter(job => job.kind === "learn-deeper" && names.has(job.repoId));
  const active = deepJobs.find(job => job.state.phase === "running") ??
    deepJobs.find(job => jobIsActive(job) || job.state.phase === "queued" || job.state.phase === "failed");
  const finished = deepJobs.find(job => job.completionOpened !== true && (job.state.phase === "done" || job.state.phase === "doneWithGaps"));
  const deepProject = active ? scope.find(repo => repo.id === active.repoId) : project;
  const deep = useDeepRun(deepProject?.id, live);
  const finishedRepo = finished?.repoId ?? repoId;
  const completion = useDeepRun(finishedRepo, live, finished?.id, !finished);
  const finishedRun = completion.data?.run;
  const selected = repoId ? overview?.byRepo[repoId] : overview;
  const days = overview?.activityReady === false ? undefined : selected?.activity;
  const noSessions = !activity.isError && activity.data?.sessions.length === 0 &&
    days?.every(day => !day.sessions && !day.gave && !day.heldBack);
  const summaries = scope.flatMap(({ id }) => overview?.knowledge[id] ?? []);
  const summary = summaries.length ? sumKnowledge(summaries) : undefined;
  const building = scopedJobs.some(job => job.state.phase === "running" && (job.kind === "graph-build" || job.kind === "graph-refresh"));
  const checkedAt = summaries.reduce((last, item) => item.checkedAt && item.checkedAt > last ? item.checkedAt : last, "");
  const sessionsHref = dashboardPath("sessions", repoId) + search;
  const knowledgeHref = dashboardPath("knowledge", repoId) + search;
  const proposals = summaries.reduce((count, item) => count + (item.proposals ?? 0), 0);
  const questions = setup?.questions.filter(question => !question.outcome).length ?? 0;

  useEffect(() => {
    for (const error of [activity.error, usage.error, deep.error, completion.error]) {
      if (error) live?.reportDataError(error);
    }
  }, [activity.error, usage.error, deep.error, completion.error, live?.reportDataError]);

  return <div className={styles.page}>
    <header className={styles.header}>
      <div><h1>{project ? <code>{project.name}</code> : "Workspace"}</h1>
        {project?.provisional && <p className={styles.provisional}>
          <Badge variant="outline">Provisional</Badge> {PROVISIONAL[project.provisional]}
        </p>}
      </div>
      {project ? checkedAt && <p className={styles.checkStamp}>Last code check <time dateTime={checkedAt}>{relativeTime(new Date(checkedAt), new Date())}</time></p>
        : <Link className={styles.add} to={dashboardPath("setup") + "/choose" + search}><Plus aria-hidden="true" />Add repository</Link>}
    </header>
    {proposals > 0 && <Link className={styles.proposals} to={dashboardPath("items", repoId) + proposalSearch(search)}>
      <CircleHelp aria-hidden="true" />
      <strong>{number.format(proposals)} {proposals === 1 ? "suggested rule needs" : "suggested rules need"} your input</strong>
      <span>Review suggestions <ArrowRight aria-hidden="true" /></span>
    </Link>}
    {!project && projects.length > 0 && <Workspace projects={projects} jobs={jobs} />}
    {project && questions > 0 && <Link className={styles.questions} to={dashboardPath("setup", project.id) + search}>
      {questions === 1 ? "1 setup question" : `${questions} setup questions`} for {project.name} <ArrowRight aria-hidden="true" />
    </Link>}
    <NeedsYou key={repoId ?? "all"} overview={overview} project={project} projects={projects} attention={attention}
      live={live} fixture={fixtureReview} hasQuestions={questions > 0 || proposals > 0 || !!summary?.updatingSince || !!load?.error || !!live && summaries.length < scope.length} />
    {live && deepProject && deep.data?.run && ["queued", "running", "waiting", "paused", "failed"].includes(deep.data.run.state) &&
      <div className={styles.deep}>
        <Suspense fallback={<Link to={runHref(deepProject.id, search)}>View Deep analysis</Link>}>
          <LiveRun project={deepProject} run={deep.data.run} live={live} compact showRepo={!project}
            rulesFound={active?.id === deep.data.run.id ? active.result?.count : undefined} rulesHref={runHref(deepProject.id, search)} />
        </Suspense>
      </div>}
    {active && deep.isError && !deep.data && <p role="status">Couldn’t load Deep analysis. <Link to={jobsHref + jobHash(active.id)}>Open Jobs</Link></p>}
    {finishedRepo && finishedRun?.outcome &&
      <FinishedRun run={finishedRun} repo={project ? undefined : names.get(finishedRepo)} href={runHref(finishedRepo, search, finishedRun.id)} />}
    {project?.checkouts.filter(checkout => checkout.legacy).map(checkout =>
      <HomeCard key={checkout.path} title="This repo uses mex 0.8" className={styles.panel}>
        <p>Preview the upgrade to this version from a terminal in <code>{checkout.path}</code>. It shows every change before it makes one.</p>
        <CommandCard compact command="mex upgrade" />
      </HomeCard>)}
    <PageRequestState name="Home" loading={load?.loading} error={load?.error} retry={load?.retry} />
    <div className={styles.columns}>
      <Activity days={days} updating={!days || overview?.activityUpdating || load?.error} />
      <KnowledgePanel summary={summary} updating={building || !overview || !!overview.pending || !!load?.error || !!overview.activityUpdating && !summary} href={knowledgeHref} />
    </div>
    {live && !noSessions && <HomeCard title="Latest sessions" action={<Link to={sessionsHref}>All sessions</Link>}>
      <PageRequestState name="sessions" loading={activity.isPending} error={activity.isError} retry={() => void activity.refetch()} />
      <SessionRows sessions={activity.data?.sessions} repos={project ? undefined : names} href={sessionsHref} setUpAt={activity.data?.setUpAt ?? selected?.setUpAt} />
    </HomeCard>}
    {project && setup && !setup.missingCheckout && !active && deep.data?.run === null &&
      <HomeCard title="Local scan findings" className={styles.findings}
        action={<Link to={deepOfferHref(project.id, search)}>Run Deep analysis <ArrowRight aria-hidden="true" /></Link>}>
        {!!setup.summary.findings.length && <ul>{setup.summary.findings.map(({ label, text }) => <li key={label}><strong>{label}</strong> {text}</li>)}</ul>}
      </HomeCard>}
    {(usage.data && (usage.data.percent !== null || usage.data.speed) || usage.isError) && <div className={styles.secondaryColumns}>
      {(usage.data?.percent != null || usage.isError) && <HomeCard title="mex’s AI use, last 4 weeks" className={styles.smallPanel}
        href={dashboardPath("usage", repoId) + search}>
        {usage.data?.percent != null ? <UsageMeter percent={usage.data.percent} limitPercent={usage.data.limitPercent} scoped={!!project} /> :
          <PageRequestState name="usage" error retry={() => void usage.refetch()} />}
      </HomeCard>}
      {usage.data?.speed && <HomeCard title="Speed" className={styles.smallPanel}>
        <p>About <strong>{number.format(usage.data.speed.usualMs)} ms</strong> added per file read or edit.</p>
      </HomeCard>}
    </div>}
    <JobsStrip jobs={scopedJobs} href={jobsHref} names={project ? undefined : names} />
  </div>;
}

export default HomePage;
