import type { RecentFinding } from "./recent-decisions.js";

let sentences: Intl.Segmenter | undefined;
const disposition = /^(?:(?:the|this|that) )?(?:pull request|merge request|PR|MR)(?: #(\d+))? (?:(?:was|got|has been|had been|later|eventually|ultimately|then|subsequently) )*(?:closed|merged|rejected|declined) (?:as|for|because(?: of)?|due to) (.+)$/iu;

function terms(text: string): string[] {
  return (text.toLowerCase().match(/[a-z]{4,}/gu) ?? []).map(word => word.replace(/(?:ing|ed|s)$/u, ""));
}

// A PR's state supplies the outcome, not its cause. The writer also
// sees comments it did not cite. Omit a standalone disposition sentence
// only when none of its reason is traceable to any cited passage.
export function citedRecentReason(item: RecentFinding): RecentFinding {
  if (!item.why || !/\b(?:closed|merged|rejected|declined)\b/iu.test(item.why)) return item;
  sentences ??= new Intl.Segmenter("en", { granularity: "sentence" });
  const last = [...sentences.segment(item.why)].at(-1);
  if (!last) return item;
  const event = disposition.exec(last.segment.trim());
  if (!event || /[\x60;]|\b(?:if|unless|except|only|until|must|should|before|when|instead|but)\b/iu.test(event[2]!)) return item;
  const sources = item.citations.map(c => c.source);
  const pull = sources[0]?.pull;
  if (!pull || event[1] && Number(event[1]) !== pull || !sources.every(s => s.cite && s.pull === pull && s.hash
    && (s.kind === "merged" || s.kind === "closed"))) return item;
  const reason = terms(event[2]!);
  if (!reason.length) return item;
  const evidence = new Set(sources.flatMap(s => terms(s.text)));
  if (reason.some(term => evidence.has(term))) return item;
  return { ...item, why: item.why.slice(0, last.index).trimEnd() };
}
