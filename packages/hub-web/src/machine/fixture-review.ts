import type { FixtureReviewQueue } from "./types";
import { useRef, useState } from "react";
import {
  MachineReviewActionRequestSchema,
  type MachineReviewActionRequest, type MachineReviewActionResponse, type MachineReviewCard,
} from "@mex/hub-contracts/machine";
import { HubProblemError } from "./api";
import { reviewSnapshot } from "./fixture-review-data";
import { teamFile, unifiedDiff, type FixtureKnowledge } from "./fixture-knowledge";
import type { FixtureVariant } from "./fixtures";
import { retryKnowledgeBusy } from "./knowledge-write-state";
import type { KnowledgeDetail, ReviewDraft, ReviewHandled, ReviewPreview, ReviewWritePreview } from "./types";

const busy = new HubProblemError(503, {
  title: "MEX is busy.", code: "MEX_BUSY", status: 503, detail: "MEX is busy. Try again in a moment.", requestId: "review-fixture",
});
const stale = new HubProblemError(409, {
  title: "Review inputs changed.", code: "STALE_PREVIEW", status: 409,
  detail: "Review inputs changed. Open the preview again.", requestId: "review-fixture",
});

function reviewNote(card: MachineReviewCard, fields: ReviewDraft, at: string): KnowledgeDetail {
  const id = "mx_" + card.cardId.replaceAll("-", "");
  const checkout = card.sources.checkouts[0];
  const audience = "onlyYou";
  return {
    id, repoId: card.repoId, audience, key: [card.repoId, audience, id].join(":"),
    oneLine: fields.claim, kind: fields.kind, scope: fields.scope, text: fields.text,
    revision: "review-" + at, status: "notChecked",
    source: { type: "note", at, via: "hub", edited: fields !== card },
    checkout, lastUsedAt: null, checks: [], useCount30Days: 0, history: [{ type: "added", at }],
  };
}

export function useFixtureReview(
  initial: FixtureReviewQueue | undefined, knowledge: FixtureKnowledge, variant: FixtureVariant,
): ReviewPreview {
  const [queue, setQueue] = useState(initial);
  const current = useRef(initial);
  const completed = useRef(new Map<string, ReviewHandled>());
  const sequence = useRef(0);
  const previews = useRef(new Map<string, { signature: string; preview: ReviewWritePreview; at: string }>());
  const busyAttempts = useRef(variant === "review-busy" ? 2 : 0);

  function remove(key: string) {
    if (!current.current) return;
    const next = reviewSnapshot(current.current.cards.filter((card) => card.key !== key), current.current.updatingSince);
    next.answered = current.current.answered;
    previews.current.delete(key);
    current.current = next;
    setQueue(next);
  }

  function perform(key: string, draft: MachineReviewActionRequest): MachineReviewActionResponse {
    const card = current.current?.cards.find((card) => card.key === key);
    const previous = completed.current.get(key);
    if (!card || previous) return previous ?? { type: "alreadyHandled" };

    const { action: requested, then, expectedRevision, previewRevision, reason, edited } = MachineReviewActionRequestSchema.parse(draft);
    const action = requested === "edit" ? then : requested;
    if (expectedRevision !== card.revision) throw stale;
    if (!action) throw new Error("Choose where to keep the edit.");
    if (!card.actions.includes(action) || card.disabled?.[action]) {
      throw new Error(card.disabled?.[action] ?? "This action isn't available for this card.");
    }
    if (variant === "review-handled" || variant === "review-handled-unknown") {
      const handled: ReviewHandled = { type: "alreadyHandled", outcome: variant === "review-handled" ? "Kept" : undefined };
      completed.current.set(key, handled);
      return handled;
    }
    if (busyAttempts.current > 0) {
      busyAttempts.current--;
      throw busy;
    }

    const retired = action === "retire" && card.retireTarget ? knowledge.getDetail(card.retireTarget.key) : undefined;
    if (action === "retire" && !retired) throw stale;

    const pending = previews.current.get(key);
    const at = previewRevision && pending ? pending.at : new Date().toISOString();
    const note = reviewNote(card, edited ?? card, at);
    if (retired?.source.type === "team") {
      const { path, checkout } = retired.source;
      const before = teamFile(retired);
      const after = teamFile(retired, at, reason);
      const signature = JSON.stringify([action, expectedRevision, retired.revision, path, checkout, after]);
      if (!previewRevision) {
        const preview: ReviewWritePreview = {
          type: "preview", path, checkout, checks: [], diff: unifiedDiff(path, before, after), revision: "preview-" + ++sequence.current,
        };
        previews.current.set(key, { signature, preview, at });
        return preview;
      }
      if (pending?.preview.revision !== previewRevision || pending.signature !== signature) throw stale;
    }

    const currentNotes = card.contradiction?.current ?? [];
    const finish = (outcome: "kept" | "used" | "keptCurrent" | "retired", toast: string, knowledgeKey = note.key) => {
      const word = outcome === "used" ? "Used" : outcome === "kept" ? "Kept" : undefined;
      completed.current.set(key, { type: "alreadyHandled", outcome: word });
      if (current.current) {
        const choice = outcome === "keptCurrent" ? "Kept the old one" : outcome === "retired" ? "Retired" : word ?? toast;
        const items = [{ id: card.cardId, repoId: card.repoId, at, choice, claim: card.claim, knowledgeKey }, ...(current.current.answered?.items ?? [])];
        current.current = { ...current.current, answered: { total: items.length, items } };
      }
      return { type: "applied" as const, outcome, toast, knowledgeKey };
    };

    switch (action) {
      case "keep":
        knowledge.applyReview(at, note);
        return finish("kept", "Kept for you");
      case "keepCurrent":
        return finish("keptCurrent", "Kept your current notes. The proposal was dismissed.", currentNotes[0].key);
      case "use": {
        const keys = currentNotes.map(({ key }) => key);
        knowledge.applyReview(at, note, keys);
        return finish("used", "Proposal used; " + keys.length + (keys.length === 1 ? " note retired" : " notes retired"));
      }
      case "retire":
        if (!retired) throw stale;
        knowledge.applyReview(at, undefined, [retired.key]);
        return finish("retired", "Moved to Forgotten", retired.key);
      default: throw new Error("This action isn’t available on the sample card.");
    }
  }

  return {
    queue,
    act: (key, request, onRetry) => retryKnowledgeBusy(() => perform(key, request), onRetry),
    removeCompleted: (key) => { if (completed.current.has(key)) remove(key); },
  };
}
