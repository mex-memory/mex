import { useQueryClient } from "@tanstack/react-query";
import type { MachineHookGuardNeed, MachineProject } from "@mex/hub-contracts/machine";
import { useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { HubProblemError } from "./api";
import { useCheckAgentsAgain, useHookAnswer, type ControlConnection } from "./data";
import { knowledgeSaveError } from "./knowledge-write-state";
import { locateRepo } from "./setup-api";
import { ReviewCard } from "./ReviewCard";
import { dashboardPath } from "./routes";
import type { AttentionCard } from "./review-attention";
import { CopyButton } from "./ui";
import styles from "./review.module.css";

function CodexFooter({ live, search }: { live?: ControlConnection; search: string }) {
  const check = useCheckAgentsAgain(live);
  const checkId = useId();
  const checking = check.isPending;
  return <div className={styles.actions}>
    <div className={styles.buttons}>
      <Link className={styles.primaryLink} to={dashboardPath("agents") + "/codex" + search}>Review instructions</Link>
      <Button className={styles.secondary} variant="outline" type="button" onClick={() => { if (!checking) check.mutate(); }} disabled={checking || !live}
        aria-describedby={checking || !live ? checkId : undefined}>Check again</Button>
    </div>
    {(checking || !live) && <p id={checkId} role="status" className={styles.actionNote}>
      {checking ? "Checking Codex’s hooks…" : "Check again from your mex dashboard."}
    </p>}
    {check.isSuccess && check.data.agents?.some(agent => agent.id === "codex" && agent.state === "needsApproval") && <p role="status" className={styles.actionNote}>
      Approval is still missing in this Codex profile. Open Review instructions to check the settings file.
    </p>}
    {check.isError && <p role="status" className={styles.actionError}>Couldn’t check Codex’s hooks. Try again.</p>}
  </div>;
}

/** Repair (which shows a diff first) or "Show me how", plus Copy bug report for real problems. */
function HookFooter({ need, answered, live, search }: { need: MachineHookGuardNeed; answered?: "put-back" | "leave-off"; live?: ControlConnection; search: string }) {
  if (answered) return <HookAnswerNote action={answered} />;
  if (need.actions.includes("put-back")) return <HookQuestion need={need} live={live} />;
  const agentPath = dashboardPath("agents") + "/" + need.agent;
  const params = new URLSearchParams(search);
  params.set("repair", "1");
  return <div className={styles.actions}>
    <div className={styles.buttons}>
      {need.code === "hooks-stopped"
        ? <Link className={styles.primaryLink} to={agentPath + search}>Check hooks</Link>
        : need.actions.includes("repair")
        ? <Link className={styles.primaryLink} to={agentPath + "?" + params}>Repair</Link>
        : <Link className={styles.primaryLink} to={agentPath + search}>Show me how</Link>}
      {need.bugReport && <CopyButton text={need.bugReport} label="Copy bug report" />}
    </div>
  </div>;
}

/** What the person chose, shown on the card until the next hook check. */
export function HookAnswerNote({ action, className }: { action: "put-back" | "leave-off"; className?: string }) {
  return <div className={className ?? styles.actions}>
    <p role="status" className={styles.actionNote}>{action === "put-back" ? "Put back" : "Left off"}</p>
  </div>;
}

/** Put them back / Leave them off. Shared by the "needs you" card and the agent card. */
export function HookQuestion({ need, live, className }: {
  need: MachineHookGuardNeed;
  live?: ControlConnection;
  className?: string;
}) {
  const { agent, id: questionId } = need;
  const answer = useHookAnswer(live);
  const noteId = useId();
  const [note, setNote] = useState("");
  const pending = answer.isPending;
  function choose(action: "put-back" | "leave-off") {
    if (!live || pending) return;
    setNote("");
    answer.mutate({ agent, answer: { questionId, action }, need, onRetry: () => setNote("mex is busy. Trying again…") }, {
      onSuccess: ({ resolved }) => setNote(!resolved ? "This question changed. The page shows what’s true now."
        : action === "put-back" ? "Put back." : "Left off. mex won’t put them back without asking."),
      onError: (error) => setNote(knowledgeSaveError(error, "Couldn’t save your answer. Try again, or run mex doctor hooks.")),
    });
  }
  return <div className={className ?? styles.actions}>
    <div className={styles.buttons}>
      <Button type="button" onClick={() => choose("put-back")} disabled={!live || pending} aria-describedby={!live ? noteId : undefined}>Put them back</Button>
      <Button className={styles.secondary} variant="outline" type="button" onClick={() => choose("leave-off")} disabled={!live || pending}
        aria-describedby={!live ? noteId : undefined}>Leave them off</Button>
    </div>
    {!live && <p id={noteId} className={styles.actionNote}>Answer from your mex dashboard, or run <code>mex doctor hooks</code> in a terminal.</p>}
    {pending && <p role="status" className={styles.actionNote}>Saving…</p>}
    {note && <p role="status" className={styles.actionNote}>{note}</p>}
  </div>;
}

/** Open repo settings, or Locate… the folder the repo moved to. */
function MissingFooter({ repo, live, search }: { repo: MachineProject; live?: ControlConnection; search: string }) {
  const client = useQueryClient();
  const [locating, setLocating] = useState(false);
  const [target, setTarget] = useState("");
  const [locateState, setLocateState] = useState<{ busy?: boolean; error?: string; done?: string }>({});
  const locateRequest = useRef<{ path: string; id: string } | undefined>(undefined);
  const inputId = useId();
  const locateNote = useId();

  async function locate(event: FormEvent) {
    event.preventDefault();
    if (!live || locateState.busy) return;
    const path = target.trim();
    if (!path) { setLocateState({ error: "Enter the full path of the folder where the repo is now." }); return; }
    const from = repo.checkouts.find(checkout => !checkout.exists)!.path;
    // The same path keeps its request id, so a lost reply can be retried safely.
    if (locateRequest.current?.path !== path) locateRequest.current = { path, id: crypto.randomUUID() };
    setLocateState({ busy: true });
    try {
      const result = await locateRepo(repo.id, from, path, locateRequest.current.id, live.csrfToken);
      setLocateState({ done: result.outcome === "alreadySetUp" ? `Found it. mex now uses ${result.path}.` : `Found it. Setting up ${result.path}…` });
      void client.invalidateQueries({ queryKey: ["machine", "projects"] });
    } catch (error) {
      setLocateState({ error: error instanceof HubProblemError && error.problem ? error.problem.detail : "Couldn’t check that folder. Try again." });
      if (!(error instanceof HubProblemError) || error.status === 401) live.reportDataError(error);
    }
  }

  return <div className={styles.actions}>
    <div className={styles.buttons}>
      <Link className={styles.primaryLink} to={dashboardPath("repo", repo.id) + search}>Open repo settings</Link>
      {live && !locating && <Button className={styles.secondary} variant="outline" type="button" onClick={() => setLocating(true)}>Locate…</Button>}
    </div>
    {locating && <form className={styles.locate} onSubmit={event => void locate(event)}>
      <label htmlFor={inputId}>Where is the repo now?</label>
      <div className={styles.buttons}>
        <input id={inputId} className={styles.locateInput} value={target} autoFocus spellCheck={false} placeholder="Full folder path"
          aria-describedby={locateNote} onChange={event => { setTarget(event.target.value); setLocateState({}); }} />
        <Button type="submit" disabled={locateState.busy}>{locateState.busy ? "Checking…" : "Use this folder"}</Button>
      </div>
      <p id={locateNote} role="status" className={locateState.error ? styles.actionError : styles.actionNote}>
        {locateState.error ?? locateState.done ?? "Paste the path. mex checks it’s the same repo, then sets that folder up."}
      </p>
    </form>}
  </div>;
}

export function ReviewAttention({ card, home, live }: { card: AttentionCard; home?: boolean; live?: ControlConnection }) {
  const { search } = useLocation();
  const { key, claim, reason } = card;
  const footer = card.type === "codex" ? <CodexFooter live={live} search={search} />
    : card.type === "hook" ? <HookFooter need={card.need} answered={card.answered} live={live} search={search} />
      : <MissingFooter repo={card.repo} live={live} search={search} />;
  if (home && card.type === "codex") return <article aria-labelledby="codex-session-title" data-compact>
    <div><h3 id="codex-session-title">Connect Codex sessions</h3>
      <p>Approve the mex hooks in Codex to share project context with future sessions.</p>
    </div>
    {footer}
  </article>;
  return <ReviewCard row={{ key, claim, reason }} category={card.category} attention home={home} footer={footer} />;
}
