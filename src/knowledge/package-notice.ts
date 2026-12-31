import { isLearnedEntry, type KnowledgeEntry } from "./entry.js";

// Reserved for deterministic locators. Other learned document rules are model-authored.
const confirmed = "Package migration notice";
export const PACKAGE_NOTICE_LABEL = "Learned, trial. " + confirmed;

export function isPackageNotice({ mex }: KnowledgeEntry): boolean {
  return mex.kind === "rule" && isLearnedEntry(mex) && mex.source.type === "docs" && !mex.source.model
    && (mex.source.label === PACKAGE_NOTICE_LABEL || mex.source.label === confirmed);
}

// Keep in step with the hook. A directory named client-v2 is not a release instruction.
export function practiceClaim(entry: KnowledgeEntry): string {
  const { one_line, source } = entry.mex;
  const prefix = "Package guidance · " + source.ref + "#L";
  return isPackageNotice(entry) && one_line.startsWith(prefix) ? one_line.slice(prefix.length) : one_line;
}
