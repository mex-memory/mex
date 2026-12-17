import type { KnowledgeEntry } from "./entry.js";

export const FOLDER_MIRROR_LABEL = "Mined folder mirrors ";

/** Reserved label for the folder-mirror rules refreshed from pinned history. */
export function isMirrorRule({ mex }: KnowledgeEntry): boolean {
  return mex.kind === "rule" && mex.source.producer === "learn-deeper" && mex.source.type === "mined"
    && mex.source.label?.startsWith(FOLDER_MIRROR_LABEL) === true;
}
