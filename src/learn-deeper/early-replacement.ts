import { keepsRestrictions, RESTRICTION } from "./lesson-text.js";
import type { ProofResult } from "./prove.js";

// An explicit extension skips the new-rule gate. A narrower instruction cannot
// corroborate a broader one. Require the same proven area, and match any
// restriction against the original instruction or its actual source.
export function supportsEarlyRule(prior: { one_line: string; scope: string[]; source: { quote?: string } },
  proof: Pick<ProofResult, "claim" | "scope" | "quotes">): boolean {
  if (prior.scope.length !== proof.scope.length || prior.scope.some(path => !proof.scope.includes(path))) return false;
  const same = (text: string) => keepsRestrictions(prior.one_line, text)
    || !RESTRICTION.test(prior.one_line) && !RESTRICTION.test(text);
  const original = prior.source.quote;
  return same(proof.claim) && proof.quotes.every(({ quote }) => same(quote)
    || original !== undefined && keepsRestrictions(original, quote));
}
