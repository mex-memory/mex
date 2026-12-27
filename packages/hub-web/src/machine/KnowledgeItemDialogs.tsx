import { useId, useRef } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "../components/primitives/alert-dialog";
import { Input } from "../components/primitives/input";
import type { KnowledgeAudience } from "./types";
import styles from "./knowledge-forms.module.css";

const forgetCopy = {
  onlyYou: {
    title: "Forget this note?",
    text: "mex stops using it. The file stays on disk, and it moves to Forgotten or dropped.",
  },
  team: {
    title: "Forget this team note?",
    text: "Review the change that marks this note as retired in your checkout.",
  },
  hint: {
    title: "Forget this hint?",
    text: "mex deletes its copy. Your agent’s own memory is untouched.",
  },
};

export function KnowledgeForgetDialog({ open, audience, proposal, reason, error, pending, status, showCost, wrong, finalFocus, onReason, onCancel, onConfirm }: {
  open: boolean;
  audience: KnowledgeAudience;
  proposal?: boolean;
  reason: string;
  error?: string;
  pending?: boolean;
  status?: string;
  showCost?: boolean;
  wrong?: { allAlong?: boolean; onChange: (allAlong: boolean) => void };
  finalFocus: () => HTMLElement | false;
  onReason: (reason: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const reasonId = useId();
  const statusId = useId();
  const { title, text } = proposal ? {
    title: "Dismiss this suggestion?",
    text: "mex won’t give this rule to your agents or suggest it again. You can still see it in Forgotten or dropped.",
  } : wrong ? {
    title: "Mark this item wrong?",
    text: "mex will stop giving this item to your agents.",
  } : forgetCopy[audience];
  const blocked = Boolean(wrong && (wrong.allAlong === undefined || !reason.trim()));
  const needInput = useId();
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next && !pending) onCancel(); }}>
      <AlertDialogContent className={styles.dialog} finalFocus={finalFocus} initialFocus={cancel}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{text}</AlertDialogDescription>
        </AlertDialogHeader>
        <form className={styles.form} onSubmit={(event) => { event.preventDefault(); if (!pending && !blocked) onConfirm(); }}>
          {wrong && (
            <fieldset className={styles.wrongChoices} disabled={pending}>
              <legend>Was it always wrong, or did it become wrong?</legend>
              <label><input type="radio" name={reasonId} checked={wrong.allAlong === true} onChange={() => wrong.onChange(true)} />
                <span><strong>Always wrong</strong><small>mex flags earlier uses as possibly wrong.</small></span>
              </label>
              <label><input type="radio" name={reasonId} checked={wrong.allAlong === false} onChange={() => wrong.onChange(false)} />
                <span><strong>Became wrong</strong><small>mex stops using it from now on.</small></span>
              </label>
            </fieldset>
          )}
          <div className={styles.field}>
            <label htmlFor={reasonId}>Reason {!wrong && <span>(optional)</span>}</label>
            <Input id={reasonId} maxLength={512} disabled={pending} required={Boolean(wrong)} onChange={(event) => onReason(event.target.value)} value={reason} />
          </div>
          {showCost && <p className={styles.help}>Cost: free</p>}
          {(status || pending) && <p className={styles.help} id={statusId} role="status">{status ?? "Saving…"}</p>}
          {error && <p className={styles.error} role="alert">{error}</p>}
          {blocked && !pending && <p id={needInput} className={styles.help}>Choose one and enter a short reason.</p>}
          <AlertDialogFooter className={styles.dialogFooter}>
            <AlertDialogCancel aria-describedby={pending ? statusId : undefined} disabled={pending} ref={cancel}>Cancel</AlertDialogCancel>
            <AlertDialogAction aria-describedby={pending ? statusId : blocked ? needInput : undefined} disabled={pending || blocked} className={audience === "team" ? undefined : styles.destructive} type="submit" variant={audience === "team" ? "default" : "destructive"}>
              {audience === "team" ? "Review changes" : wrong ? "Mark wrong" : proposal ? "Dismiss" : "Forget"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
