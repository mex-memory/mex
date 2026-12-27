import {
  MachineAgentSessionDetailSchema, MachineAgentSessionPauseRequestSchema, MachineAgentSessionSchema,
  MachineAgentSessionsSchema, MachineUsageSchema, MachineUsageRefreshResultSchema,
} from "@mex/hub-contracts/machine";
import { requestJson } from "./api";

export interface SessionFilters {
  repo?: string;
  agent?: string;
  days: 7 | 30;
}

export function getSessions({ repo, agent, days }: SessionFilters, before?: string, signal?: AbortSignal) {
  const params = new URLSearchParams({ days: String(days), limit: "30" });
  if (repo) params.set("repo", repo);
  if (agent) params.set("agent", agent);
  if (before) params.set("before", before);
  return requestJson("/sessions?" + params, MachineAgentSessionsSchema, { signal });
}

export function getSessionDetail(id: string, before?: string, signal?: AbortSignal) {
  const query = before ? "?" + new URLSearchParams({ before }) : "";
  return requestJson("/sessions/" + encodeURIComponent(id) + query, MachineAgentSessionDetailSchema, { signal });
}

export function postSessionPause(id: string, paused: boolean, csrfToken: string) {
  const body = MachineAgentSessionPauseRequestSchema.parse({ paused });
  return requestJson("/sessions/" + encodeURIComponent(id) + "/pause", MachineAgentSessionSchema, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mex-csrf": csrfToken, "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify(body),
  });
}

export function getUsage(repo?: string, signal?: AbortSignal) {
  const query = repo ? "?" + new URLSearchParams({ repo }) : "";
  return requestJson("/usage" + query, MachineUsageSchema, { signal });
}

export function postUsageRefresh(csrfToken: string) {
  return requestJson("/usage/refresh", MachineUsageRefreshResultSchema, {
    method: "POST", body: "{}",
    headers: { "content-type": "application/json", "x-mex-csrf": csrfToken, "idempotency-key": crypto.randomUUID() },
  });
}
