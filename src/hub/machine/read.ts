import { lstatSync } from "node:fs";
import { offsetDateTime } from "../../offset-datetime.js";
import type { EntryCheck, KnowledgeEntry } from "../../knowledge/entry.js";
import type { RecordReader } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";

type Opener = (location: LocationOptions) => RecordReader | undefined;

/** Treat a missing store as empty, while letting an unreadable store surface as a request error. */
export function readStore<T>(open: Opener, location: LocationOptions, read: (reader: RecordReader | undefined) => T): T {
  const reader = open(location);
  try {
    if (reader?.diagnostic) throw new Error(reader.diagnostic);
    return read(reader);
  } finally { reader?.close(); }
}

export function boundedSetting(reader: RecordReader, scope: string, key: string, maxBytes: number): string | undefined {
  return reader.get<{ value: string }>(
    "SELECT value FROM settings WHERE scope=? AND key=? AND length(CAST(value AS BLOB))<=?", scope, key, maxBytes,
  )?.value;
}

export const checkoutCollation = process.platform === "win32" ? "COLLATE NOCASE" : "";

export const knowledgeKey = (repoId: string, audience: "onlyYou" | "team" | "hint", id: string) => `${repoId}:${audience}:${id}`;

const CHECKOUT_LIMIT = 128;

export function activeCheckouts(reader: RecordReader, project: string, now: number): string[] {
  const rows = reader.all<{ path: string }>(`SELECT path FROM checkouts WHERE project_id=?
    AND (state='on' OR (state='off until' AND off_until<=?)) ORDER BY path LIMIT ?`, project, new Date(now).toISOString(), CHECKOUT_LIMIT + 1);
  if (rows.length > CHECKOUT_LIMIT) throw new Error("Home checkout scan limit exceeded");
  return rows.map(({ path }) => path).filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory());
}

export function mostRecentCheckout(hooks: RecordReader | undefined, project: string, paths: string[]) {
  if (paths.length < 2) return paths[0];
  const last = hooks?.get<{ checkout: string }>(`SELECT checkout FROM sessions WHERE project_id=?
    AND checkout ${checkoutCollation} IN (SELECT value FROM json_each(?))
    ORDER BY last_seen_at DESC,session_id DESC LIMIT 1`, project, JSON.stringify(paths));
  return paths.find((path) => checkoutCollation ? path.toLowerCase() === last?.checkout.toLowerCase() : path === last?.checkout) ?? paths[0];
}

export const emptyStatusCounts = () => ({ upToDate: 0, limited: 0, codeChanged: 0, outOfDate: 0, notChecked: 0, noCheck: 0 });

const editTimestamp = offsetDateTime;

/** Native checks record whole seconds. Older day-only references cannot order an edit and a check. */
export function knowledgeEditedAt(source: KnowledgeEntry["mex"]["source"]): number | undefined {
  if (source.type !== "person" || !source.ref.startsWith("mex edit ")) return;
  const stamp = source.ref.slice("mex edit ".length);
  if (!editTimestamp.safeParse(stamp).success) return;
  const time = Date.parse(stamp);
  return Number.isFinite(time) ? Math.floor(time / 1_000) * 1_000 : undefined;
}

export function currentKnowledgeVerdict(saved: { verdict: string; checked_at: string } | undefined, editedAt: number | undefined) {
  return saved && (editedAt === undefined || Date.parse(saved.checked_at) >= editedAt) ? saved : undefined;
}

/**
 * A complete check that compares the claim's own value or count in the current checkout. Everything else is a
 * signal: a file or link hash, a path that still matches, a quotation or section, a symbol fingerprint, a script
 * name, a version window or a stored fixture shows that what the item points at is unchanged, not that the code
 * behaves as the item says.
 */
export function exactCheck(check: EntryCheck): boolean {
  if (check.role !== "complete") return false;
  switch (check.kind) {
    case "command": return !!check.target.checkScript && !!check.saw.hash;
    case "key":
    case "value": return true;
    // A structural pattern falls back to file hashes; "present" only finds one match.
    case "pattern": return check.target.match !== "structural" && check.target.expect !== "present";
    default: return false;
  }
}

export type CheckCoverage = "none" | "limited" | "exact";
/** A legacy CI trigger can still match after the actual invocation was removed. */
export function coverageOf<T extends { kind: string }>(checks: readonly T[], exact: (check: T) => boolean): CheckCoverage {
  if (!checks.length) return "none";
  if (checks.some(check => check.kind === "command")) {
    return checks.some(check => check.kind === "command" && exact(check)) ? "exact" : "limited";
  }
  return checks.some(exact) ? "exact" : "limited";
}
export const checkCoverage = (checks: readonly EntryCheck[]) => coverageOf(checks, exactCheck);

const knowledgeStatuses = { held: "upToDate", changed: "codeChanged", broken: "outOfDate", unknown: "notChecked" } as const;
/** Changed, broken and pending verdicts stand as they are. Only a held verdict depends on what the checks can show. */
export function knowledgeStatus(verdict: string | undefined, coverage: CheckCoverage) {
  // The evaluator can save an aggregate verdict even when there was nothing to check.
  if (coverage === "none") return "noCheck" as const;
  if (verdict === "held" && coverage === "limited") return "limited" as const;
  return Object.hasOwn(knowledgeStatuses, verdict ?? "") ? knowledgeStatuses[verdict as keyof typeof knowledgeStatuses] : "notChecked";
}
