import type { PinnedTree } from "./git.js";
import { PR_BYTES, safePath, safeRaw } from "./harvest/evidence.js";
import type { Candidate } from "./harvest/types.js";
import { isProductionPath } from "./production-path.js";
import { findQuote, type Observation } from "./triage.js";

type Site = { file: string; terms: string[] };
export interface LocalChoice { text: string; sites: Site[] }
export type LocalChoices = ReadonlyMap<string, LocalChoice>;

function mentions(text: string, term: string): boolean {
  // Terms come from the identifier-only expression below.
  return new RegExp("(?<![\\w$])" + term.replace(/[.]/gu, "\\.") + "(?![\\w$])", "u").test(text);
}

function specific(terms: string[]): boolean {
  return terms.length >= 2 && terms.some(term => /[a-z][A-Z]|_\w/u.test(term));
}

// Names in separate declarations (especially interface stubs) do not locate
// a decision. Look for a short assignment or call mentioning both together.
// This limits where a suggestion can appear. It never proves the policy.
function connectedTerms(code: string, terms: string[]): string[] | undefined {
  for (const raw of code.split(/\r?\n/u)) {
    if (raw.length > 300 || /^\s*(?:[/#*]|<!--)/u.test(raw)) continue;
    const line = raw.split(/\/\/|\/\*|#|;/u, 1)[0]!;
    if (!/[=:(]/u.test(line) || /["'\x60]/u.test(line)) continue;
    const named = terms.filter(term => mentions(line, term));
    if (specific(named)) return named;
  }
}

function sourceFor(item: Observation, current?: Candidate) {
  const { source, pull, scope } = item;
  if (item.sourceKind !== "pr-text" || item.stated_as_rule || !pull || item.response === "disputed"
    || scope === "repo" || item.kind === "process" || !source.node) return;
  // Only the harvest's write-verified human author can produce this line. The
  // raw hash covers the original body, not our sanitized rendering of it.
  if (!current || current.kind !== "pr-text" || current.prState !== "merged" || current.pull !== pull
    || current.hash !== source.hash || current.link !== source.link || !current.nodeIds.includes(source.node)
    || current.lines?.length !== 1 || current.prText !== current.text) return;
  const [line] = current.lines, text = current.text;
  if (line?.role !== "maintainer (PR author)" || line.id !== source.node || line.text !== text
    || Buffer.byteLength(text) >= PR_BYTES - 8 || safeRaw(text) !== text || !findQuote(text, item.quote, true)) return;
  const terms = [...new Set([...text.matchAll(/\x60([a-zA-Z_][\w.]*)(?:\(\))?\x60/gu)]
    .map(hit => hit[1]!).filter(term => term.length >= 4 && term.length <= 64 && mentions(item.norm, term)))];
  if (!specific(terms)) return;
  const files = [...new Set(current.changedPaths)].filter(path => safePath(path) && isProductionPath(path)
    && !/[*?{}\[\]]/u.test(path) && scope.some(s => s === path || path.startsWith(s.replace(/\/$/u, "") + "/")));
  return { terms, text, files };
}

/** Restore the author's context only when an observed choice has a second
 * anchor in today's code. This offers evidence to the writer, never a rule. */
export async function localChoices(items: readonly Observation[], candidates: ReadonlyMap<string, Candidate>,
  tree: Pick<PinnedTree, "paths" | "readMany">): Promise<LocalChoices> {
  const choices = new Map<string, LocalChoice>();
  const paths = new Set(tree.paths());
  let remaining = 64;
  for (const item of items) {
    const source = sourceFor(item, candidates.get(item.source.id));
    if (!source) continue;
    const { terms, text } = source;
    const files = source.files.filter(file => paths.has(file));
    if (!files.length || files.length > Math.min(16, remaining)) continue;
    remaining -= files.length;
    const blobs = await tree.readMany(files);
    const sites: Site[] = [];
    for (const [i, file] of files.entries()) {
      const code = blobs[i];
      if (!code || code.length > 96_000) continue;
      const present = connectedTerms(code, terms);
      if (present) sites.push({ file, terms: present });
    }
    if (sites.length && sites.length <= 8) choices.set(item.id, { text, sites });
    if (!remaining || choices.size >= 8) break;
  }
  return choices;
}

export function localCitation(choice: LocalChoice, claim: string, quote: string, scope: string[]): string | undefined {
  if (!scope.length || new Set(scope).size !== scope.length || !quote.trim() || quote.trim().split(/\s+/u).length > 25) return;
  const cited = findQuote(choice.text, quote, true);
  if (!cited || safeRaw(cited) !== cited) return;
  for (const file of scope) {
    const site = choice.sites.find(site => site.file === file);
    const named = site?.terms.filter(term => mentions(claim, term)) ?? [];
    if (!specific(named) || !named.some(term => mentions(cited, term))) return;
  }
  return cited;
}
