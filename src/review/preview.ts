import { dirname } from "node:path";
import { askHook } from "../knowledge/what.js";
import { KnowledgeError } from "../knowledge/entry.js";
import { detectCaller, type CallerInput } from "../repo-start/caller.js";

/** A rule update the judge proposed for a tracked file, waiting for the person to see its exact diff. */
export interface RulePreview { id: string; agent: string; session: string; text: string; hash: string; }
interface PreviewReply { ok: boolean; previews?: RulePreview[]; recorded?: boolean; message?: string; }
interface PreviewHome { home: string; env?: NodeJS.ProcessEnv; }

function ask(request: Record<string, unknown>, target?: PreviewHome): PreviewReply | undefined {
  const env = target && { ...target.env ?? process.env, MEX_HOME: dirname(target.home) };
  const reply = askHook("--judge-preview", request, env, target?.home) as PreviewReply | undefined;
  if (reply && !reply.ok) throw new KnowledgeError("RECORD_UNAVAILABLE", reply.message ?? "MEX couldn't read its session record.");
  return reply;
}

/** Read only. Without the hook program there is no session record, so nothing can wait. */
export function rulePreviews(projectPath: string, target?: PreviewHome): RulePreview[] {
  return ask({ cwd: projectPath }, target)?.previews ?? [];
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
export function recordPreviewSeen(projectPath: string, preview: RulePreview, target?: PreviewHome): { recorded: boolean; message: string } {
  const reply = ask({ cwd: projectPath, record: { id: preview.id, hash: preview.hash } }, target);
  if (!reply) return { recorded: false, message: "MEX's hook program is missing, so nothing was recorded. Run mex doctor." };
  return reply.recorded ? { recorded: true, message: "Recorded. MEX makes exactly this change in this working tree within a minute; include it in the same PR." }
    : { recorded: false, message: reply.message ?? "Nothing was recorded." };
}
