import { askHook } from "../knowledge/what.js";
import { KnowledgeError } from "../knowledge/entry.js";
import { detectCaller, type CallerInput } from "../repo-start/caller.js";

/** A rule update the judge proposed for a tracked file, waiting for the person to see its exact diff. */
export interface RulePreview { id: string; agent: string; session: string; text: string; hash: string; }
interface PreviewReply { ok: boolean; previews?: RulePreview[]; recorded?: boolean; message?: string; }

function ask(request: Record<string, unknown>): PreviewReply | undefined {
  const reply = askHook("--judge-preview", request) as PreviewReply | undefined;
  if (reply && !reply.ok) throw new KnowledgeError("RECORD_UNAVAILABLE", reply.message ?? "MEX couldn't read its session record.");
  return reply;
}

/** Read only. Without the hook program there is no session record, so nothing can wait. */
export function rulePreviews(projectPath: string): RulePreview[] {
  return ask({ cwd: projectPath })?.previews ?? [];
}

/**
 * Claude Code and Codex sessions get one short line about a preview, never the
 * diff, so the receipt that lets it publish comes from here. Only a person at
 * a terminal can give it: an agent can run this command in its own shell.
 */
export function canRecordPreview(json: boolean | undefined, caller: CallerInput = {}): boolean {
  return !json && detectCaller(caller) === "person";
}

/** The hook program records it, and only for the exact text that was shown. */
export function recordPreviewSeen(projectPath: string, preview: RulePreview): { recorded: boolean; message: string } {
  const reply = ask({ cwd: projectPath, record: { id: preview.id, hash: preview.hash } });
  if (!reply) return { recorded: false, message: "MEX's hook program is missing, so nothing was recorded. Run mex doctor." };
  return reply.recorded ? { recorded: true, message: "Recorded. MEX makes exactly this change in this working tree within a minute; include it in the same PR." }
    : { recorded: false, message: reply.message ?? "Nothing was recorded." };
}
