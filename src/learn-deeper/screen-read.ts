import type { DatabaseSync } from "node:sqlite";
import { learningRunPrefix } from "../record/learning-rows.js";
import type { Candidate, HarvestCursor } from "./harvest/types.js";

/** A queued GitLab job that starts later than this reads again. GitHub reads are kept and topped up instead (review-read.ts). */
export const SCREEN_READ_MS = 15 * 60 * 1000;
export const REUSED_READ = "Using the review history MEX just read";
export const CHECKOUT_CHANGED = "The checkout changed after MEX read the review history, so it is read again.";
export const REMOTE_CHANGED = "The repository remote changed after MEX read the review history, so it is read again.";
export const WINDOW_CHANGED = "The review window changed after MEX read the review history, so it is read again.";
export const READ_TOO_OLD = "The review history MEX read is more than 15 minutes old, so it is read again.";
export const READ_UNUSABLE = "The review history MEX read could not be used, so it is read again.";

const META = "screen";
const CANDIDATE_CHUNK = "screen.cand.";
/** One settings value stays modest. A long history is several rows, deleted with the rest of the job. */
const CHUNK_BYTES = 256 * 1024;

export interface StoredRead {
  version: 1;
  at: string;
  head: string;
  origin: { host: string; slug: string };
  since: string;
  until: string;
  done: boolean;
  gaps: string[];
  descriptions: { decisions: number; plain: number };
  cursor: HarvestCursor;
}

export type ScreenTake =
  | { kind: "none" }
  | { kind: "fresh"; why: string }
  | { kind: "reused"; candidates: Candidate[]; cursor: HarvestCursor; gaps: string[]; descriptions: StoredRead["descriptions"]; done: boolean };

type Reader = { setting(scope: string, key: string): string | undefined | null };

export function screenMetaKey(jobId: string): string {
  return learningRunPrefix(jobId) + META;
}

/**
 * The offer's walk of review history, in the job's own rows. Review text stays here, not in the job params.
 * The job kind deletes the prefix when the job ends, fails or is cancelled.
 */
export function saveScreenRead(db: DatabaseSync, project: string, jobId: string, read: StoredRead, candidates: readonly Candidate[]): void {
  const put = db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)");
  const chunks = chunkCandidates(candidates);
  put.run(project, screenMetaKey(jobId), JSON.stringify({ ...read, version: 1, chunks: chunks.length }));
  chunks.forEach((chunk, index) => put.run(project, learningRunPrefix(jobId) + CANDIDATE_CHUNK + index, JSON.stringify(chunk)));
}

export function takeScreenRead(reader: Reader, project: string, jobId: string, plan: Pick<StoredRead, "head" | "origin" | "since" | "until">, now: number, headNow: string | undefined): ScreenTake {
  const raw = reader.setting(project, screenMetaKey(jobId));
  if (raw === undefined || raw === null) return { kind: "none" };
  if (raw === "") return { kind: "fresh", why: READ_UNUSABLE };
  const loaded = parseScreen(raw, reader, project, jobId);
  if (!loaded) return { kind: "fresh", why: READ_UNUSABLE };
  const why = staleReason(loaded.read, plan, now, headNow);
  if (why) return { kind: "fresh", why };
  return { kind: "reused", candidates: loaded.candidates, cursor: loaded.read.cursor, gaps: loaded.read.gaps, descriptions: loaded.read.descriptions, done: loaded.read.done };
}

function staleReason(read: StoredRead, plan: Pick<StoredRead, "head" | "origin" | "since" | "until">, now: number, headNow: string | undefined): string | undefined {
  if (!headNow || headNow !== read.head || read.head !== plan.head) return CHECKOUT_CHANGED;
  if (read.origin.host !== plan.origin.host || read.origin.slug !== plan.origin.slug) return REMOTE_CHANGED;
  if (read.since !== plan.since || read.until !== plan.until) return WINDOW_CHANGED;
  const at = Date.parse(read.at);
  // A clock that sits behind the saved read is still the same read. Only a real wait expires it.
  if (!Number.isFinite(at) || now - at > SCREEN_READ_MS) return READ_TOO_OLD;
  return undefined;
}

function parseScreen(raw: string, reader: Reader, project: string, jobId: string): { read: StoredRead; candidates: Candidate[] } | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredRead> & { chunks?: unknown };
    if (parsed.version !== 1 || typeof parsed.at !== "string" || typeof parsed.head !== "string") return undefined;
    if (!parsed.origin || typeof parsed.origin.host !== "string" || typeof parsed.origin.slug !== "string") return undefined;
    if (typeof parsed.since !== "string" || typeof parsed.until !== "string" || typeof parsed.done !== "boolean") return undefined;
    if (!parsed.cursor || typeof parsed.cursor !== "object" || !parsed.cursor.sources) return undefined;
    const count = parsed.chunks;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return undefined;
    const candidates: Candidate[] = [];
    for (let index = 0; index < count; index++) {
      const chunk = reader.setting(project, learningRunPrefix(jobId) + CANDIDATE_CHUNK + index);
      if (!chunk) return undefined;
      const rows = JSON.parse(chunk) as unknown;
      if (!Array.isArray(rows)) return undefined;
      candidates.push(...rows as Candidate[]);
    }
    return {
      read: {
        version: 1, at: parsed.at, head: parsed.head, origin: { host: parsed.origin.host, slug: parsed.origin.slug },
        since: parsed.since, until: parsed.until, done: parsed.done,
        gaps: Array.isArray(parsed.gaps) ? parsed.gaps.filter((gap): gap is string => typeof gap === "string") : [],
        descriptions: descriptions(parsed.descriptions), cursor: parsed.cursor,
      },
      candidates,
    };
  } catch { return undefined; }
}

function descriptions(value: StoredRead["descriptions"] | undefined): StoredRead["descriptions"] {
  const decisions = value?.decisions, plain = value?.plain;
  return {
    decisions: typeof decisions === "number" && decisions >= 0 ? decisions : 0,
    plain: typeof plain === "number" && plain >= 0 ? plain : 0,
  };
}

export function chunkCandidates(candidates: readonly Candidate[]): Candidate[][] {
  const chunks: Candidate[][] = [];
  let current: Candidate[] = [];
  let bytes = 2;
  for (const candidate of candidates) {
    const size = Buffer.byteLength(JSON.stringify(candidate)) + 1;
    if (current.length && bytes + size > CHUNK_BYTES) {
      chunks.push(current);
      current = [];
      bytes = 2;
    }
    current.push(candidate);
    bytes += size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}
