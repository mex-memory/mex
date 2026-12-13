import type { MachineHookGuardNeed } from "@mex/hub-contracts/machine";
import { useId, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { useCheckAgentsAgain, useHookAnswer, type ControlConnection } from "./data";
import { knowledgeSaveError } from "./knowledge-write-state";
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
      <Link className={styles.primaryLink} to={dashboardPath("agents") + "/codex" + search}>Show me how</Link>
      <Button className={styles.secondary} variant="outline" type="button" onClick={() => { if (!checking) check.mutate(); }} disabled={checking || !live}
        aria-describedby={checking || !live ? checkId : undefined}>Check again</Button>
    </div>
    {(checking || !live) && <p id={checkId} role="status" className={styles.actionNote}>
      {checking ? "Checking Codex’s hooks…" : "Check again from your MEX dashboard."}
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
      {need.actions.includes("repair")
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
    answer.mutate({ agent, answer: { questionId, action }, need, onRetry: () => setNote("MEX is busy. Trying again…") }, {
      onSuccess: ({ resolved }) => setNote(!resolved ? "This question changed. The page shows what’s true now."
        : action === "put-back" ? "Put back." : "Left off. MEX won’t put them back without asking."),
      onError: (error) => setNote(knowledgeSaveError(error, "Couldn’t save your answer. Try again, or run mex doctor hooks.")),
    });
  }
  return <div className={className ?? styles.actions}>
    <div className={styles.buttons}>
      <Button type="button" onClick={() => choose("put-back")} disabled={!live || pending} aria-describedby={!live ? noteId : undefined}>Put them back</Button>
      <Button className={styles.secondary} variant="outline" type="button" onClick={() => choose("leave-off")} disabled={!live || pending}
        aria-describedby={!live ? noteId : undefined}>Leave them off</Button>
    </div>
    {!live && <p id={noteId} className={styles.actionNote}>Answer from your MEX dashboard, or run <code>mex doctor hooks</code> in a terminal.</p>}
    {pending && <p role="status" className={styles.actionNote}>Saving…</p>}
    {note && <p role="status" className={styles.actionNote}>{note}</p>}
  </div>;
}

export function ReviewAttention({ card, home, live }: { card: AttentionCard; home?: boolean; live?: ControlConnection }) {
  const { search } = useLocation();
  const { key, claim, reason } = card;
  const footer = card.type === "codex" ? <CodexFooter live={live} search={search} />
    : card.type === "hook" ? <HookFooter need={card.need} answered={card.answered} live={live} search={search} />
      : <div className={styles.actions}><div className={styles.buttons}>
        <Link className={styles.primaryLink} to={dashboardPath("repo", card.repo.id) + search}>Open repo settings</Link>
      </div></div>;
  return <ReviewCard row={{ key, claim, reason }} category={card.category} attention home={home} footer={footer} />;
}
