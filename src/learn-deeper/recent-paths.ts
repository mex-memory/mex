import { command, type PinnedTree } from "./git.js";
import { safePath, safeRaw } from "./harvest/evidence.js";
import { oid } from "./harvest/regions.js";
import { isProductionPath } from "./production-path.js";
import type { RecentFinding, RecentSource } from "./recent-decisions.js";

type ReadGit = (args: string[], input?: string) => Promise<string | undefined>;

const concrete = (file: string) => safePath(file) && !/[*?\[\]{}\uFFFD]/u.test(file) && isProductionPath(file);
const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-abbrev", "--raw", "-z"];

// Look at the entire diff. Restricting it to a suspected destination can
// make one of several copies look like a unique rename.
async function renamed(git: ReadGit, merge: string, head: string, file: string): Promise<string | undefined> {
  const raw = await git([...diff, "--no-rename-empty", "-M80%", "-C80%", "-l400", merge, head, "--"]);
  if (!raw) return;
  const parts = raw.split("\0");
  const changes = [];
  for (let i = 0; i < parts.length - 1;) {
    const fields = parts[i++]!.split(" ");
    const [from, to, before, after, status] = fields;
    if (fields.length !== 5 || !from || !to || !status || !before || !after) return;
    const old = parts[i++], next = /^[RC]/u.test(status) ? parts[i++] : old;
    if (!old || !next) return;
    changes.push({ from, to, before, after, status, old, next });
  }
  const move = changes.find(row => row.old === file);
  if (!move || !/^R(?:08\d|09\d|100)$/u.test(move.status)
    || !/^:100(?:644|755)$/u.test(move.from) || !/^100(?:644|755)$/u.test(move.to)) return;
  if (changes.some(row => row !== move && (row.old === file || row.before === move.before || row.after === move.after))) return;
  return move.next;
}

// The review file might never have landed under its original name. Require
// two substantial added lines together, unique in the entire merge and pin.
// One must be code, and the destination must be new in the reviewed merge.
async function introduced(git: ReadGit, merge: string, head: string, source: RecentSource): Promise<string | undefined> {
  const code = source.code;
  if (!code || code.length > 500 || safeRaw(code) !== code) return;
  const lines = code.split(/\r?\n/u).filter(line => line.startsWith("+") && line.trim().length > 45).map(line => line.slice(1));
  if (new Set(lines).size < 2 || !lines.some(statement)) return;
  const commits = [...new Set([merge, head])];
  const raw = await git(["grep", "--threads=1", "--full-name", "--no-color", "--no-textconv", "-I", "-F", "-z", "-n",
    "-f", "-", ...commits, "--"], lines.join("\n") + "\n");
  if (!raw) return;
  let target: string | undefined;
  const proved: Map<string, number>[] = [];
  for (const commit of commits) {
    const matches = new Map<string, number>();
    for (const row of raw.split("\n")) {
      if (!row.startsWith(commit + ":")) continue;
      const [path, at, hit] = row.slice(commit.length + 1).split("\0");
      if (!path || !hit || !at || !/^\d+$/u.test(at)) return;
      const line = hit.replace(/\r$/u, "");
      if (!lines.includes(line)) continue;
      target ??= path;
      if (path !== target || matches.has(line)) return;
      matches.set(line, Number(at));
    }
    if (matches.size < 2) return;
    proved.push(matches);
  }
  // Surrounding edits are allowed, but the two witnesses must remain in
  // review order and at the same relative positions at both revisions.
  const shared = lines.filter(line => proved.every(hits => hits.has(line)));
  for (const [i, a] of shared.entries()) for (const b of shared.slice(i + 1)) {
    const gaps = proved.map(hits => hits.get(b)! - hits.get(a)!);
    if ((statement(a) || statement(b)) && gaps.every(n => n === gaps[0] && n > 0 && n <= 10)) return target;
  }
}

function statement(line: string): boolean {
  return !/^\s*(?:[*#/]|import\b|from\b)/u.test(line) && /[({=]/u.test(line) && /[A-Za-z_]\w{5,}/u.test(line);
}

async function resolveFile(source: RecentSource, tree: PinnedTree, git: ReadGit): Promise<string | undefined> {
  const { merge, path } = source;
  if (!merge || !oid.test(merge) || !oid.test(tree.head) || !path || !concrete(path) || tree.has(path)) return;
  if (await git(["merge-base", "--is-ancestor", merge, tree.head]) !== "") return;
  const old = await git(["ls-tree", "-z", "--full-tree", merge, "--", path]);
  if (old === undefined) return;
  const next = old ? await renamed(git, merge, tree.head, path) : await introduced(git, merge, tree.head, source);
  if (!next || !concrete(next) || !tree.has(next)) return;
  const changed = await git([...diff, "--no-renames", "--diff-filter=" + (old ? "AM" : "A"),
    merge + "^1", merge, "--", old ? path : next]);
  if (!changed || !/^:\d{6} 100(?:644|755) /u.test(changed)) return;
  return next;
}

function stale(item: RecentFinding, old: string, next: string): boolean {
  const text = [item.headline, item.for_agent, item.why].join(" ").replaceAll("\\", "/").toLowerCase();
  const from = old.toLowerCase(), to = next.toLowerCase(), name = from.split("/").at(-1)!;
  if (text.includes(from) || name !== to.split("/").at(-1) && text.includes(name)) return true;
  return (text.match(/[\w.-]+(?:\/[\w.-]+)+/gu) ?? []).some(span => {
    const part = span.replace(/^(?:\.{1,2}\/)+|\.+$/gu, "");
    return from.includes(part) && !to.includes(part);
  });
}

// A release branch can introduce and undo a review before either change
// reaches first-parent history. Only count an explicit reversal of the
// exact reviewed blob. A similar title, partial undo or another branch's
// revert is not evidence against the instruction.
async function revertedReview(item: RecentFinding, head: string, git: ReadGit): Promise<boolean> {
  const { merge, path, pull } = item.citations[0]!.source;
  if (!merge || !oid.test(merge) || merge === head || !path || !concrete(path)) return false;
  const mentions = (text: string, name: string) => text.split(/(?<=[.!?;])\s+/u).some(sentence =>
    new RegExp("\\b" + name + "\\b", "u").test(sentence)
      && !/(?:\b(?:not|never|no|without|avoid|remove|drop|delete|stop|revert|instead of|rather than)\b|n['’]t\b)/iu.test(sentence));
  const names = item.citations.flatMap(({ quote }) => [...quote.matchAll(/`([A-Za-z]\w{5,79})(?:\(\))?`/gu)]
    .map(match => match[1]!).filter(name => /[a-z][A-Z_]/u.test(name) && mentions(quote, name) && mentions(item.for_agent, name)));
  if (!names.length) return false;
  const raw = await git(["log", "--no-color", "--no-ext-diff", "--no-textconv", "--full-history", "--topo-order",
    "--ancestry-path=" + merge, "--no-merges", "--raw", "--no-renames", "--no-abbrev", "-z", "--format=%x00%H%x00%s",
    "-n", "64", merge + "^1.." + head, "--", path]);
  if (!raw?.startsWith("\0") || !raw.endsWith("\0")) return false;
  const changes = [];
  for (const record of raw.slice(1, -1).split("\0\0").reverse()) {
    const [id, subject, delta, file, extra] = record.split("\0");
    const hashes = /^\n:100(?:644|755) 100(?:644|755) ([a-f0-9]+) ([a-f0-9]+) M$/u.exec(delta ?? "");
    if (!id || !oid.test(id) || !subject || !hashes || file !== path || extra !== undefined) return false;
    changes.push({ id, subject, before: hashes[1], after: hashes[2] });
  }
  const [original, undo, ...later] = changes;
  if (original?.id !== merge || !original.subject.endsWith(" (#" + pull + ")") || !undo
    || original.before === original.after || original.before !== undo.after || original.after !== undo.before) return false;
  const target = /^revert(?:\([^)]*\))?!?:?\s+"(.+)"(?:\s+\(#\d+\))?$/iu.exec(undo.subject)?.[1];
  if (target !== original.subject || later.some(row => row.after === original.after || row.subject.includes(original.subject))) return false;

  // The quoted API must have been introduced in the reviewed file and
  // be absent from the whole pin, even under a different path. A positive
  // match at the merge distinguishes a clean answer from a failed grep.
  const hits = await git(["grep", "--threads=1", "--full-name", "--no-color", "--no-textconv", "--no-line-number", "--no-column",
    "-F", "-w", "-z", "-o", ...[...new Set(names)].flatMap(name => ["-e", name]), merge + "^1", merge, head, "--"]);
  if (!hits?.endsWith("\n")) return false;
  const introduced = new Set<string>(), elsewhere = new Set<string>();
  for (const row of hits.slice(0, -1).split("\n")) {
    const [file, name, extra] = row.split("\0");
    if (!file || !name || extra !== undefined || !names.includes(name)) return false;
    if (file === merge + ":" + path) introduced.add(name);
    else if (!file.startsWith(merge + ":")) elsewhere.add(name);
  }
  return [...introduced].some(name => !elsewhere.has(name));
}

/** Reconcile single-source inline reviews with the pinned tree. Never
 * expand a scope or change a quote, link, node, hash or the reviewed paths. */
export async function resolveRecentPaths(findings: readonly RecentFinding[], tree: PinnedTree, checkReverts = false): Promise<RecentFinding[]> {
  const out = [...findings];
  const current: RecentFinding[] = [];
  const deadline = Date.now() + 6_000;
  let remaining = 16;
  const git: ReadGit = async (args, input) => {
    const ms = Math.min(2000, deadline - Date.now());
    if (ms <= 0 || remaining-- <= 0) return;
    return command(tree.root, "git", ["--no-replace-objects", "--literal-pathspecs", ...args], input, 512 << 10, ms, true);
  };
  for (const [i, item] of findings.entries()) {
    const first = item.citations[0]?.source;
    if (item.scope !== "files" || item.kind === "process" || !first?.path || !first.pull || !first.merge
      || !first.paths.includes(first.path)) continue;
    if (!item.citations.every(({ source: s }) => s.kind === "merged" && !s.reverted && s.where === "thread"
      && s.cite && s.node && s.hash && s.link && s.node === first.node && s.pull === first.pull
      && s.merge === first.merge && s.path === first.path)) continue;
    if (tree.has(first.path)) {
      if (checkReverts && oid.test(tree.head)) current.push(item);
      continue;
    }
    const next = await resolveFile(first, tree, git);
    if (!next || stale(item, first.path, next)) continue;
    const citations = item.citations.map(c => ({ ...c, source: { ...c.source, path: next } }));
    out[i] = { ...item, citations };
  }
  // Spend only the local history budget left after path recovery.
  const undone = new Set<RecentFinding>();
  for (const item of current) if (await revertedReview(item, tree.head, git)) undone.add(item);
  return out.filter(item => !undone.has(item));
}
