import { carriesNoRule } from "./chatter.js";
import type { Candidate, DiscussionLine } from "./harvest/types.js";

export const TRIAGE_LIMIT = 60_000;
const TRIAGE_TEXT_BUDGET = TRIAGE_LIMIT - 4_000;
export const maintainerLine = (line: Pick<DiscussionLine, "role">) => line.role.startsWith("maintainer");

interface UnitLine { candidate?: string; kind?: Candidate["kind"]; line: DiscussionLine }
export interface PRUnit { header: string; lines: UnitLine[] }
export interface TriageLine extends UnitLine { id: string }

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();
const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, limit).trimEnd() : text;
const PULL_GROUP = new Set<Candidate["kind"]>(["conversation", "review-summary", "review-thread", "pr-text", "closed-pr"]);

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
  const units = new Map<string, { header: string; lines: Map<string, UnitLine> }>();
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
      unit = { header: [heading, ...(files ? ["Files: " + files + (extra > 0 ? " (+" + extra + " more)" : "")] : []),
        ...(prText && !descriptions.has(pull) ? ["Description: " + clip(oneLine(prText), 600)] : [])].join("\n"), lines: new Map() };
      units.set(key, unit);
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
    .map(({ header, lines }) => ({ header, lines: [...lines.values()].sort((a, b) => a.line.at.localeCompare(b.line.at)) }));
}

export function renderUnits(units: readonly PRUnit[], shareHunks = false) {
  const lines = new Map<string, TriageLine>();
  const hunks = new Map<string, string>();
  const text = units.map(unit => [unit.header, ...unit.lines.map(item => {
    const id = "i" + (lines.size + 1);
    lines.set(id, { ...item, id });
    const { line, kind } = item;
    const where = [kind === "review-summary" ? "review summary" : undefined, line.path].filter(Boolean).join(", ");
    const discussion = "[" + id + "] " + line.role + (where ? " (" + where + ")" : "") + ": " + line.text.replace(/\r?\n/gu, "\n    ");
    if (!line.hunk) return discussion;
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
    let part: PRUnit = { header: unit.header, lines: [] }, partSize = unit.header.length;
    for (const line of unit.lines) {
      // Ids are longer in a packed batch than they are in this one-line sample.
      const lineSize = renderUnits([{ header: "", lines: [line] }]).text.length + 8;
      if (part.lines.length && partSize + lineSize > TRIAGE_TEXT_BUDGET) {
        parts.push(part);
        part = { header: unit.header, lines: [] };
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
