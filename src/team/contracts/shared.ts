/**
 * Shared application-layer contracts for the local human-team memory program.
 *
 * These types intentionally describe references, revisions, and failures
 * without encoding the teammate-owned Wiki entity or operation schema.
 */

export const MEX_ERROR_CODES = [
  "NOT_FOUND",
  "VALIDATION_FAILED",
  "REVISION_CONFLICT",
  "INDEX_MISSING",
  "INDEX_STALE",
  "INDEX_CORRUPT",
  "MIGRATION_REQUIRED",
  "PATH_OUTSIDE_PROJECT",
  "JOB_ALREADY_RUNNING",
  "JOB_FAILED",
  "INVALID_REQUEST",
  "UNAUTHORIZED",
  "ORIGIN_REJECTED",
  "OPERATION_INTERRUPTED",
  "INTERNAL_ERROR",
] as const;

export type MexErrorCode = (typeof MEX_ERROR_CODES)[number];

/** Lower-case SHA-256 of the canonical file bytes. */
export type Revision = string;
export type IsoTimestamp = string;
export type RepoRelativePath = string;
export type EntityId = string;
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface EntityRef {
  id: EntityId;
  kind: string;
  title?: string;
}

export type CodeRef =
  | {
      kind: "symbol";
      symbolId: string;
      fingerprint?: string;
    }
  | {
      kind: "file";
      path: RepoRelativePath;
      fingerprint?: string;
    };

export interface RepoState {
  branch: string | null;
  head: string | null;
  dirty: boolean;
  observedAt: IsoTimestamp;
}

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface SourceLocation {
  path: RepoRelativePath;
  startLine?: number;
  endLine?: number;
  startOffset?: number;
  endOffset?: number;
  headingDepth?: number;
}

export interface RecoveryAction {
  label: string;
  command?: string;
  route?: string;
}

export interface Diagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  path?: RepoRelativePath;
  location?: SourceLocation;
  entity?: EntityRef;
  remediation?: readonly RecoveryAction[];
  detail?: Readonly<Record<string, JsonValue>>;
}

/** RFC 9457-compatible problem body with a stable MEX machine code. */
export interface ProblemDetails {
  type?: string;
  title: string;
  status: number;
  code: MexErrorCode;
  detail: string;
  instance?: string;
  diagnostics?: readonly Diagnostic[];
  recovery?: readonly RecoveryAction[];
}

export class MexPortError extends Error {
  readonly problem: ProblemDetails;

  constructor(problem: ProblemDetails) {
    super(problem.detail);
    this.name = "MexPortError";
    this.problem = problem;
  }
}

export interface PageRequest {
  cursor?: string;
  limit?: number;
}

export interface Page<T> {
  items: readonly T[];
  nextCursor: string | null;
}

export interface IndexJobResult {
  state: "succeeded";
  startedAt: IsoTimestamp;
  finishedAt: IsoTimestamp;
  diagnostics: readonly Diagnostic[];
}

/** Validate canonical POSIX repository-relative paths before filesystem use. */
export function isRepoRelativePath(value: string): value is RepoRelativePath {
  if (!value || value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/") || /^[A-Za-z]:\//.test(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
