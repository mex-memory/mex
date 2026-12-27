import { parse } from "smol-toml";
import type { Proposal, ProposedCheck } from "../knowledge/gate.js";
import { PACKAGE_NOTICE_LABEL } from "../knowledge/package-notice.js";
import { GENERATED_MARK } from "../knowledge/rule-files.js";
import { textHash } from "../knowledge/sections.js";
import type { PinnedTree } from "./git.js";
import { documentPathKind } from "./harvest/documents.js";
import { safePath, safeRaw } from "./harvest/evidence.js";
import { branchScope, staleDoc } from "./history-docs.js";
import type { LearningPlan } from "./plan.js";

// A locator, never a claim that local fixes are forbidden. Accept only a complete,
// affirmative notice at the top of a manifest-linked README. A second decision
// elsewhere in the file needs interpretation, so leave it to normal review.
const move = /^This (?:package|library|module|project) (?:is being migrated|is moving|has (?:been )?moved)(?: as \x60\x60[\w.-]+\x60\x60)? to (.+)\. (Future development will (?:happen|continue|take place) there\.)$/iu;
const rstLink = /^\x60[\w./-]+ <([^>]+)>\x60_$/u;
const markdownLink = /^\[[\w./-]+\]\(([^)]+)\)$/u;
const destination = /^https:\/\/github\.com\/[\w-]+\/[\w-][\w.-]*(?:\/[\w-][\w.-]*)*\/?$/iu;
const contrary = /\b(?:migrat(?:e[ds]?|ing|ion)|revert\w*|resum(?:e[ds]?|ing)|supersed\w*|withdrawn|cancell?ed|correction|backports?|future development|(?:development|work|maintenance) (?:is |will |has )?(?:return|continu|remain|stay)\w*|(?:move|transfer) (?:was |is )?(?:off|on hold)|(?:ignore|disregard) (?:the |this )?(?:above|notice)|(?:local|security|bug) fixes)\b/iu;
const maxPackages = 512;
const maxNotices = 64;

export function migrationNotice(path: string, raw: string) {
  if (raw.includes(GENERATED_MARK) || safeRaw(raw) !== raw) return;
  const lines = raw.split(/\r?\n/u), rst = /\.rst$/iu.test(path);
  const marker = rst ? /^\.\. (?:note|important|warning)::\s*$/iu : /^> \[!(?:note|important|warning)\]\s*$/iu;
  const start = lines.findIndex((line, i) => i < 40 && marker.test(line));
  if (start < 0) return;
  const before = lines.slice(0, start).filter(s => s.trim());
  // Reject examples, comments, quoted blocks and fenced text. Only a title can precede the notice.
  if (before.length && !(rst ? before.length === 2 && /^[^\s.]/u.test(before[0]!) && /^[=~-]{3,}\s*$/u.test(before[1]!)
    : before.length === 1 && /^# \S/u.test(before[0]!))) return;
  let end = start + 1;
  while (end < lines.length && (rst ? /^(?:\s|$)/u : /^>/u).test(lines[end]!)) end++;
  while (end > start + 1 && !lines[end - 1]!.trim()) end--;
  const paragraph = lines.slice(start + 1, end).map(line => rst ? line : line.replace(/^> ?/u, "")).join(" ").replace(/\s+/gu, " ").trim();
  const hit = move.exec(paragraph);
  const url = hit && (rst ? rstLink : markdownLink).exec(hit[1]!)?.[1];
  if (!hit || !url || !destination.test(url) || contrary.test([...before, ...lines.slice(end)].join(" ").replace(/\s+/gu, " "))) return;
  return { start: start + 1, end, quote: hit[2]! };
}

function linkedReadme(raw: string) {
  if (safeRaw(raw) !== raw || raw.includes(GENERATED_MARK)) return;
  try {
    const project = parse(raw).project;
    if (!project || typeof project !== "object" || !("readme" in project) || !("name" in project)
      || typeof project.name !== "string" || !/^[\w.-]{1,150}$/u.test(project.name)) return;
    const value = project.readme;
    const table = value && typeof value === "object" && "file" in value && !("text" in value);
    const file = table ? value.file : value;
    if (typeof file === "string" && /^readme\.(?:rst|md)$/iu.test(file)) {
      return { name: project.name, file, pointer: table ? "/project/readme/file" : "/project/readme" };
    }
  } catch { /* An unparseable manifest establishes no link. */ }
}

export async function readPackageNotices(tree: PinnedTree, plan: Pick<LearningPlan, "origin" | "until">, signal?: AbortSignal) {
  const proposals: Proposal[] = [];
  const manifests: string[] = [], dirs = new Set<string>();
  const manifestName = "pyproject.toml";
  let complete = true;
  for (const path of tree.paths()) {
    if (!/(?:^|\/)readme\.(?:rst|md)$/iu.test(path)) continue;
    const root = path.slice(0, path.lastIndexOf("/") + 1), manifest = root + manifestName;
    if (!tree.has(manifest) || root.length > 130 || !/^(?:[\w+-][\w.+-]*\/)*$/u.test(root) || !safePath(manifest)
      || /(?:^|\/)(?:vendor|node_modules|fixtures?|examples?|samples?|testdata|third_party)\//iu.test(root)
      || manifests.includes(manifest)) continue;
    if (manifests.length === maxPackages) { complete = false; break; }
    manifests.push(manifest);
  }
  if (!manifests.length) return { proposals, complete };
  const eligible = new Set(manifests);
  // Match the nearest project, even for src/pkg/tests/x.py. A nested project
  // without a README still owns its descendants.
  for (const path of tree.paths()) {
    if (!path.endsWith(".py") || !/(?:^|\/)(?:src|tests?)\//u.test(path)) continue;
    let root = path.slice(0, path.lastIndexOf("/") + 1);
    while (root && !tree.has(root + manifestName)) root = root.slice(0, root.lastIndexOf("/", root.length - 2) + 1);
    if (eligible.has(root + manifestName)) {
      const area = /^(?:src|tests?)\//u.exec(path.slice(root.length));
      if (area) dirs.add(root + area[0].slice(0, -1));
    }
  }
  const branch = branchScope(await tree.read("AGENTS.md"));
  // Read only pinned regular files. Bound the peak bytes and the number of Git subprocesses.
  for (let i = 0; i < manifests.length; i += 32) {
    signal?.throwIfAborted();
    const group = manifests.slice(i, i + 32);
    const bodies = await tree.readMany(group);
    const packages = group.flatMap((manifest, j) => {
      const body = bodies[j];
      if (body === undefined) { complete = false; return []; }
      const link = linkedReadme(body), root = manifest.slice(0, -manifestName.length);
      if (!link || !tree.has(root + link.file) || documentPathKind(root + link.file) !== "doc") return [];
      const areas = ["src", "tests", "test"].filter(dir => dirs.has(root + dir));
      if (!areas.length) return [];
      // Source and test reads are alternatives. One confirmed read should prove
      // membership even while the index is catching up with a new checkout.
      const area = areas.length === 1 ? areas[0]! : "{" + areas.join(",") + "}";
      return [{ manifest, link, path: root + link.file, scope: [root + area + "/**/*.py"] }];
    });
    const docs = await tree.readMany(packages.map(p => p.path));
    for (const [j, { manifest, link, path, scope }] of packages.entries()) {
      const raw = docs[j];
      if (raw === undefined) { complete = false; continue; }
      const notice = migrationNotice(path, raw);
      if (!notice || staleDoc(path, raw, branch)) continue;
      if (proposals.length >= maxNotices) return { proposals, complete: false };
      signal?.throwIfAborted();
      const dates = await Promise.all([tree.lastChanged(manifest), tree.lastChanged(path)]);
      if (dates.some(date => !date || date > plan.until)) { complete = false; continue; }
      const text = "Package guidance · " + path + "#L" + notice.start + "-L" + notice.end;
      const checks: ProposedCheck[] = scope.map(glob => ({ kind: "scope", role: "complete", target: { glob } }));
      // A relocated quote can survive a reversal. Bind the entire README, but only
      // the declaring keys in the manifest. Build-tool settings can change independently.
      checks.push({ kind: "quote", role: "complete", target: { file: path, exact: notice.quote, prefix: "", suffix: "" } },
        { kind: "source", role: "complete", target: { file: path }, saw: { hash: textHash(raw) } },
        { kind: "key", role: "complete", target: { file: manifest, pointer: "/project/name" }, saw: { value: link.name } },
        { kind: "key", role: "complete", target: { file: manifest, pointer: link.pointer }, saw: { value: link.file } });
      proposals.push({ producer: "learn-deeper", key: JSON.stringify([plan.origin, "package-notice", manifest]),
        kind: "rule", text, oneLine: text, label: PACKAGE_NOTICE_LABEL, model: "none", anchors: { scope }, checks,
        source: { type: "docs", ref: path, quote: notice.quote, text: raw }, evidenceClass: "docs", evidence: [manifest, path] });
    }
  }
  return { proposals, complete };
}
