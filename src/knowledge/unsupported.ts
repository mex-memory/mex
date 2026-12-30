import type { KnowledgeEntry } from "./entry.js";
import { ownsEntryId, producer, producerEntryId } from "./producers.js";

/** Shown when an automatic reader withholds an old unsupported code-fact. */
export const UNSUPPORTED_INFERENCE_REASON =
  "Withheld. This automatic code-fact is not a supported inference. A person can still inspect it by id.";

const codeFacts = producer("code-facts");

function automaticCodeFact(entry: KnowledgeEntry): boolean {
  const { id, source, evidence } = entry.mex;
  if (source.type === "person" || evidence === "person") return false;
  if (source.producer && source.producer !== "code-facts") return false;
  if (!source.producer && !ownsEntryId(id, codeFacts)) return false;
  return evidence === "mined";
}

function followMatch(entry: KnowledgeEntry): boolean {
  const { id, kind, source, when } = entry.mex;
  if (kind !== "procedure" || source.type !== "docs" || !when) return false;
  return when.some(trigger => trigger.type === "file" && !!trigger.pattern
    && id === producerEntryId("code-facts", `follow\n${source.ref}\n${trigger.pattern}`));
}

function historyMatch(entry: KnowledgeEntry): boolean {
  const { id, kind, source } = entry.mex;
  return kind === "pitfall" && source.type === "mined"
    && id === producerEntryId("code-facts", `generated\nhistory\n${source.ref}`);
}

/**
 * True when this stored entry is an old automatic docs follow-up or
 * history-only generated pitfall. Identity is the producer id of the original
 * proposal key, plus compatible mined evidence. Person edits, changeset
 * config, explicit generated markers, and unrelated same-target claims stay.
 */
export function isUnsupportedInference(entry: KnowledgeEntry): boolean {
  return automaticCodeFact(entry) && (followMatch(entry) || historyMatch(entry));
}

export function unsupportedInferenceReason(entry: KnowledgeEntry): string | undefined {
  return isUnsupportedInference(entry) ? UNSUPPORTED_INFERENCE_REASON : undefined;
}
