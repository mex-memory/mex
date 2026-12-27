import { FOLDER_MIRROR_LABEL } from "../knowledge/folder-mirror.js";
import type { Proposal } from "../knowledge/gate.js";
import { mirrorFolders, mirrorGroups, type MirrorGroup } from "../repo-start/history/mirrors.js";
import { hasGeneratedMarker } from "../repo-start/history/mine.js";
import { command, type PinnedTree } from "./git.js";
import type { HistorySample } from "./history-sample.js";
import type { LearningPlan } from "./plan.js";
import { parsePracticeCheck, uncheckedPractice } from "./practice.js";

export const MIRROR_SETTING = "learning.deep.mirrors";
const WITNESS_LIMIT = 1024;

export async function readMirrorGroups(tree: PinnedTree, history: HistorySample): Promise<{ groups: MirrorGroup[]; complete: boolean }> {
  const headTime = Number((await command(tree.root, "git", ["show", "-s", "--format=%ct", tree.head]))?.trim());
  if (!history.complete || !Number.isSafeInteger(headTime) || headTime <= 0) return { groups: [], complete: false };
  const { commits, generated } = history;
  const candidates = mirrorFolders(commits, tree.paths(), headTime, generated);
  const paths = [...new Set(candidates.flatMap(pair => pair.files))];
  if (!paths.length) return { groups: [], complete: true };
  // Only read blobs that could support a rule. Withhold unread witnesses and
  // leave old entries alone if the scan cannot account for them.
  const verified = new Set<string>(), excluded = new Set(generated), read = new Map<string, string>();
  const wanted = paths.slice(0, WITNESS_LIMIT);
  let complete = wanted.length === paths.length;
  for (let offset = 0; offset < wanted.length; offset += 32) {
    const batch = wanted.slice(offset, offset + 32);
    const texts = await tree.readMany(batch);
    for (const [index, path] of batch.entries()) {
      const text = texts[index];
      if (text === undefined) complete = false;
      else if (hasGeneratedMarker(text.slice(0, 1024))) excluded.add(path);
      else { verified.add(path); read.set(path, text); }
    }
  }
  const pairs = mirrorFolders(commits, tree.paths(), headTime, excluded, verified).filter(pair => twinSimilarity(pair.twins, read) >= MIN_TWIN_SIMILARITY);
  return { groups: mirrorGroups(pairs, commits), complete };
}

/**
 * Twins in a real mirror are the same content in another form: a translated page, the same
 * provider for another database, the sync copy of an async client. Folders that only share
 * file names across layers (a controller and its model, a store and its tables) do not.
 * Measured on the dev repos: mirrors 0.41–0.91, layer pairs 0.11–0.31.
 */
export const MIN_TWIN_SIMILARITY = 0.4;

function words(text: string): Set<string> {
  return new Set((text.match(/[A-Za-z_][A-Za-z0-9_]{2,}/gu) ?? []).map(word => word.toLowerCase()));
}

/** Median word-set (Jaccard) similarity over the twins whose text was read; 0 when none was. */
export function twinSimilarity(twins: ReadonlyArray<readonly [string, string]>, texts: ReadonlyMap<string, string>): number {
  const scores: number[] = [];
  for (const [a, b] of twins) {
    const x = texts.get(a), y = texts.get(b);
    if (x === undefined || y === undefined) continue;
    const left = words(x), right = words(y);
    let shared = 0;
    for (const word of left) if (right.has(word)) shared++;
    const union = left.size + right.size - shared;
    scores.push(union ? shared / union : 1);
  }
  if (!scores.length) return 0;
  scores.sort((p, q) => p - q);
  return scores[Math.floor(scores.length / 2)]!;
}

function joinNames(names: string[]): string {
  return names.length === 2 ? names.join(" and ") : names.slice(0, -1).join(", ") + ", and " + names.at(-1);
}

export function mirrorProposal(group: MirrorGroup, plan: Pick<LearningPlan, "origin">): Proposal | undefined {
  const roots = [...group.roots].sort();
  // Keep the roots literal in both the displayed text and the native globs.
  if (roots.some(root => !/^[\w.@+-]+(?:\/[\w.@+-]+)*$/u.test(root) || root.length > 150)) return undefined;
  const scope = roots.map(root => root + "/**");
  const names = joinNames(roots.map(root => "`" + root + "/`"));
  const extensions = group.extensions.filter(ext => /^\.[\w-]+$/u.test(ext));
  const suffix = extensions.length ? " (" + extensions.map(ext => "`" + ext + "`").join(", ") + ")" : "";
  const commits = group.commits.length;
  const text = "Many files in " + names + " have a twin at the same relative path in the other folder" + (roots.length === 2 ? "" : "s") + suffix
    + ", and the team changed both together in " + commits + " commits. When you change a file that has a twin, check the twin and make the matching change there too, adapted to that folder. Files without a twin need nothing.";
  if (text.length > 1024 || scope.length > 32) return undefined;
  const practice = parsePracticeCheck({ form: "co-change", when: scope[0], also: scope.slice(1) });
  return { producer: "learn-deeper", key: JSON.stringify([plan.origin, "folder-mirror", roots]), kind: "rule", text, oneLine: text,
    source: { type: "mined", ref: group.commits[0]! }, evidenceClass: "mined", evidence: group.commits.slice(0, 32),
    anchors: { scope, when: [{ type: "hand-in", match: "literal", pattern: "hand-in" }] },
    checks: scope.map(glob => ({ kind: "scope", role: "complete", target: { glob } })),
    model: "none", label: FOLDER_MIRROR_LABEL + "from " + group.commits.length + " commits", practice: uncheckedPractice(practice) };
}
