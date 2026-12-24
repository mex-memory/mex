import { object, positive, rows, SourceError } from "../forge.js";
import { validAt, type SourceWindow } from "../source.js";
import { authored, decides } from "./description.js";
import { excerpt, safeRaw } from "./evidence.js";
import type { HarvestPoint } from "./types.js";

type Row = Record<string, unknown>;
export type PullSource = "merged" | "closed";
export const PAGE_SIZE = 100;
// GitHub answers 422 from page 100 of a large issue list, so a list continues in a new segment before it.
export const PAGE_CAP = 99;

export interface ListedPull extends HarvestPoint {
  source: PullSource;
  updated: string;
  description: boolean;
  title?: string;
}

export function time(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
}

export function human(value: unknown): boolean {
  const user = object(value), login = user?.login;
  return (user?.type ?? user?.__typename) === "User" && typeof login === "string"
    && !/\[bot\]$|^copilot(?:-code-review)?$/iu.test(login);
}

const OUTSIDERS = new Set(["NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN"]);
export const privateText = (value: unknown): string | undefined =>
  typeof value === "string" ? safeRaw(value) === undefined ? "<private>" : value : undefined;

/**
 * A merged or closed pull request in the window. `description`: its own text can be evidence without any comment,
 * under the same rule as the full read: a merged change, opened by a person the forge does not call an outsider,
 * whose description says what was chosen.
 */
export function listedPull(row: Row, window: SourceWindow): ListedPull | undefined {
  const pull = object(row.pull_request);
  if (!pull || row.state === "open") return;
  const merged = time(pull.merged_at), at = merged ?? time(row.closed_at), updated = time(row.updated_at);
  if (!positive(row.number) || !at || !updated || !validAt(at, window.since, window.until)) return;
  const body = typeof row.body === "string" ? safeRaw(row.body) : undefined;
  const title = typeof row.title === "string" && human(row.user) ? safeRaw(row.title) : undefined;
  return { id: String(row.number), at, updated, source: merged ? "merged" : "closed",
    ...(title ? { title: excerpt(title, 180) } : {}),
    description: !!(merged && body && human(row.user) && !OUTSIDERS.has(String(row.author_association)) && decides(authored(body))) };
}

/** 'since' takes whole seconds and GitHub treats it as exclusive. One second earlier replays the boundary second. */
export function secondBefore(at: string): string {
  return new Date(Math.floor(Date.parse(at) / 1000) * 1000 - 1000).toISOString();
}

/**
 * The issue list carries a pull request's merge and close dates without the repeated base and head repository
 * payloads of the pull request list. Oldest update first: a row updated while the list is read moves to the end,
 * where a later page still finds it.
 */
export function listingPath(slug: string, floor: string, page: number, all = false): string {
  const since = encodeURIComponent(floor.replace(/\.\d{3}Z$/u, "Z"));
  return `/repos/${slug}/issues?state=${all ? "all" : "closed"}&sort=updated&direction=asc&since=${since}&per_page=${PAGE_SIZE}&page=${page}`;
}

/** `boundary`: the page cap was reached with more to read. The list goes on from this update time. */
export function listingPage(value: unknown, more: boolean, floor: string, page: number): { rows: Row[]; done: boolean; boundary?: string } {
  const found = rows(value);
  if (!more) return { rows: found, done: true };
  if (!found.length) throw new SourceError("unavailable");
  if (page < PAGE_CAP) return { rows: found, done: false };
  const updated = time(found.at(-1)?.updated_at);
  const boundary = updated && secondBefore(updated);
  // A whole segment sharing one second could never move forward.
  if (!boundary || boundary <= floor) throw new SourceError("unavailable");
  return { rows: found, done: false, boundary };
}
