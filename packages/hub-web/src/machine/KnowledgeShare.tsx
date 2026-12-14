import {
  MachineShareReplySchema, MachineShareSnapshotSchema, type MachineKnowledgeCheckout, type MachineProject,
  type MachineShareReply, type MachineShareRequest, type MachineShareSnapshot,
} from "@mex/hub-contracts/machine";
import { useQuery } from "@tanstack/react-query";
import { Check, CircleX } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { CodeText } from "./CodeText";
import { HubProblemError, requestJson } from "./api";
import type { ControlConnection } from "./data";
import { KnowledgePatch } from "./knowledge-tools-patch";
import { retryKnowledgeBusy, useKnowledgeWrite } from "./knowledge-write-state";
import { dashboardPath } from "./routes";
import { CopyButton } from "./ui";
import styles from "./knowledge-share.module.css";

type Action = MachineShareRequest extends infer Request ? Request extends MachineShareRequest ? Omit<Request, keyof MachineKnowledgeCheckout> : never : never;
type Checked = Extract<MachineShareReply, { type: "preview" }>;
type Branch = Extract<MachineShareReply, { type: "branch" }>;
type PullRequest = Extract<MachineShareReply, { type: "pullRequest" }>;
export interface ShareFixture {
  snapshot: MachineShareSnapshot;
  write(action: Action): Promise<MachineShareReply>;
}

const api = "/knowledge/share";
const checks = [
  { id: "secret", passed: "No passwords or keys", failed: "may contain a password or key" },
  { id: "email", passed: "No email addresses", failed: "contains an email address" },
  { id: "folder", passed: "No folders from your computer", failed: "names a folder on a computer" },
  { id: "hidden", passed: "No hidden characters", failed: "contains hidden characters" },
  { id: "server", passed: "No private servers", failed: "names a private server" },
] as const;
const noteCount = (count: number) => `${count} ${count === 1 ? "note" : "notes"}`;
const dateLabel = (value: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })
  .format(new Date(`${value}T00:00:00Z`));
const itemPath = (repo: string, id: string) => `${dashboardPath("items", repo)}/${encodeURIComponent(`${repo}:onlyYou:${id}`)}`;

export default function KnowledgeShare({ project, projects, live, fixture }: {
  project?: MachineProject; projects: readonly MachineProject[]; live?: ControlConnection; fixture?: ShareFixture;
}) {
  const [params] = useSearchParams();
  const fixtureQuery = params.has("fixture") ? "?" + new URLSearchParams({ fixture: params.get("fixture")! }) : "";
  const checkouts = project?.checkouts.filter(checkout => checkout.exists) ?? [];
  const [selectedCheckout, setSelectedCheckout] = useState<string>();
  const checkout = checkouts.find(({ path }) => path === selectedCheckout) ?? checkouts.find(({ state }) => state === "on") ?? checkouts[0];
  const item = params.get("item");
  const content = !project && !projects.length ? <Link to={dashboardPath("setup") + fixtureQuery}>Add a repo</Link> : !project ? <>
    <p>Which repo do you want to share from?</p>
    <ul className={styles.repos}>{projects.map(repo => <li key={repo.id}>
      <Link to={dashboardPath("share", repo.id) + fixtureQuery}>{repo.name}</Link>
    </li>)}</ul>
  </> : !checkout ? <p>Open a checkout of this repo in MEX before sharing.</p> : <>
    {checkouts.length > 1 && <label className={styles.checkout}>Checkout
      <select value={checkout.path} onChange={event => setSelectedCheckout(event.target.value)}>
        {checkouts.map(({ path }) => <option key={path}>{path}</option>)}
      </select>
    </label>}
    <ShareSteps key={JSON.stringify([project.id, checkout.path, item])} repo={project} checkout={checkout.path} item={item}
      fixtureQuery={fixtureQuery} live={live} fixture={fixture} />
  </>;
  return <div className={styles.page}>{content}</div>;
}

function ShareSteps({ repo, checkout, item, fixtureQuery, live, fixture }: {
  repo: MachineProject; checkout: string; item: string | null; fixtureQuery: string; live?: ControlConnection; fixture?: ShareFixture;
}) {
  const scope = { repoId: repo.id, checkout };
  const query = useQuery({
    queryKey: ["knowledge", "share", repo.id, checkout], enabled: Boolean(live), retry: false, refetchInterval: 10_000,
    queryFn: ({ signal }) => requestJson(api + "?" + new URLSearchParams(scope), MachineShareSnapshotSchema, { signal, timeoutMs: 35_000 }),
  });
  const [sample, setSample] = useState(fixture?.snapshot);
  const snapshot = live ? query.data : sample;
  const [choices, setChoices] = useState<ReadonlySet<string>>();
  const [checked, setChecked] = useState<Checked>();
  const [branch, setBranch] = useState<Branch>();
  const [published, setPublished] = useState<PullRequest>();
  const [editing, setEditing] = useState<{ id: string; revision: string }>();
  const [replacement, setReplacement] = useState("");
  const [approvedRevision, setApprovedRevision] = useState<string>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const pending = snapshot?.pending ?? checked?.snapshot.pending;
  const stage = branch ? 2 : pending ? -1 : checked ? 1 : 0;
  const stageFocus = useRef<HTMLHeadingElement>(null);
  const previous = useRef(stage);
  const write = useKnowledgeWrite();
  useEffect(() => {
    if (stage !== previous.current) stageFocus.current?.focus({ preventScroll: true });
    previous.current = stage;
  }, [stage]);
  useEffect(() => {
    if (query.error) live?.reportDataError(query.error);
  }, [query.error, live?.reportDataError]);

  function act(action: Action) {
    setError("");
    setNotice("");
    if (!fixture && !live) return;
    const idempotencyKey = crypto.randomUUID();
    void write.run(retry => retryKnowledgeBusy(() => fixture ? fixture.write(action)
      : requestJson(api, MachineShareReplySchema, {
        method: "POST", body: JSON.stringify({ ...scope, ...action }), timeoutMs: 120_000,
        headers: { "content-type": "application/json", "x-mex-csrf": live!.csrfToken, "Idempotency-Key": idempotencyKey },
      }), retry), response => {
      if (response.type === "preview") {
        setChecked(response);
        setApprovedRevision(undefined);
        if (response.changed) setNotice("What would be shared changed. Review these changes before creating the branch.");
        if (live && response.snapshot.pending) void query.refetch();
      } else if (response.type === "branch") {
        setBranch(response);
        setChecked(undefined);
        setApprovedRevision(undefined);
        if (sample) setSample({ ...sample, pending: undefined });
        if (live) void query.refetch();
      } else if (response.type === "discarded") {
        setChecked(undefined);
        setApprovedRevision(undefined);
        setNotice(response.branchKept ? "The unfinished share was discarded. Its branch and commit were kept." : "The unfinished share was discarded.");
        if (sample) setSample({ ...sample, pending: undefined });
        if (live) void query.refetch();
      } else if (response.type === "edited") {
        setEditing(undefined);
        setReplacement("");
        setChecked(undefined);
        setApprovedRevision(undefined);
        setNotice("The note was saved. Check the notes again before sharing.");
        if (live) void query.refetch();
      } else setPublished(response);
    }, failure => {
      live?.reportDataError(failure);
      const detail = failure instanceof HubProblemError ? failure.problem?.detail : undefined;
      setError(detail ?? "MEX couldn’t finish the share. Try again.");
      if (live) void query.refetch();
    });
  }

  const current = pending ? snapshot ?? checked?.snapshot : checked?.snapshot ?? snapshot;
  const offered = snapshot?.offered ?? [];
  // A direct link selects one note. After choosing or checking, polling must never expand the selection.
  const picked = ({ id, trial }: (typeof offered)[number]) => choices?.has(id) ?? (item === null ? !trial : id === item);
  const selected = offered.filter(picked).map(({ id }) => id);
  const visibility = branch?.visibility ?? current?.visibility;
  const revision = pending?.revision ?? checked?.revision;
  const confirmed = !!revision && approvedRevision === revision;
  const confirmation = visibility && visibility !== "private" && <label className={styles.confirm}>
    <input type="checkbox" checked={confirmed} disabled={write.pending} onChange={event => setApprovedRevision(event.target.checked ? revision : undefined)} />
    I understand anyone could read these notes if they’re pushed to a public repo.
  </label>;
  const approvalReason = visibility && visibility !== "private" && !confirmed ? "Confirm that anyone could read the notes first." : undefined;
  const identityReason = current?.identityMissing ? "Set your Git name and email first." : undefined;
  const working = write.pending ? "Wait for the current action to finish." : undefined;

  return <>
    <header className={styles.intro}>
      <h2 ref={stageFocus} tabIndex={-1}>Share with your team</h2>
      {stage === 0 && <p>Choose notes to copy to a new branch. Your current branch and uncommitted work stay untouched.</p>}
    </header>
    <ol aria-label="Share steps" className={styles.steps}>
      {["Choose", "Check", "Branch"].map((label, index) => <li aria-current={stage === index ? "step" : undefined}
        data-complete={stage > index} key={label}><strong>{index + 1}</strong> {label}</li>)}
    </ol>
    {visibility && visibility !== "private" && <div className={styles.warning} role="note">
      {visibility === "public" ? <><strong>{repo.name} is public.</strong> Anyone on the internet can read what you share.</>
        : <><strong>MEX couldn’t tell whether {repo.name} is public.</strong> Anyone can read your notes if they’re pushed to a public repo.</>}
    </div>}
    {notice && <p className={styles.warning} role="status">{notice}</p>}
    {error && <p className={styles.blocked} role="status">{error}</p>}
    {query.error && !branch && <div className={styles.warning} role="status">
      <p>{snapshot ? "Couldn’t refresh the notes. This list may be out of date."
        : query.error instanceof HubProblemError && query.error.problem?.detail || "Couldn’t load the notes to share."}</p>
      <Button disabled={query.isFetching} variant="outline" onClick={() => void query.refetch()}>Try again</Button>
    </div>}
    {write.pending && <p role="status">{write.status ?? "Working on the share…"}</p>}
    {identityReason && !branch && <div className={styles.warning} role="note">
      <strong>Git needs your name and email.</strong> Run these commands in a terminal, then check again.
      <code className={styles.command}>git config --global user.name "Your Name"</code>
      <code className={styles.command}>git config --global user.email you@example.com</code>
      {live && <Button variant="outline" onClick={() => void query.refetch()}>Check again</Button>}
    </div>}
    {branch ? <BranchResult branch={branch} published={published} working={working}
      open={() => act({ action: "open", revision: branch.revision })}
      reset={() => { setBranch(undefined); setPublished(undefined); setNotice(""); setError(""); }} />
      : pending ? <section className={styles.card} aria-label="Unfinished share">
        <div className={styles.recovery}>
          <div>
            <h3>{pending.running ? "A share is running" : `A share stopped partway on ${dateLabel(pending.started)}`}</h3>
            <p className={styles.small}>{pending.running ? "The page will update when it finishes." : pending.branchExists
              ? <>The branch <code>{pending.branch}</code> exists.</> : "Git hasn’t created a branch yet."}</p>
            {!pending.running && pending.branchKept && <p className={styles.small}>Discard keeps the branch and its commit.</p>}
          </div>
          <div className={styles.actions}>
            <ShareButton reason={working ?? (pending.running ? "The current share is still running." : approvalReason ?? (pending.branchKept ? undefined : identityReason))}
              onClick={() => act({ action: "finish", revision: pending.revision, confirmed })}>Finish it</ShareButton>
            <ShareButton variant="outline" reason={working ?? (pending.running ? "The current share is still running." : undefined)}
              onClick={() => act({ action: "discard", revision: pending.revision, confirmed: false })}>Discard</ShareButton>
          </div>
        </div>
        {!pending.running && confirmation}
      </section> : checked ? <>
        <CheckResults blocked={checked.snapshot.blocked} repoId={repo.id} fixtureQuery={fixtureQuery} disableEdit={!!editing || write.pending}
          editNote={(note) => { setEditing(note); setReplacement(""); }} />
        {editing && <section className={styles.card} aria-label="Edit masked note">
          <label className={styles.editor}>Replacement note
            <textarea autoFocus disabled={write.pending} maxLength={8192} onChange={event => setReplacement(event.target.value)} rows={4} value={replacement} />
          </label>
          <p className={styles.small}>Enter new text without the private details.</p>
          <div className={styles.actions}>
            <ShareButton reason={working ?? (!replacement.trim() ? "Enter a replacement first." : undefined)}
              onClick={() => act({ action: "edit", ...editing, text: replacement })}>Save note</ShareButton>
            <ShareButton variant="outline" reason={working} onClick={() => setEditing(undefined)}>Cancel</ShareButton>
          </div>
        </section>}
        {checked.files.length > 0 && <section className={styles.diff} aria-label="Changes in the share">
          <h3>{checked.files.length} {checked.files.length === 1 ? "file" : "files"} changed</h3>
          {checked.files.map(({ path, patch }, index) => <div className={styles.file} key={path + index}>
            <h4><code>{path}</code></h4>
            <KnowledgePatch patch={patch} />
          </div>)}
        </section>}
        {confirmation}
        <div className={styles.actions}>
          <ShareButton reason={working ?? (editing ? "Save or cancel the note edit first." : undefined) ?? (!checked.selected.length ? "There are no notes that passed the checks." : identityReason ?? approvalReason)}
            onClick={() => act({ action: "create", revision: checked.revision, confirmed })}>Create share branch</ShareButton>
          <ShareButton variant="outline" reason={working} onClick={() => { setChecked(undefined); setEditing(undefined); setReplacement(""); setApprovedRevision(undefined); setNotice(""); setError(""); }}>Back</ShareButton>
          <span className={styles.small}>Nothing is pushed yet.</span>
        </div>
      </> : snapshot ? <>
        {item !== null && !offered.some(note => note.id === item) && <p role="status" className={styles.warning}>
          This note isn’t available to share. {snapshot.excluded.find(note => note.id === item)?.reason}
        </p>}
        {offered.length > 0 ? <fieldset className={styles.notes} disabled={write.pending}>
          <legend className={styles.srOnly}>Notes to share</legend>
          {offered.map(note => {
            const { id, title, given, wrong, trial } = note;
            return <label key={id} data-linked={item === id}>
              <input checked={picked(note)} onChange={event => {
                const next = new Set(selected);
                if (event.target.checked) next.add(id);
                else next.delete(id);
                setChoices(next);
              }} type="checkbox" />
              <span><span><CodeText text={title} /></span><span className={styles.small}>
                {trial ? "On trial · given" : "Given"} {given} {given === 1 ? "time" : "times"}, {wrong ? "marked wrong before" : "never marked wrong"}
              </span></span>
            </label>;
          })}
        </fieldset> : <p>Nothing to share yet. Notes that are ready to share will appear here.</p>}
        {snapshot.excluded.length > 0 && <details className={styles.excluded}>
          <summary>Notes left out ({snapshot.excluded.length})</summary>
          <ul>{snapshot.excluded.map(({ id, title, reason }) => <li key={id}>
            <span><CodeText text={title} /></span><span className={styles.small}>{reason}</span>
          </li>)}</ul>
        </details>}
        {(offered.length > 0 || snapshot.blocked.length > 0) && <div className={styles.actions}>
          <ShareButton reason={working ?? (selected.length || snapshot.blocked.length ? undefined : "Select at least one note to check.")}
            onClick={() => { setChoices(new Set(selected)); act({ action: "check", selected }); }}>{selected.length ? `Check ${noteCount(selected.length)}` : "Check notes"}</ShareButton>
        </div>}
      </> : !query.error && <p role="status">Reading the notes to share…</p>}
  </>;
}

function ShareButton({ reason, variant, onClick, children }: {
  reason?: string; variant?: "outline"; onClick: () => void; children: ReactNode;
}) {
  const reasonId = useId();
  return <div className={styles.buttonWithReason}>
    <Button aria-describedby={reason ? reasonId : undefined} aria-disabled={reason ? true : undefined} type="button" variant={variant} onClick={() => { if (!reason) onClick(); }}>{children}</Button>
    {reason && <span className={styles.small} id={reasonId}>{reason}</span>}
  </div>;
}

function CheckResults({ blocked, repoId, fixtureQuery, editNote, disableEdit }: {
  disableEdit: boolean;
  blocked: MachineShareSnapshot["blocked"]; repoId: string; fixtureQuery: string;
  editNote: (note: { id: string; revision: string }) => void;
}) {
  return <section className={styles.card} aria-labelledby="share-checks">
    <h3 id="share-checks">Checks before anything leaves your computer</h3>
    <ul className={styles.checks}>{checks.map(({ id, passed, failed }) => {
      const count = blocked.filter(({ reasons }) => reasons.includes(id)).length;
      return <li data-failed={count > 0} key={id}>
        {count ? <CircleX aria-hidden /> : <Check aria-hidden />}
        {count ? `${noteCount(count)} ${count > 1 ? failed.replace(/^(contains|names)/u, word => word.slice(0, -1)) : failed}` : passed}
      </li>;
    })}</ul>
    {blocked.length > 0 && <ul className={styles.blocked}>
      {blocked.map(({ id, title, reasons, revision }) => <li key={id}>
        <strong>Left out:</strong> {title ? <span><CodeText text={title} /></span> : "a note with a possible password or key, hidden here."} {reasons.includes("quote") ? "It needs its original quote. " : ""}
        {revision && !title ? <button aria-label={`Edit note ${id}`} className={styles.inlineEdit} type="button" disabled={disableEdit}
          onClick={() => editNote({ id, revision })}>Edit it</button>
          : <Link to={itemPath(repoId, id) + fixtureQuery} aria-label={`Edit note ${id}`}>Edit it</Link>} and it can be shared next time.
      </li>)}
    </ul>}
  </section>;
}

function BranchResult({ branch, published, working, open, reset }: {
  branch: Branch; published?: PullRequest; working?: string; open(): void; reset(): void;
}) {
  return <section className={styles.card} aria-label="Created share branch">
    <h3 className={styles.done}><Check aria-hidden /> <span>Branch <code>{branch.branch}</code> created with 1 commit</span></h3>
    <p className={styles.small}>Commit <code>{branch.commit.slice(0, 12)}</code></p>
    <p>{published?.status === "opened" ? "The pull request is ready for your team to review."
      : published?.detail ?? "It’s only on your computer so far. Opening a pull request pushes it so your team can review it."}</p>
    <div className={styles.actions}>
      {published?.url ? <a href={published.url} target="_blank" rel="noreferrer">{published.status === "opened" ? "View pull request" : "Open on GitHub"}</a>
        : <ShareButton reason={working ?? branch.pullRequestBlocked} onClick={open}>Open pull request</ShareButton>}
      {branch.pushCommand && <CopyButton label="Copy push command" text={branch.pushCommand} />}
    </div>
    {branch.pushCommand ? <code className={styles.command}>{branch.pushCommand}</code>
      : <p className={styles.small}>Add an origin remote in Git to open a pull request.</p>}
    {published?.command && <code className={styles.command}>{published.command}</code>}
    <Button className={styles.startAgain} disabled={!!working} type="button" variant="outline" onClick={reset}>Share more notes</Button>
  </section>;
}
