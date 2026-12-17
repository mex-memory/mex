import { command, diffText } from "../git.js";
import { sourceDigest } from "../source.js";
import { safePath, safeRaw, type Gaps } from "./evidence.js";
import type { Candidate, Region } from "./types.js";

export const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const CONTEXT = 15;
export const MAX_BLOB = 512 << 10;
const MAX_BLOB_READS = 96;
const MAX_REGION = 8 << 10;
const MAX_HUNK = 64 << 10;
const MAX_ANCHOR_LINES = 16;
const MAX_DIFF_LINES = 20_000;
const MAX_DIFF_GAP = 60;
const DIFF_CONTEXT = 3;
const lineContent = /[\p{L}\p{N}_]/u;
const normalize = (line: string) => line.replace(/\s+/gu, "");
const same = (a: string[], b: string[]) => a.length === b.length && a.every((line, i) => normalize(line) === normalize(b[i]!));
const exact = (a: string[], b: string[]) => a.length === b.length && a.every((line, i) => line === b[i]);
const splitLines = (text: string) => text === "" ? [] : text.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n");
export type ReadReviewedFile = (commit: string, path: string, headRepo?: string, blob?: string, historical?: boolean) => Promise<string | undefined>;

export class RegionReader {
  private readonly reads = new Map<string, Promise<string | undefined>>();
  private readonly entries = new Map<string, Promise<string | null | undefined>>();
  limitReached = false;
  constructor(readonly root: string, private readonly readRemote?: ReadReviewedFile) {}

  read(commit: string, path: string): Promise<string[] | undefined> {
    return this.local(commit, path).then(raw => raw === undefined ? undefined : splitLines(raw));
  }

  private local(commit: string, path: string): Promise<string | undefined> {
    if (!oid.test(commit) || !safePath(path)) return Promise.resolve(undefined);
    const key = `${commit}:${path}`;
    let read = this.reads.get(key);
    if (!read) {
      if (this.reads.size >= MAX_BLOB_READS) {
        this.limitReached = true;
        return Promise.resolve(undefined);
      }
      read = command(this.root, "git", ["show", "--no-ext-diff", "--no-textconv", key], undefined, MAX_BLOB)
        .then(raw => raw?.includes("\0") ? undefined : raw);
      this.reads.set(key, read);
    }
    return read;
  }

  /** Null means the tree is readable and the path is absent. */
  private entry(commit: string, path: string): Promise<string | null | undefined> {
    if (!oid.test(commit) || !safePath(path) || this.limitReached) return Promise.resolve(undefined);
    const key = `${commit}:${path}`;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = command(this.root, "git", ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path]).then(raw => {
        if (raw === "") return null;
        const match = /^100(?:644|755) blob ([a-f0-9]+)\t([^\0]+)\0$/u.exec(raw ?? "");
        return match?.[2] === path && oid.test(match[1]!) ? match[1] : undefined;
      });
      this.entries.set(key, entry);
    }
    return entry;
  }

  async absent(commit: string, path: string): Promise<boolean> {
    return await this.entry(commit, path) === null;
  }

  async reviewed(commit: string, path: string, headRepo?: string, historical = false): Promise<string[] | undefined> {
    const local = await this.read(commit, path);
    if (local !== undefined || !this.readRemote || this.limitReached || !oid.test(commit) || !safePath(path)) return local;
    const remote = await this.remote(commit, path, headRepo, historical);
    return remote === undefined ? undefined : splitLines(remote);
  }

  async snapshot(commit: string, path: string): Promise<string | undefined> {
    return await this.local(commit, path) ?? await this.remote(commit, path, undefined, true)
      ?? (await this.absent(commit, path) ? "" : undefined);
  }

  private async remote(commit: string, path: string, headRepo: string | undefined, historical: boolean): Promise<string | undefined> {
    if (!this.readRemote || this.limitReached || !oid.test(commit) || !safePath(path)) return undefined;
    const entry = await this.entry(commit, path);
    if (entry === null) return undefined;
    if (entry) {
      // A readable object that failed the local read may be binary or too large.
      if (await command(this.root, "git", ["cat-file", "-e", entry]) !== undefined) return undefined;
    } else if (await command(this.root, "git", ["cat-file", "-e", commit]) !== undefined) {
      return undefined;
    }
    return this.readRemote(commit, path, headRepo, entry, historical);
  }
}

interface Span { lines: string[]; offset: number; first: number; last: number; context?: number; }

function cut(path: string, commit: string, span: Span, gaps: Gaps): Region | undefined {
  const context = span.context ?? CONTEXT;
  const from = Math.max(0, span.first - context), to = Math.min(span.lines.length, span.last + context);
  const text = span.lines.slice(from, to).join("\n");
  if (!text || Buffer.byteLength(text) > MAX_REGION) return undefined;
  if (safeRaw(text) !== text) { gaps.withheld(true); return undefined; }
  return { path, commit, start: span.offset + from + 1, end: span.offset + to, text, hash: sourceDigest(text) };
}

function hunkSide(hunk: string, side: string): { start: number; lines: string[] } | undefined {
  const [header, ...rows] = splitLines(hunk);
  const ranges = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(header ?? "");
  if (!ranges) return undefined;
  const start = Number(ranges[side === "LEFT" ? 1 : 2]);
  const lines: string[] = [];
  for (const row of rows) {
    if (row === "\\ No newline at end of file") continue;
    if (![" ", "-", "+"].includes(row[0] ?? "")) return undefined;
    if (row[0] !== (side === "LEFT" ? "+" : "-")) lines.push(row.slice(1));
  }
  return { start, lines };
}

/** One side of the recorded hunk. The end offset is exclusive. */
export function hunkSpan(hunk: string, side: string, first: number, last: number): Span | undefined {
  if ((side !== "LEFT" && side !== "RIGHT") || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)
    || first < 1 || last < first || last - first >= MAX_ANCHOR_LINES) return undefined;
  const parsed = hunkSide(hunk, side);
  if (!parsed) return undefined;
  const { start, lines } = parsed;
  if (start < 1 || first < start || last >= start + lines.length) return undefined;
  return { lines, offset: start - 1, first: first - start, last: last - start + 1 };
}

function anchors(lines: string[], near: number, direction: -1 | 1): string[][] {
  const neighbors = direction === -1 ? lines.slice(Math.max(0, near - 8), near).reverse() : lines.slice(near, near + 8);
  const keys = neighbors.map(normalize);
  return [3, 2, 1].filter(size => size <= keys.length && keys.slice(0, size).some(key => lineContent.test(key)))
    .map(size => direction === -1 ? keys.slice(0, size).reverse() : keys.slice(0, size));
}

function hits(lines: string[], keys: string[]): number[] {
  const positions: number[] = [];
  for (let i = 0; i <= lines.length - keys.length; i++) {
    if (keys.every((key, offset) => key === lines[i + offset])) positions.push(i);
    if (positions.length > 32) return [];
  }
  return positions;
}

/** Match contiguous context on both sides. Never choose between equally supported locations. */
export function align(span: Span, lines: string[]): Span | undefined {
  const left = anchors(span.lines, span.first, -1), right = anchors(span.lines, span.last, 1);
  const keys = lines.map(normalize);
  const width = span.last - span.first;
  const at = (first: number, last: number): Span => ({ lines, offset: 0, first, last });
  for (const before of left) for (const after of right) {
    const starts = hits(keys, before).map(i => i + before.length);
    const ends = hits(keys, after);
    const pairs = starts.flatMap(first => ends.filter(last => last >= first && last - first <= width + 30)
      .map(last => at(first, last)));
    if (pairs.length === 1) return pairs[0];
    if (pairs.length > 1) return undefined;
  }
  // GitHub often ends the hunk at the comment. A single flank only proves
  // an unchanged anchor if the anchor also matches at that location.
  if (!width) return undefined;
  const anchor = span.lines.slice(span.first, span.last);
  for (const [side, options] of [[-1, left], [1, right]] as const) for (const context of options) {
    const adjacent = hits(keys, context).map(i => side === -1 ? i + context.length : i - width)
      .filter(first => first >= 0 && same(anchor, lines.slice(first, first + width)));
    if (adjacent.length === 1) return at(adjacent[0]!, adjacent[0]! + width);
    if (adjacent.length > 1) return undefined;
  }
}

interface LinePair { before: number; after: number; }

function uniquePositions(lines: string[]): Map<string, number> {
  const positions = new Map<string, number>();
  for (const [index, line] of lines.entries()) {
    // Structural lines can extend a match, but cannot establish one on their own.
    if (lineContent.test(line)) positions.set(line, positions.has(line) ? -1 : index);
  }
  return positions;
}

function orderedAnchors(before: string[], after: string[]): LinePair[] {
  const afterPositions = uniquePositions(after);
  const pairs: LinePair[] = [];
  for (const [line, left] of uniquePositions(before)) {
    const right = afterPositions.get(line);
    if (left >= 0 && right !== undefined && right >= 0) pairs.push({ before: left, after: right });
  }
  // Keep the lowest ending position for each run length so matches can't cross.
  const tails: number[] = [];
  const previous: number[] = [];
  for (const [index, pair] of pairs.entries()) {
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (pairs[tails[middle]!]!.after < pair.after) low = middle + 1;
      else high = middle;
    }
    previous[index] = tails[low - 1] ?? -1;
    tails[low] = index;
  }
  const anchors: LinePair[] = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]!) anchors.push(pairs[index]!);
  return anchors.reverse();
}

function mapSpan(span: Span, lines: string[]): Span | undefined {
  if (span.lines.length > MAX_DIFF_LINES || lines.length > MAX_DIFF_LINES) return align(span, lines);
  const before = span.lines.map(normalize), after = lines.map(normalize);
  const at = (first: number, last: number): Span => ({ lines, offset: 0, first, last, context: DIFF_CONTEXT });
  if (before.length === after.length && before.every((line, i) => line === after[i])) return at(span.first, span.last);

  const anchors = orderedAnchors(before, after);
  if (!anchors.length) return undefined;
  const mapped = new Int32Array(before.length).fill(-1);
  let left = 0, right = 0;
  // Extend into each gap from both ends without crossing another match.
  for (const anchor of [...anchors, { before: before.length, after: after.length }]) {
    while (left < anchor.before && right < anchor.after && before[left] === after[right]) mapped[left++] = right++;
    let i = anchor.before - 1, j = anchor.after - 1;
    while (i >= left && j >= right && before[i] === after[j]) mapped[i--] = j--;
    if (anchor.before < before.length) mapped[anchor.before] = anchor.after;
    left = anchor.before + 1;
    right = anchor.after + 1;
  }

  const { first, last } = span;
  const start = mapped[first] ?? -1;
  if (first < last && start >= 0 && mapped.subarray(first, last).every((line, i) => line === start + i)) {
    return at(start, start + last - first);
  }

  let above = first - 1, below = last;
  while (above >= 0 && first - above <= MAX_DIFF_GAP && mapped[above] === -1) above--;
  while (below < before.length && below - last < MAX_DIFF_GAP && mapped[below] === -1) below++;
  if (first - above > MAX_DIFF_GAP || below - last >= MAX_DIFF_GAP) return undefined;
  // A range touching a file boundary can use that edge as one flank.
  if ((above < 0 && first !== 0) || (below === before.length && last !== before.length)
    || (above < 0 && below === before.length)) return undefined;
  const from = above < 0 ? -1 : mapped[above]!;
  const to = below === before.length ? after.length : mapped[below]!;
  if (to - from <= MAX_DIFF_GAP) return at(from + 1, to);
}

/** Undefined means no suggestion, null means there is no single complete replacement. */
export function reviewSuggestion(body: string): string[] | null | undefined {
  let fence: { marker: string; width: number; suggestion: boolean } | undefined;
  let replacement: string[] | undefined;
  for (const line of splitLines(body)) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (match && match[1]![0] === fence.marker && match[1]!.length >= fence.width && !match[2]!.trim()) fence = undefined;
      else if (fence.suggestion) replacement!.push(line);
    } else if (match) {
      const marker = match[1]![0]!;
      const suggestion = marker === "`" && /^suggestion[ \t]*$/u.test(match[2]!);
      if (suggestion) {
        if (replacement) return null;
        replacement = [];
      }
      fence = { marker, width: match[1]!.length, suggestion };
    }
  }
  return fence?.suggestion || (replacement && Buffer.byteLength(replacement.join("\n")) > MAX_REGION) ? null : replacement;
}

function suggestionSpan(span: Span, lines: string[], replacement: string[], fullFile: boolean, mapped?: Span): Span | undefined {
  if (exact(span.lines.slice(span.first, span.last), replacement)) return undefined;
  if (mapped && exact(lines.slice(mapped.first, mapped.last), replacement)) return mapped;

  // The proposed text alone cannot locate the comment. Require unique,
  // unchanged flanks (or known file edges) at the original and merged sites.
  const locate = (index: number, direction: -1 | 1): number | undefined => {
    const available = direction === -1 ? index : span.lines.length - index;
    if (fullFile && available === 0) return direction === -1 ? 0 : lines.length;
    for (let width = Math.min(3, available); width > 0; width--) {
      const from = direction === -1 ? index - width : index;
      const context = span.lines.slice(from, from + width);
      if (!context.some(line => lineContent.test(line))) continue;
      const original = hits(span.lines, context), merged = hits(lines, context);
      if (original.length === 1 && merged.length === 1) return merged[0]! + (direction === -1 ? width : 0);
    }
  };
  const first = locate(span.first, -1), last = locate(span.last, 1);
  if (first !== undefined && last !== undefined && first <= last && exact(lines.slice(first, last), replacement)) {
    return { lines, offset: 0, first, last, context: DIFF_CONTEXT };
  }
}

export interface ReviewLocation {
  path: string; side: string; first: number; last: number; hunk: string; original: string;
  merge?: string; head: string; changedPaths: string[]; headRepo?: string;
  suggestion?: string[] | null;
  continuations?: () => Iterable<string>;
}

// A continuation must include the exact unified header and every recorded
// row. It contributes only context for locating the merge. Never expand the
// saved quote, shift the anchor, or choose between conflicting extensions.
function continuedSpan(where: ReviewLocation, span: Span): Span | undefined {
  if (!where.continuations || span.last !== span.lines.length) return;
  const prefix = where.hunk.replace(/\n$/u, "") + "\n";
  let longest: string | undefined;
  for (const diff of where.continuations()) {
    if (!diff.startsWith(prefix) || Buffer.byteLength(diff) > MAX_HUNK || safeRaw(diff) !== diff) continue;
    const full = diff.endsWith("\n") ? diff : diff + "\n";
    if (longest && longest.startsWith(full)) continue;
    if (longest && !full.startsWith(longest)) return;
    longest = full;
  }
  if (!longest) return;
  const extended = hunkSpan(longest, "RIGHT", where.first, where.last);
  if (extended && extended.lines.length > span.last) return extended;
}

// The wider bracket may include a new block inserted next to the
// reviewed lines. Only refine it when the ordered line matches lie
// entirely inside that bracket, with context on both sides.
function continuedMatch(span: Span, lines: string[]): Span | undefined {
  const bracket = align(span, lines);
  if (!bracket || !span.first || span.last >= span.lines.length) return;
  const narrower = mapSpan(span, lines);
  const chosen = narrower && narrower.first >= bracket.first && narrower.last <= bracket.last &&
    narrower.first < narrower.last ? narrower : bracket;
  return { ...chosen, context: DIFF_CONTEXT };
}

export async function reviewRegions(where: ReviewLocation, reader: RegionReader, gaps: Gaps):
Promise<{ code?: Candidate["code"]; actedOn: boolean; withheld?: boolean }> {
  const { path, side, hunk, first, last, merge, head, suggestion } = where;
  if (safeRaw(hunk) !== hunk) { gaps.withheld(true); return { actedOn: false, withheld: true }; }
  if (Buffer.byteLength(hunk) > MAX_HUNK) {
    gaps.messages.add("Some review hunks exceeded the size limit.");
    return { actedOn: false };
  }
  const hunkCode = hunkSpan(hunk, side, first, last);
  if (!hunkCode || !oid.test(where.original)) return { actedOn: false };
  let original = where.original;
  if (side === "LEFT") {
    const base = merge && oid.test(merge) ? (await command(reader.root, "git", ["merge-base", original, merge + "^"]))?.trim() : undefined;
    if (!base || !oid.test(base)) {
      gaps.messages.add("Some left-side review bases could not be recovered.");
      return { actedOn: false };
    }
    original = base;
  }
  let span = hunkCode;
  const blob = await reader.reviewed(original, path, side === "RIGHT" ? where.headRepo : undefined);
  if (blob && same(hunkCode.lines, blob.slice(hunkCode.offset, hunkCode.offset + hunkCode.lines.length))) {
    span = { lines: blob, offset: 0, first: first - 1, last };
  } else if (side === "LEFT") {
    gaps.messages.add("Some left-side review bases did not match the recorded hunk.");
    return { actedOn: false };
  }
  const before = cut(path, original, span, gaps);
  if (!before) return { actedOn: false };
  const anchorLines = span.lines.slice(span.first, span.last);
  const anchor = anchorLines.join("\n");
  const code: NonNullable<Candidate["code"]> = { before, anchor };
  let context = span;
  if (side === "RIGHT" && merge && oid.test(merge) && span === hunkCode && span.last === span.lines.length) {
    // GitHub can end a hunk at the anchor. When the reviewed commit is
    // absent locally, the matching left side can supply the next context.
    const left = hunkSide(hunk, "LEFT"), parent = left && left.start > 0 && left.lines.length >= 2
      ? (await command(reader.root, "git", ["rev-parse", "--verify", merge + "^"]))?.trim() : undefined;
    const base = parent && await reader.reviewed(parent, path);
    const end = left ? left.start - 1 + left.lines.length : 0;
    if (base && left && same(left.lines, base.slice(left.start - 1, end))) context = { ...span, lines: [...span.lines, ...base.slice(end, end + 3)] };
  }
  let afterSpan: Span | undefined;
  let afterPath = path;
  if (merge) {
    const merged = await reader.reviewed(merge, path, undefined, true);
    const fullFile = span !== hunkCode;
    const locateAfter = (lines: string[], samePath: boolean) => {
      if (suggestion === null || (suggestion !== undefined && side !== "RIGHT")) return undefined;
      let mapped = fullFile && samePath ? mapSpan(span, lines) : align(context, lines);
      if (!mapped && samePath && side === "RIGHT" && !blob) {
        const extended = continuedSpan(where, span);
        if (extended) mapped = continuedMatch(extended, lines);
      }
      return suggestion === undefined ? mapped : suggestionSpan(context, lines, suggestion, fullFile && samePath, mapped);
    };
    if (merged) afterSpan = locateAfter(merged, true);
    else if (await reader.absent(merge, path)) {
      // A short mapped interval alone doesn't establish which changed path is a rename.
      const matches: Array<{ path: string; span: Span }> = [];
      for (const renamed of where.changedPaths.filter(changed => changed !== path).slice(0, 12)) {
        const revised = await reader.reviewed(merge, renamed, undefined, true);
        if (!revised && !await reader.absent(merge, renamed)) {
          matches.length = 0;
          break;
        }
        const match = revised && locateAfter(revised, false);
        if (match) matches.push({ path: renamed, span: match });
        if (matches.length > 1) break;
      }
      if (matches.length === 1) ({ path: afterPath, span: afterSpan } = matches[0]!);
    }
    if (afterSpan) code.after = cut(afterPath, merge, afterSpan, gaps);
    else if (!merged || suggestion === undefined) gaps.messages.add(merged ? "Some merged review anchors could not be located uniquely."
      : "Some merged review files were unavailable and had no unique rename.");
  } else gaps.messages.add("Some reviews had no readable merge commit.");

  if (head === merge) {
    if (code.after) code.head = code.after;
  } else if (afterSpan) {
    const current = await reader.read(head, afterPath);
    const location = current && mapSpan(afterSpan, current);
    if (location) code.head = cut(afterPath, head, location, gaps);
  }
  // Insertions beside or between reviewed lines do not show that any of
  // those lines were fixed. An exact applied suggestion is separate proof.
  const afterLines = afterSpan?.lines.slice(afterSpan.first, afterSpan.last);
  let retained = 0;
  for (const line of afterLines ?? []) {
    if (retained < anchorLines.length && normalize(line) === normalize(anchorLines[retained]!)) retained++;
  }
  const actedOn = !!code.after && !!afterLines && (suggestion !== undefined || retained < anchorLines.length);
  return { code, actedOn };
}

/** A zero-context git hunk supplies independent positions on both sides. */
export async function commitRegions(reader: RegionReader, path: string, from: string, to: string, gaps: Gaps):
Promise<{ before?: Region; after?: Region; anchor?: string }> {
  if (!oid.test(from) || !oid.test(to) || !safePath(path)) return {};
  let diff = await command(reader.root, "git", ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
    "--no-color", "--no-renames", "-U0", from, to, "--", path], undefined, MAX_HUNK);
  let snapshots: readonly [string, string] | undefined;
  if (diff === undefined) {
    const before = await reader.snapshot(from, path), after = await reader.snapshot(to, path);
    if (before === undefined || after === undefined) {
      gaps.messages.add("Some commit changes had unavailable file contents.");
      return {};
    }
    if (safeRaw(before) !== before || safeRaw(after) !== after) {
      gaps.withheld(true);
      return {};
    }
    snapshots = [before, after];
    diff = await diffText(reader.root, before, after, MAX_HUNK);
  }
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/mu.exec(diff ?? "");
  if (!match) return {};
  const result: { before?: Region; after?: Region; anchor?: string } = {};
  for (const [name, commit, index] of [["before", from, 1], ["after", to, 3]] as const) {
    const lines = snapshots ? splitLines(snapshots[name === "before" ? 0 : 1]) : await reader.read(commit, path);
    if (!lines) continue;
    const count = Number(match[index + 1] ?? "1");
    const first = Number(match[index]) - (count ? 1 : 0);
    const last = Math.min(first + count, first + MAX_ANCHOR_LINES);
    const region = cut(path, commit, { lines, offset: 0, first, last }, gaps);
    if (region) {
      result[name] = region;
      if (name === "before" && count) result.anchor = lines.slice(first, last).join("\n");
    }
  }
  return result;
}
