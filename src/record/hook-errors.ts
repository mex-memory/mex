import { join } from "node:path";
import { z } from "zod";
import { readBoundedTextFile } from "../knowledge/files.js";
import { offsetDateTime } from "../offset-datetime.js";

const kind = z.enum(["panic", "parse", "delivery", "busy"]);
const timestamp = offsetDateTime.refine(at => Number.isFinite(Date.parse(at)));
const code = z.string().min(1).max(32);
const count = z.number().int().nonnegative().safe();
const hookErrorsFile = z.object({
  version: z.literal(1),
  counts: z.partialRecord(kind, count),
  codes: z.record(code, count).optional(),
  code_since: z.record(code, timestamp).optional(),
  first: timestamp,
  last_three: z.partialRecord(z.enum(["claude-code", "codex"]), z.record(code, z.array(timestamp).max(3))).optional(),
  recent: z.array(z.object({
    at: timestamp,
    agent: z.string(),
    event: z.string(),
    kind,
    code: code.optional(),
    detail: z.string(),
    activity: z.object({
      session: z.string().min(1).max(512),
      project: z.string().min(1).max(80),
      step_at: timestamp,
      subagent: z.boolean().optional(),
    }).optional().catch(undefined),
  })).max(20),
});

type HookErrorRecent = z.infer<typeof hookErrorsFile>["recent"][number];
export type HookErrors = {
  total: number;
  announced: number;
  counts: Record<string, number>;
  first: string;
  recent: HookErrorRecent[];
  codes?: Record<string, number>;
  codeSince?: Record<string, string>;
  lastThree?: Partial<Record<"claude-code" | "codex", Record<string, string[]>>>;
};

/** What a code means, and what the person can do. Doctor shows these words. */
export const HOOK_ERROR_CODES: ReadonlyArray<readonly [string, string, string]> = [
  ["panic", "MEX recovered from a crash in a hook", "If it repeats, run mex install and report the details"],
  ["parse", "A hook payload could not be read", "If it repeats, run mex install"],
  ["delivery", "MEX could not finish a hook's work", "If it repeats, report the details"],
  ["speed-bump", "The speed bump could not check an edit", "Your agent kept working. If it repeats, report the details"],
  ["stop-check", "The stop checks could not run", "Your agent kept working. If it repeats, report the details"],
  ["lever", "A presentation lever could not run", "Your agent kept working. If it repeats, report the details"],
  ["notice", "A notice could not be prepared", "Your agent kept working. If it repeats, report the details"],
  ["locked", "The local record was locked, so MEX skipped the hook", "Your agent kept working. It usually clears on its own"],
  ["deadline", "A hook ran out of time, so MEX skipped it", "If this keeps happening, run mex doctor"],
  ["killed", "The host stopped a hook before MEX could finish", "If this keeps happening, run mex doctor"],
];

/** Read the Go hook's bounded error file without opening either database. */
export function readHookErrors(directory: string): HookErrors | null {
  try {
    const text = readBoundedTextFile(join(directory, "hook-errors.json"), 64 << 10);
    if (text === undefined) return null;
    const parsed = hookErrorsFile.parse(JSON.parse(text));
    const total = Object.values(parsed.counts).reduce((sum, n) => sum + n, 0);
    if (!Number.isSafeInteger(total)) return null;
    const recent = parsed.recent;
    const errors: HookErrors = { total, announced: total - (parsed.counts.busy ?? 0), counts: parsed.counts, first: parsed.first, recent };
    if (parsed.codes && Object.keys(parsed.codes).length > 0) errors.codes = parsed.codes;
    if (parsed.code_since && Object.keys(parsed.code_since).length > 0) errors.codeSince = parsed.code_since;
    if (parsed.last_three) errors.lastThree = parsed.last_three;
    return errors;
  } catch { return null; }
}


export const HOOK_DAY_MS = 86_400_000;
export interface HookErrorEscalation { code: string; lastAt: string }

/** Escalate a crash/read error right away, or three sightings of the same code in a rolling day. */
export function hookErrorEscalations(errors: HookErrors | null, agent: "claude-code" | "codex", now = Date.now()): HookErrorEscalation[] {
  const legacy = new Map<string, string[]>();
  for (const event of errors?.recent ?? []) {
    if (event.agent !== agent) continue;
    const code = event.code ?? (event.kind === "busy" ? "locked" : event.kind);
    const times = legacy.get(code) ?? [];
    times.push(event.at);
    legacy.set(code, times);
  }
  for (const [code, times] of Object.entries(errors?.lastThree?.[agent] ?? {})) legacy.set(code, times);
  return [...legacy].flatMap(([code, times]) => {
    if (code === "locked") return [];
    const recent = times.map(at => Date.parse(at)).filter(at => at > now - HOOK_DAY_MS && at <= now);
    if (recent.length === 0 || (code !== "panic" && code !== "parse" && recent.length < 3)) return [];
    return [{ code, lastAt: new Date(Math.max(...recent)).toISOString() }];
  }).sort((a, b) => a.code.localeCompare(b.code));
}
