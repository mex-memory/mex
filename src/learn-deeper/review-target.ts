import { isSeq, parseDocument } from "yaml";
import { globToRegExp } from "../file-index/glob.js";
import { loadOxc, parseJs } from "../file-index/parse-js.js";
import { KNOWLEDGE_LIMITS } from "../knowledge/contract.js";
import { claimHash } from "../knowledge/state.js";
import { handInProcessRule } from "./practice.js";
import { explanatoryReason, reviewAdvice } from "./review-force.js";
import { lookupNames } from "./gate-evidence.js";
import type { PinnedTree } from "./git.js";
import { safePath, safeRaw } from "./harvest/evidence.js";
import type { Candidate } from "./harvest/types.js";
import type { Draft } from "./norm-writer.js";
import { maintainerLine } from "./pr-units.js";
import { isProductionPath } from "./production-path.js";

export type ReviewTarget = { review: "missing" | "configured" } | {
  file: string; identifier: string; symbols: string[]; claim?: string;
};

function cited(draft: Draft, sources: ReadonlyMap<string, Candidate>, citeLine = false) {
  return draft.support.observations.flatMap(item => {
    const current = sources.get(item.source.id);
    if (!current || current.prState !== "merged" || item.response === "disputed" || !item.pull || current.pull !== item.pull
      || current.kind !== item.sourceKind || !item.source.node
      || !current.nodeIds.includes(item.source.node)) return [];
    const line = current.lines?.find(line => line.id === item.source.node && maintainerLine(line)
      && (line.hash ?? current.hash) === item.source.hash && line.text.includes(item.quote));
    if (!line || item.source.link !== (citeLine ? line.link ?? current.link : current.link) || !item.quote || safeRaw(line.text) !== line.text) return [];
    return [{ quote: item.quote, text: line.text, path: line.path ?? current.path, current }];
  });
}

// This is a reason for review, never authority to infer the intended
// exception from the current value. Only inspect the reviewed top-level key.
function configured(text: string | undefined, name: string): boolean {
  if (!text || text.length > 256_000 || !text.includes(name)) return false;
  try {
    const doc = parseDocument(text, { logLevel: "silent" });
    if (doc.errors.length || doc.warnings.length) return false;
    const value = doc.get(name, true);
    return isSeq(value) && value.items.length > 0;
  } catch { return false; }
}

function quotedNames(text: string): string[] {
  return [...new Set([...text.matchAll(/\x60([A-Za-z]\w{5,79})(?:\(\))?\x60/gu)]
    .map(match => match[1]!).filter(name => /[a-z][A-Z]|[a-z]_[a-z]/u.test(name)))];
}

function mentions(text: string, identifier: string): boolean {
  return new RegExp("(?<![\\w$])" + identifier + "(?![\\w$])", "u").test(text);
}

// Require a call from each operation in the original quote. A string,
// comment or example in a nearby test is not an implementation site.
function callingSymbols(file: string, code: string, identifier: string, peers: string[]): string[] | undefined {
  const lang = /\.[cm]?tsx?$/u.test(file) ? (file.endsWith("tsx") ? "tsx" : "ts") : /\.[cm]?jsx?$/u.test(file) ? "js" : undefined;
  const parser = lang && loadOxc();
  if (!parser || !lang || peers.length > 6) return;
  const parsed = parseJs(file, code, lang, { sourceSpans: true });
  if (!parsed?.sourceSpans || parsed.error) return;
  const positions: number[] = [];
  try {
    const ast = parser.parseSync(file, code, { lang: lang === "js" ? "jsx" : lang });
    if (ast.errors.length) return;
    const pending: unknown[] = [...ast.program.body];
    while (pending.length) {
      const node = pending.pop();
      if (!node || typeof node !== "object") continue;
      const item = node as { type?: string; start?: number; callee?: {
        type: string; name?: string; computed?: boolean; property?: { name?: string }; object?: { type: string };
      } };
      const call = item.callee;
      if (item.type === "CallExpression" && typeof item.start === "number" &&
        (call?.type === "Identifier" && call.name === identifier || call?.type === "MemberExpression"
          && !call.computed && call.object?.type === "ThisExpression" && call.property?.name === identifier)) positions.push(item.start);
      for (const child of Object.values(node)) if (child && typeof child === "object") pending.push(child);
    }
  } catch { return; }
  const names: string[] = [];
  for (const peer of peers) {
    const matches = parsed.outline.flatMap((item, i) => item.name === peer && ["method", "function"].includes(item.kind) ? [i] : []);
    if (matches.length !== 1) return;
    const index = matches[0]!, span = parsed.sourceSpans[index];
    if (!span || !positions.some(pos => pos >= span.start && pos < span.end)) return;
    const parent = parsed.outline[index]!.parent;
    if (parent === undefined) names.push(peer);
    else {
      const owner = parsed.outline[parent];
      if (!owner || owner.parent !== undefined || !/^[A-Za-z_]\w*$/u.test(owner.name)) return;
      names.push(owner.name + "." + peer);
    }
  }
  return names;
}

// Restore an enumerated subject only when the entire predicate, including
// every condition, is identical. Do not synthesize a verb or an exception.
export function enumeratedClaim(claim: string, quote: string, peers: string[]): string | undefined {
  const match = /^((?:\x60\w+\x60,\s+)*\x60\w+\x60,? and \x60\w+\x60) (?:now )?(.+?)\.?$/u.exec(quote);
  if (!match || quotedNames(match[1]!).join(" ") !== peers.join(" ")) return;
  const predicate = match[2]!, assertion = claim.replace(/\.$/u, "");
  if (!assertion.endsWith(", " + predicate)) return;
  const prefix = assertion.slice(0, -predicate.length - 2);
  if (!/^In (?:every|any|all) [\w ,-]+$/u.test(prefix)
    || /\b(?:not|only|when|if|unless|except|before|after|until|while|without|where|during|for|with|that|which)\b/iu.test(prefix)) return;
  const narrowed = "In " + match[1] + ", " + predicate + ".";
  if (narrowed.length <= KNOWLEDGE_LIMITS.oneLineCharacters) return narrowed;
}

// A directory's continued existence cannot tell us whether a reviewed API
// survived, or whether a handler actually lives there. Share one bounded
// search across the window. Partial searches cannot establish uniqueness.
export async function reviewTargets(drafts: readonly Draft[], sources: ReadonlyMap<string, Candidate>,
  tree: PinnedTree): Promise<Map<string, ReviewTarget>> {
  const targets = new Map<string, ReviewTarget>();
  const requests: Array<{ key: string; name: string; removed: boolean; scope: string; files: string[]; peers: string[]; claim?: string }> = [];
  const configs: Array<{ key: string; name: string; path: string }> = [];
  for (const draft of drafts) {
    const { support, entry } = draft;
    if (support.source !== "review" || support.earlier || support.refused || draft.localContext || draft.requiresPattern
      || entry.route === "process-rule" || entry.follow?.length || entry.when.length || entry.scope.length !== 1) continue;
    const scope = entry.scope[0]!, key = support.key;
    const names = quotedNames(entry.claim);
    if (!names.length) continue;
    const evidence = cited(draft, sources);
    const banned = /\b(?:never|do not|don['’]t)\s+(?:add|set|configure)\s+\x60(\w+)\x60/iu.exec(entry.claim)?.[1];
    if (banned && names.includes(banned)) {
      const path = evidence.find(item => item.path && /\.ya?ml$/iu.test(item.path)
        && safePath(item.path) && tree.has(item.path) && globToRegExp(scope).test(item.path)
        && mentions(item.quote, banned))?.path;
      if (path && configs.length < 16) configs.push({ key, name: banned, path });
      continue;
    }
    if (requests.length >= 64 || !scope.endsWith("/**") || names.length !== 1
      || evidence.length !== 1 || support.observations.length !== 1 || draft.patternable
      || /\b(?:never|avoid|do not|don['’]t|replace|remove|delete|instead of|migrate|introduce|create|add)\b/iu.test(entry.claim)) continue;
    const { current, path, quote } = evidence[0]!, name = names[0]!;
    if (!mentions(quote, name)) continue;
    const removed = !!path && current.kind === "review-thread" && isProductionPath(path) && safePath(path)
      && globToRegExp(scope).test(path) && !tree.has(path);
    const peers = quotedNames(quote).filter(id => id !== name);
    if (removed || !path && current.kind === "conversation" && peers.length >= 2)
      requests.push({ key, name, removed, scope, files: current.changedPaths ?? [], peers,
        claim: enumeratedClaim(entry.claim, quote, peers) });
  }
  if (configs.length) {
    const contents = await tree.readMany(configs.map(c => c.path));
    configs.forEach(({ key, name }, index) => {
      if (configured(contents[index], name)) targets.set(key, { review: "configured" });
    });
  }
  if (!requests.length) return targets;
  const lookup = await lookupNames(tree, [...new Set(requests.map(q => q.name.toLowerCase()))]);
  if (!lookup.complete) return targets;
  const placements = requests.flatMap(q => {
    const hits = lookup.hits.get(q.name.toLowerCase()) ?? [];
    if (q.removed && !hits.length) targets.set(q.key, { review: "missing" });
    const file = hits[0]?.path;
    if (q.removed || hits.length !== 1 || !file || !isProductionPath(file) || /[*?{}\[\]]/u.test(file)
      || !q.files.includes(file) || globToRegExp(q.scope).test(file)) return [];
    return [{ ...q, file }];
  });
  if (!placements.length) return targets;
  const contents = await tree.readMany(placements.map(item => item.file));
  placements.forEach(({ key, file, name, peers, claim }, index) => {
    const code = contents[index];
    if (!code) return;
    const symbols = callingSymbols(file, code, name, peers);
    if (symbols) targets.set(key, { file, identifier: name, symbols, ...(claim ? { claim } : {}) });
  });
  return targets;
}


// Apply before ordinary proof. Never turn a suggestion into an edit
// pattern, a checklist, a hand-in rule or an update of an existing entry.
export function qualifyReviewDrafts(drafts: readonly Draft[], sources: ReadonlyMap<string, Candidate>,
  known: ReadonlySet<string>, retired: ReadonlySet<string>, targets: ReadonlyMap<string, ReviewTarget>,
  blocked?: (key: string) => boolean) {
  const keys = new Set(drafts.map(d => d.support.key));
  const excluded = new Set<string>();
  for (const draft of drafts) {
    const { support, entry } = draft;
    if (support.source !== "review" || support.earlier || support.refused || targets.has(support.key)
      || draft.localContext || draft.requiresPattern || draft.patternable || entry.route === "process-rule"
      || entry.when.length || entry.follow?.length || entry.alternatives?.length || entry.check || entry.lint || entry.fix
      || entry.clauses[0]?.text !== entry.claim || entry.clauses.length !== (entry.why ? 2 : 1)
      || entry.why && (entry.clauses[1]?.text !== entry.why || !explanatoryReason(entry.why))
      || handInProcessRule({ learned: true, kind: "rule", oneLine: entry.claim, when: entry.when })) continue;
    const old = claimHash(entry.claim);
    if (known.has(old) || retired.has(old)) continue;
    const evidence = cited(draft, sources, true);
    if (!evidence.length || evidence.length !== support.observations.length) continue;
    const claim = reviewAdvice(entry.claim, evidence);
    if (claim !== entry.claim) {
      const hash = claimHash(claim), key = hash.slice(7);
      // Never fall back to publishing the stronger original if the
      // suggestion is already known or refused. A removed entry can leave
      // just a producer id and a tombstone for a longer body.
      if (keys.has(key) || targets.has(key) || known.has(hash) || retired.has(hash)
        || blocked?.(support.key) || blocked?.(key)) {
        excluded.add(support.key);
        continue;
      }
      if (claim.length > Math.min(1000, KNOWLEDGE_LIMITS.oneLineCharacters)
        || handInProcessRule({ learned: true, kind: "rule", oneLine: claim })) continue;
      entry.clauses[0] = { ...entry.clauses[0]!, text: claim };
      entry.claim = claim;
      entry.cluster = support.key = key;
      keys.add(key);
    }
  }
  return excluded;
}
