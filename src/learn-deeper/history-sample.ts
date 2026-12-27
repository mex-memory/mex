import { readFactFile } from "../repo-start/facts.js";
import type { CodeFactsFile } from "../repo-start/history/job.js";
import { attributeGenerated, historyGenerated, HISTORY_LIMITS, parseLog, type Commit } from "../repo-start/history/mine.js";
import type { RecordWriter } from "../record/index.js";
import { historyPrefix, type PinnedTree } from "./git.js";

export interface HistorySample { commits: Commit[]; generated: Set<string>; complete: boolean; }

export async function historySample(writer: RecordWriter, project: string, tree: PinnedTree): Promise<HistorySample | undefined> {
  const log = await historyPrefix(tree.root, ["-c", "core.quotePath=off", "log", "--no-merges", "--no-renames", "--name-only",
    "--format=%x1e%H%x1f%ct%x1f%s", "-n", String(HISTORY_LIMITS.commits), tree.head], 8 << 20, 10_000);
  if (!log) return undefined;
  const commits = parseLog(log.truncated ? log.text.slice(0, Math.max(0, log.text.lastIndexOf("\x1e"))) : log.text);
  const facts = readFactFile<CodeFactsFile>(writer.location, project, "code-facts.json");
  const generated = new Set(facts?.head === tree.head ? facts.generated.map(item => item.path) : []);
  for (const path of attributeGenerated(await tree.read(".gitattributes") ?? "", [...tree.paths()])) generated.add(path);
  for (const path of historyGenerated(commits, path => tree.has(path))) generated.add(path);
  return { commits, generated, complete: !log.truncated };
}
