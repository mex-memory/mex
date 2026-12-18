import {
  MachineKnowledgeBriefRequestSchema, MachineKnowledgeBriefSchema, MachineKnowledgeRulesSchema, MachineBriefFoldersRequestSchema, MachineSetupFoldersSchema, MachineRuleWriteSchema, MachineRuleWriteReplySchema,
  MachineForgottenPageSchema, MachineKnowledgeConflictSchema, MachineKnowledgeDetailSchema,
  MachineKnowledgeCreateRequestSchema, MachineKnowledgeCreateResponseSchema, MachineKnowledgeEditRequestSchema, MachineKnowledgeEditResponseSchema,
  MachineKnowledgeForgetRequestSchema, MachineKnowledgeForgetResponseSchema, MachineKnowledgeWrongRequestSchema, MachineKnowledgeItemRequestSchema, MachineKnowledgeLandingSchema, MachineKnowledgePageSchema,
  type MachineKnowledgeBriefRequest, type MachineKnowledgeCheckout, type MachineRuleWrite,
} from "@mex/hub-contracts/machine";
import { HubProblemError, requestJson } from "./api";
import type { KnowledgeCreate, KnowledgeEdit, KnowledgeEditResult, KnowledgeFilters, KnowledgeForget, KnowledgeForgetResult, KnowledgeItemRequest, KnowledgeWrong } from "./types";

function query(path: string, fields: Record<string, string | undefined>) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) if (value) params.set(name, value);
  return params.size ? `${path}?${params}` : path;
}

export function getKnowledgePage(filters: KnowledgeFilters, cursor?: string, signal?: AbortSignal) {
  return requestJson(query("/knowledge", {
    repo: filters.scopeId ?? filters.repoId, q: filters.query, kind: filters.kind, audience: filters.audience,
    status: filters.status, area: filters.area, source: filters.source, trial: filters.trial ? "true" : undefined, cursor,
  }), MachineKnowledgePageSchema, { signal });
}

export function getKnowledgeLanding(repo?: string, signal?: AbortSignal) {
  return requestJson(query("/knowledge/landing", { repo }), MachineKnowledgeLandingSchema, { signal });
}

function itemPath(key: string) { return "/knowledge/items/" + encodeURIComponent(key); }

export function getKnowledgeItem(key: string, signal?: AbortSignal) {
  return requestJson(itemPath(key), MachineKnowledgeDetailSchema, { signal });
}

export function getForgotten(repo?: string, cursor?: string, signal?: AbortSignal) {
  return requestJson(query("/knowledge/forgotten", { repo, cursor }), MachineForgottenPageSchema, { signal });
}

export function getRuleFiles({ repoId, checkout }: MachineKnowledgeCheckout, signal?: AbortSignal) {
  return requestJson(query("/knowledge/rules", { repo: repoId, checkout }), MachineKnowledgeRulesSchema, { signal });
}

interface WriteHeaders { csrfToken: string; idempotencyKey: string }
function write<T>(path: string, schema: { parse(value: unknown): T }, body: unknown, { csrfToken, idempotencyKey }: WriteHeaders, signal?: AbortSignal, timeoutMs?: number) {
  return requestJson(path, schema, {
    method: "POST", body: JSON.stringify(body), signal, timeoutMs,
    headers: { "x-mex-csrf": csrfToken, "idempotency-key": idempotencyKey, "content-type": "application/json" },
  });
}

export function postRuleWrite(input: MachineRuleWrite, headers: WriteHeaders) {
  return write("/knowledge/rules", MachineRuleWriteReplySchema, MachineRuleWriteSchema.parse(input), headers, undefined, 45_000);
}

export function postBriefFolders(scope: MachineKnowledgeCheckout, path: string | null, after: string | undefined, headers: WriteHeaders, signal: AbortSignal) {
  return write("/knowledge/brief/folders", MachineSetupFoldersSchema, MachineBriefFoldersRequestSchema.parse({ ...scope, path, after }), headers, signal);
}

export function postBriefPreview(input: MachineKnowledgeBriefRequest, headers: WriteHeaders, signal: AbortSignal) {
  return write("/knowledge/brief", MachineKnowledgeBriefSchema, MachineKnowledgeBriefRequestSchema.parse(input), headers, signal);
}

export async function postNote(input: KnowledgeCreate, headers: WriteHeaders) {
  const item = await write("/knowledge/notes", MachineKnowledgeCreateResponseSchema, MachineKnowledgeCreateRequestSchema.parse(input), headers);
  return { type: "ok" as const, item };
}

function conflict(error: unknown) {
  if (!(error instanceof HubProblemError) || error.status !== 409) return;
  const parsed = MachineKnowledgeConflictSchema.safeParse(error.body);
  return parsed.success ? parsed.data.current : undefined;
}

function applyFields(revision: string | undefined) {
  return revision ? { apply: true as const, previewRevision: revision } : {};
}

export async function postKnowledgeEdit(input: KnowledgeEdit, headers: WriteHeaders): Promise<KnowledgeEditResult> {
  const { key, confirmRevision, ...fields } = input;
  try {
    const reply = await write(itemPath(key) + "/edit", MachineKnowledgeEditResponseSchema, MachineKnowledgeEditRequestSchema.parse({ ...fields, ...applyFields(confirmRevision) }), headers,
      undefined, fields.approveProposal ? 45_000 : undefined);
    return "preview" in reply ? { type: "preview", ...reply.preview } : { type: "ok", item: reply };
  } catch (error) {
    const current = conflict(error);
    if (current) return { type: "conflict", current, attempted: input };
    throw error;
  }
}

export async function postKnowledgeForget(input: KnowledgeForget, headers: WriteHeaders): Promise<KnowledgeForgetResult> {
  const { key, confirmRevision, ...fields } = input;
  try {
    const reply = await write(itemPath(key) + "/forget", MachineKnowledgeForgetResponseSchema, MachineKnowledgeForgetRequestSchema.parse({ ...fields, ...applyFields(confirmRevision) }), headers);
    return "preview" in reply ? { type: "preview", ...reply.preview } : { type: "ok", item: reply };
  } catch (error) {
    const current = conflict(error);
    if (current) return { type: "conflict", current, attempted: input };
    throw error;
  }
}

export async function postKnowledgeWrong(input: KnowledgeWrong, headers: WriteHeaders): Promise<KnowledgeForgetResult> {
  const { key, confirmRevision, ...fields } = input;
  try {
    const reply = await write(itemPath(key) + "/wrong", MachineKnowledgeForgetResponseSchema, MachineKnowledgeWrongRequestSchema.parse({ ...fields, ...applyFields(confirmRevision) }), headers);
    return "preview" in reply ? { type: "preview", ...reply.preview } : { type: "ok", item: reply };
  } catch (error) {
    const current = conflict(error);
    if (current) return { type: "conflict", current, attempted: input };
    throw error;
  }
}

export async function postKnowledgeRestore({ key }: { key: string }, headers: WriteHeaders) {
  const item = await write(itemPath(key) + "/restore", MachineKnowledgeDetailSchema, {}, headers);
  return { type: "ok" as const, item };
}

export async function postKnowledgeItemAction(action: "permanent" | "check", { key, ...fields }: KnowledgeItemRequest, headers: WriteHeaders) {
  const item = await write(itemPath(key) + "/" + action, MachineKnowledgeDetailSchema, MachineKnowledgeItemRequestSchema.parse(fields), headers,
    undefined, action === "check" ? 135_000 : 45_000);
  return { type: "ok" as const, item };
}
