import { KNOWLEDGE_LIMITS } from "../knowledge/contract.js";
import { safePath, safeRaw } from "./harvest/evidence.js";
import { completeInstructionParagraph, squash } from "./lesson-text.js";
import { handInProcessRule } from "./practice.js";
import type { GateRule } from "./norm-gate.js";
import type { ProofResult } from "./prove.js";
import type { WriterEntry } from "./write.js";

// A document instruction can need several independent passages. Unlike votes
// from reviewers, they are not interchangeable. A surviving passage must not
// silently carry an action that depended on another one removed during proof.
export function documentSupport(entry: WriterEntry, proof: ProofResult): Pick<GateRule, "support" | "documentPaths"> | undefined {
  const required = entry.clauses[0]?.quotes;
  if (!required?.length || proof.cluster.source !== "docs" || proof.claim !== entry.claim) return;
  const members = new Map(proof.cluster.members.map(({ candidate }) => [candidate.id, candidate]));
  const support: string[] = [], documentPaths: string[] = [];
  let bytes = 0;
  for (const { id, quote } of required) {
    const doc = members.get(id);
    const checked = proof.quotes.find(item => item.id === id && squash(item.quote).includes(squash(quote)));
    if (!checked || doc?.kind !== "doc" || !safePath(doc.path)) return;
    const exact = squash(checked.quote);
    if (!exact || safeRaw(exact) !== exact || !squash(doc.text).includes(exact)
      || exact.split(" ").length > KNOWLEDGE_LIMITS.sourceQuoteWords) return;
    if (support.some((previous, i) => previous === exact && documentPaths[i] === doc.path)) continue;
    // The gate deduplicates by text and never truncates a quote. Do not let
    // two different documents with the same excerpt lose their attribution.
    bytes += Buffer.byteLength(exact);
    if (support.includes(exact) || support.length >= 4 || bytes > 1_800) return;
    support.push(exact);
    documentPaths.push(doc.path);
  }
  return { support, documentPaths };
}

// Ordinary proof must already have accepted the primary instruction on
// its own. Restore only its complete preceding context for the semantic
// gate and persisted source checks. No new claim or reason is inferred.
export function withDocumentContext(entry: WriterEntry, proof: ProofResult): ProofResult {
  const required = entry.clauses[0]?.quotes, primary = proof.quotes[0];
  if (proof.cluster.source !== "docs" || proof.cluster.members.length !== 1 || proof.dropped || proof.failures.length
    || entry.route !== "code-rule" || entry.when.length || entry.check || entry.follow || proof.lint
    || handInProcessRule({ learned: true, kind: entry.kind, oneLine: entry.claim })
    || !required || proof.quotes.length !== 1 || !primary || primary.id !== required[0]?.id
    || primary.quote !== required[0]?.quote) return proof;
  const doc = proof.cluster.members[0]!.candidate;
  if (doc.kind !== "doc" || doc.document?.consumerUsage || required.some(q => q.id !== doc.id)
    || !completeInstructionParagraph(doc.text, required.map(q => q.quote), entry.claim)) return proof;
  const complete = { ...proof, quotes: [...required] };
  return documentSupport(entry, complete) ? complete : proof;
}
