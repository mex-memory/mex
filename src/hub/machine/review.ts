import type { MachineReviewCard, MachineReviewQueue } from "@mex/hub-contracts/machine";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { hash } from "../../judge/evidence.js";
import { assertNoSecrets, stripHidden } from "../../knowledge/gates.js";
import { openRecordReadOnly, recordLocation } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { hasRetiredReviewSource, snapshotReview, type ReviewGroup } from "../../review/queue.js";
import type { HomeData } from "./home.js";
import { PROJECT_ID, registeredCheckout } from "./knowledge-snapshot.js";
import { activeCheckouts, readStore } from "./read.js";
import { conflictNote, CONFLICT_CHANGED, MAX_CONFLICT_NOTES, reviewNote } from "./review-notes.js";
import { reviewLimits, reviewPoint } from "./review-snapshot.js";
import { HubRequestError } from "./security.js";
import { findExtraReview } from "./review-extra.js";

const querySchema = z.object({
  repo: z.string().regex(PROJECT_ID).optional(),
  cursor: z.string().min(1).max(384).optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/u).transform(Number).pipe(z.number().max(100)).optional(),
});
const cursorSchema = z.object({
  generation: z.string(), repo: z.string().regex(PROJECT_ID).nullable(), offset: z.number().int().positive(),
}).strict();
const PAGE_BYTES = 256 << 10;

export const invalidReview = (detail: string) => new HubRequestError(400, "INVALID_REQUEST", "Invalid Review request", detail);
export const reviewMissing = () => new HubRequestError(404, "INVALID_REQUEST", "Review card unavailable", "This card is no longer waiting.");
export const reviewUnavailable = () => new HubRequestError(503, "REVIEW_UNAVAILABLE", "Review couldn’t be read", "Try again in a moment.");

export function readReviewPage(data: HomeData, location: LocationOptions, query: Record<string, string>): MachineReviewQueue {
  const parsed = querySchema.safeParse(query);
  if (!parsed.success) throw invalidReview("Choose a registered repo and a valid page size.");
  const { repo, cursor, limit = 50 } = parsed.data;
  if (repo && !readStore(openRecordReadOnly, location, (reader) => reader?.project(repo))) throw reviewMissing();
  const { snapshot, generation, updatingSince } = data.getReview();
  let offset = 0;
  if (cursor) {
    let point: z.infer<typeof cursorSchema>;
    try { point = cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))); }
    catch { throw invalidReview("The page cursor is invalid."); }
    if (point.generation !== generation) throw new HubRequestError(409, "REVIEW_CHANGED", "Review changed", "Start again at the first page.");
    if (point.repo !== (repo ?? null)) throw invalidReview("The page cursor belongs to another repo.");
    offset = point.offset;
  }

  const byRepo: MachineReviewQueue["byRepo"] = Object.create(null);
  const partial: NonNullable<MachineReviewQueue["partial"]> = [];
  if (snapshot?.review.partial) partial.push({ note: snapshot.review.partial });
  let oldest: string | null = null;
  for (const [id, { review }] of snapshot?.projects ?? []) {
    byRepo[id] = review.cards.size;
    if (repo && repo !== id) continue;
    if (review.oldest && (!oldest || review.oldest < oldest)) oldest = review.oldest;
    if (review.partial) partial.push({ repoId: id, note: review.partial });
  }
  const all = snapshot?.review.cards ?? [];
  const scoped = repo ? all.filter(({ row }) => row.repoId === repo) : all;
  if (offset && offset >= scoped.length) throw invalidReview("Start again at the first page.");
  const cards = [];
  let next = offset, bytes = 0;
  for (const { row, bytes: length } of scoped.slice(offset, offset + limit)) {
    if (cards.length && bytes + length > PAGE_BYTES) break;
    bytes += length;
    cards.push(row);
    next++;
  }
  const history = !cursor && limit > 1 && snapshot
    ? [...snapshot.projects].filter(([id]) => !repo || repo === id).flatMap(([, sample]) => sample.review.answered ? [sample.review.answered] : [])
    : [];
  const answered = history.length ? {
    total: history.reduce((sum, sample) => sum + sample.total, 0),
    items: history.flatMap(sample => sample.items).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100),
  } : undefined;
  return {
    cards, total: scoped.length, byRepo, oldest, updatingSince, partial: partial.length ? partial : undefined,
    answered,
    nextCursor: next < scoped.length
      ? Buffer.from(JSON.stringify({ generation, repo: repo ?? null, offset: next })).toString("base64url") : null,
  };
}

export function parseReviewKey(key: string) {
  const [repoId, cardId, ...extra] = key.split(":");
  if (extra.length || !PROJECT_ID.test(repoId)
    || !/^(?:rv_(?:[a-f0-9]{24}|conflict_[a-f0-9]{32}|extra_[a-f0-9]{24})|learning\.upkeep\.(?:noise|age|report)\.mx_[a-z0-9]{6,64}\.[a-f0-9]{24})$/u.test(cardId ?? "")) {
    throw invalidReview("Choose a valid Review card.");
  }
  return { repoId, cardId };
}

type ReviewNote = NonNullable<MachineReviewCard["contradiction"]>["current"][number];
export interface ReviewDetail {
  card: MachineReviewCard;
  group: ReviewGroup;
  checkout: string;
  retires: ReviewNote[];
  effectsRevision: string;
}

export type ReviewDetailRead = (
  input: { location: LocationOptions; repoId: string; cardId: string; row: MachineReviewQueue["cards"][number]; now: number; env?: NodeJS.ProcessEnv },
  signal?: AbortSignal,
) => Promise<ReviewDetail>;

export async function readReviewCard(
  data: HomeData, location: LocationOptions, key: string, now: number, env?: NodeJS.ProcessEnv,
  readDetail?: ReviewDetailRead, signal?: AbortSignal,
): Promise<ReviewDetail> {
  const { repoId, cardId } = parseReviewKey(key);
  let { snapshot, ready } = data.getReview();
  if (!snapshot && ready) {
    await ready;
    ({ snapshot } = data.getReview());
  }
  const point = snapshot?.projects.get(repoId)?.review.cards.get(cardId);
  if (!point) throw reviewMissing();
  if (readDetail) return readDetail({ location, repoId, cardId, row: point.row, now, env }, signal);
  if (!import.meta.url.endsWith(".ts")) {
    const { runReviewWorker } = await import("./review-worker.js");
    return runReviewWorker({ type: "detail", location, repoId, cardId, row: point.row, now, env });
  }
  return readReviewDetail(location, repoId, cardId, point.row, now, env);
}

export async function readReviewResponse(
  data: HomeData, location: LocationOptions, key: string, now: number, env?: NodeJS.ProcessEnv,
  readDetail?: ReviewDetailRead, signal?: AbortSignal,
) {
  const { repoId, cardId } = parseReviewKey(key);
  if (!cardId.startsWith("rv_extra_")) return (await readReviewCard(data, location, key, now, env, readDetail, signal)).card;
  const { ready } = data.getReview();
  if (ready) await ready;
  if (!data.getReview().snapshot?.projects.get(repoId)?.review.cards.has(cardId)) throw reviewMissing();
  const extra = import.meta.url.endsWith(".ts") ? findExtraReview(location, repoId, cardId, now, env)
    : await import("./review-worker.js").then(({ runReviewWorker }) => runReviewWorker({ type: "extra", location, repoId, cardId, now, env }));
  if (!extra) throw reviewMissing();
  return extra.card;
}

export async function readReviewDetail(
  location: LocationOptions, repoId: string, cardId: string, point: MachineReviewQueue["cards"][number], now: number, env?: NodeJS.ProcessEnv,
): Promise<ReviewDetail> {
  await setImmediate();
  const { home } = recordLocation({ ...location, create: false });
  const { checkout } = point;
  return readStore(openRecordReadOnly, location, (reader) => {
    if (!reader?.project(repoId) || !registeredCheckout(reader, repoId, checkout)) throw reviewMissing();
    const active = new Set(activeCheckouts(reader, repoId, now));
    if (!active.has(checkout)) throw reviewMissing();
    const group = snapshotReview(reader, repoId, home, checkout, now, reviewLimits).find(({ id }) => id === cardId);
    if (!group || hasRetiredReviewSource(reader, repoId, group)) throw reviewMissing();
    const target = { ...location, home, repoId, checkout, env };
    const current = new Map<string, ReviewNote>();
    const retires = new Map<string, ReviewNote>();
    const retireProofs = new Map<string, string>();
    let useBlocked: string | undefined;
    if (group.conflict) {
      if (group.conflict.conflicts.length > MAX_CONFLICT_NOTES) useBlocked = "This proposal affects more notes than Review can show. Run mex review in this checkout.";
      for (const other of group.conflict.conflicts.slice(0, MAX_CONFLICT_NOTES)) {
        const { note, matches } = conflictNote(reader, target, other, now, true);
        current.set(note.key, note);
        if (note.audience === "onlyYou") {
          retires.set(note.key, { key: note.key, claim: note.claim, audience: note.audience });
          retireProofs.set(note.key, other.revision);
        }
        if (!matches) useBlocked ??= CONFLICT_CHANGED;
      }
      if (group.conflict.replaces) {
        const { note, revision } = reviewNote(reader, target, group.conflict.replaces, "onlyYou", now);
        if (revision) {
          retires.set(note.key, note);
          retireProofs.set(note.key, revision);
        } else useBlocked ??= CONFLICT_CHANGED;
      }
    }
    assertNoSecrets(group.entry);
    const sourcePaths = new Set(group.members.map(({ item }) => item.source.checkout).filter((path) => active.has(path)));
    const paths = [...point.sources.checkouts.filter((path) => sourcePaths.delete(path)), ...sourcePaths];
    const { row } = reviewPoint(repoId, group, checkout, paths.length ? paths : [checkout], active,
      current.size ? { current: [...current.values()] } : undefined);
    if (useBlocked) row.disabled = { ...row.disabled, use: useBlocked };
    const evidence = group.entry.mex.source.quote;
    const checks = group.entry.mex.checks.slice(0, 64).map(check => Object.keys(check.files).join(", ").slice(0, 4096)).filter(Boolean);
    return {
      card: { ...row, text: stripHidden(group.entry.text).trim(), checks,
        evidence: evidence ? [{ label: "Source excerpt", text: stripHidden(evidence).slice(0, 32768) }] : undefined,
      }, group, checkout, retires: [...retires.values()],
      effectsRevision: hash(JSON.stringify([...retireProofs])),
    };
  });
}
