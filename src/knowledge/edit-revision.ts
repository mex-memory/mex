import { KnowledgeError, type KnowledgeEntry } from "./entry.js";
import { editedEntry } from "./mutations.js";
import type { KnowledgeOptions, NoteInput } from "./store.js";
import { prepareTeamWrite, type TeamPreview } from "./team.js";

/**
 * Preview and apply run in different processes. A revision that includes a
 * clock value (an edit's instant, a retirement's UTC day, a share or upgrade
 * branch named for that day) would never match a later clock. The token
 * carries the preview's instant, and apply rebuilds at that instant.
 * The instant is canonical UTC (`toISOString`) so a rewritten token cannot
 * name another moment and still parse.
 */
const INSTANT = String.raw`(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)`;
const EDIT_REVISION = new RegExp(`^${INSTANT}~((?:sha256:)?[a-f0-9]{64})$`);
// Share prints 16 hex. Team edits, retirements, and upgrades print 64.
const CLOCKED_REVISION = new RegExp(`^${INSTANT}~((?:sha256:)?[a-f0-9]{64}|[a-f0-9]{16})$`);

export function stampEditRevision(at: Date, revision: string): string {
  return `${at.toISOString()}~${revision}`;
}

function splitStamped(token: string, pattern: RegExp): { at: Date; revision: string } | undefined {
  const match = pattern.exec(token);
  const instant = match?.[1];
  const revision = match?.[2];
  if (!instant || !revision) return undefined;
  const at = new Date(instant);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== instant) return undefined;
  return { at, revision };
}

export function splitEditRevision(token: string): { at: Date; revision: string } | undefined {
  return splitStamped(token, EDIT_REVISION);
}

/** An --expect token that may be a 16-hex share revision or a 64-hex hash. */
export function splitClockedRevision(token: string): { at: Date; revision: string } | undefined {
  return splitStamped(token, CLOCKED_REVISION);
}

/** `expectToken` is the preview's token. Without it, this is the preview. */
export function teamEditRevision(
  entry: KnowledgeEntry,
  input: NoteInput,
  options: KnowledgeOptions,
  expectToken?: string,
  now = new Date(),
): { preview: TeamPreview; token: string } {
  const stamped = expectToken === undefined ? undefined : splitEditRevision(expectToken);
  if (expectToken !== undefined && !stamped) {
    throw new KnowledgeError("STALE_PREVIEW", "The entry or proposed change changed; preview it again.");
  }
  const when = stamped?.at ?? now;
  const preview = prepareTeamWrite(editedEntry(entry, input, when), options, input.text);
  if (stamped && preview.revision !== stamped.revision) {
    throw new KnowledgeError("STALE_PREVIEW", "The entry or proposed change changed; preview it again.");
  }
  return { preview, token: stampEditRevision(when, preview.revision) };
}

/**
 * A team retirement records its UTC day. Preview and apply are different
 * processes, so the token carries the preview's instant and apply uses that
 * day even when the clock has crossed midnight.
 */
export function teamRetireRevision(
  entry: KnowledgeEntry,
  reason: string,
  action: "forget" | "wrong",
  options: KnowledgeOptions,
  expectToken?: string,
  now = new Date(),
): { preview: TeamPreview; token: string } {
  const stamped = expectToken === undefined ? undefined : splitEditRevision(expectToken);
  if (expectToken !== undefined && !stamped) {
    throw new KnowledgeError("STALE_PREVIEW", "The entry or proposed change changed; preview it again.");
  }
  const when = stamped?.at ?? now;
  const retired = { reason, by: `mex ${action}`, at: when.toISOString().slice(0, 10) };
  const preview = prepareTeamWrite({ ...entry, mex: { ...entry.mex, status: "retired", retired } }, options);
  if (stamped && preview.revision !== stamped.revision) {
    throw new KnowledgeError("STALE_PREVIEW", "The entry or proposed change changed; preview it again.");
  }
  return { preview, token: stampEditRevision(when, preview.revision) };
}
