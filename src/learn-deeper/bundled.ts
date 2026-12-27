/**
 * A gate verdict of drop-bundled means the norm joins several actions.
 * Split it into one action each and let the same gate judge the parts.
 * One attempt: a part that is still bundled, or a norm that cannot be split, is dropped.
 * No new model prompt. The sentence split matches the writer's.
 */
import { KNOWLEDGE_LIMITS } from "../knowledge/entry.js";
import { independentAction, statesAction, squash } from "./lesson-text.js";
import type { GateRule, GateVerdict } from "./norm-gate.js";
import type { Draft } from "./norm-writer.js";
import type { ProofResult } from "./prove.js";

const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
const generic = /^(?:pr|prs|ci|api|cli|http|https|url|json|readme|tests?|docs?|branch|code|repo|file|files)$/iu;
const reasonStart = /^(?:because|so|this|that|it|which|the reason)\b/iu;

function sentences(text: string): string[] {
  return [...segmenter.segment(squash(text))].map(item => item.segment.trim()).filter(Boolean);
}

function claimAndWhy(text: string): { claim: string; why: string } {
  const [claim = "", ...rest] = sentences(text);
  return { claim, why: rest.join(" ") };
}

/** A code literal, path, or symbol that tells two actions apart. Empty when the side names nothing specific. */
function specificToken(text: string): string {
  const tick = /`([^`\r\n]+)`/u.exec(text)?.[1]?.trim() ?? "";
  if (tick && tick.length >= 2 && !generic.test(tick)) return tick.toLowerCase();
  const path = /((?:[\w.-]+\/)+[\w.*-]+|[\w.-]+\.[A-Za-z0-9]{1,8})/u.exec(text)?.[1];
  if (path && !path.includes("..")) return path.toLowerCase();
  return /\b([a-z]+[A-Z][\w$]*|[A-Z][A-Za-z0-9]{2,})\b/u.exec(text)?.[1]?.toLowerCase() ?? "";
}

function splitConjunction(sentence: string, strict: boolean): string[] | undefined {
  if ((sentence.match(/`/gu) ?? []).length % 2 !== 0) return;
  const parts = sentence.split(/\s+;\s+|\s+\band\b\s+/iu).map(part => part.trim()).filter(Boolean);
  if (parts.length < 2 || !parts.every(part => strict ? independentAction(part) : statesAction(part, "rule"))) return;
  const keys = parts.map(specificToken);
  if (keys.some(key => !key) || new Set(keys).size < 2) return;
  return parts;
}

/** One string per action, or undefined when the text is still one action. */
export function splitBundledNorm(text: string, strict = true): string[] | undefined {
  const pieces = sentences(text);
  const groups: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (statesAction(piece, "rule") && !reasonStart.test(piece)) {
      if (current) groups.push(current.trim());
      current = piece;
    } else if (current) {
      current = `${current} ${piece}`;
    }
  }
  if (current) groups.push(current.trim());
  if (groups.length >= 2) return groups;
  return splitConjunction(groups[0] ?? pieces[0] ?? text, strict);
}

export interface BundledDraft {
  proof: ProofResult;
  draft: Draft;
  rule: GateRule;
}

/**
 * One draft per action. Each keeps the original sources. A part whose claim is
 * not an action, or is too long for the one-line field, is left out. Fewer than
 * two parts means the norm cannot be split.
 */
export function bundledDrafts(proof: ProofResult, draft: Draft, rule: GateRule, strict = true): BundledDraft[] | undefined {
  const parts = splitBundledNorm(rule.text, strict);
  if (!parts || parts.length < 2) return;
  const made: BundledDraft[] = [];
  for (const [index, text] of parts.entries()) {
    const { claim: original, why } = claimAndWhy(text);
    if (!original || !statesAction(original, draft.entry.kind)) continue;
    // A split checklist still has the same parent condition on *each* action.
    const claim = draft.conditionalChecklist && !/\b(?:if|when|where|as) applicable\b/iu.test(original)
      ? "If applicable, " + original.replace(/^[A-Z](?=[a-z])/u, first => first.toLowerCase()) : original;
    if (claim.length > KNOWLEDGE_LIMITS.oneLineCharacters) continue;
    const key = `${proof.cluster.key}:${index + 1}`;
    const support = { ...proof.cluster, key };
    const entry = { ...draft.entry, claim, why, cluster: key };
    made.push({
      proof: { ...proof, claim, reasons: why ? [why] : [], cluster: support, draft: entry },
      draft: { ...draft, entry, support },
      rule: { ...rule, id: key, text: why ? `${claim} ${why}` : claim },
    });
  }
  return made.length >= 2 ? made : undefined;
}

/** The repair gate's keep. Anything else, including another drop-bundled, is dropped. */
export function keptRepairs<T>(parts: readonly T[], verdicts: ReadonlyMap<string, GateVerdict | undefined>, id: (part: T) => string): T[] {
  return parts.filter(part => verdicts.get(id(part)) === "keep");
}
