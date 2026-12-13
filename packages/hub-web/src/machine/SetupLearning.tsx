import { useQueryClient } from "@tanstack/react-query";
import type { MachineDeepAgentId, MachineProject, MachineSetupQuote } from "@mex/hub-contracts/machine";
import { AlertTriangle, CalendarDays, CircleStop, Clock, FileText, GitPullRequest, History, ListChecks, LockKeyhole, ShieldCheck } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { HubProblemError } from "./api";
import type { ControlConnection } from "./data";
import { minutesText } from "./deep-analysis-links";
import { knowledgeSaveError, retryKnowledgeBusy } from "./knowledge-write-state";
import { dashboardPath } from "./routes";
import { setupActions } from "./setup-api";
import { useDeepOffers } from "./setup-data";
import { SetupFrame } from "./SetupFrame";
import { currentSetup, useSetupRuns } from "./setup-runs";
import { CodeText } from "./CodeText";
import type { SetupPreview } from "./types";
import controls from "./analysis-actions.module.css";
import styles from "./setup-learning.module.css";

const browserOffline = "Deep analysis needs internet to start. It will check again when the connection returns.";
const sourceLabels = {
  reviews: { icon: GitPullRequest, text: "pull requests, with their reviews, discussions and descriptions" },
  docs: { icon: FileText, text: "contributor docs and decision records" },
  fixes: { icon: History, text: "past fixes and reverts" },
  issues: { icon: ListChecks, text: "closed issues" },
  history: { icon: CalendarDays, text: "of history, newest first" },
};
const defaultSources: NonNullable<MachineSetupQuote["sources"]> = [{ kind: "reviews" }, { kind: "docs" }, { kind: "history" }];

function SourceCards({ sources }: { sources: NonNullable<MachineSetupQuote["sources"]> }) {
  return <div className={styles.cards}>
    {sources.map(({ kind, count }) => {
      const { icon: Icon, text } = sourceLabels[kind];
      return <div className={styles.source} key={kind}>
        <Icon aria-hidden="true" />
        {kind === "history" || count !== undefined ? <strong>{kind === "history" ? "18 months" : count?.toLocaleString()}</strong> : null}
        <span>{kind !== "history" && count === undefined ? text[0]!.toUpperCase() + text.slice(1) : text}</span>
      </div>;
    })}
  </div>;
}

interface OfferProps {
  projects: readonly MachineProject[];
  scopedRepo?: string;
  homeHref: string;
  notices: ReactNode;
  main: Ref<HTMLElement>;
  preview?: SetupPreview;
  live?: ControlConnection;
}

function LiveOffer({ live, ...props }: OfferProps & { live: ControlConnection }) {
  const runs = useSetupRuns(live);
  const group = currentSetup(runs.data?.runs ?? []);
  const byId = new Map(props.projects.map(repo => [repo.id, repo]));
  // Setup history is newest first. Within a selection, keep the order the person picked.
  const picked = [...new Map(group.slice().reverse().flatMap(run => {
    const project = run.repoId && byId.get(run.repoId);
    return project ? [[project.id, { ...project, name: run.name }] as const] : [];
  })).values()];
  const repos = props.scopedRepo ? props.projects.filter(repo => repo.id === props.scopedRepo)
    : picked.length ? picked : runs.isPending ? [] : props.projects;
  return <Offer {...props} live={live} projects={repos} loading={!props.scopedRepo && runs.isPending} />;
}

export default function SetupLearning(props: OfferProps) {
  if (props.live) return <LiveOffer {...props} live={props.live} />;
  return <Offer {...props} projects={props.scopedRepo ? props.projects.filter(repo => repo.id === props.scopedRepo) : props.projects} />;
}

function Offer({ projects, homeHref, notices, main, live, preview, loading }: OfferProps & { loading?: boolean }) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const client = useQueryClient();
  const [agent, setAgent] = useState<MachineDeepAgentId>();
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [started, setStarted] = useState<string[]>([]);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [complete, setComplete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [rowNotes, setRowNotes] = useState<Record<string, string>>({});
  const inFlight = useRef(false);
  const next = useRef<HTMLAnchorElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const reasonId = useId();
  const { agents, selected, metadata, quotes } = useDeepOffers(projects.map(repo => repo.id), agent, live, preview);
  const rows = projects.map((repo, index) => {
    const meta = metadata[index];
    const quote = quotes[index];
    const offer = quote?.data;
    const active = started.includes(repo.id) || !!meta?.data?.run;
    const applicable = !active && !meta?.data?.blocked && offer?.state !== "no-review-remote" &&
      (offer?.state !== "unavailable" || offer.retry);
    const reason = active ? undefined : meta?.data?.blocked ??
      (meta?.isError ? "Couldn’t open this repo’s offer. Check again." :
        offer?.state === "no-review-remote" ? "Add a GitHub or GitLab remote to run Deep analysis." :
        offer?.state === "unavailable" ? offer.reason :
        quote?.isError ? "Couldn’t load the estimate. MEX will check again." :
        !selected && meta?.data ? "Choose an agent that can run Deep analysis." :
        !offer ? "Preparing the estimate…" : undefined);
    return { repo, meta, quote, active, applicable, reason, shown: offer?.state === "offered" ? offer.quote : undefined };
  });
  const picked = rows.filter(row => row.applicable && !excluded.has(row.repo.id));
  const ready = picked.filter(row => row.shown?.revision && !row.quote?.isFetching);
  const privateRows = rows.filter(row => row.shown?.privateRepo && !excluded.has(row.repo.id) && !row.active);
  const shown = rows.length === 1 ? rows[0]?.shown : undefined;
  const single = rows.length === 1;
  const activeRows = rows.filter(row => row.active);
  const including = activeRows.length > 0;
  const allStarted = rows.length > 0 && activeRows.length === rows.length;
  const reason = saving ? "Saving your choice…" : offline ? browserOffline
    : !agents.some(item => !item.reason) ? "An available agent is needed to start."
      : !picked.length ? "Choose a repo with an available estimate."
        : picked.length !== ready.length ? "Wait for the selected estimates or clear a repo’s checkbox." : "";
  const params = new URLSearchParams(search);
  const variant = params.get("fixture");
  const nextHref = dashboardPath("ready") + (params.size ? "?" + params : "");
  const liveHref = (id: string) => dashboardPath("deep", id) + (variant ? "?" + new URLSearchParams({ fixture: variant }) : "");

  useEffect(() => {
    const update = () => {
      setOffline(!navigator.onLine);
      if (navigator.onLine) void client.invalidateQueries({ queryKey: ["setup-quote"] });
    };
    window.addEventListener("offline", update);
    window.addEventListener("online", update);
    return () => { window.removeEventListener("offline", update); window.removeEventListener("online", update); };
  }, [client]);
  useEffect(() => { if (complete) next.current?.focus(); }, [complete]);
  useEffect(() => { if (feedback && !complete) message.current?.focus(); }, [feedback, complete]);

  async function choose(start: boolean) {
    if (inFlight.current || start && reason) return;
    inFlight.current = true;
    setSaving(true);
    setFeedback("");
    try {
      const selection = start ? ready : rows.filter(row => row.meta?.data && !row.active);
      const queued: string[] = [];
      const problems: Record<string, string> = {};
      let changed = false;
      for (const row of selection) {
        const { repo, shown, meta, quote } = row;
        const key = crypto.randomUUID();
        try {
          if (preview) {
            if (start) preview.startLearning(repo.id, shown!);
            else preview.skipLearning(repo.id);
          } else if (live) {
            const api = setupActions(repo.id, live.csrfToken);
            if (start) await retryKnowledgeBusy(() => api.learn(shown!.revision!, key));
            else await retryKnowledgeBusy(() => api.skip(meta!.data!.revision, key));
          }
          if (start) queued.push(repo.id);
        } catch (error) {
          live?.reportDataError(error);
          if (error instanceof HubProblemError && error.status === 409) {
            changed = true;
            await meta?.refetch();
            if (start) await quote?.refetch();
            problems[repo.id] = "The estimate changed. Review the new estimate.";
          } else problems[repo.id] = knowledgeSaveError(error, "MEX couldn’t save your choice. Try again.");
        }
      }
      await client.invalidateQueries({ queryKey: ["setup"] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
      void client.invalidateQueries({ queryKey: ["deep-run"] });
      setStarted(previous => [...previous, ...queued]);
      setRowNotes(problems);
      if (Object.keys(problems).length) {
        setFeedback(changed ? "The estimate changed. Review the updated offer before starting." : "Some choices couldn’t be saved. Check the repos above.");
      } else if (start) setComplete(true);
      else navigate(nextHref);
    } finally {
      setSaving(false);
      inFlight.current = false;
    }
  }

  function recheck() {
    void client.invalidateQueries({ queryKey: ["deep-offer"] });
    void client.invalidateQueries({ queryKey: ["setup-quote"] });
  }

  // A missing checkout or remote cannot be fixed by switching agent accounts.
  if (rows.length && rows.every(row => !row.active && (row.meta?.data?.blocked || row.quote?.data?.state === "no-review-remote"))) {
    return <SetupFrame stage="Deep analysis" homeHref={homeHref} main={main} title="You can continue without Deep analysis"
      description="Deep analysis is optional. You can start it later from Settings › This repo.">
      {notices}
      <ul className={styles.repoList} role="list">
        {rows.map(({ repo, reason }) => <li key={repo.id}>
          <strong>{repo.name}</strong>
          {reason && <p><CodeText text={reason} /></p>}
          {rowNotes[repo.id] && <p>{rowNotes[repo.id]}</p>}
        </li>)}
      </ul>
      <div className={controls.actions}>
        <button className={controls.primary} type="button" disabled={saving} onClick={() => void choose(false)}>Continue</button>
        <button className={controls.secondary} type="button" disabled={saving || [...metadata, ...quotes].some(row => row.isFetching)}
          onClick={recheck}>Check again</button>
      </div>
      {feedback && <p ref={message} tabIndex={-1} role="status">{feedback}</p>}
    </SetupFrame>;
  }

  return <SetupFrame stage="Deep analysis" homeHref={homeHref} main={main} title="Learn your team’s rules from past reviews"
    description="Deep analysis reads how your team reviews code and turns what it finds into rules your agents follow. It runs in the background, so you can start using MEX right away.">
    {notices}
    {loading && <p role="status">Loading repos…</p>}
    {!loading && !rows.length && <p>No repo is ready for Deep analysis. <Link to={dashboardPath("quick")}>Open Quick setup</Link></p>}
    {!!rows.length && !complete && !allStarted && <>
      <section aria-label="Repos for Deep analysis">
        <h2>{single ? "Repo" : "Choose repos"}</h2>
        <ul className={styles.repoList} role="list">
          {rows.map(({ repo, shown, active, applicable, reason: rowReason }) => (
            <li key={repo.id}>
              <label className={styles.repoChoice}>
                {!single && <input type="checkbox" checked={applicable && !excluded.has(repo.id)} disabled={!applicable || saving}
                  onChange={event => setExcluded(previous => {
                    const next = new Set(previous);
                    if (event.target.checked) next.delete(repo.id);
                    else next.add(repo.id);
                    return next;
                  })} aria-label={repo.name} />}
                <span><code>{repo.name}</code>{shown && <span className={controls.muted}> · {shown.privateRepo ? "private" : "public"}</span>}</span>
              </label>
              {active ? <Link to={liveHref(repo.id)}>View Deep analysis</Link> : rowReason && <p><CodeText text={rowReason} /></p>}
              {!single && shown && !active && <>
                <p>{(shown.sources ?? defaultSources).map(({ kind, count }) =>
                  kind === "history" ? "18 months of history" : [count?.toLocaleString(), sourceLabels[kind].text].filter(Boolean).join(" ")).join(" · ")}</p>
                <p><strong>{minutesText(shown.seconds)}</strong> <span className={controls.estimate}>estimate</span></p>
              </>}
              {rowNotes[repo.id] && <p>{rowNotes[repo.id]}</p>}
            </li>
          ))}
        </ul>
      </section>
      <section aria-label="What it reads">
        <h2>What it reads</h2>
        <SourceCards sources={shown?.sources ?? defaultSources} />
      </section>
      <fieldset className={styles.agentPicker}>
        <legend>Runs with</legend>
        <div className={styles.cards}>
          {agents.map(row => <label className={styles.agent} key={row.id}>
            <input type="radio" name={reasonId} checked={selected === row.id} disabled={!!row.reason || saving}
              onChange={() => { setAgent(row.id); setRowNotes({}); setFeedback(""); }} />
            <span><strong>{row.name}</strong><span>{row.reason ?? `Uses your ${row.name} account`}</span></span>
          </label>)}
          {!agents.length && <p className={controls.muted}>Checking which agents can run Deep analysis…</p>}
        </div>
        <p className={controls.muted}>MEX sends excerpts from these sources to the selected account. If the account reaches a plan limit, MEX waits and carries on by itself.</p>
      </fieldset>
      <div className={styles.details}>
        {single && shown && <div><Clock aria-hidden="true" /><div><strong>{minutesText(shown.seconds)}</strong> <span className={controls.estimate}>estimate</span><p>The first rules can arrive before the run finishes.</p></div></div>}
        <div><ShieldCheck aria-hidden="true" /><div><strong>Checked before it’s used</strong><p>MEX checks rules against your code. Rules start as trials. If MEX needs your help, it asks up to five questions.</p></div></div>
        <div><LockKeyhole aria-hidden="true" /><div><strong>Yours alone</strong><p>Rules are saved on this computer. Your team sees them only if you choose to share them.</p></div></div>
        <div><CircleStop aria-hidden="true" /><div><strong>Stop any time</strong><p>Stopping from the live page removes the rules this run added.</p></div></div>
      </div>
      {privateRows.map(({ repo, shown }) => <div className={styles.warning} role="note" key={repo.id}>
        <AlertTriangle aria-hidden="true" /><div><strong>{repo.name} is a private repo</strong>
          <p>MEX sends excerpts from this repo to your {shown?.agent} account. Start only if your organization allows it.</p></div>
      </div>)}
      {rows.length > 1 && <p className={controls.muted}>Selected repos run one at a time, in the order shown.</p>}
    </>}
    {!!rows.length && <div className={controls.actions}>
      {complete || including && !ready.length && !picked.length ? <Link ref={next} className={controls.primary} to={nextHref}>Go to MEX</Link> :
        <button className={controls.primary} type="button" disabled={!!reason} aria-describedby={reason ? reasonId : undefined}
          onClick={() => void choose(true)}>Start deep analysis</button>}
      {!complete && !allStarted && <>
        <button className={controls.secondary} type="button" disabled={saving || metadata.some(row => row.isPending)}
          onClick={() => void choose(false)}>Not now</button>
        <span className={controls.muted}>You can start it later from Settings › This repo.</span>
      </>}
      {reason && !complete && !allStarted && <p id={reasonId} className={styles.actionNote}>{reason} {!saving && <button className={controls.textButton} type="button" onClick={recheck}>Check again</button>}</p>}
    </div>}
    {feedback && <p ref={message} tabIndex={-1} role="status">{feedback}</p>}
    {including && <section aria-label="Live Deep analysis">
      <h2>Follow Deep analysis</h2>
      <ul className={styles.liveLinks} role="list">{activeRows.map(({ repo }) => <li key={repo.id}><Link to={liveHref(repo.id)}>{repo.name}</Link></li>)}</ul>
    </section>}
  </SetupFrame>;
}
