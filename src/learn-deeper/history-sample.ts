import { readFactFile } from "../repo-start/facts.js";
import { cachedGenerated } from "../repo-start/history/freshness.js";
import type { CodeFactsFile } from "../repo-start/history/job.js";
import { attributeGenerated, declaredGenerated, hasGeneratedMarker, HISTORY_LIMITS, isLockfile, parseLog, type Commit } from "../repo-start/history/mine.js";
import type { RecordWriter } from "../record/index.js";
import { historyPrefix, type PinnedTree } from "./git.js";

export interface HistorySample { commits: Commit[]; generated: Set<string>; complete: boolean; }

/** Marker checks only need the file header; keep batches small so bodies are not retained. */
const MARKER_BYTES = 1024;
const READ_BATCH = 32;
/** Known binary assets. An unknown extension stays a source candidate until a read decides. */
const BINARY_ASSET = /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|wasm|exe|dll|so|dylib)$/iu;

/** `--no-renames` lists both names; `--name-only` rename detection may still emit `old => new`. */
function renamedPaths(entry: string): string[] {
  const split = entry.split(" => ");
  return split.length === 2 && split[0] && split[1] ? split : [entry];
}

/**
 * Lockfiles and known binary assets cannot witness a generated-file marker in pinned text.
 * Mirror mining already drops lockfiles, and `readMany` withholds binary or oversized blobs.
 */
function markerWitness(path: string): boolean {
  return !isLockfile(path) && !BINARY_ASSET.test(path);
}

/** Paths the pinned history actually named, plus the current side of a rename, if they still exist at HEAD. */
function historyCandidates(commits: readonly Commit[], tree: PinnedTree): string[] {
  const paths = new Set<string>();
  for (const commit of commits) {
    for (const entry of commit.files) {
      for (const path of renamedPaths(entry)) if (tree.has(path) && markerWitness(path)) paths.add(path);
    }
  }
  return [...paths];
}

async function scanMarkers(tree: PinnedTree, paths: readonly string[], generated: Set<string>): Promise<boolean> {
  let observed = true;
  for (let offset = 0; offset < paths.length; offset += READ_BATCH) {
    const batch = paths.slice(offset, offset + READ_BATCH);
    const texts = await tree.readMany(batch);
    for (const [index, path] of batch.entries()) {
      const text = texts[index];
      // An unread source header is not proof the marker is gone. Binary and lockfile exclusions are not source evidence.
      if (text === undefined) { if (markerWitness(path)) observed = false; continue; }
      if (hasGeneratedMarker(text.slice(0, MARKER_BYTES))) generated.add(path);
    }
  }
  return observed;
}

export async function historySample(writer: RecordWriter, project: string, tree: PinnedTree): Promise<HistorySample | undefined> {
  const log = await historyPrefix(tree.root, ["-c", "core.quotePath=off", "log", "--no-merges", "--no-renames", "--name-only",
    "--format=%x1e%H%x1f%ct%x1f%s", "-n", String(HISTORY_LIMITS.commits), tree.head], 8 << 20, 10_000);
  if (!log) return undefined;
  const commits = parseLog(log.truncated ? log.text.slice(0, Math.max(0, log.text.lastIndexOf("\x1e"))) : log.text);
  const facts = readFactFile<CodeFactsFile>(writer.location, project, "code-facts.json");
  const generated = new Set<string>();
  let observed = !log.truncated;
  // Same-HEAD v1 cache only. A competing schema, another HEAD, or a malformed list is a cold scan.
  const cached = facts?.head === tree.head ? cachedGenerated(facts) : undefined;
  if (cached) {
    for (const item of cached) if (declaredGenerated(item.signal) && tree.has(item.path)) generated.add(item.path);
    // A partial miner list is not a complete generated observation. History-only rows are ignored, not trusted.
    if (facts?.generated_partial) observed = false;
  } else if (!await scanMarkers(tree, historyCandidates(commits, tree), generated)) {
    observed = false;
  }
  // `.gitattributes` is a control file: read it even when the sampled log never named it.
  if (tree.has(".gitattributes")) {
    const attributes = await tree.read(".gitattributes");
    if (attributes === undefined) observed = false;
    else for (const path of attributeGenerated(attributes, [...tree.paths()])) generated.add(path);
  }
  return { commits, generated, complete: observed };
}
