import { useId, useRef, type Ref } from "react";
import { Button } from "../components/primitives/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "../components/primitives/dialog";
import { KnowledgeEditFields } from "./knowledge-fields";
import { kindLabels, scopeLabel } from "./knowledge-labels";
import type { KnowledgeEdit, KnowledgeEditResult } from "./types";
import styles from "./knowledge-forms.module.css";

export type EditDraft = Omit<KnowledgeEdit, "confirmRevision">;
export type EditConflict = Extract<KnowledgeEditResult, { type: "conflict" }>;

export function KnowledgeEditor({ draft, onChange, onSave, onCancel, error, pending, status, saveRef, unavailable }: {
  draft: EditDraft;
  onChange: (draft: EditDraft) => void;
  onSave: () => void;
  onCancel: () => void;
  error?: string;
  pending?: boolean;
  status?: string;
  saveRef: Ref<HTMLButtonElement>;
  unavailable?: boolean;
}) {
  const saving = useId();
  const singleRule = useRef(draft.approveProposal && draft.oneLine === draft.text);
  return (
    <form className={`${styles.form} ${styles.editor}`} onSubmit={(event) => { event.preventDefault(); onSave(); }}>
      {unavailable && <p className={styles.error} role="alert">{draft.approveProposal ? "This suggestion was already handled." : "This item was removed."} Copy your changes before leaving this page.</p>}
      {draft.approveProposal && !unavailable && <p className={styles.help}>If you make changes, mex saves your version as a personal note. The original source and checks only apply to the original wording.</p>}
      <fieldset className={styles.form} disabled={pending}>
        <KnowledgeEditFields draft={draft} onChange={onChange} singleRule={singleRule.current} />
      </fieldset>
      {pending && <p id={saving} role="status">{status ?? "Saving…"}</p>}
      {error && !unavailable && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.formActions}>
        <Button aria-describedby={pending ? saving : undefined} disabled={pending} onClick={onCancel} type="button" variant="outline">{unavailable ? "Discard draft" : "Cancel"}</Button>
        {!unavailable && <Button aria-describedby={pending ? saving : undefined} disabled={pending} ref={saveRef} type="submit">{draft.approveProposal ? "Save and use" : "Save"}</Button>}
      </div>
    </form>
  );
}

export function KnowledgeConflictDialog({ conflict, finalFocus, pending, status, onCurrent, onKeep, onEditAgain }: {
  conflict: EditConflict | null;
  pending?: boolean;
  status?: string;
  finalFocus: () => HTMLElement | false;
  onCurrent: () => void;
  onKeep: () => void;
  onEditAgain: () => void;
}) {
  const editAgain = useRef<HTMLButtonElement>(null);
  const saving = useId();
  const versions = conflict ? [
    { label: "Current item", item: conflict.current },
    { label: "Your edit", item: conflict.attempted },
  ] : [];
  return (
    <Dialog open={conflict !== null} onOpenChange={(open) => { if (!open && !pending) onEditAgain(); }}>
      <DialogContent className={`${styles.dialog} ${styles.wideDialog}`} finalFocus={finalFocus} initialFocus={editAgain} showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>This item changed since you opened it</DialogTitle>
          <DialogDescription>Choose which version to keep, or go back and revise your edit.</DialogDescription>
        </DialogHeader>
        <div className={styles.versions}>
          {versions.map(({ label, item }) => (
            <div className={styles.version} key={label}>
              <h3>{label}</h3>
              <strong>{item.oneLine}</strong>
              <p className={styles.versionMeta}>{kindLabels[item.kind]} · {scopeLabel(item.scope)}</p>
              <p className={styles.versionText}>{item.text}</p>
            </div>
          ))}
        </div>
        {pending && <p id={saving} role="status">{status ?? "Saving…"}</p>}
        <DialogFooter className={styles.dialogFooter}>
          <Button aria-describedby={pending ? saving : undefined} disabled={pending} onClick={onCurrent} type="button" variant="outline">Reload</Button>
          <Button aria-describedby={pending ? saving : undefined} disabled={pending} onClick={onEditAgain} ref={editAgain} type="button" variant="outline">Edit again</Button>
          <Button aria-describedby={pending ? saving : undefined} disabled={pending} onClick={onKeep} type="button">Keep mine</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
