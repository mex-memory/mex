/**
 * The $0 self-check for `when:` patterns learned from a review (plan sheet
 * 31). A pattern is kept only if it matches the code the reviewer objected
 * to, not the fixed code; names something of its own (not only keywords,
 * short names or variables the reviewed code declared); touches the lines
 * the comment was left on; and is rare in the entry's area. Otherwise the
 * entry keeps its path scope alone. The native hook does the matching, so
 * literal and structural patterns behave exactly as they will at delivery.
 */
import { execFile, spawnSync } from "node:child_process";
import { z } from "zod";
import { nativeBinary } from "./check.js";
import { knowledgeProject, type KnowledgeOptions } from "./context.js";
import type { KnowledgeEntry } from "./entry.js";
import type { GateContext } from "./gate-types.js";

export type WhenPattern = NonNullable<KnowledgeEntry["mex"]["when"]>[number];

export interface PatternCandidate extends WhenPattern {
  /** The code the reviewer objected to. */
  objected: string;
  /** The same code after the fix. */
  fixed: string;
  /**
   * The line or lines the review comment was left on, as they read in
   * `objected`. A pattern must touch them unless they are a code comment.
   */
  anchor?: string;
}

const patternVerdict = z.object({
  keep: z.boolean(),
  reason: z.string(),
  common: z.boolean(),
  files: z.number().int().nonnegative(),
  matched: z.number().int().nonnegative(),
  occurrences: z.number().int().nonnegative(),
  index_counts: z.array(z.number().int().nonnegative()).max(12).optional(),
  directive: z.boolean().optional(),
});
export type PatternVerdict = z.infer<typeof patternVerdict>;
const patternReply = z.object({ ok: z.literal(true), results: z.array(patternVerdict) });

/** At most this many candidates per call; the native side refuses more. */
export const PATTERN_CHECK_MAX = 64;
export const patternCountKey = (scope: string, pattern: string) => JSON.stringify([scope, pattern]);

/**
 * Checks each candidate against its review and the files `scope` covers.
 * Returns null when the check couldn't run (no native binary, a crash):
 * callers then keep no pattern, never an unchecked one.
 */
export function checkPatterns(candidates: readonly PatternCandidate[], scope: readonly string[],
  options: KnowledgeOptions & Pick<GateContext, "checkTree" | "checkIndex">): PatternVerdict[] | null {
  if (!candidates.length) return [];
  if (candidates.length > PATTERN_CHECK_MAX) return null;
  const binary = nativeBinary(options.env);
  if (!binary) return null;
  const target = options.checkTree && options.checkIndex
    ? { checkout: options.checkTree, project_id: options.checkIndex.projectId, record_directory: options.checkIndex.recordDirectory }
    : liveTarget(options);
  // Reading a scope of a thousand files takes tens of seconds on a slow disk. Only background learning waits for it,
  // and a check cut short would cost a good rule its pattern.
  const run = spawnSync(binary, ["--pattern-check"], {
    input: JSON.stringify({
      ...target, scope,
      candidates: requestCandidates(candidates),
    }),
    encoding: "utf8", timeout: 120_000, windowsHide: true, maxBuffer: 1 << 20,
    env: { ...(options.env ?? process.env), MEX_BACKGROUND: "1" },
  });
  return parseReply(run.stdout, candidates.length);
}

/** Check a scope of pinned Git blobs without writing or indexing file copies. */
export async function checkPinnedPatterns(candidates: readonly PatternCandidate[], checkout: string,
  area?: { blobs: readonly string[]; scope: readonly string[]; indexScopeMasks: readonly number[] },
  env: NodeJS.ProcessEnv = process.env): Promise<PatternVerdict[] | null> {
  if (!candidates.length) return [];
  if (candidates.length > PATTERN_CHECK_MAX) return null;
  const reply = await requestPatternCheck({
    checkout, pinned_blobs: area?.blobs ?? [], scope: area?.scope, index_scope_masks: area?.indexScopeMasks,
    candidates: requestCandidates(candidates),
  }, env);
  return parseReply(reply, candidates.length);
}

const historyReply = z.object({ history_adds: z.array(z.number().int().nonnegative()) });

/** Replay directives with the same matcher that proved them. */
export async function checkDirectiveHistory(log: string, directives: readonly string[], checkout: string): Promise<number[] | null> {
  if (!directives.length) return [];
  if (!log) return directives.map(() => 0);
  const reply = await requestPatternCheck({ checkout, directives, history: Buffer.from(log).toString("base64") }, process.env);
  try {
    const parsed = historyReply.safeParse(JSON.parse(reply || "{}"));
    if (parsed.success && parsed.data.history_adds.length === directives.length) return parsed.data.history_adds;
  } catch { /* missing or invalid native reply */ }
  return null;
}

async function requestPatternCheck(request: object, env: NodeJS.ProcessEnv): Promise<string | null> {
  const binary = nativeBinary(env);
  if (!binary) return null;
  return new Promise(resolve => {
    const child = execFile(binary, ["--pattern-check"], {
      encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 1 << 20,
      env: { ...env, MEX_BACKGROUND: "1" },
    }, (error, stdout) => resolve(error ? null : stdout));
    child.stdin?.on("error", () => { /* execFile reports process failure */ });
    child.stdin?.end(JSON.stringify(request));
  });
}

function requestCandidates(candidates: readonly PatternCandidate[]) {
  return candidates.map(({ type, match, pattern, objected, fixed, anchor = "" }) => ({ type, match, pattern, objected, fixed, anchor }));
}

function parseReply(stdout: string | null, count: number): PatternVerdict[] | null {
  try {
    const parsed = patternReply.safeParse(JSON.parse(stdout || "{}"));
    if (!parsed.success || parsed.data.results.length !== count) return null;
    return parsed.data.results;
  } catch {
    return null;
  }
}

function liveTarget(options: KnowledgeOptions) {
  const project = knowledgeProject(options);
  return { checkout: project.root, project_id: project.projectId, record_directory: project.location.directory };
}

/** The patterns an entry may carry: the candidates the self-check kept. */
export function keptPatterns(candidates: readonly PatternCandidate[], verdicts: readonly PatternVerdict[] | null): WhenPattern[] {
  if (!verdicts) return [];
  return candidates.filter((_, i) => verdicts[i]?.keep).map(({ type, match, pattern }) => ({ type, match, pattern }));
}
