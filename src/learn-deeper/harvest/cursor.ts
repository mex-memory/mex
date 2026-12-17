import type { Repository, SourceWindow } from "../source.js";
import type { HarvestCursor, HarvestPoint, HarvestSource } from "./types.js";

export const CURSOR_KEY = "learning.deep.cursor";
export const byPoint = (a: HarvestPoint, b: HarvestPoint) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id, "en");

export function savedCursor(reader: { setting(scope: string, key: string): string | undefined | null }, project: string,
  source: Repository): HarvestCursor | undefined {
  try {
    const cursor = JSON.parse(reader.setting(project, CURSOR_KEY) ?? "null") as HarvestCursor | null;
    if (cursor?.sources && (!cursor.repository || cursor.repository.host === source.host
      && cursor.repository.slug.toLowerCase() === source.slug.toLowerCase())) return cursor;
  } catch { /* An unreadable cursor starts a new scan. */ }
}

/** Review text is only needed for points the backfill can still take, including unfinished groups. */
export function pendingReviews(cursor: HarvestCursor | undefined, window: SourceWindow) {
  const scan = cursor?.backfill;
  const resume = scan && window.since <= scan.window.since && window.until >= scan.window.until;
  const sameWindow = resume && window.since === scan.window.since && window.until === scan.window.until;
  const ready = new Set<string>();
  if (resume) {
    for (const lane of scan.lanes) {
      for (const point of lane.ready) ready.add(lane.source + ":" + point.id);
    }
    for (const { source, point } of scan.partial) ready.add(source + ":" + point.id);
  }
  return (source: HarvestSource, point: HarvestPoint) => {
    if (ready.has(source + ":" + point.id) || resume && scan.lanes.some(lane => lane.source === source
      && lane.remaining.some(page => point.at >= page.window.since && point.at <= page.window.until))) return true;
    const oldest = cursor?.sources[source]?.oldest;
    return !sameWindow && (!oldest || byPoint(point, oldest) < 0);
  };
}
