import type { KnowledgeEntry } from "./entry.js";

export const RECENT_DECISION_LABEL = "Recent decision. ";
export const RECENT_QUOTE_CHARS = 400;

/** Reserved label on quote-checked snapshots published by deep analysis. */
export function isRecentDecision({ mex }: { mex: Pick<KnowledgeEntry["mex"], "kind" | "source"> }): boolean {
  return mex.kind === "decision" && mex.source.producer === "learn-deeper"
    && !!mex.source.label?.replace(/^Learned, trial\. /u, "").startsWith(RECENT_DECISION_LABEL);
}
