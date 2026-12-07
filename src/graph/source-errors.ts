import { GRAPH_CORPUS_LIMITS, GraphCorpusLimitError } from "./corpus-policy.js";

export interface GraphSourceStagingFailure {
  filePath: string;
  operation: "stat" | "read" | "discover" | "parse";
  code?: string;
  message: string;
}

/** A structural sync never publishes a corpus whose source discovery was incomplete. */
export class GraphSourceStagingError extends Error {
  readonly code = "GRAPH_SOURCE_STAGING_FAILED";
  readonly failures: GraphSourceStagingFailure[];

  constructor(failures: GraphSourceStagingFailure[], cause?: unknown) {
    const boundedFailures = failures.slice(0, GRAPH_CORPUS_LIMITS.maxDiagnostics);
    const omitted = failures.length - boundedFailures.length;
    super(cause instanceof GraphCorpusLimitError ? cause.message
      : `Could not stage ${failures.length} source file(s): ${boundedFailures.map((failure) => failure.filePath).join(", ")}${omitted > 0 ? ` (${omitted} more omitted)` : ""}`,
    { cause });
    this.name = "GraphSourceStagingError";
    this.failures = boundedFailures;
  }
}

export function graphCorpusLimitFailure(error: unknown): GraphCorpusLimitError | undefined {
  const cause = error instanceof GraphSourceStagingError ? error.cause : error;
  return cause instanceof GraphCorpusLimitError ? cause : undefined;
}

/** A stable per-file read failure; races and containment failures remain fatal. */
export function unavailableFileReason(error: unknown): "binary" | "unreadable" | "missing" | undefined {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "GRAPH_SOURCE_BINARY" ? "binary" : code === "ENOENT" ? "missing" : code === "EACCES" || code === "EPERM" ? "unreadable" : undefined;
}
export function assertTextSource(source: string): void {
  if (source.includes("\0")) throw Object.assign(new Error("Binary source is not indexed"), { code: "GRAPH_SOURCE_BINARY" });
}
