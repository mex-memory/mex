import { useQueryClient } from "@tanstack/react-query";
import type { MachineDeepAgentId, MachineProject, MachineSetupQuote } from "@mex/hub-contracts/machine";
import { AlertTriangle, ArrowLeft, ChevronDown } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { HubProblemError } from "./api";
import type { ControlConnection } from "./data";
import { knowledgeSaveError, retryKnowledgeBusy } from "./knowledge-write-state";
import { dashboardPath } from "./routes";
import { setupActions } from "./setup-api";
import { useDeepOffers } from "./setup-data";
import { SetupFrame } from "./SetupFrame";
import { setupAdvancing, setupBlocked } from "./setup-journey";
import { latestSelection, useScanSelection, useSetupRuns } from "./setup-runs";
import { CodeText } from "./CodeText";
import type { SetupPreview } from "./types";
import controls from "./analysis-actions.module.css";
import frame from "./choose-repos.module.css";
import styles from "./setup-learning.module.css";

const browserOffline = "Deep analysis needs internet to start. It will check again when the connection returns.";
const sourceLabels = {
  reviews: "pull requests and reviews", docs: "project guides and decisions", fixes: "fixes and reverts",
  issues: "closed issues", history: "18 months of history",
};

function sources(quote: MachineSetupQuote) {
  return (quote.sources ?? []).map(({ kind, count }) =>
    kind === "history" ? sourceLabels.history : [count?.toLocaleString(), sourceLabels[kind]].filter(Boolean).join(" ")
  ).join(" · ");
}

interface OfferProps {
  projects: readonly Pick<MachineProject, "id" | "name">[];
  scopedRepo?: string;
  homeHref: string;
  notices: ReactNode;
  main: Ref<HTMLElement>;
  preview?: SetupPreview;
  live?: ControlConnection;
}

function LiveOffer({ live, ...props }: OfferProps & { live: ControlConnection }) {
  const runs = useSetupRuns(live, !props.scopedRepo);
  const selection = useScanSelection();
  const group = latestSelection(runs.data?.runs ?? [], selection?.offerIds);
  const byId = new Map(props.projects.map(repo => [repo.id, repo]));
  // Setup history is newest first. Within a selection, keep the order the person picked.
  const picked = [...new Map(group.slice().reverse().flatMap(run => {
    // A confirmed scan may arrive before the dashboard refreshes its project list.
    if (setupBlocked(run) || !run.repoId || (!selection?.offerIds && !byId.has(run.repoId))) return [];
    return [[run.repoId, { id: run.repoId, name: run.name }] as const];
  })).values()];
  const repos = props.scopedRepo ? props.projects.filter(repo => repo.id === props.scopedRepo)
    : picked;
  const preparing = !props.scopedRepo && group.some(run => setupAdvancing(run) && (!run.repoId || !byId.has(run.repoId)));
  return <Offer {...props} live={live} projects={repos} preparing={preparing}
    loading={!props.scopedRepo && runs.isPending}
    retry={!props.scopedRepo && runs.isError ? () => void runs.refetch() : undefined} />;
}

export default function SetupLearning(props: OfferProps) {
  if (props.live) return <LiveOffer {...props} live={props.live} />;
  return <Offer {...props} projects={props.scopedRepo ? props.projects.filter(repo => repo.id === props.scopedRepo) : props.projects} />;
}

function Offer({ projects, homeHref, notices, main, live, preview, loading, preparing, retry, scopedRepo }: OfferProps & {
  loading?: boolean;
  preparing?: boolean;
  retry?: () => void;
}) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const selection = useScanSelection();
  const journey = scopedRepo ? undefined : selection;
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
  const account = agents.find(row => row.id === selected && !row.reason)?.name;
  const rows = projects.map((repo, index) => {
    const meta = metadata[index];
    const quote = quotes[index];
    const offer = quote?.data;
    const active = started.includes(repo.id) || !!meta?.data?.run;
    const applicable = !active && (!meta?.data?.blocked || meta.data.preparing) && offer?.state !== "no-review-remote" &&
      (offer?.state !== "unavailable" || offer.retry);
    // Keep the last successful approval usable while it refreshes in the background.
    // Start revalidates its expiry, revision, account and sources on the server.
    const shown = !active && meta?.data && !meta.data.blocked && !meta.isError && !quote?.isError &&
      offer?.state === "offered" && offer.quote.agent === account && offer.quote.revision ? offer.quote : undefined;
    const checking = !active && !shown && (meta?.isFetching || quote?.isFetching || meta?.data?.preparing);
    const reason = active || shown ? undefined
      : meta?.data?.preparing ? meta.data.blocked ?? "Waiting for the local scan…"
      : checking ? (quote?.isFetching ? "Checking repository access…" : "Checking agent access…")
      : meta?.isError ? "Couldn’t check agent access."
      : meta?.data?.blocked ? meta.data.blocked
      : !account ? undefined
      : quote?.isError ? "Couldn’t prepare Deep analysis. mex will try again."
      : offer?.state === "no-review-remote" ? "Add a GitHub or GitLab remote to run Deep analysis."
      : offer?.state === "unavailable" ? offer.reason
      : "Couldn’t confirm the analysis details.";
    return { repo, meta, quote, active, applicable, reason, shown, checking };
  });
  const picked = rows.filter(row => row.applicable && !excluded.has(row.repo.id));
  const ready = picked.filter(row => row.shown);
  const privateRows = rows.filter(row => row.shown?.privateRepo && !excluded.has(row.repo.id) && !row.active);
  const single = rows.length === 1;
  const activeRows = rows.filter(row => row.active);
  const including = activeRows.length > 0;
  const allStarted = rows.length > 0 && activeRows.length === rows.length;
  const checking = preparing || rows.some(row => row.checking && !excluded.has(row.repo.id));
  const canRecheck = !saving && !offline && !checking && (!!retry || !account || rows.some(row => row.reason && !excluded.has(row.repo.id)));
  const reason = saving ? "Saving your choice…" : offline ? browserOffline
    : retry ? "Refresh the repository list before starting."
    : preparing ? "Waiting for the local scan to register your repositories."
    : single && rows[0]?.reason ? rows[0].reason
    : picked.some(row => row.meta?.isPending) ? "Checking agent access…"
    : !account ? "Set up Claude Code or Codex, or choose Later."
    : !picked.length ? "Choose a repository that’s ready for analysis."
    : picked.length === ready.length ? ""
    : checking ? "Checking the selected repositories…" : "Review the selected repositories above.";
  const params = new URLSearchParams(search);
  const variant = params.get("fixture");
  const suffix = variant ? "?" + new URLSearchParams({ fixture: variant }) : "";
  const nextHref = scopedRepo ? dashboardPath("home", scopedRepo) + suffix : dashboardPath("ready") + suffix;
  const backHref = dashboardPath(scopedRepo ? "setup" : "quick", scopedRepo) + suffix;
  const back = !saving && <Link className={frame.back} replace to={backHref} state={journey}><ArrowLeft aria-hidden="true" /> Back</Link>;
  const liveHref = (id: string) => dashboardPath("deep", id) + (variant ? "?" + new URLSearchParams({ fixture: variant }) : "");

  useEffect(() => {
    const update = () => {
      setOffline(!navigator.onLine);
      if (navigator.onLine) void client.invalidateQueries({ queryKey: ["setup-quote"] }, { cancelRefetch: false });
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
            problems[repo.id] = "The analysis details changed. Review the sources and account.";
          } else problems[repo.id] = knowledgeSaveError(error, "mex couldn’t save your choice. Try again.");
        }
      }
      await client.invalidateQueries({ queryKey: ["setup"] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
      void client.invalidateQueries({ queryKey: ["deep-run"] });
      void client.invalidateQueries({ queryKey: ["deep-offer"], refetchType: "none" });
      setStarted(previous => [...previous, ...queued]);
      setRowNotes(problems);
      if (Object.keys(problems).length) {
        setFeedback(changed ? "Review the updated analysis details before starting." : "Some choices couldn’t be saved. Check the repos above.");
      } else if (start) setComplete(true);
      else navigate(nextHref, { replace: true, state: journey });
    } finally {
      setSaving(false);
      inFlight.current = false;
    }
  }

  function recheck() {
    if (!canRecheck) return;
    retry?.();
    for (const row of rows) {
      if (row.active || (account && !row.reason) || excluded.has(row.repo.id)) continue;
      void row.meta?.refetch({ cancelRefetch: false });
      // Disabled queries run automatically once the agent or checkout is available.
      void client.invalidateQueries({ queryKey: ["setup-quote", row.repo.id] }, { cancelRefetch: false });
    }
  }

  // A missing checkout or remote cannot be fixed by switching agent accounts.
  if (!preparing && !retry && rows.length && rows.every(row => !row.active && !row.meta?.data?.preparing && (row.meta?.data?.blocked || row.quote?.data?.state === "no-review-remote"))) {
    return <SetupFrame homeHref={homeHref} main={main} title="Deep analysis unavailable"
      description="Check the repository connections below. You can return from Settings › This repo.">
      {notices}
      <ul className={styles.repoList} role="list">
        {rows.map(({ repo, reason }) => <li key={repo.id}>
          <strong>{repo.name}</strong>
          {reason && <p><CodeText text={reason} /></p>}
          {rowNotes[repo.id] && <p>{rowNotes[repo.id]}</p>}
        </li>)}
      </ul>
      <div className={styles.actions}>
        {back}
        <button className={controls.primary} type="button" disabled={saving} onClick={() => void choose(false)}>Continue</button>
        <button className={controls.secondary} type="button" disabled={!canRecheck}
          onClick={recheck}>{checking ? "Checking…" : "Check again"}</button>
      </div>
      {feedback && <p ref={message} tabIndex={-1} role="status">{feedback}</p>}
    </SetupFrame>;
  }

  return <SetupFrame homeHref={homeHref} main={main} title="Deep analysis"
    description={allStarted || complete ? "Track progress, pause or resume analysis from your dashboard."
      : "mex learns project conventions from code reviews, past fixes and documentation."}>
    {notices}
    {loading && <p role="status">Loading repos…</p>}
    {!loading && !rows.length && <>
      <p role="status">{retry ? "Couldn’t load the selected repositories." : preparing
        ? "The local scan is still registering your repositories. You can start analysis from the dashboard later."
        : "No repository is ready for analysis."}</p>
      <div className={styles.actions}>
        {back}
        {retry && <button className={controls.secondary} type="button" onClick={retry}>Try again</button>}
        <Link className={controls.primary} replace to={nextHref} state={journey}>{scopedRepo ? "Open dashboard" : "Continue"}</Link>
      </div>
    </>}
    {!!rows.length && !complete && !allStarted && <>
      <section aria-label="Repos for Deep analysis">
        <h2>Repositories</h2>
        {rows.length > 1 && <p className={styles.order}>Selected repositories run one at a time, in the order shown.</p>}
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
                <strong>{repo.name}</strong>{shown && <span className={controls.muted}>{shown.privateRepo ? "Private" : "Public"}</span>}
              </label>
              {active ? <Link to={liveHref(repo.id)}>View Deep analysis</Link> : !single && rowReason && <p><CodeText text={rowReason} /></p>}
              {shown && !active && shown.sources?.length ? <details className={styles.sources}>
                <summary>Sources <ChevronDown aria-hidden="true" /></summary>
                <p>{sources(shown)}</p>
              </details> : null}
              {rowNotes[repo.id] && <p>{rowNotes[repo.id]}</p>}
            </li>
          ))}
        </ul>
      </section>
      {!!agents.length && <fieldset className={styles.agentPicker}>
        <legend>Agent</legend>
        <div className={styles.cards}>
          {agents.map(row => <label className={styles.agent} key={row.id}>
            <input type="radio" name={reasonId} checked={selected === row.id} disabled={!!row.reason || saving}
              onChange={() => { setAgent(row.id); setRowNotes({}); setFeedback(""); }} />
            <span><strong>{row.name}</strong>{row.reason && <span>{row.reason}</span>}</span>
          </label>)}
        </div>
      </fieldset>}
      {account && <p className={styles.disclosure}>
        Starting sends selected excerpts to your {account} account. Plan usage depends on how much history mex reads.
        New rules go live only for you. You can pause analysis or stop it to remove what this run added.
      </p>}
      {privateRows.map(({ repo, shown }) => <div className={styles.warning} role="note" key={repo.id}>
        <AlertTriangle aria-hidden="true" /><div><strong>{repo.name} is a private repo</strong>
          <p>mex sends excerpts from this repo to your {shown?.agent} account. Start only if your organization allows it.</p></div>
      </div>)}
    </>}
    {!!rows.length && <div className={styles.actions}>
      {back}
      {!complete && !allStarted && <button className={styles.later} type="button" disabled={saving || metadata.some(row => row.isPending)}
        onClick={() => void choose(false)}>Later</button>}
      {complete || including && !ready.length && !picked.length ? <Link replace ref={next} className={controls.primary} to={nextHref} state={journey}>{scopedRepo ? "Open dashboard" : "Continue"}</Link> :
        <button className={controls.primary} type="button" disabled={!!reason} aria-describedby={reason ? reasonId : undefined}
          onClick={() => void choose(true)}>Start analysis</button>}
      {reason && !complete && !allStarted && <p id={reasonId} className={styles.actionNote} role="status">
        {reason}{canRecheck && <> <button className={controls.textButton} type="button" onClick={recheck}>Check again</button></>}
      </p>}
    </div>}
    {feedback && <p ref={message} tabIndex={-1} role="status">{feedback}</p>}
    {including && <section aria-label="Live Deep analysis">
      <h2>Follow Deep analysis</h2>
      <ul className={styles.liveLinks} role="list">{activeRows.map(({ repo }) => <li key={repo.id}><Link to={liveHref(repo.id)}>{repo.name}</Link></li>)}</ul>
    </section>}
  </SetupFrame>;
}
