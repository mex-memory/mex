import {
  MachinePickFolderSchema,
  MachineSetupCandidatesSchema, MachineSetupFoldersSchema, MachineSetupPathSchema, MachineSetupRunsSchema, MachineSetupStartSchema, type MachineSetupStartRequest,
  MachineSetupRunSchema, type MachineSetupRun, type MachineSetupAnswerRequest,
  MachineDeepOfferSchema, MachineDeepRunSchema, type MachineDeepAgentId,
  MachineSetupAnswerResultSchema, MachineLocateSchema, MachineSetupLearningSchema, MachineSetupSavedSchema, MachineSetupSnapshotSchema, MachineSetupStepSchema,
} from "@mex/hub-contracts/machine";
import { requestJson } from "./api";

export function getSetup(repo: string | undefined, signal: AbortSignal) {
  return requestJson(repo ? `/setup?${new URLSearchParams({ repo })}` : "/setup", MachineSetupSnapshotSchema, { signal });
}

export function getSetupRuns(signal?: AbortSignal) {
  return requestJson("/setup/runs", MachineSetupRunsSchema, { signal });
}

export function changeSetupRun(run: MachineSetupRun, action: "retry" | "skipFolder", csrfToken: string) {
  return requestJson("/setup/runs/" + encodeURIComponent(run.runId), MachineSetupRunSchema, {
    method: "POST", headers: { "content-type": "application/json", "x-mex-csrf": csrfToken },
    body: JSON.stringify({ action, expectedRevision: run.revision }), timeoutMs: 14_000,
  });
}

/** C4: tell MEX where a moved repo is now. */
export function locateRepo(repo: string, from: string, path: string, requestId: string, csrfToken: string) {
  return requestJson("/projects/" + encodeURIComponent(repo) + "/locate", MachineLocateSchema, {
    method: "POST", headers: { "content-type": "application/json", "x-mex-csrf": csrfToken, "Idempotency-Key": requestId },
    body: JSON.stringify({ requestId, from, path }), timeoutMs: 20_000,
  });
}

export function setupActions(repo: string, csrfToken: string) {
  const path = "/setup/" + encodeURIComponent(repo) + "/";
  const post = <T,>(action: string, schema: { parse(value: unknown): T }, body: unknown, key: string, signal?: AbortSignal) =>
    requestJson(path + action, schema, {
      method: "POST", headers: { "content-type": "application/json", "x-mex-csrf": csrfToken, "Idempotency-Key": key },
      body: JSON.stringify(body), timeoutMs: action === "quote" || action === "learn" ? 45_000 : 14_000, signal,
    });
  return {
    offer: (signal: AbortSignal) => post("analysis-offer", MachineDeepOfferSchema, {}, crypto.randomUUID(), signal),
    quote: (expectedRevision: string, agent: MachineDeepAgentId, key: string, signal: AbortSignal) =>
      post("quote", MachineSetupLearningSchema, { expectedRevision, agent }, key, signal),
    learn: (quoteRevision: string, key: string) => post("learn", MachineSetupStepSchema, { quoteRevision }, key),
    skip: (expectedRevision: string, key: string) => post("skip-learning", MachineSetupSavedSchema, { expectedRevision }, key),
    step: (id: string, action: string, expectedRevision: string, key: string) =>
      post("steps/" + encodeURIComponent(id), MachineSetupStepSchema, { action, expectedRevision }, key),
    answer: (request: MachineSetupAnswerRequest, key: string) => post("questions", MachineSetupAnswerResultSchema, request, key),
  };
}

export function chooseRepoActions(csrfToken: string) {
  const headers = { "x-mex-csrf": csrfToken, "content-type": "application/json" };
  const post = <T,>(path: string, schema: { parse(value: unknown): T }, body: unknown, signal?: AbortSignal) =>
    requestJson("/setup/" + path, schema, { method: "POST", headers, body: JSON.stringify(body), signal });
  return {
    candidates: (signal: AbortSignal) => requestJson("/setup/candidates", MachineSetupCandidatesSchema, { headers, signal }),
    pickFolder: (signal: AbortSignal) => requestJson("/setup/pick-folder", MachinePickFolderSchema, {
      method: "POST", headers, body: "{}", signal, timeoutMs: 185_000,
    }),
    folders: (path: string | null, after: string | undefined, signal: AbortSignal) =>
      post("folders", MachineSetupFoldersSchema, { path, after }, signal),
    check: (path: string, signal: AbortSignal) => post("check-path", MachineSetupPathSchema, { path }, signal),
    start: (request: MachineSetupStartRequest) => post("start", MachineSetupStartSchema, request),
  };
}

export type ChooseRepoActions = ReturnType<typeof chooseRepoActions>;

export function getDeepRun(repoId: string, signal?: AbortSignal, jobId?: string, unopened?: boolean) {
  const query = jobId ? "?" + new URLSearchParams({ job: jobId }) : unopened ? "?unopened=1" : "";
  return requestJson("/repos/" + encodeURIComponent(repoId) + "/deep-analysis" + query, MachineDeepRunSchema, { signal });
}
