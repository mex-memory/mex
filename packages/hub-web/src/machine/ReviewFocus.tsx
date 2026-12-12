import { lazy, Suspense, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { MachineReviewActionRequest, MachineReviewCard } from "@mex/hub-contracts/machine";
import { ArrowRight, Info } from "lucide-react";
import { Button } from "../components/primitives/button";
import { Link } from "react-router-dom";
import { reviewChoices } from "./review-model";
import { scopePatterns } from "./knowledge-labels";
import { knowledgeSaveError, useKnowledgeWrite } from "./knowledge-write-state";
import { reviewProblem } from "./review-api";
import { ReviewCard } from "./ReviewCard";
import type { ReviewDialogState } from "./ReviewDialogs";
import type { ReviewAction, ReviewActions, ReviewApplied, ReviewDraft, ReviewHandled } from "./types";
import shared from "./machine.module.css";
import styles from "./review.module.css";

const ReviewDialogs = lazy(() => import("./ReviewDialogs"));
const ReviewEditor = lazy(() => import("./ReviewEditor"));

const actions = {
  share: { label: "Share", key: "S", variant: "default", dialog: true },
  keep: { label: "Keep for me", key: "K", variant: "outline" },
  edit: { label: "Edit", key: "E", variant: "outline" },
  use: { label: "Use proposal", variant: "default", dialog: true },
  keepCurrent: { label: "Keep current", variant: "outline" },
  retire: { label: "Retire", variant: "outline", dialog: true },
  restore: { label: "Restore", variant: "default" },
  verify: { label: "Verify", variant: "default" },
  approvePreview: { label: "Approve", variant: "default" },
  answer: { label: "Answer", variant: "outline" },
  keepBoth: { label: "Keep both", variant: "default" },
  mergeLater: { label: "Merge later", variant: "outline" },
} as const;
const actionOrder: ReviewAction[] = ["share", "use", "keep", "keepCurrent", "edit", "retire", "restore", "verify", "approvePreview", "answer", "keepBoth", "mergeLater"];
const changedOrder: ReviewAction[] = ["edit", "keep", "retire", "share"];
const editedActions: readonly ReviewAction[] = ["share", "keep"];
// An edit clears the rule's checks, and sharing needs checks that hold, so an
// edited rule is kept for you first. The server enforces the same rule.
const EDITED_SHARE_REASON = "Keep this correction for you first. Sharing needs its checks recorded.";

export function ReviewFocus({ card, repo, review, titleRef, leaving, live, onApplied, onHandled, home, expanded, href, detailHref, loadCard }: {
  card: MachineReviewCard;
  repo?: string;
  review: ReviewActions;
  live: boolean;
  titleRef?: RefObject<HTMLHeadingElement | null>;
  leaving: boolean;
  home?: boolean;
  expanded?: boolean;
  href?: string;
  detailHref?: string;
  loadCard?: () => Promise<MachineReviewCard>;
  onApplied: (result: ReviewApplied) => void;
  onHandled: () => void;
}) {
  const [draft, setDraft] = useState<ReviewDraft | null>(null);
  const [dialog, setDialog] = useState<ReviewDialogState | null>(null);
  const [dialogsReady, setDialogsReady] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [handled, setHandled] = useState<ReviewHandled | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const restoreEdit = useRef(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const moving = useRef(false);
  const active = useRef(false);
  const localTitle = useRef<HTMLHeadingElement>(null);
  const headingRef = titleRef ?? localTitle;
  const id = useId();
  const statusId = id + "-status";
  const invalidId = id + "-invalid";
  const write = useKnowledgeWrite();

  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (handled) nextButton.current?.focus();
  }, [handled]);
  useLayoutEffect(() => {
    if (!draft && restoreEdit.current) {
      restoreEdit.current = false;
      editButton.current?.focus();
    }
  }, [draft]);

  const status = write.status ?? (write.pending ? "Saving…" : loadingEdit ? "Opening the note…" : leaving ? "Moving to the next card…" : undefined);
  const invalid = draft && (!draft.claim.trim() || !draft.text.trim()) ? "Enter a claim and note text to save." : undefined;
  const changed = card.category === "changed" || !card.category && card.checkedByModel && !card.contradiction;
  const available = (changed && !draft ? changedOrder : actionOrder).filter(action =>
    card.actions.includes(action) && (draft ? editedActions.includes(action) : expanded
      || !(changed && action === "share" || !changed && action === "edit")));
  const choices = reviewChoices(card);
  function showDialog(next: ReviewDialogState) {
    setDialogsReady(true);
    setDialog(next);
  }

  function closeDialog() {
    setDialog(null);
    setError("");
  }

  function finalFocus() {
    if (moving.current) return false;
    return nextButton.current ?? (trigger.current?.isConnected ? trigger.current : headingRef.current ?? false);
  }

  function submit(request: MachineReviewActionRequest) {
    if (write.pending || moving.current || handled) return;
    setError("");
    void write.run((onRetry) => review.act(card.key, request, onRetry), (result) => {
      if (result.type === "applied") {
        if (active.current) {
          moving.current = true;
          setDialog(null);
          onApplied(result);
        }
        review.removeCompleted(card.key);
      } else if (!active.current) {
        return;
      } else if (result.type === "preview") {
        showDialog({ type: "preview", preview: result, request });
      } else {
        setDialog(null);
        setHandled(result);
      }
    }, (error) => {
      if (!active.current) return;
      if (reviewProblem(error, "STALE_PREVIEW")) setDialog(null);
      setError(knowledgeSaveError(error, "Couldn't save. Try again."));
    });
  }

  async function begin(action: ReviewAction, choice?: string) {
    if (card.disabled?.[action] || write.pending || loadingEdit || moving.current || leaving || handled || invalid || dialog) return;
    const focused = document.activeElement;
    trigger.current = focused instanceof HTMLElement ? focused : null;
    setError("");
    if (action === "edit") {
      if (loadCard) setLoadingEdit(true);
      try {
        const { claim, text, kind, scope } = loadCard ? await loadCard() : card;
        if (active.current) setDraft({ claim, text, kind, scope });
      } catch (error) {
        if (active.current) setError(knowledgeSaveError(error, "Couldn’t open the note. Try again."));
      } finally {
        if (active.current) setLoadingEdit(false);
      }
    } else if (action === "retire" || action === "use" && !live) {
      setReason("");
      showDialog({ type: action });
    } else {
      const edited = draft ? { ...draft, claim: draft.claim.trim(), text: draft.text.trim(), scope: scopePatterns(draft.scope) } : undefined;
      const expectedRevision = card.revision;
      if (edited && (action === "share" || action === "keep")) submit({ action: "edit", then: action, expectedRevision, edited });
      else submit({ action, expectedRevision, choice });
    }
  }

  function cancelEdit() {
    restoreEdit.current = true;
    setDraft(null);
    setError("");
  }

  const footer = (
    <div aria-label="Review actions" className={styles.actions} role="group">
      <div className={styles.actionRow}>
        <div className={styles.buttons}>
          {handled ? (
            <Button disabled={leaving} aria-describedby={leaving ? statusId : undefined} onClick={onHandled} ref={nextButton} type="button">
              Next <ArrowRight aria-hidden="true" />
            </Button>
          ) : (
            <>
              {available.flatMap((action) => {
                const control = actions[action];
                const key = !home && !draft && "key" in control ? control.key : undefined;
                const why = status ? statusId : invalid ? invalidId : card.disabled?.[action] ? id + "-" + action
                  : draft && action === "share" ? id + "-edited-share" : undefined;
                if (action === "approvePreview" && (!expanded || !card.diff)) return detailHref ? [
                  <Link className={styles.primaryLink} key={action} to={detailHref}>See changes</Link>,
                ] : [];
                const options = action === "answer" ? card.choices ?? [] : [{ key: "",
                  label: action === "use" || action === "keepCurrent" ? choices[action]
                    : action === "keep" && changed && !draft ? "Still true"
                    : card.category === "doubtful" && action === "keep" ? "Keep"
                    : card.category === "doubtful" && action === "retire" ? "Drop" : control.label,
                }];
                const variant = changed && !draft ? action === "edit" ? "default" : "outline"
                  : card.category === "doubtful" && action === "keep" ? "default" : control.variant;
                return options.map(option => (
                  <Button aria-describedby={why} aria-haspopup={"dialog" in control ? "dialog" : undefined} aria-keyshortcuts={key}
                    disabled={Boolean(why)} key={action + option.key} onClick={() => void begin(action, option.key || undefined)}
                    className={variant === "outline" ? styles.secondary : undefined}
                    ref={action === "edit" ? editButton : undefined} type="button" variant={variant}>
                    {option.label}
                  </Button>
                ));
              })}
              {draft && <Button aria-describedby={status ? statusId : undefined} disabled={Boolean(status)} onClick={cancelEdit} type="button" variant="ghost">Cancel</Button>}
            </>
          )}
        </div>
      </div>
      {status && !dialog && <p className={styles.actionNote} id={statusId} role="status">{status}</p>}
      {status && dialog && <span className={shared.srOnly} id={statusId}>{status}</span>}
      {invalid && <p className={styles.actionNote} id={invalidId}>{invalid}</p>}
      {draft && available.includes("share") && !card.disabled?.share && (
        <p className={styles.actionNote} id={id + "-edited-share"}>{EDITED_SHARE_REASON}</p>
      )}
      {available.map((action) => card.disabled?.[action] && (
        <p className={styles.actionNote} id={id + "-" + action} key={action}>{card.disabled[action]}</p>
      ))}
      {error && !dialog && <p className={styles.actionError} role="alert">{error}</p>}
      {dialogsReady && (
        <Suspense fallback={<p className={styles.actionNote} role="status">Opening confirmation…</p>}>
          <ReviewDialogs card={card} dialog={dialog} error={error} finalFocus={finalFocus} onCancel={closeDialog}
            onReason={setReason} onSubmit={submit} pending={write.pending} reason={reason} status={status} />
        </Suspense>
      )}
    </div>
  );

  return (
    <ReviewCard card={card} home={home} expanded={expanded} href={href} detailHref={detailHref} footer={footer} repo={repo} row={card} titleRef={headingRef}
      notice={handled && (
        <div className={styles.handled} role="status">
          <Info aria-hidden="true" /> Already handled in the terminal{handled.outcome ? " (" + handled.outcome + ")" : ""}
        </div>
      )}
    >
      {draft && !handled && (
        <Suspense fallback={<p className={styles.actionNote} role="status">Loading editor…</p>}>
          <ReviewEditor disabled={write.pending || leaving} draft={draft} onChange={setDraft} />
        </Suspense>
      )}
    </ReviewCard>
  );
}
