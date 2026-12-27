import type { HubProblemCode } from "@mex/hub-contracts";

/** A request failure with a status, a code and a plain title; the dashboard's error handler reads all three. */
export class HubHttpError extends Error {
  readonly status: number;
  readonly code: HubProblemCode;
  readonly title: string;

  constructor(status: number, code: HubProblemCode, title: string, detail: string) {
    super(detail);
    this.name = "HubHttpError";
    this.status = status;
    this.code = code;
    this.title = title;
  }
}

export function invalidRequest(detail: string): HubHttpError {
  return new HubHttpError(400, "INVALID_REQUEST", "Invalid request", detail);
}

export function notFound(detail: string): HubHttpError {
  return new HubHttpError(404, "NOT_FOUND", "Resource not found", detail);
}
