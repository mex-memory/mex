import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MachineAgentSessionsSchema, MachineAgentsSnapshotSchema, MachineUsageSchema, type MachineAgentSession, type MachineDeepRun,
  type MachineProject, type MachineRepoSetup, type MachineReviewRow,
} from "@mex/hub-contracts/machine";
import { ArrowRight, FolderX } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { postJobAction, requestJson } from "./api";
import { queryOptions, useAgents, type ControlConnection } from "./data";
import { LiveRun, useDeepRun } from "./DeepAnalysis";
import { deepOfferHref } from "./deep-analysis-links";
import { ActivityChart, ActivityLegend, KnowledgeChart, KnowledgeLegend } from "./HomeCharts";
import { jobHash, runHref } from "./job-links";
import { jobIsActive, jobLabel, jobProgressPercent, JobStatus } from "./JobStatus";
import { localShortDate, relativeTime } from "./local-time";
import { ReviewFocus } from "./ReviewFocus";
import { useReviewActions, useReviewCard, useReviewQueue, useReviewRefresh } from "./review-data";
import { reviewHref } from "./review-model";
import { dashboardPath, repoPrefix } from "./routes";
import type { HomeOverview, HubJob, MachineAgent, ReviewPreview } from "./types";
import { PageRequestState, type PageLoad } from "./ui";
import { ChartData, UsageMeter } from "./UsageMeter";
import styles from "./home.module.css";
import shared from "./machine.module.css";

const number = new Intl.NumberFormat();
const list = new Intl.ListFormat();
const limit = 3;
type Knowledge = HomeOverview["knowledge"][string];

function HomeCard({ title, action, children, className = "", href }: {
  title: string; action?: ReactNode; children: ReactNode; className?: string; href?: string;
}) {
  const id = useId();
  return <section aria-labelledby={id} className={className}>
    <div className={styles.cardHeading}><h2 id={id}>{href ? <Link to={href}>{title}</Link> : title}</h2>{action}</div>
    {children}
  </section>;
}

function HomeReviewCard({ row, repo, live, fixture, onDone }: {
  row: MachineReviewRow; repo: string; live?: ControlConnection; fixture?: ReviewPreview; onDone: (key: string) => void;
}) {
  const item = useReviewCard(live ? row.key : undefined, live?.events ?? "connecting");
  const act = useReviewActions(live?.csrfToken ?? "", live?.reportDataError ?? (() => {}));
  const refresh = useReviewRefresh();
  const title = useRef<HTMLHeadingElement>(null);
  const { search } = useLocation();
  const card = item.data ?? fixture?.queue?.cards.find(({ key }) => key === row.key);
  if (!card) return <article>
    <h3>{row.claim}</h3><p>{row.reason}</p>
    <Link to={reviewHref(row.repoId, row.key, search)}>Open in Review</Link>
  </article>;
  const done = () => { onDone(row.key); refresh(); };
  return <ReviewFocus card={card} compact now={Date.now()} repo={repo} review={fixture ?? { act, removeCompleted: refresh }}
    titleRef={title} leaving={false} live={!!live} onApplied={done} onHandled={done} />;
}

function NeedsYou({ overview, project, projects, agents, live, fixture, checkAgents, checking, agentCheckError }: {
  overview?: HomeOverview; project?: MachineProject; projects: readonly MachineProject[]; agents?: readonly MachineAgent[];
  live?: ControlConnection; fixture?: ReviewPreview; checkAgents: () => void; checking: boolean; agentCheckError: boolean;
}) {
  const { search } = useLocation();
  const queue = useReviewQueue(project?.id, live?.events ?? "connecting", !!live);
  const first = queue.data?.pages[0] ?? fixture?.queue;
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState("");
  const heading = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const checkId = useId();
  const codex = agents?.find(agent => agent.id === "codex" && agent.state === "needsApproval");
  const scope = project ? [project] : projects;
  const missing = scope.filter(({ checkouts }) => checkouts.some(({ exists }) => !exists));
  useLayoutEffect(() => {
    if (focused.current && !focused.current.isConnected && document.activeElement === document.body) heading.current?.focus();
  });
  const count = (project ? first?.byRepo[project.id] : first?.total) ??
    Object.entries(overview?.needsCount ?? {}).reduce((total, [id, entry]) => total + (!project || id === project.id ? entry.count : 0), 0);
  const room = limit - Number(!!codex) - Math.min(1, missing.length);
  const rows = first?.cards.filter(row => (!project || row.repoId === project.id) && !removed.has(row.key)).slice(0, room) ?? [];
  const legacy = first ? [] : overview?.needs.filter(row => !project || row.repoId === project.id).slice(0, room) ?? [];
  const pending = overview?.pending || first?.updatingSince || !!live && queue.isPending;
  const href = reviewHref(project?.id, undefined, search);
  const done = (key: string) => {
    setRemoved(previous => new Set(previous).add(key));
    setNotice("Review updated.");
    heading.current?.focus();
  };
  return <div ref={heading} tabIndex={-1} aria-label="Needs you"
    onFocusCapture={event => { focused.current = event.target; }}
    onBlurCapture={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null; }}>
    <HomeCard title="Needs you" action={count > 0 && <Link to={href}>See all {number.format(count)} in Review</Link>}>
      {notice && <p role="status" className={shared.srOnly}>{notice}</p>}
      {(rows.length > 0 || legacy.length > 0 || codex || missing.length > 0) ? <div className={styles.needs}>
        {rows.map(row => <HomeReviewCard key={row.key} row={row} repo={projects.find(repo => repo.id === row.repoId)?.name ?? "Repo"}
          live={live} fixture={fixture} onDone={done} />)}
        {legacy.map(row => <article key={row.repoId + ":" + row.id}><h3>{row.rule}</h3>
          <Link to={reviewHref(project?.id, row.repoId + ":" + row.id, search)}>Open in Review</Link></article>)}
        {codex && <article className={styles.attention}>
          <h3>Codex</h3><p>Codex hasn’t approved MEX’s hooks yet, so it skips them.</p>
          <p>Type <code>/hooks</code> in Codex, or use Review hooks in the Codex app.</p>
          <div className={styles.actions}>
            <Link className={styles.solidLink} to={dashboardPath("agents") + "/codex" + search}>Show me how</Link>
            <Button size="sm" variant="outline" type="button" onClick={checkAgents} disabled={checking}
              aria-describedby={checking ? checkId : undefined}>Check again</Button>
          </div>
          {checking && <p id={checkId} role="status">Checking Codex’s hooks…</p>}
          {agentCheckError && <p role="status">Couldn’t check Codex’s hooks. Try again.</p>}
        </article>}
        {!!missing.length && <article>
          <h3><FolderX aria-hidden="true" /> Repo folder missing</h3>
          <p>MEX can’t find a folder for {list.format(missing.map(({ name }) => name))}. Reconnect the drive or move the folder back.</p>
          <Link to={dashboardPath("repo", missing[0]?.id) + search}>Open repo settings</Link>
        </article>}
      </div> : <p className={styles.muted} role={pending ? "status" : undefined}>
        {pending ? "Checking what needs you…" : queue.isError ? "Couldn’t check Review. Open Review to try again." : "Nothing needs you right now."}
      </p>}
    </HomeCard>
  </div>;
}

function Activity({ days, updating }: { days?: HomeOverview["activity"]; updating?: boolean }) {
  const [table, setTable] = useState(false);
  const totals = days?.reduce((sum, day) => ({
    sessions: sum.sessions + day.sessions, gave: sum.gave + day.gave, heldBack: sum.heldBack + day.heldBack,
  }), { sessions: 0, gave: 0, heldBack: 0 });
  return <HomeCard title="What MEX gave your agents, last 7 days" className={styles.panel}
    action={days && <Button size="sm" onClick={() => setTable(!table)} type="button" variant="outline">
      {table ? "Show chart" : "Show as table"}
    </Button>}>
    {updating && <p className={styles.muted} role="status">Activity updating…</p>}
    {days && totals && <>
      <div className={styles.totals}>
        <span><strong>{number.format(totals.sessions)}</strong> sessions</span>
        <span><strong>{number.format(totals.gave)}</strong> items given</span>
        <span><strong>{number.format(totals.heldBack)}</strong> held back as out of date</span>
      </div>
      {table ? <ChartData visible caption="Daily agent activity" headers={["Day", "Given", "Held back"]}
        rows={days.map(day => [day.day, day.gave, day.heldBack])} /> : <><ActivityLegend /><ActivityChart days={days} /></>}
    </>}
  </HomeCard>;
}

function sumKnowledge(repos: readonly Knowledge[]): Knowledge {
  const totals: Knowledge = { total: 0, upToDate: 0, codeChanged: 0, outOfDate: 0, notChecked: 0, onlyYou: 0, team: 0, onTrial: 0, byKind: {} };
  for (const repo of repos) {
    for (const key of ["total", "upToDate", "codeChanged", "outOfDate", "notChecked", "onlyYou", "team"] as const) totals[key] += repo[key];
    totals.onTrial! += repo.onTrial ?? 0;
    if (repo.updatingSince && !totals.updatingSince) totals.updatingSince = repo.updatingSince;
  }
  return totals;
}

function KnowledgePanel({ summary, updating, href }: { summary?: Knowledge; updating: boolean; href: string }) {
  const id = useId();
  return <HomeCard title="What MEX knows" className={styles.panel}>
    {(updating || summary?.updatingSince) && <p className={styles.muted} role="status">Knowledge updating…</p>}
    {summary && <>
      <p className={styles.knowledgeTotal}><strong>{number.format(summary.total)}</strong> {summary.total === 1 ? "item" : "items"}</p>
      <KnowledgeChart caption="Knowledge status" rows={[{ label: "All items", counts: summary, total: summary.total }]}
        summary={summary} legendId={id} href={href} compact />
      <KnowledgeLegend id={id} counts={summary} />
      <p className={styles.muted}>{number.format(summary.onlyYou)} personal · {number.format(summary.team)} team · {number.format(summary.onTrial ?? 0)} on trial</p>
    </>}
    <Link to={href}>Open Knowledge <ArrowRight aria-hidden="true" /></Link>
  </HomeCard>;
}

function SessionRows({ sessions, href, setUpAt }: { sessions?: readonly MachineAgentSession[]; href: string; setUpAt?: string }) {
  const now = new Date();
  return sessions?.length ? <table className={styles.sessions}>
    <thead><tr>{["When", "Agent", "Branch", "Given", "Held back"].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
    <tbody>{sessions.slice(0, limit).map(session => <tr key={session.id}>
      <td data-label="When"><time className={session.running ? styles.sessionNow : undefined} dateTime={session.lastSeenAt}>{session.running ? "Now" : relativeTime(new Date(session.lastSeenAt), now)}</time></td>
      <td data-label="Agent">{session.agent.name}</td>
      <td data-label="Branch">{session.branch ? <code>{session.branch}</code> : <span className={styles.muted}>Unknown</span>}</td>
      <td data-label="Given">{number.format(session.gave)}</td>
      <td data-label="Held back">{number.format(session.heldBack)}</td>
    </tr>)}</tbody>
  </table> : sessions && <p className={styles.muted}>
    No sessions since setup{setUpAt ? " on " + localShortDate.format(new Date(setUpAt)) : ""}. Start a session in a connected agent to see it <Link to={href}>in Activity</Link>.
  </p>;
}

function FinishedRun({ run, href, onOpen }: { run: MachineDeepRun; href: string; onOpen: () => void }) {
  const count = run.outcome?.learned ?? 0;
  return <HomeCard className={styles.deep} title={`Deep analysis finished: ${number.format(count)} ${count === 1 ? "rule" : "rules"}`}>
    {!!run.wouldFire?.length && <><h3>These would have fired on your last commits</h3><ul>
      {run.wouldFire.map(({ entryId, commit, path, line }) => <li key={entryId}><code>{commit} · {path}{line ? ":" + line : ""}</code></li>)}
    </ul></>}
    {!!run.questions.length && <><h3>Questions for you</h3><ul>{run.questions.map(question => <li key={question.id}>{question.text}</li>)}</ul></>}
    <Link to={href} onClick={onOpen}>See the rules <ArrowRight aria-hidden="true" /></Link>
  </HomeCard>;
}

function JobsStrip({ jobs, names, href }: { jobs: readonly HubJob[]; names: ReadonlyMap<string, string>; href: string }) {
  const items = jobs.filter(job => job.kind !== "learn-deeper" && (job.state.phase === "running" || job.state.phase === "failed")).slice(0, limit);
  if (!items.length) return null;
  return <div className={styles.jobsStrip} aria-label="Other jobs" role="region">
    {items.map(job => <Link key={job.id} to={href + jobHash(job.id)}>
      <strong>{jobLabel(job)}{names.has(job.repoId) ? " · " + names.get(job.repoId) : ""}</strong>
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
  fixtureAgents?: readonly MachineAgent[];
  setup?: MachineRepoSetup | null;
}

export function HomePage({ projects, project, overview, jobs = [], jobsHref, load, live, fixtureReview, fixtureAgents, setup }: HomePageProps) {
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
    queryKey: ["usage", "home"], queryFn: ({ signal }) => requestJson("/usage", MachineUsageSchema, { signal }),
  });
  const agents = useAgents(live?.events ?? "connecting", !!live);
  const client = useQueryClient();
  const [checkingAgents, setCheckingAgents] = useState(false);
  const [agentCheckError, setAgentCheckError] = useState(false);
  async function checkAgents() {
    if (!live || checkingAgents) return;
    setCheckingAgents(true);
    setAgentCheckError(false);
    try {
      const snapshot = await requestJson("/agents?refresh=1", MachineAgentsSnapshotSchema);
      client.setQueryData(["agents"], snapshot);
    } catch (error) {
      setAgentCheckError(true);
      live.reportDataError(error);
    } finally { setCheckingAgents(false); }
  }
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
  const viewed = useRef(new Set<string>());
  const [opened, setOpened] = useState<string>();
  const [openError, setOpenError] = useState(false);
  const agentList = agents.data?.agents ?? fixtureAgents;
  const selected = repoId ? overview?.byRepo[repoId] : overview;
  const summaries = scope.flatMap(({ id }) => overview?.knowledge[id] ?? []);
  const summary = summaries.length ? sumKnowledge(summaries) : undefined;
  const building = scopedJobs.some(job => job.state.phase === "running" && (job.kind === "graph-build" || job.kind === "graph-refresh"));
  const checkedAt = summaries.map(item => item.checkedAt ?? "").filter(Boolean).sort()[0];
  const connected = agentList?.filter(agent => agent.state === "working").map(agent => agent.name) ?? selected?.agents ?? [];
  const sessionsHref = repoPrefix(repoId) + "/activity/sessions" + search;
  const knowledgeHref = dashboardPath("items", repoId) + search;

  useEffect(() => {
    for (const error of [activity.error, usage.error, agents.error, deep.error, completion.error]) {
      if (error) live?.reportDataError(error);
    }
  }, [activity.error, usage.error, agents.error, deep.error, completion.error, live?.reportDataError]);

  function openCompletion(run: MachineDeepRun) {
    if (!live || viewed.current.has(run.id)) return;
    viewed.current.add(run.id);
    setOpenError(false);
    void postJobAction(run.id, "openCompletion", run.state, live.csrfToken).then(() => {
      setOpened(run.id);
      void completion.refetch();
    }, error => {
      viewed.current.delete(run.id);
      live.reportDataError(error);
      setOpenError(true);
    });
  }

  return <div className={styles.page}>
    <header className={styles.header}>
      <div><h1>{project ? <code>{project.name}</code> : "All repos"}</h1>
        {(selected?.setUpAt || connected.length > 0) && <p>
          {selected?.setUpAt && <>Set up <time dateTime={selected.setUpAt}>{localShortDate.format(new Date(selected.setUpAt))}</time></>}
          {selected?.setUpAt && connected.length > 0 && " · "}
          {connected.length > 0 && <>{list.format(connected)} connected</>}
        </p>}
      </div>
      {checkedAt && <p className={styles.checkStamp}>Checked against the code <time dateTime={checkedAt}>{relativeTime(new Date(checkedAt), new Date())}</time></p>}
    </header>

    {live && deepProject && deep.data?.run && ["queued", "running", "waiting", "paused", "failed"].includes(deep.data.run.state) &&
      <div className={styles.deep}><LiveRun project={deepProject} run={deep.data.run} live={live} compact
        rulesFound={active?.id === deep.data.run.id ? active.result?.count : undefined} rulesHref={runHref(deepProject.id, search)} /></div>}
    {active && deep.isError && !deep.data && <p role="status">Couldn’t load Deep analysis. <Link to={jobsHref + jobHash(active.id)}>Open Jobs</Link></p>}
    {finishedRepo && finishedRun?.outcome && opened !== finishedRun.id &&
      <FinishedRun run={finishedRun} href={runHref(finishedRepo, search, finishedRun.id)} onOpen={() => openCompletion(finishedRun)} />}
    {openError && <p role="status">Couldn’t mark the finished run as opened. Open it again to retry.</p>}
    {project && setup && !setup.missingCheckout && !active && deep.data?.run === null &&
      <HomeCard title="Quick setup findings" className={styles.panel}>
        {setup.summary.findings.length ? <ul>{setup.summary.findings.map(({ label, text }) => <li key={label}><strong>{label}.</strong> {text}</li>)}</ul>
          : <p>MEX has read this repo and is ready to give its findings to your agents.</p>}
        <Link to={deepOfferHref(project.id, search)}>Run Deep analysis <ArrowRight aria-hidden="true" /></Link>
      </HomeCard>}

    <PageRequestState name="Home" loading={load?.loading} error={load?.error} retry={load?.retry} />
    <NeedsYou key={repoId ?? "all"} overview={overview} project={project} projects={projects} agents={agentList}
      live={live} fixture={fixtureReview} checking={checkingAgents || !!agents.data?.updatingSince} agentCheckError={agentCheckError} checkAgents={() => void checkAgents()} />
    <div className={styles.columns}>
      <Activity days={overview?.activityReady === false ? undefined : selected?.activity} updating={!selected || overview?.activityUpdating || load?.error} />
      <KnowledgePanel summary={summary} updating={building || !overview || !!overview.pending || !!load?.error || !!overview.activityUpdating && !summary} href={knowledgeHref} />
    </div>
    <HomeCard title="Latest sessions" action={<Link to={sessionsHref}>All sessions</Link>}>
      {live && <PageRequestState name="sessions" loading={activity.isPending} error={activity.isError} retry={() => void activity.refetch()} />}
      <SessionRows sessions={activity.data?.sessions} href={sessionsHref} setUpAt={activity.data?.setUpAt ?? selected?.setUpAt} />
    </HomeCard>
    {(usage.data || usage.isError) && <div className={styles.secondaryColumns}>
      <HomeCard title="MEX’s own AI use, last 4 weeks" className={`${styles.panel} ${styles.smallPanel}`}
        href={repoPrefix(repoId) + "/activity/usage" + search}>
        {usage.data ? <UsageMeter percent={usage.data.percent} limitPercent={usage.data.limitPercent} /> :
          <PageRequestState name="usage" error retry={() => void usage.refetch()} />}
      </HomeCard>
      {usage.data?.speed && <HomeCard title="Speed" className={`${styles.panel} ${styles.smallPanel}`}>
        <p>MEX adds about <strong>{number.format(usage.data.speed.usualMs)} ms</strong> each time your agent opens or edits a file.</p>
      </HomeCard>}
    </div>}
    <JobsStrip jobs={scopedJobs} href={jobsHref} names={names} />
  </div>;
}

export default HomePage;
