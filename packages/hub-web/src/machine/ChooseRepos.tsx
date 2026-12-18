import type { MachineSetupCandidate, MachineSetupFolder, MachineSetupStartRequest } from "@mex/hub-contracts/machine";
import { ArrowLeft, BookMarked, Check, Folder } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";
import { Link, useNavigate } from "react-router-dom";
import { HubProblemError } from "./api";
import { FolderBrowser, folderKey, folderStatus } from "./FolderBrowser";
import { SetupFrame } from "./SetupFrame";
import { chooseRepoActions, type ChooseRepoActions } from "./setup-api";
import { CopyButton } from "./ui";
import styles from "./choose-repos.module.css";

const MAX_SELECTION = 32;
const relativeDay = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const agentNames = { "claude-code": "Claude Code", codex: "Codex" };

function when(at: string) {
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return relativeDay.format(Math.min(0, (day(new Date(at)) - day(new Date())) / 86_400_000), "day");
}

type Row = MachineSetupFolder & { agents?: MachineSetupCandidate["agents"] };

function RepoRow({ row, picked, locked, refused, toggle }: {
  row: Row;
  picked: boolean;
  locked: boolean;
  refused?: string;
  toggle: () => void;
}) {
  const status = folderStatus(row);
  const activity = row.agents?.map(({ agent, lastAt }) => (
    <span key={agent}> · used with {agentNames[agent]} <time dateTime={lastAt}>{when(lastAt)}</time></span>
  ));
  const detail = (
    <>
      <BookMarked className={styles.repoIcon} aria-hidden="true" />
      <span className={styles.rowText}>
        <span className={styles.repoName}>{row.name}</span>
        <span className={styles.rowDetail}>
          {status || <><code>{row.displayPath}</code>{activity}{!row.git && row.reason && <> · {row.reason}</>}</>}
        </span>
        {refused && <span className={styles.error}>{refused}</span>}
      </span>
    </>
  );
  return (
    <li className={styles.repoRow}>
      {row.status === "setUp" ? <div className={styles.repoLabel}><Check className={styles.done} aria-hidden="true" />{detail}</div>
        : <label className={styles.repoLabel}>
          <input type="checkbox" checked={picked} disabled={!row.canAdd || locked} onChange={toggle} />
          {detail}
        </label>}
      {row.canOpen && <div className={styles.copy}><CopyButton path text={row.displayPath} /></div>}
    </li>
  );
}

export default function ChooseRepos({ csrfToken, initialFolder, homeHref, quickHref, notices, main, onStarted, reportDataError, preview }: {
  csrfToken: string;
  initialFolder?: string | null;
  homeHref: string;
  quickHref: string;
  notices: ReactNode;
  main?: Ref<HTMLElement>;
  onStarted?: () => void;
  reportDataError?: (error: unknown) => void;
  preview?: ChooseRepoActions;
}) {
  const actions = useMemo(() => preview ?? chooseRepoActions(csrfToken), [csrfToken, preview]);
  const navigate = useNavigate();
  const [candidates, setCandidates] = useState<readonly MachineSetupCandidate[]>();
  const [suggestionError, setSuggestionError] = useState(false);
  const [suggestionAttempt, setSuggestionAttempt] = useState(0);
  const [launch, setLaunch] = useState<MachineSetupFolder>();
  const [added, setAdded] = useState<MachineSetupFolder[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [browse, setBrowse] = useState<boolean>();
  const [path, setPath] = useState("");
  const [pathMessage, setPathMessage] = useState("");
  const [pathInvalid, setPathInvalid] = useState(false);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [continueSetup, setContinueSetup] = useState(false);
  const [startError, setStartError] = useState<string>();
  const [outcomes, setOutcomes] = useState(new Map<string, { status?: Row["status"]; reason?: string }>());
  const intent = useRef<MachineSetupStartRequest>(null);
  const inFlight = useRef(false);
  const check = useRef<AbortController>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const startFeedback = useRef<HTMLParagraphElement>(null);
  const browserId = useId();
  const pathMessageId = useId();
  const startReasonId = useId();
  const lastLaunch = useRef<string>(null);

  useEffect(() => {
    const controller = new AbortController();
    setSuggestionError(false);
    void actions.candidates(controller.signal).then(
      result => { if (!controller.signal.aborted) setCandidates(result.candidates); },
      () => { if (!controller.signal.aborted) setSuggestionError(true); },
    );
    return () => controller.abort();
  }, [actions, suggestionAttempt]);

  useEffect(() => {
    if (!initialFolder || lastLaunch.current === initialFolder) return;
    const controller = new AbortController();
    void actions.check(initialFolder, controller.signal).then(({ folder, problem }) => {
      if (controller.signal.aborted) return;
      lastLaunch.current = initialFolder;
      if (folder) {
        setLaunch(folder);
        if (folder.canAdd) setSelected(previous => new Set([folderKey(folder.path), ...previous]));
      } else setPath(initialFolder);
      if (problem) {
        setPathMessage(problem);
        setPathInvalid(!folder?.canAdd);
      }
    }, () => {
      if (controller.signal.aborted) return;
      setPath(initialFolder);
      setPathMessage("Couldn't check this path. Try again.");
      setPathInvalid(true);
    });
    return () => controller.abort();
  }, [actions, initialFolder]);

  useEffect(() => () => check.current?.abort(), []);
  useEffect(() => { if (startError) startFeedback.current?.focus(); }, [startError]);

  const rows = new Map<string, Row>();
  for (const row of [...(launch ? [launch] : []), ...(candidates ?? []), ...added]) {
    const key = folderKey(row.path);
    const previous = rows.get(key);
    const outcome = outcomes.get(key);
    const agents = "agents" in row ? row.agents as Row["agents"] : previous?.agents;
    const status = outcome?.status ?? (row.status === "new" ? previous?.status ?? "new" : row.status);
    rows.set(key, { ...previous, ...row, agents, canAdd: row.canAdd && status === "new", status });
  }
  const picked = [...rows.values()].filter(row => row.canAdd && selected.has(folderKey(row.path)));
  const browserOpen = browse ?? (candidates?.length === 0 || suggestionError);

  function toggle(key: string) {
    intent.current = null;
    setSelected(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function add(value: string, onProblem: (message: string) => void, fromInput = false) {
    if (check.current || inFlight.current) return;
    if (picked.length >= MAX_SELECTION) {
      onProblem("Pick up to 32 repos at a time. Clear a checkbox to add another.");
      return;
    }
    const controller = new AbortController();
    check.current = controller;
    setChecking(true);
    try {
      const { folder, problem } = await actions.check(value, controller.signal);
      if (controller.signal.aborted) return;
      if (!folder?.canAdd) {
        onProblem(folder && folderStatus(folder) || problem || "This folder can't be added.");
        return;
      }
      const key = folderKey(folder.path);
      intent.current = null;
      setAdded(previous => previous.some(row => folderKey(row.path) === key) ? previous : [...previous, folder]);
      setSelected(previous => new Set([...previous, key]));
      setOutcomes(previous => {
        if (!previous.has(key)) return previous;
        const next = new Map(previous);
        next.delete(key);
        return next;
      });
      if (fromInput) {
        setPath("");
        setPathMessage(!folder.git ? folder.reason ?? "" : folder.path !== value ? `Added ${folder.displayPath}.` : "");
        setPathInvalid(false);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof HubProblemError) reportDataError?.(error);
        onProblem("Couldn't check this path. Try again.");
      }
    } finally {
      if (check.current === controller) check.current = null;
      if (!controller.signal.aborted) setChecking(false);
    }
  }

  function paste(event: FormEvent) {
    event.preventDefault();
    if (!path.trim()) return;
    setPathMessage("");
    setPathInvalid(false);
    void add(path, message => {
      setPathMessage(message);
      setPathInvalid(true);
      pathInput.current?.focus();
    }, true);
  }

  function advance() {
    onStarted?.();
    navigate(quickHref, { replace: true });
  }

  async function start() {
    if (inFlight.current || !picked.length || checking) return;
    inFlight.current = true;
    setStarting(true);
    setStartError(undefined);
    const repos = picked.map(({ path, git }) => ({ path, withoutGit: git ? undefined : true }));
    if (!intent.current || JSON.stringify(intent.current.repos) !== JSON.stringify(repos)) {
      intent.current = { requestId: crypto.randomUUID(), repos };
    }
    try {
      const response = await actions.start(intent.current);
      const refused = response.repos.filter(row => row.outcome === "refused");
      if (!refused.length && response.repos.length) {
        advance();
        return;
      }
      if (!response.repos.length) throw new Error("mex did not return any setup results.");
      const updates = new Map<string, { status?: Row["status"]; reason?: string }>();
      const started = new Set<string>();
      for (const { path, outcome, reason } of response.repos) {
        const key = folderKey(path);
        if (outcome === "refused") updates.set(key, { reason: reason ?? "This repo couldn't be set up." });
        else {
          started.add(key);
          updates.set(key, { status: outcome === "alreadySetUp" ? "setUp" : "settingUp" });
        }
      }
      setOutcomes(previous => new Map([...previous, ...updates]));
      setSelected(previous => new Set([...previous].filter(key => !started.has(key))));
      if (started.size) setContinueSetup(true);
      // An answered refusal belongs to this attempt. A new click can try again
      // after the person fixes the cause. A lost answer keeps the original ID.
      intent.current = null;
      setStartError(started.size ? "Some repos couldn't be set up. See their rows above." : "Couldn't start setup. See the reasons above.");
    } catch (error) {
      if (error instanceof HubProblemError) reportDataError?.(error);
      setStartError("Couldn't confirm that setup started. Try again.");
    } finally {
      inFlight.current = false;
      setStarting(false);
    }
  }

  const disabledReason = starting ? "mex is starting setup." : checking ? "mex is checking the folder."
    : picked.length ? undefined : "Select a repository or add a local folder.";

  return (
    <SetupFrame title="Choose repositories" homeHref={homeHref} main={main}
      description="mex scans files and available Git history on this computer to give your agents project context.">
      {notices}
      {rows.size > 0 && (
        <section aria-label="Repos to set up">
          {Boolean(candidates?.length) && <h2>Recent repositories</h2>}
          <ul className={styles.panel} role="list">
            {[...rows].map(([key, row]) => <RepoRow key={key} row={row} refused={outcomes.get(key)?.reason}
              picked={selected.has(key) && row.canAdd} toggle={() => toggle(key)}
              locked={starting || (!selected.has(key) && picked.length >= MAX_SELECTION)} />)}
          </ul>
          {picked.length >= MAX_SELECTION && <p className={styles.rowDetail} role="status">Pick up to 32 repos at a time. Clear a checkbox to choose another.</p>}
        </section>
      )}
      {candidates === undefined && !suggestionError && <p className={styles.rowDetail} role="status">Looking for repos from recent sessions…</p>}
      {suggestionError && <p className={styles.rowDetail} role="status">
        Couldn't load suggested repos. <button type="button" onClick={() => setSuggestionAttempt(attempt => attempt + 1)}>Try again</button>
      </p>}
      <section className={styles.addSection} aria-label="Add a folder">
        <h2 className={rows.size ? styles.hiddenHeading : undefined}>Add a local folder</h2>
        {candidates?.length === 0 && !launch && <p className={styles.rowDetail}>
          No repos from recent sessions yet. Browse to a project folder or paste its path.
        </p>}
        <form onSubmit={paste} className={styles.pathForm}>
          <button type="button" className={styles.secondary} aria-expanded={browserOpen} aria-controls={browserOpen ? browserId : undefined}
            onClick={() => setBrowse(!browserOpen)} disabled={starting}><Folder aria-hidden="true" />Browse…</button>
          <label className={styles.pathLabel}>
            <span className={styles.visuallyHidden}>Folder path</span>
            <input ref={pathInput} type="text" autoComplete="off" spellCheck={false} maxLength={32767} value={path}
              aria-invalid={pathInvalid || undefined} aria-describedby={pathMessage ? pathMessageId : undefined}
              placeholder="Or paste a folder path" disabled={starting}
              onChange={event => {
                check.current?.abort(); check.current = null; setChecking(false);
                setPath(event.target.value); setPathMessage(""); setPathInvalid(false);
              }} />
          </label>
          {path.trim() && <button className={styles.secondary} type="submit" disabled={checking || starting}>Add path</button>}
        </form>
        <p id={pathMessageId} role="status" className={pathInvalid ? styles.error : styles.rowDetail}>{pathMessage}</p>
        {browserOpen && <FolderBrowser id={browserId} list={actions.folders} selected={selected} add={add} busy={starting || checking} />}
      </section>
      <div className={styles.footer}>
        <Link className={styles.back} to={homeHref}><ArrowLeft aria-hidden="true" /> Back</Link>
        <span aria-live="polite" className={styles.rowDetail}>{picked.length} selected</span>
        <button type="button" className={styles.primary} disabled={!!disabledReason} onClick={() => void start()}
          aria-describedby={disabledReason ? startReasonId : undefined}>
          {starting ? "Starting…" : "Continue"}
        </button>
        {disabledReason && <span className={styles.visuallyHidden} id={startReasonId}>{disabledReason}</span>}
        {continueSetup && <Link replace to={quickHref} onClick={onStarted}>Continue to Local scan</Link>}
        {startError && <p className={styles.startError} ref={startFeedback} role="status" tabIndex={-1}>{startError}</p>}
      </div>
    </SetupFrame>
  );
}
