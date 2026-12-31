import { useQueryClient } from "@tanstack/react-query";
import type { MachineDeepAgentId, MachineProject, MachineSetupQuote } from "@mex/hub-contracts/machine";
import { AlertTriangle, ArrowLeft, ChevronDown } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { HubProblemError } from "./api";
import type { ControlConnection } from "./data";
import { knowledgeSaveError, retryKnowledgeBusy } from "./knowledge-write-state";
import { dashboardPath } from "./routes";
import { setupActions } from "./setup-api";
import { useDeepOffers } from "./deep-offers";
import { SetupFrame } from "./SetupFrame";
import { setupAdvancing, setupBlocked } from "./setup-journey";
import { latestSelection, useScanSelection, useSetupRuns } from "./setup-runs";
import { CodeText } from "./CodeText";
import type { SetupPreview } from "./types";
import controls from "./analysis-actions.module.css";
import frame from "./choose-repos.module.css";
import styles from "./setup-learning.module.css";

const browserOffline = "Deep analysis needs internet to start. It will check again when the connection returns.";
const reviewChanged = "The analysis details changed. Review the checkout, source, and account.";
const sourceLabels = {
  reviews: "pull requests and reviews", docs: "project guides and decisions", fixes: "fixes and reverts",
  issues: "closed issues", history: "18 months of history",
};

function sources(quote: MachineSetupQuote) {
  return (quote.sources ?? []).map(({ kind, count }) =>
    kind === "history" ? sourceLabels.history : [count?.toLocaleString(), sourceLabels[kind]].filter(Boolean).join(" ")
  ).join(" · ");
}

function revisionLabel(quote: MachineSetupQuote) {
  return quote.detached ? `detached ${quote.head}` : [quote.branch, quote.head].filter(Boolean).join(" at ");
}

function sourceLabel(quote: MachineSetupQuote) {
  return quote.source
    ? `${quote.source.host} ${quote.source.slug}${quote.source.parent ? " · immediate parent of this fork" : ""}`
    : undefined;
}

function refreshLabel(quote: MachineSetupQuote) {
  return quote.refresh === undefined ? undefined
    : quote.refresh ? "Weekly refresh stays on after this run." : "This run does not schedule a weekly refresh.";
}

function consentLines(quote: MachineSetupQuote) {
  const remote = quote.remote ? `${quote.remote.name} · ${quote.remote.host} ${quote.remote.slug}` : undefined;
  const history = quote.since && quote.until ? `${quote.since} to ${quote.until}` : undefined;
  return [
    quote.checkout && ["Checkout", quote.checkout],
    revisionLabel(quote) && ["Revision", revisionLabel(quote)],
    remote && ["Remote", remote],
    sourceLabel(quote) && ["Source", sourceLabel(quote)!],
    history && ["History", history],
    sources(quote) && ["Sources", sources(quote)],
    quote.limits && ["Limits", quote.limits],
    refreshLabel(quote) && ["Refresh", refreshLabel(quote)!],
    quote.cost && ["Cost", quote.cost],
  ].filter((line): line is [string, string] => !!line);
}

/** Fields a person is approving. Quote revision and the sliding history window are renewed in place. */
function approvalScope(quote: MachineSetupQuote) {
  return JSON.stringify({
    privateRepo: quote.privateRepo, sources: quote.sources ?? null, checkout: quote.checkout ?? null,
    head: quote.head ?? null, branch: quote.branch ?? null, detached: quote.detached ?? null,
    remote: quote.remote ?? null, source: quote.source ?? null, refresh: quote.refresh ?? null,
    partial: quote.partial ?? null, limits: quote.limits ?? null, cost: quote.cost ?? null,
  });
}

function sameApprovalScope(left: MachineSetupQuote, right: MachineSetupQuote) {
  return approvalScope(left) === approvalScope(right);
}

function approvalSummary(quote: MachineSetupQuote) {
  return [
    quote.checkout && ["Checkout", quote.checkout],
    revisionLabel(quote) && ["Revision", revisionLabel(quote)],
    sourceLabel(quote) && ["Source", sourceLabel(quote)!],
    quote.cost && ["Cost", quote.cost],
    refreshLabel(quote) && ["Refresh", refreshLabel(quote)!],
  ].filter((line): line is [string, string] => !!line);
}

function extraConsentLines(quote: MachineSetupQuote) {
  const shown = new Set(approvalSummary(quote).map(([label]) => label));
  return consentLines(quote).filter(([label]) => !shown.has(label));
}

/** Older quotes only listed sources. Keep that disclosure when nothing else is being approved. */
function legacySources(quote: MachineSetupQuote) {
  const extra = extraConsentLines(quote);
  return !approvalSummary(quote).length && extra.length > 0 && extra.every(([label]) => label === "Sources");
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
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [rowNotes, setRowNotes] = useState<Record<string, string>>({});
  const [, setReviewed] = useState(0);
  const accepted = useRef<Record<string, MachineSetupQuote>>({});
  const inFlight = useRef(false);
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
    const incoming = !active && meta?.data && !meta.data.blocked && !meta.isError && !quote?.isError &&
      offer?.state === "offered" && offer.quote.agent === account && offer.quote.revision ? offer.quote : undefined;
    const held = accepted.current[repo.id];
    // Keep the last successful approval usable while it refreshes in the background.
    // Start revalidates its expiry, revision, account and sources on the server.
    // A timestamp-only renewal may replace the revision. A material change stays unsubmitted until review.
    if (incoming && (!held || sameApprovalScope(held, incoming))) accepted.current[repo.id] = incoming;
    const current = accepted.current[repo.id];
    const sameScope = !!(incoming && current && sameApprovalScope(current, incoming));
    const needsReview = !!(incoming && current && !sameScope);
    const shown = incoming;
    const approval = sameScope ? incoming : undefined;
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
    return { repo, meta, quote, active, applicable, reason, shown, approval, needsReview, checking };
  });
  const picked = rows.filter(row => row.applicable && !excluded.has(row.repo.id));
  const ready = picked.filter(row => row.approval);
  const reviewing = picked.some(row => row.needsReview);
  const privateRows = rows.filter(row => row.shown?.privateRepo && !excluded.has(row.repo.id) && !row.active);
  const single = rows.length === 1;
  const including = rows.some(row => row.active);
  const allStarted = including && rows.every(row => row.active);
  const checking = preparing || rows.some(row => row.checking && !excluded.has(row.repo.id));
  const canRecheck = !saving && !offline && !checking && (!!retry || !account || rows.some(row => row.reason && !excluded.has(row.repo.id)));
  const weeklyOn = picked.length > 0 && picked.every(row => row.shown?.refresh === true);
  const weeklyOff = picked.length > 0 && picked.every(row => row.shown?.refresh === false);
  const reason = saving ? "Saving your choice…" : offline ? browserOffline
    : retry ? "Refresh the repository list before starting."
    : preparing ? "Waiting for the local scan to register your repositories."
    : single && rows[0]?.reason ? rows[0].reason
    : picked.some(row => row.meta?.isPending) ? "Checking agent access…"
    : !account ? "Set up Claude Code or Codex, or choose Later."
    : !picked.length ? "Choose a repository that’s ready for analysis."
    : reviewing ? "Review the updated analysis details before starting."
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
  useEffect(() => { if (feedback) message.current?.focus(); }, [feedback]);
  const startedHref = scopedRepo ? live ? liveHref(scopedRepo) : backHref : nextHref;

  function reviewQuote(repoId: string, quote: MachineSetupQuote) {
    accepted.current[repoId] = quote;
    setRowNotes(previous => {
      if (!previous[repoId]) return previous;
      const next = { ...previous };
      delete next[repoId];
      return next;
    });
    setReviewed(value => value + 1);
  }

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
        const { repo, approval, meta, quote } = row;
        const key = crypto.randomUUID();
        try {
          if (preview) {
            if (start) preview.startLearning(repo.id, approval!);
            else preview.skipLearning(repo.id);
          } else if (live) {
            const api = setupActions(repo.id, live.csrfToken);
            if (start) await retryKnowledgeBusy(() => api.learn(approval!.revision!, key));
            else await retryKnowledgeBusy(() => api.skip(meta!.data!.revision, key));
          }
          if (start) queued.push(repo.id);
        } catch (error) {
          live?.reportDataError(error);
          if (error instanceof HubProblemError && error.status === 409) {
            changed = true;
            await meta?.refetch();
            if (start) await quote?.refetch();
            problems[repo.id] = "The analysis details changed. Request a new quote and review the checkout, source, and account.";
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
        setFeedback(changed ? "Request a new quote and review the updated analysis details before starting." : "Some choices couldn’t be saved. Check the repos above.");
      } else navigate(start ? startedHref : nextHref, { replace: true, state: journey });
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

  if (allStarted && !saving && !feedback) return <Navigate to={startedHref} replace state={journey} />;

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
    description="mex learns project conventions from code reviews, past fixes and documentation.">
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
    {!!rows.length && !allStarted && <>
      <section aria-label="Repos for Deep analysis">
        <h2>Repositories</h2>
        {rows.length > 1 && <p className={styles.order}>Selected repositories run one at a time, in the order shown.</p>}
        <ul className={styles.repoList} role="list">
          {rows.map(({ repo, shown, active, applicable, reason: rowReason, needsReview }) => (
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
              {shown && !active && approvalSummary(shown).map(([label, value]) => <p key={label}>{label}: {value}</p>)}
              {shown && !active && (legacySources(shown) ? <details className={styles.sources}>
                <summary>Sources <ChevronDown aria-hidden="true" /></summary>
                <p>{sources(shown)}</p>
              </details> : extraConsentLines(shown).length ? <details className={styles.sources} open={single || needsReview}>
                <summary>Analysis details <ChevronDown aria-hidden="true" /></summary>
                {extraConsentLines(shown).map(([label, value]) => <p key={label}>{label}: {value}</p>)}
              </details> : null)}
              {needsReview && shown && !excluded.has(repo.id) && <>
                <p role="status">{reviewChanged}</p>
                <button className={controls.secondary} type="button" disabled={saving}
                  onClick={() => reviewQuote(repo.id, shown)}>I’ve reviewed these details</button>
              </>}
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
        mex cannot tell whether this account is billed as a subscription or by API usage.
        {weeklyOn ? " Weekly refresh stays on after this run." : weeklyOff
          ? " This run does not schedule a weekly refresh."
          : " Weekly refresh follows the analysis details for each repository."} The existing GitHub or GitLab sign-in is reused; mex cannot see that sign-in's permissions.
        mex does not bill you. New rules go live only for you. You can pause analysis or stop it to remove what this run added.
      </p>}
      {privateRows.map(({ repo, shown }) => <div className={styles.warning} role="note" key={repo.id}>
        <AlertTriangle aria-hidden="true" /><div><strong>{repo.name} is a private repo</strong>
          <p>mex sends excerpts from this repo to your {shown?.agent} account. Start only if your organization allows it.</p></div>
      </div>)}
    </>}
    {!!rows.length && <div className={styles.actions}>
      {back}
      {!allStarted && <button className={styles.later} type="button" disabled={saving || metadata.some(row => row.isPending)}
        onClick={() => void choose(false)}>Later</button>}
      {including && !picked.length && !saving ? <Link replace className={controls.primary} to={nextHref} state={journey}>{scopedRepo ? "Open dashboard" : "Continue"}</Link> :
        <button className={controls.primary} type="button" disabled={!!reason} aria-describedby={reason ? reasonId : undefined}
          onClick={() => void choose(true)}>Start analysis</button>}
      {reason && !allStarted && <p id={reasonId} className={styles.actionNote} role="status">
        {reason}{canRecheck && <> <button className={controls.textButton} type="button" onClick={recheck}>Check again</button></>}
      </p>}
    </div>}
    {feedback && <p ref={message} tabIndex={-1} role="status">{feedback}</p>}
  </SetupFrame>;
}
