import { independentAction } from "./lesson-text.js";
import type { RecentFinding } from "./recent-decisions.js";

type Passage = { quote: string; text: string };
const firm = /\b(?:must|always|never|requires?|(?:is|are) required|mandatory|needs? to|should|please|we (?:decided|agreed|chose)|(?:can|could|would) you)\b/iu;
const tentative = /\b(?:in theory|(?:what|how) about \w+ing|maybe (?:better|we could)|perhaps we could|would(?:n['’]t)? (?:it )?be better|(?:is|seems like) a good idea|might be worth|I would (?:leave|suggest|prefer))\b/iu;
const forms = new Map(Object.entries({ put: "putting", keep: "keeping", use: "using", look: "looking", let: "letting",
  move: "moving", add: "adding", split: "splitting", check: "checking", make: "making", try: "trying" }));
const prose = (text: string) => text.replace(/\x60[^\x60]*\x60/gu, " ");

// A reviewer can qualify a remedy just before the excerpt that names
// the problem. Require the same paragraph and shared subject matter.
// Never infer a suggestion from an unrelated aside or another comment.
function suggestedInContext(claim: string, passage: Passage) {
  if (tentative.test(prose(passage.quote))) return true;
  const at = passage.text.indexOf(passage.quote);
  if (at < 0 || at !== passage.text.lastIndexOf(passage.quote)) return false;
  const before = prose(passage.text.slice(Math.max(0, at - 360), at).split(/\n\s*\n/u).at(-1)!);
  const clause = /\bin theory\b([^.!?\n]+)[.!?][^.!?\n]*$/iu.exec(before)?.[1];
  if (!clause) return false;
  const tokens = (s: string) => new Set(s.toLowerCase().match(/[a-z]{5,}/gu));
  const proposed = tokens(prose(claim).replace(/^.*?,\s+/u, ""));
  return [...tokens(clause)].filter(word => !/^(?:could|might|would|other|about|using|which|there|their|these|those|where|without|instead)$/u.test(word)
    && proposed.has(word)).length >= 2;
}

export function explanatoryReason(text: string) {
  const plain = prose(text);
  return /^This \w+ /u.test(plain) && !firm.test(plain)
    && !/[;!?\n]|\.\s|\b(?:please|avoid|prefer|only|unless|ensure|remember|ought|need|should|must|never|always)\b/iu.test(plain);
}

// A question mark by itself is not evidence of uncertainty. Preserve
// direct requests, mixed support and any second independent obligation.
function suggest(claim: string, passages: Passage[], recent = false): string {
  if (!passages.length || !passages.every(p => !firm.test(prose(p.text))
    && (recent ? tentative.test(prose(p.text)) : suggestedInContext(claim, p)))) return claim;
  const parts = /^((?:(?:When|If|For|In) [^,;]+, )?)([a-z]+) (.+)$/iu.exec(claim);
  if (!parts || !/^(?:[^\x60]*\x60[^\x60]+\x60)*[^\x60]*$/u.test(parts[1]!) || /\\\x60/u.test(claim)) return claim;
  const [, prefix, verb, rest] = parts;
  const ing = forms.get(verb!.toLowerCase());
  const tail = prose(rest!);
  if (!ing || firm.test(tail) || /[;!?]|\.\s+[A-Z]/u.test(tail)
    || tail.split(/\b(?:and|then|or)\s+/iu).slice(1).some(part =>
      independentAction(part.trim()) || /^(?:\w+ly )?(?:do|look|try)\b/iu.test(part.trim()))) return claim;
  return prefix + (prefix || recent ? "consider " : "Consider ") + ing + " " + rest;
}

export function reviewAdvice(claim: string, passages: Passage[]) {
  return suggest(claim, passages);
}

// An objection and a proposed remedy can have different levels of
// support, especially in a closed pull. Keep the objection verbatim.
// Require independent references to the proposed action in each source.
export function recentAdvice(item: RecentFinding): RecentFinding {
  const pieces = item.for_agent.split("; ");
  if (pieces.length !== 2 || /\x60[^\x60]*; [^\x60]*\x60|\\\x60/u.test(item.for_agent)
    || !/^(?:.*?, )?(?:do not|don['’]t|avoid|never) /iu.test(pieces[0]!)) return item;
  const citations = item.citations;
  const sources = citations.map(c => c.source);
  if (new Set(sources.map(s => s.node)).size < 2 || new Set(sources.map(s => s.pull)).size !== 1
    || citations.some(({ source: s, quote }) => s.kind !== "closed" || s.where !== "thread" || !s.node || !s.hash
      || !s.cite || !s.pull || !s.writeVerified || !quote || !s.text.includes(quote))) return item;
  const words = (text: string) => new Set(prose(text).toLowerCase().match(/[a-z]{5,}/gu));
  const vocab = sources.map(s => words(s.text));
  if (![...words(pieces[1]!)].some(word => vocab.every(set => set.has(word)))) return item;
  const suggestion = suggest(pieces[1]!, sources.map(s => ({ quote: s.text, text: s.text })), true);
  const line = pieces[0] + "; " + suggestion;
  if (line === item.for_agent || line.length > 240) return item;
  return { ...item, for_agent: line, headline: "Review suggestion", why: firm.test(item.why) ? "" : item.why };
}
