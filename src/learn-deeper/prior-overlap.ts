import type { KnowledgeEntry } from "../knowledge/entry.js";
import type { SourceRef } from "./coverage.js";
import type { Candidate } from "./harvest/types.js";
import type { EarlierNorm } from "./norm-writer.js";
import type { Observation } from "./triage.js";

interface Prior extends EarlierNorm {
  entry: KnowledgeEntry;
  proof?: { sources: SourceRef[] };
}

/** Score the whole bounded store before applying the prompt's space limit. */
export function overlappingPrior(prior: readonly Prior[], candidates: readonly Candidate[],
  observations: readonly Observation[]): EarlierNorm[] {
  const files = new Set<string>(), directories = new Set<string>(), symbols = new Set<string>(), sources = new Set<string>();
  const sourceKey = (ref: string) => /^https?:\/\//u.test(ref) ? ref.split(/[?#]/u, 1)[0]! : ref;
  const addFile = (file: string | undefined) => {
    if (!file || files.has(file)) return;
    files.add(file);
    for (let i = file.lastIndexOf("/"); i > 0; i = file.lastIndexOf("/", i - 1)) directories.add(file.slice(0, i));
  };
  for (const candidate of candidates) {
    addFile(candidate.path);
    for (const path of candidate.changedPaths ?? []) addFile(path);
    for (const region of [candidate.code?.before, candidate.code?.after, candidate.code?.head]) addFile(region?.path);
    for (const value of [candidate.id, candidate.link, ...candidate.nodeIds]) sources.add(sourceKey(value));
  }
  for (const { scope, source, norm } of observations) {
    if (scope !== "repo") for (const path of scope) addFile(path.replace(/\/\*\*$/u, ""));
    // Backticks name the symbol. Raw code is full of ordinary words, and those
    // would fill the list ahead of a real file match.
    for (const match of norm.matchAll(/`([^`]+)`/gu)) symbols.add(match[1]!);
    for (const value of [source.id, source.link, source.node]) if (value) sources.add(sourceKey(value));
  }

  const ranked = prior.flatMap(({ id, claim, refused, entry: { mex }, proof }) => {
    const paths = new Set<string>(), names = new Set<string>(), refs = new Set([mex.source.ref]);
    if (mex.fix) paths.add(mex.fix.path);
    for (const ref of proof?.sources ?? []) {
      refs.add(ref.id); refs.add(ref.link);
    }
    for (const check of mex.checks) {
      for (const path of Object.keys(check.files)) paths.add(path);
      if ("file" in check.target && check.target.file) paths.add(check.target.file);
      if ("symbol" in check.target) names.add(check.target.symbol);
      if ("url" in check.target) refs.add(check.target.url);
    }
    const source = [...refs].some(ref => sources.has(sourceKey(ref)));
    const symbol = [...names].some(name => symbols.has(name) || symbols.has(name.split(".").at(-1)!));
    const file = [...paths].some(path => files.has(path)) || files.has(mex.source.ref);
    const scope = mex.scope.some(path => files.has(path) || path.endsWith("/**") && directories.has(path.slice(0, -3)));
    const score = Number(source) * 8 + Number(symbol) * 4 + Number(file) * 2 + Number(scope);
    return score ? [{ id, claim, refused, score }] : [];
  }).sort((a, b) => b.score - a.score || Number(b.refused) - Number(a.refused) || a.id.localeCompare(b.id));
  const result: EarlierNorm[] = [], taken = new Set<string>();
  let bytes = 0;
  const take = ({ id, claim, refused }: EarlierNorm, limit: number) => {
    if (result.length >= limit || taken.has(id)) return;
    const row = { id, claim, refused };
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes + size > 32 << 10) return;
    result.push(row);
    taken.add(id);
    bytes += size;
  };
  for (const row of ranked) take(row, 200);
  // A rule can repeat an earlier claim without sharing a file or source.
  // Fill the room the old newest-first list had, so nothing it matched is lost.
  for (const row of prior) take(row, 128);
  return result;
}
