import { carriesNoRule } from "./chatter.js";
import type { Candidate, DiscussionLine } from "./harvest/types.js";
import { parseMarkdown } from "../markdown.js";
import { visit } from "unist-util-visit";

export const TRIAGE_LIMIT = 60_000;
const TRIAGE_TEXT_BUDGET = TRIAGE_LIMIT - 4_000;
export const maintainerLine = (line: Pick<DiscussionLine, "role">) => line.role.startsWith("maintainer");

interface UnitLine { candidate?: string; kind?: Candidate["kind"]; line: DiscussionLine }
export interface PRUnit { header: string; groupedHeader?: string; description?: string; lines: UnitLine[] }
export interface TriageLine extends UnitLine { id: string; originalText?: string }

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();
const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, limit).trimEnd() : text;
const PULL_GROUP = new Set<Candidate["kind"]>(["conversation", "review-summary", "review-thread", "pr-text", "closed-pr"]);
const FILE_GROUPS = 6;

export function withoutCode(text: string): string {
  if (!/[\r\n]|^\s{4}/u.test(text)) return text;
  const lines = text.split(/\r\n?|\n/u);
  const omit = new Set<number>();
  visit(parseMarkdown(text), "code", node => {
    if (node.position) for (let n = node.position.start.line - 1; n < node.position.end.line; n++) omit.add(n);
  });
  let before = 0, after = 0, indent = "";
  for (const [i, line] of lines.entries()) {
    if (omit.has(i)) continue;
    const hunk = /^([ \t]*(?:>[ \t]*)*)@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line);
    if (hunk) {
      indent = hunk[1]!;
      before = Number(hunk[2] ?? 1);
      after = Number(hunk[3] ?? 1);
      omit.add(i);
      continue;
    }
    const body = line.startsWith(indent) ? line.slice(indent.length) : "";
    if (((before > 0 || after > 0) && /^[-+ ]/u.test(body)) || body === "\\ No newline at end of file") {
      if (body[0] !== "+") before--;
      if (body[0] !== "-") after--;
      omit.add(i);
    } else {
      before = after = 0;
      if (/^(?:diff --git |index [a-f\d]+\.\.[a-f\d]+|--- (?:a\/|\/dev\/null)|[+]{3} (?:b\/|\/dev\/null))/u.test(line.trimStart())
        || /^(?: {4,}|\t)[-+]\S/u.test(line)) omit.add(i);
    }
  }
  return omit.size ? lines.filter((_, i) => !omit.has(i)).join("\n").trim() : text;
}

function groupChildren(files: readonly string[], from: number): [string, string[]][] {
  const children = new Map<string, string[]>();
  for (const file of files) {
    const slash = file.indexOf("/", from);
    const path = slash < 0 ? (from ? file.slice(0, from) : file) : file.slice(0, slash + 1);
    const group = children.get(path);
    if (group) group.push(file);
    else children.set(path, [file]);
  }
  return [...children];
}

export function changedFilesLine(files: readonly string[], total = files.length): string {
  if (!total) return "";
  const groups = groupChildren(files, 0);
  let other = total - files.length;
  // Unrelated top-level paths have no directory in common that would help set scope.
  if (groups.length > FILE_GROUPS) {
    groups.sort((a, b) => b[1].length - a[1].length);
    for (const [, paths] of groups.splice(FILE_GROUPS)) other += paths.length;
  }
  for (let i = 0; i < groups.length; i++) {
    const [path, paths] = groups[i]!;
    if (paths.length === 1) continue;
    const children = groupChildren(paths, path.length);
    if (children.length === 1 && children[0]![0] === path) continue;
    if (groups.length + children.length - 1 > FILE_GROUPS) continue;
    // Revisit the first child so even a long shared path uses only one slot.
    groups.splice(i, 1, ...children);
    i--;
  }
  const shown = groups.map(([path, paths]) => paths.length === 1 ? paths[0]! : `${path} (${paths.length})`);
  if (!shown.length) return `Files (${total})`;
  return `Files (${total}): ${shown.join(", ")}${other ? ` and ${other} more` : ""}`;
}

/**
 * Docs never become a triage unit. A real pull number groups that pull's review;
 * every other candidate stands alone. A pull number of 0 is not a pull.
 */
export function unitKey(candidate: Pick<Candidate, "id" | "kind" | "pull" | "prState">): string | undefined {
  if (candidate.kind === "doc") return undefined;
  return pullGroup(candidate) ? "pull:" + candidate.pull : candidate.id;
}

function pullGroup(candidate: Pick<Candidate, "kind" | "pull" | "prState">): boolean {
  return candidate.kind !== "doc" && !!candidate.pull && (candidate.prState !== undefined || PULL_GROUP.has(candidate.kind));
}

/** Versions before 24 keep every saved line so a stored triage reply still matches. */
export function reviewUnits(candidates: readonly Candidate[], version: number): PRUnit[] {
  return prUnits(candidates, version >= 24);
}

export function prUnits(candidates: readonly Candidate[], dropChatter = false): PRUnit[] {
  const descriptions = new Set(candidates.filter(item => item.kind === "pr-text").map(item => item.pull));
  const units = new Map<string, { header: string; heading: string; description: string; rawDescription?: string; lines: Map<string, UnitLine>;
    files?: Set<string>; fileCount: number }>();
  for (const candidate of candidates) {
    const key = unitKey(candidate);
    if (!key) continue;
    const { pull, title, prText, prState, changedPaths } = candidate;
    const group = pullGroup(candidate);
    let unit = units.get(key);
    if (!unit) {
      const heading = "=== " + (group ? "PR #" + pull + " (" + (prState ?? (candidate.kind === "closed-pr" ? "closed" : "merged")) + ")" : candidate.kind)
        + (title ? " " + clip(oneLine(title), 256) : "");
      const files = changedPaths?.slice(0, 15).map(path => clip(path, 256)).join(", ");
      const extra = (changedPaths?.length ?? 0) - 15;
      const description = prText && !descriptions.has(pull) ? "Description: " + clip(oneLine(prText), 600) : "";
      unit = { header: [heading, files && ("Files: " + files + (extra > 0 ? " (+" + extra + " more)" : "")), description]
        .filter(Boolean).join("\n"), heading, description, rawDescription: description ? prText : undefined,
        lines: new Map(), files: group ? new Set() : undefined, fileCount: 0 };
      units.set(key, unit);
    }
    if (unit.files) {
      for (const path of changedPaths ?? []) unit.files.add(path);
      unit.fileCount = Math.max(unit.fileCount, candidate.changedFileCount ?? 0);
    }
    const lines = candidate.lines ?? [{ id: candidate.id, at: candidate.at, role: "maintainer" as const, text: candidate.text, path: candidate.path }];
    for (const line of lines) {
      const text = clip(line.text, maintainerLine(line) ? 1800 : line.role === "PR author" ? 400 : 200);
      if (text && !(dropChatter && carriesNoRule(text)) && !unit.lines.has(line.id)) {
        unit.lines.set(line.id, { candidate: candidate.id, kind: candidate.kind, line: { ...line, text } });
      }
    }
    for (const line of candidate.context ?? []) {
      const text = clip(line.text, line.role === "PR author" ? 400 : 200);
      if (text && !(dropChatter && carriesNoRule(text)) && !unit.lines.has(line.id)) unit.lines.set(line.id, { line: { ...line, text } });
    }
  }
  return [...units.values()].filter(unit => [...unit.lines.values()].some(item => item.candidate && maintainerLine(item.line)))
    .map(({ header, heading, description, rawDescription, files, fileCount, lines }) => {
      const summary = files && changedFilesLine([...files], Math.max(files.size, fileCount));
      return { header, ...(summary ? { groupedHeader: [heading, summary, description].filter(Boolean).join("\n") } : {}),
        ...(rawDescription ? { description: rawDescription } : {}), lines: [...lines.values()].sort((a, b) => a.line.at.localeCompare(b.line.at)) };
    });
}

export function renderUnits(units: readonly PRUnit[], { shareHunks = false, groupFiles = false, textOnly = false } = {}) {
  const lines = new Map<string, TriageLine>();
  const hunks = new Map<string, string>();
  const header = (unit: PRUnit) => {
    const header = (groupFiles && unit.groupedHeader) || unit.header;
    if (!textOnly || !header.includes("\nDescription: ")) return header;
    const original = unit.description ?? header.split("\nDescription: ")[1]!;
    // Saved batches may have flattened their descriptions before retaining the raw text.
    const description = !unit.description && /`{3,}|~{3,}|@@ -/u.test(original) ? "" : clip(oneLine(withoutCode(original)), 600);
    return header.split("\nDescription: ")[0] + (description ? "\nDescription: " + description : "");
  };
  const text = units.map(unit => [header(unit), ...unit.lines.map(item => {
    const id = "i" + (lines.size + 1);
    const { line, kind } = item;
    const prose = textOnly ? withoutCode(line.text) : line.text;
    lines.set(id, { ...item, id, ...(prose !== line.text ? { line: { ...line, text: prose }, originalText: line.text } : {}) });
    const where = [kind === "review-summary" ? "review summary" : undefined, line.path].filter(Boolean).join(", ");
    const discussion = "[" + id + "] " + line.role + (where ? " (" + where + ")" : "") + ": " + prose.replace(/\r?\n/gu, "\n    ");
    if (textOnly || !line.hunk) return discussion;
    const code = line.hunk.replace(/\r?\n/gu, "\n    ");
    if (!shareHunks) return discussion + "\n    Code: " + code;
    const key = JSON.stringify([line.path, line.hunk]);
    const existing = hunks.get(key);
    if (existing) return discussion + "\n    Code: [" + existing + "]";
    const reference = "h" + (hunks.size + 1);
    hunks.set(key, reference);
    return discussion + "\n    Code [" + reference + "]: " + code;
  })].join("\n")).join("\n\n");
  return { text, lines };
}

export interface OpenPack { batch: PRUnit[]; size: number }

/**
 * Pack `units` onto an open batch. Closed batches are finished and keep the size they had.
 * `packUnits` is the full-list form of this; the two must agree.
 */
export function packMore(open: OpenPack, units: readonly PRUnit[]): { closed: PRUnit[][]; open: OpenPack } {
  const closed: PRUnit[][] = [];
  let batch = [...open.batch], size = open.size;
  const flush = () => {
    if (batch.length) closed.push(batch);
    batch = [];
    size = 0;
  };
  for (const unit of units) {
    const parts: PRUnit[] = [];
    // Keep batch boundaries and the harvest allowance on the original header.
    let part: PRUnit = { ...unit, lines: [] }, partSize = unit.header.length;
    for (const line of unit.lines) {
      // Ids are longer in a packed batch than they are in this one-line sample.
      const lineSize = renderUnits([{ header: "", lines: [line] }]).text.length + 8;
      if (part.lines.length && partSize + lineSize > TRIAGE_TEXT_BUDGET) {
        parts.push(part);
        part = { ...unit, lines: [] };
        partSize = unit.header.length;
      }
      part.lines.push(line);
      partSize += lineSize;
    }
    if (part.lines.length) parts.push(part);
    for (const fragment of parts) {
      if (!fragment.lines.some(item => item.candidate && maintainerLine(item.line))) continue;
      const length = renderUnits([fragment]).text.length + fragment.lines.length * 6 + 2;
      if (size + length > TRIAGE_TEXT_BUDGET) flush();
      batch.push(fragment);
      size += length;
    }
  }
  return { closed, open: { batch, size } };
}

export function packUnits(units: readonly PRUnit[]): PRUnit[][] {
  const packed = packMore({ batch: [], size: 0 }, units);
  return packed.open.batch.length ? [...packed.closed, packed.open.batch] : packed.closed;
}
