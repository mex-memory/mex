import { z } from "zod";
import type { BuildResult } from "./engine.js";
import { GRAPH_ENGINE_MAX_MEMORY_MB } from "./sizing.js";
import { GRAPH_CORPUS_LIMITS, type GraphCorpusLimitName } from "./corpus-policy.js";

/** Private process boundary. Never serialize graph rows, source, or raw errors. */
export const GRAPH_CANDIDATE_MESSAGE_BYTES = 1024 * 1024;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string().max(8192);
const identity = z.object({ realPath: text, dev: z.string().regex(/^\d+$/u), ino: z.string().regex(/^\d+$/u) }).strict();

export const graphCandidateRequest = z.object({
  version: z.literal(1),
  operation: z.enum(["refresh", "rebuild"]),
  engineFallbackReason: z.string().min(1).max(200).optional(),
  projectRoot: text,
  candidatePath: text,
  workspace: text,
  workspaceIdentity: identity,
  mexIdentity: identity,
  // A lowered source-file limit from the parent. Never above the policy limit, so the request cannot widen the corpus.
  maxSourceFiles: count.positive().max(GRAPH_CORPUS_LIMITS.maxSourceFiles).optional(),
}).strict();
export type GraphCandidateRequest = z.infer<typeof graphCandidateRequest>;

export const graphCandidateProgress = z.object({
  phase: z.enum(["parse", "resolve"]),
  completed: count.optional(),
  total: count.positive().optional(),
}).strict().refine((value) => value.total === undefined
  || (value.completed !== undefined && value.completed <= value.total));
export type GraphCandidateProgress = z.infer<typeof graphCandidateProgress>;

const buildResult = z.object({
  filesIndexed: count,
  nodesCreated: count,
  edgesCreated: count,
  durationMs: z.number().finite().nonnegative(),
  health: z.object({ ok: count, partial: count, failed: count }).strict().optional(),
  skipped: z.array(z.object({
    filePath: text,
    reason: z.enum(["corpus-limit", "binary", "unreadable", "missing"]),
    limit: text,
    limitBytes: count,
    observedBytes: count.optional(),
    message: text,
  }).strict()).max(20_000).optional(),
  // Language ids, counts and a reason built from codes; no path or raw engine message.
  engine: z.object({
    languages: z.array(z.string().max(40)).max(32),
    files: count,
    fallbackFiles: count,
    fellBack: z.string().max(200).optional(),
    runtime: z.enum(["native", "wasi", "node"]).optional(),
    nativeUnavailable: z.string().max(200).optional(),
    wallMs: count.optional(),
    peakRssMb: count.optional(),
    cpuMs: count.optional(),
  }).strict().optional(),
  // Fixed-vocabulary reasons and counts only; no path crosses this boundary.
  refresh: z.object({
    mode: z.enum(["incremental", "full"]),
    fallbackReason: z.string().max(200).optional(),
    filesChanged: count,
    filesReextracted: count,
    publication: z.enum(["delta", "full"]),
    publicationFallbackReason: z.string().max(200).optional(),
    filesRewritten: count,
  }).strict().optional(),
}).strict() satisfies z.ZodType<BuildResult>;

/** CPU time and peak memory of the candidate process for the usage log. */
const candidateUsage = z.object({
  cpuMs: count,
  peakRssMb: count,
  enginePeakRssMb: count.optional(),
}).strict();
export type GraphCandidateUsage = z.infer<typeof candidateUsage>;

export const graphCandidateMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }).strict(),
  z.object({ type: z.literal("progress"), progress: graphCandidateProgress }).strict(),
  z.object({ type: z.literal("complete"), result: buildResult, usage: candidateUsage.optional() }).strict(),
  z.object({
    type: z.literal("failed"),
    category: z.enum(["compatibility", "staging", "failed"]),
    usage: candidateUsage.optional(),
    engineMemoryLimitMb: count.positive().max(GRAPH_ENGINE_MAX_MEMORY_MB).optional(),
    corpusLimit: z.custom<GraphCorpusLimitName>((value) =>
      typeof value === "string" && Object.hasOwn(GRAPH_CORPUS_LIMITS, value)).optional(),
  }).strict(),
]);
export type GraphCandidateMessage = z.infer<typeof graphCandidateMessage>;

export function boundedCandidateMessage(value: unknown): GraphCandidateMessage | null {
  try {
    // JSON is also the fork serialization mode; this bounds the complete payload,
    // rather than merely capping an individual diagnostics array.
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > GRAPH_CANDIDATE_MESSAGE_BYTES) return null;
    const parsed = graphCandidateMessage.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
