import { posix } from "node:path";
import { isLockfile, isTestPath, PAIR_PARAMS, type Commit } from "./mine.js";

const RECENT_SECONDS = 180 * 86400;
const SUPPORT = 4;
// Share of commits changing a file that has a twin at head in which the twin changed too.
// Teams forget the second copy often; reviewers asking for it is the knowledge. 0.2 keeps
// the real dev pairs (doc trees, ORM/ODM, sync/async SDKs) and drops layer neighbours.
const MIN_SHARE = 0.2;
const MAX_GROUPS = 3;
// Allow a handful of same-name copies. Eight directories makes the basename
// weak evidence of a relationship, even if the copies use different extensions.
const GENERIC_DIRECTORIES = 8;

interface Twin { paths: [string, string]; stem: string; }
interface Joint { commit: string; time: number; twins: Twin[]; }
export interface MirrorPair {
  a: string;
  b: string;
  commits: string[];
  stems: string[];
  share: number;
  files: string[];
  /** Twin file pairs seen changing together, for a content check by the caller. */
  twins: Array<[string, string]>;
  example: [string, string];
}

function stem(path: string): string {
  return path.slice(0, path.length - posix.extname(path).length);
}

function twins(a: string, b: string): { roots: [string, string]; twin: Twin } | undefined {
  const x = stem(a).split("/"), y = stem(b).split("/");
  let shared = 0;
  while (shared < x.length && shared < y.length && x.at(-shared - 1) === y.at(-shared - 1)) shared++;
  if (!shared || shared === x.length || shared === y.length) return undefined;
  const left = x.slice(0, -shared).join("/"), right = y.slice(0, -shared).join("/");
  if (left === right) return undefined;
  // Nested folders can mirror (a package and its sync/ copy), but then the outer file must not
  // also lie under the inner folder, or a file would be its own folder's twin.
  if ((left.startsWith(right + "/") && a.startsWith(left + "/") && b.startsWith(left + "/"))
    || (right.startsWith(left + "/") && a.startsWith(right + "/") && b.startsWith(right + "/"))) return undefined;
  if (isTestPath(left + "/file") !== isTestPath(right + "/file")) return undefined;
  return { roots: left < right ? [left, right] : [right, left],
    twin: { paths: left < right ? [a, b] : [b, a], stem: x.at(-1)! } };
}

/**
 * Mine symmetric folder relationships from the history window and tracked files at its pin.
 * A caller can require inspected witnesses without dropping unread files from the touch count.
 */
export function mirrorFolders(commits: readonly Commit[], headFiles: Iterable<string>, headTime: number,
  generated: ReadonlySet<string> = new Set(), verified?: ReadonlySet<string>): MirrorPair[] {
  const atHead = new Set(headFiles);
  const directories = new Map<string, Set<string>>();
  for (const file of atHead) {
    const name = posix.basename(stem(file)).toLowerCase();
    const seen = directories.get(name) ?? new Set<string>();
    if (seen.size < GENERIC_DIRECTORIES) seen.add(posix.dirname(file));
    directories.set(name, seen);
  }

  const pairs = new Map<string, { roots: [string, string]; joint: Joint[] }>();
  const eligible = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const commit of commits) {
    if (commit.files.length > PAIR_PARAMS.bulkFiles || seen.has(commit.hash)) continue;
    seen.add(commit.hash);
    const files = [...new Set(commit.files)].filter(file => !isLockfile(file) && !generated.has(file)).sort();
    const possible = new Map<string, { roots: [string, string]; twins: Twin[] }>();
    for (const [i, a] of files.entries()) {
      if (!atHead.has(a) || (directories.get(posix.basename(stem(a)).toLowerCase())?.size ?? 0) >= GENERIC_DIRECTORIES) continue;
      for (let j = i + 1; j < files.length; j++) {
        const b = files[j]!;
        if (!atHead.has(b)) continue;
        const match = twins(a, b);
        if (!match) continue;
        const key = JSON.stringify(match.roots);
        const item = possible.get(key) ?? { roots: match.roots, twins: [] };
        item.twins.push(match.twin);
        possible.set(key, item);
      }
    }
    if (possible.size > 3) continue;
    eligible.set(commit.hash, files);
    if (commit.time === undefined || commit.time > headTime) continue;
    for (const [key, item] of possible) {
      const twins = verified ? item.twins.filter(twin => twin.paths.every(path => verified.has(path))) : item.twins;
      if (!twins.length) continue;
      const pair = pairs.get(key) ?? { roots: item.roots, joint: [] };
      pair.joint.push({ commit: commit.hash, time: commit.time, twins });
      pairs.set(key, pair);
    }
  }

  const candidates = [...pairs.values()].filter(({ joint }) => {
    joint.sort((a, b) => b.time - a.time);
    return joint.length >= SUPPORT && joint[0]!.time >= headTime - RECENT_SECONDS;
  });
  // Relative stems under a root, leaving out files of a folder nested inside it.
  const relative = (root: string, other: string, file: string): string | undefined => {
    if (!file.startsWith(root + "/")) return undefined;
    if (other.startsWith(root + "/") && file.startsWith(other + "/")) return undefined;
    return stem(file.slice(root.length + 1));
  };
  const out: MirrorPair[] = [];
  for (const { roots: [a, b], joint } of candidates) {
    // The share asks: when a file that has a twin at head changes, how often does its twin change too?
    // Files without a twin (a page only one tree has, the tree's own config) are not evidence either way.
    const side = (root: string, other: string) => new Set([...atHead].map(file => relative(root, other, file)).filter((x): x is string => x !== undefined));
    const left = side(a, b), right = side(b, a);
    const twinned = new Set([...left].filter(rel => right.has(rel)));
    let touched = 0;
    for (const [, files] of eligible) {
      if (files.some(file => [relative(a, b, file), relative(b, a, file)].some(rel => rel !== undefined && twinned.has(rel)))) touched++;
    }
    const share = joint.length / Math.max(touched, joint.length);
    if (share < MIN_SHARE) continue;
    const matches = joint.flatMap(item => item.twins);
    const stems = [...new Set(matches.map(match => match.stem))].sort();
    if (stems.length < 3) continue;
    out.push({ a, b, commits: joint.map(item => item.commit), stems, share,
      files: [...new Set(matches.flatMap(match => match.paths))],
      twins: [...new Map(matches.map(match => [match.paths.join("\n"), match.paths] as const)).values()], example: matches[0]!.paths });
  }
  return out.sort((x, y) => y.commits.length - x.commits.length || x.a.localeCompare(y.a, "en") || x.b.localeCompare(y.b, "en"));
}

export interface MirrorGroup {
  roots: string[];
  commits: string[];
  extensions: string[];
  pairs: MirrorPair[];
}

/** Join only mutually supported roots. A chain of pairs does not imply its ends mirror. */
export function mirrorGroups(pairs: readonly MirrorPair[], commits: readonly Commit[]): MirrorGroup[] {
  const edges = new Map<string, Map<string, MirrorPair>>();
  for (const pair of pairs) {
    for (const [from, to] of [[pair.a, pair.b], [pair.b, pair.a]] as const) {
      const neighbors = edges.get(from) ?? new Map();
      neighbors.set(to, pair);
      edges.set(from, neighbors);
    }
  }
  const used = new Set<MirrorPair>();
  const order = new Map(commits.map((commit, index) => [commit.hash, { index, time: commit.time ?? 0 }]));
  const groups: MirrorGroup[] = [];
  for (const pair of pairs) {
    if (used.has(pair)) continue;
    const roots = [pair.a, pair.b], members = [pair];
    for (const neighbor of edges.get(pair.a)!.keys()) {
      if (roots.includes(neighbor)) continue;
      const links = roots.map(root => edges.get(root)?.get(neighbor));
      if (links.some(link => !link || used.has(link))) continue;
      roots.push(neighbor);
      members.push(...links as MirrorPair[]);
    }
    for (const member of members) used.add(member);
    const evidence = [...new Set(members.flatMap(member => member.commits))].sort((a, b) =>
      order.get(b)!.time - order.get(a)!.time || order.get(a)!.index - order.get(b)!.index);
    groups.push({ roots: roots.sort(), commits: evidence, pairs: members, extensions: [...new Set(
      members.flatMap(member => member.files.map(file => posix.extname(file))),
    )].sort() });
  }
  return groups.sort((a, b) => b.commits.length - a.commits.length || JSON.stringify(a.roots).localeCompare(JSON.stringify(b.roots), "en"))
    .slice(0, MAX_GROUPS);
}
