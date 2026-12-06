import { KnowledgeError, type KnowledgeEntry } from "./entry.js";
import { editedEntry } from "./mutations.js";
import type { KnowledgeOptions, NoteInput } from "./store.js";
import { prepareTeamWrite, type TeamPreview } from "./team.js";

/**
 * Preview and apply run in different processes. The revision covers the
 * edited entry, and the entry records the instant of the edit, so a new
 * clock on apply would never match. The token carries that instant.
 * The instant is canonical UTC (`toISOString`) so a rewritten token cannot
 * name another moment and still parse.
 */
const EDIT_REVISION = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)~((?:sha256:)?[a-f0-9]{64})$/;

export function stampEditRevision(at: Date, revision: string): string {
  return `${at.toISOString()}~${revision}`;
}

export function splitEditRevision(token: string): { at: Date; revision: string } | undefined {
  const match = EDIT_REVISION.exec(token);
  const instant = match?.[1];
  const revision = match?.[2];
  if (!instant || !revision) return undefined;
  const at = new Date(instant);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== instant) return undefined;
  return { at, revision };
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
