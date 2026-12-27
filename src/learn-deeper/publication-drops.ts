import { z } from "zod";
import { EntryIdSchema } from "../knowledge/entry.js";
import type { DropReason, Dropped, GateResult, Proposal } from "../knowledge/gate-types.js";
import { producerEntryId } from "../knowledge/producers.js";
import type { RecordWriter } from "../record/index.js";

const LIMIT = 32;
const reasons = {
  invalid: "The proposal did not meet the entry format.",
  "inactive-producer": "This producer is disabled.",
  secret: "A privacy check flagged the proposal.",
  "undefined-command": "A command, link, or check could not be verified.",
  "no-anchor": "No current file or check supported the entry.",
  "quote-not-found": "The quote could not be verified.",
  forgotten: "The entry was previously dismissed.",
  "duplicate-entry": "The entry is already recorded.",
  "duplicate-rule-line": "A rule file already contains this instruction.",
  "check-fails": "A check did not pass.",
  "checks-unavailable": "The checks could not run.",
  quota: "The batch reached its save limit.",
  "unknown-name": "This rule names something that is not in the repository or the cited text.",
} satisfies Record<DropReason, string>;
const NAMED = /^This rule names [\p{L}\p{N}_.\-/:$@]{1,80}(?:, [\p{L}\p{N}_.\-/:$@]{1,80}){0,3}, which is not in the repository or the cited text\.$/u;
const specifics = [
  [/^Invalid entry at mex\.source\.label:/u, "The source label did not meet the entry format."],
  [/^check can't be recorded: [^\r\n]+ no longer exists$/u, "A scoped file was missing from the check tree."],
  [/^check can't be recorded: no indexed files match the scope$/u, "The index had no files matching a scope."],
  [/^check can't be recorded: the quoted passage (?:was edited|no longer exists)$/u, "The quoted passage could not be found in the checked file."],
  [/^The stated observation differs from today's observation\.$/u, "The check observed a different result."],
] as const;
const safeDetails = new Set([...Object.values(reasons), ...specifics.map(([, detail]) => detail)]);
const reason = z.custom<DropReason>(value => typeof value === "string" && Object.hasOwn(reasons, value));
const rows = z.array(z.object({ entryId: EntryIdSchema, reason,
  detail: z.string().refine(detail => safeDetails.has(detail) || NAMED.test(detail)) }).strict()).max(LIMIT);
export const publicationDropsKey = (job: string) => "learning.deep.publication-drops." + job;

function nameDetail(names: readonly string[] | undefined): string | undefined {
  if (!names?.length) return undefined;
  const kept: string[] = [];
  for (const name of names) {
    if (!/^[\p{L}\p{N}_.\-/:$@]{1,80}$/u.test(name)) continue;
    const sentence = "This rule names " + [...kept, name].join(", ") + ", which is not in the repository or the cited text.";
    if (sentence.length > 240) break;
    kept.push(name);
    if (kept.length === 4) break;
  }
  return kept.length ? "This rule names " + kept.join(", ") + ", which is not in the repository or the cited text." : undefined;
}

function safeDetail(drop: Dropped): string {
  // Evaluator messages can contain repository paths and source fragments.
  if (drop.reason === "unknown-name") return nameDetail(drop.names) ?? reasons[drop.reason];
  return specifics.find(([pattern]) => pattern.test(drop.detail ?? ""))?.[1] ?? reasons[drop.reason];
}

export function readPublicationDrops(raw: string | undefined): z.infer<typeof rows> {
  // A full batch of name drops still names the identifier. Anything larger is ignored.
  if (!raw || Buffer.byteLength(raw) > 16384) return [];
  try { return rows.safeParse(JSON.parse(raw)).data ?? []; }
  catch { return []; }
}

/** Record only bounded metadata alongside the gate's atomic publication. */
export function recordPublicationDrops(writer: RecordWriter, project: string, job: string,
  proposals: readonly Proposal[], results: readonly GateResult[]): void {
  if (!results.some(result => result.status === "dropped")) return;
  const key = publicationDropsKey(job);
  const records = new Map(readPublicationDrops(writer.setting(project, key)).map(row => [row.entryId, row]));
  for (const [i, result] of results.entries()) {
    if (result.status !== "dropped") continue;
    const proposal = proposals[i]!;
    const entryId = proposal.id ?? producerEntryId(proposal.producer, proposal.key);
    if (!EntryIdSchema.safeParse(entryId).success) continue;
    records.set(entryId, { entryId, reason: result.reason, detail: safeDetail(result) });
  }
  writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
    .run(project, key, JSON.stringify([...records.values()].slice(0, LIMIT)));
}

/** Record rules dropped because they name something the repository and the cited text do not contain. */
export function recordUnknownNames(writer: RecordWriter, project: string, job: string,
  drops: readonly { proposal: Proposal; names: readonly string[] }[]): void {
  if (!drops.length) return;
  recordPublicationDrops(writer, project, job, drops.map(drop => drop.proposal),
    drops.map(drop => ({ status: "dropped" as const, reason: "unknown-name" as const, names: drop.names })));
}
