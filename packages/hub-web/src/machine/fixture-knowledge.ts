import { useRef, useState } from "react";
import type { MachineProject } from "@mex/hub-contracts/machine";
import { useFixtureKnowledgeTools } from "./fixture-knowledge-tools";
import type { FixtureVariant, KnowledgeFixture } from "./fixtures";
import type {
  ForgottenItem, KnowledgeCreate, KnowledgeDetail, KnowledgeEdit, KnowledgeEditResult, KnowledgeFilters,
  KnowledgeForget, KnowledgeForgetResult, KnowledgeItem, KnowledgeItemRequest, KnowledgeKind, KnowledgeLandingData,
  KnowledgePageData, KnowledgePreview,
} from "./types";

const fixturePageSize = 20;
const kindOrder: readonly KnowledgeKind[] = ["rule", "decision", "recipe", "pitfall", "procedure", "fact", "hint"];

function listItem({ id, key, repoId, oneLine, kind, audience, status, lastUsedAt, scope, revision, origin, trial, proposal, givenIn7Days }: KnowledgeDetail): KnowledgeItem {
  return { id, key, repoId, oneLine, kind, audience, status, lastUsedAt, scope, revision, origin, trial, proposal, givenIn7Days };
}

function fixtureItems(fixture: KnowledgeFixture): KnowledgeFixture {
  return {
    ...fixture,
    items: fixture.items.map(item => ({
      ...item,
      trial: item.trial ?? item.id === "mx_checkout",
      trialWrong: item.trialWrong ?? false,
      givenIn7Days: item.givenIn7Days ?? (item.lastUsedAt ? Math.min(item.useCount30Days, 6) : 0),
      origin: item.origin ?? (item.audience === "hint" ? "memory"
        : item.source.type === "note" ? "notes" : item.source.type === "team" ? "reviews" : "code"),
    })),
    forgotten: fixture.forgotten.map(item => ({ ...item, disposition: item.audience === "team" ? "dropped" : "forgotten",
      reason: item.audience === "team" ? "Dropped during review." : "Removed from what mex gives your agents." })),
  };
}

function summarizeGroup(items: readonly KnowledgeDetail[]) {
  const statusCounts = { upToDate: 0, limited: 0, codeChanged: 0, outOfDate: 0, notChecked: 0, noCheck: 0 };
  for (const { status } of items) statusCounts[status]++;
  const topItems = items.slice(0, 3).map(listItem);
  return { count: items.length, statusCounts, topItems };
}

function landingOf(fixture: KnowledgeFixture, scopeId?: string): KnowledgeLandingData {
  const scoped = fixture.items.filter(({ repoId }) => !scopeId || repoId === scopeId);
  const items = scoped.filter(item => !item.proposal);
  const recentlyUsed = [...items].sort((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""));
  const byKind = kindOrder.flatMap((kind) => {
    const matching = recentlyUsed.filter((item) => item.kind === kind);
    return matching.length ? [{ kind, ...summarizeGroup(matching) }] : [];
  });

  const areas = new Map<string, { pattern: string; repoId?: string; items: KnowledgeDetail[] }>();
  for (const item of recentlyUsed) {
    for (const pattern of new Set(item.scope)) {
      const repoId = pattern === "**" ? undefined : item.repoId;
      const key = JSON.stringify([repoId, pattern]);
      const area = areas.get(key);
      if (area) area.items.push(item);
      else areas.set(key, { pattern, repoId, items: [item] });
    }
  }
  const byArea = [...areas.values()]
    .map(({ pattern, repoId, items }) => ({ pattern, repoId, ...summarizeGroup(items) }))
    .sort((a, b) => Number(b.pattern === "**") - Number(a.pattern === "**") || b.count - a.count || a.pattern.localeCompare(b.pattern));

  const breakdown = { personal: 0, team: 0, trial: 0 };
  for (const item of items) {
    if (item.audience === "team") breakdown.team++;
    else breakdown.personal++;
    if (item.trial) breakdown.trial++;
  }
  return { generatedAt: fixture.generatedAt, groups: { byKind, byArea }, breakdown,
    proposalCount: scoped.length - items.length,
    forgottenCount: fixture.forgotten.filter(({ repoId }) => !scopeId || repoId === scopeId).length };
}

function pageOf(fixture: KnowledgeFixture, filters: KnowledgeFilters, cursor?: string): KnowledgePageData {
  const scoped = fixture.items.filter(({ repoId }) => !filters.scopeId || repoId === filters.scopeId);
  const statusCounts = { upToDate: 0, limited: 0, codeChanged: 0, outOfDate: 0, notChecked: 0, noCheck: 0 };
  const kindCounts: KnowledgePageData["counts"]["kind"] = {};
  const audienceCounts: KnowledgePageData["counts"]["audience"] = {};
  const words = filters.query.trim().toLocaleLowerCase().normalize("NFKC").match(/[\p{L}\p{N}_]+/gu) ?? [];
  const matches: KnowledgeItem[] = [];
  let heldBack = 0;

  for (const item of scoped) {
    if (Boolean(item.proposal) !== (filters.status === "proposed")) continue;
    if (!item.proposal) statusCounts[item.status]++;
    kindCounts[item.kind] = (kindCounts[item.kind] ?? 0) + 1;
    audienceCounts[item.audience] = (audienceCounts[item.audience] ?? 0) + 1;
    if (filters.repoId && item.repoId !== filters.repoId) continue;
    if (filters.kind && item.kind !== filters.kind) continue;
    if (filters.audience && (item.audience === "hint" ? "onlyYou" : item.audience) !== filters.audience) continue;
    if (filters.status && filters.status !== "proposed" && item.status !== filters.status || filters.source && item.origin !== filters.source || filters.trial && !item.trial) continue;
    if (filters.area && !item.scope.includes(filters.area)) continue;
    const searchable = new Set(`${item.oneLine} ${item.text} ${item.kind} ${item.scope.join(" ")}`.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu));
    if (!filters.query || item.id === filters.query || words.length && words.every((word) => searchable.has(word))) {
      // Like the live search: an out-of-date match is held back unless that status is chosen.
      if (filters.query && !filters.status && item.id !== filters.query && item.status === "outOfDate") heldBack++;
      else matches.push(listItem(item));
    }
  }

  const start = cursor === undefined ? 0 : Number(cursor);
  const end = start + fixturePageSize;
  return {
    items: matches.slice(start, end),
    total: matches.length,
    nextCursor: end < matches.length ? String(end) : null,
    counts: { status: statusCounts, kind: kindCounts, audience: audienceCounts },
    generatedAt: fixture.generatedAt,
    updatingSince: fixture.updatingSince,
    ...(heldBack ? { heldBack } : {}),
  };
}

export function teamFile(item: KnowledgeDetail, retiredAt?: string, reason?: string) {
  return [
    "---",
    "mex:",
    `  id: ${item.id}`,
    `  kind: ${item.kind}`,
    `  status: ${retiredAt ? "retired" : "active"}`,
    ...(retiredAt ? ["  retired:", `    at: ${retiredAt.slice(0, 10)}`, `    reason: ${JSON.stringify(reason ?? "Forgotten in mex")}`] : []),
    `  one_line: ${JSON.stringify(item.oneLine)}`,
    "  scope:",
    ...item.scope.map((pattern) => `    - ${JSON.stringify(pattern)}`),
    "---",
    "",
    ...item.text.split("\n"),
  ];
}

export function unifiedDiff(path: string, before: string[], after: string[]) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let sharedEnd = 0;
  while (
    sharedEnd < Math.min(before.length, after.length) - start &&
    before.at(-sharedEnd - 1) === after.at(-sharedEnd - 1)
  ) sharedEnd++;
  const contextStart = Math.max(0, start - 2);
  const beforeEnd = before.length - sharedEnd;
  const afterEnd = after.length - sharedEnd;
  const contextEnd = Math.min(sharedEnd, 2);
  return [
    ...(before.length ? [`--- a/${path}`] : ["new file mode 100644", "--- /dev/null"]),
    `+++ b/${path}`,
    `@@ -${contextStart + 1},${beforeEnd + contextEnd - contextStart} +${contextStart + 1},${afterEnd + contextEnd - contextStart} @@`,
    ...before.slice(contextStart, start).map((line) => ` ${line}`),
    ...before.slice(start, beforeEnd).map((line) => `-${line}`),
    ...after.slice(start, afterEnd).map((line) => `+${line}`),
    ...after.slice(afterEnd, afterEnd + contextEnd).map((line) => ` ${line}`),
  ].join("\n");
}

export interface FixtureKnowledge extends KnowledgePreview {
  applyReview: (at: string, note?: KnowledgeDetail, retireKeys?: readonly string[]) => void;
}

export function useFixtureKnowledge(initial: KnowledgeFixture, projects: readonly MachineProject[], variant: FixtureVariant): FixtureKnowledge {
  const tools = useFixtureKnowledgeTools(variant);
  const [fixture, setFixture] = useState(() => fixtureItems(initial));
  const current = useRef(fixture);
  const sequence = useRef(1);
  const conflictShown = useRef(false);
  const pending = useRef<{ revision: string; signature: string } | null>(null);
  const dropped = useRef(new Map<string, KnowledgeDetail>());
  const revision = () => `r${++sequence.current}`;

  function publish(next: KnowledgeFixture) {
    current.current = next;
    setFixture(next);
  }

  function replace(item: KnowledgeDetail, at: string) {
    publish({
      ...current.current, generatedAt: at,
      items: current.current.items.map((old) => old.key === item.key ? item : old),
    });
  }

  function getCurrent(key: string) {
    const item = current.current.items.find((item) => item.key === key);
    if (!item) throw new Error("This item is no longer available.");
    return item;
  }

  function createNote(request: KnowledgeCreate) {
    const { repoId, kind, scope, text } = request;
    if (!projects.some(({ id }) => id === repoId)) throw new Error("Choose a repo for this note.");
    const at = new Date().toISOString();
    const noteRevision = revision();
    const id = `mx_hubnote${noteRevision.slice(1)}`;
    const item: KnowledgeDetail = {
      id, key: `${repoId}:onlyYou:${id}`, repoId, audience: "onlyYou", kind, scope, text,
      oneLine: text.split("\n")[0].trim().slice(0, 1024),
      revision: noteRevision, status: "noCheck", checks: [], checkSummary: undefined,
      source: { type: "note", via: "hub", at }, origin: "notes", givenIn7Days: 0, lastUsedAt: null, useCount30Days: 0, history: [{ type: "added", at }],
    };
    publish({ ...current.current, generatedAt: at, items: [item, ...current.current.items] });
    return { type: "ok" as const, item };
  }

  function teamPreview(item: KnowledgeDetail, request: KnowledgeEdit | KnowledgeForget, after: string[]) {
    if (item.source.type !== "team") return;
    const { confirmRevision, ...draft } = request;
    const signature = JSON.stringify([draft, after]);
    if (pending.current && confirmRevision === pending.current.revision && signature === pending.current.signature) {
      pending.current = null;
      return;
    }
    const { path, checkout } = item.source;
    const previewRevision = revision();
    pending.current = { revision: previewRevision, signature };
    return { type: "preview" as const, diff: unifiedDiff(path, teamFile(item), after), path, checkout, revision: previewRevision };
  }

  function editNote(request: KnowledgeEdit): KnowledgeEditResult {
    let item = getCurrent(request.key);
    const at = new Date().toISOString();
    if (variant === "conflict" && !conflictShown.current && item.key === "storefront:onlyYou:mx_checkout") {
      conflictShown.current = true;
      item = {
        ...item, revision: revision(),
        text: "Parse the request at the API boundary. Validate the shipping address against the saved cart before contacting the payment provider.\n\nReturn field errors in the same format for both checkout paths.",
        history: [{ type: "edited", at }, ...item.history],
      };
      replace(item, at);
    }
    if (item.revision !== request.expectedRevision) return { type: "conflict", current: item, attempted: request };
    if (item.audience === "hint") throw new Error("Edit this hint in your agent’s memory.");
    const { oneLine, text, kind, scope } = request;
    const updated: KnowledgeDetail = {
      ...item, oneLine, text, kind, scope,
      status: "noCheck", checks: [], checkSummary: undefined,
      source: item.audience === "onlyYou" ? { type: "note", at, via: "hub", edited: true } : item.source,
      evidence: item.audience === "onlyYou" ? undefined : item.evidence,
      history: [{ type: "edited", at }, ...item.history],
    };
    const preview = teamPreview(item, request, teamFile(updated));
    if (preview) return preview;
    updated.revision = revision();
    replace(updated, at);
    return { type: "ok", item: updated };
  }

  function forgetItem(request: KnowledgeForget, wrong = false): KnowledgeForgetResult {
    const item = getCurrent(request.key);
    if (item.revision !== request.expectedRevision) return { type: "conflict", current: item, attempted: request };
    const at = new Date().toISOString();
    const preview = teamPreview(item, request, teamFile(item, at, request.reason));
    if (preview) return preview;
    const trial = !wrong && item.trial && item.audience === "onlyYou";
    if (trial) dropped.current.set(item.key, item);
    const forgotten: ForgottenItem = { id: item.id, repoId: item.repoId, audience: item.audience, at, reason: request.reason,
      disposition: trial ? "dropped" : "forgotten", oneLine: item.oneLine, kind: item.kind, ...(trial ? { restorable: true as const } : {}) };
    publish({ ...current.current, generatedAt: at,
      items: current.current.items.filter(other => other.key !== item.key), forgotten: [forgotten, ...current.current.forgotten] });
    return { type: "ok", item: forgotten };
  }

  function restoreItem({ key }: { key: string }): KnowledgeEditResult {
    const item = dropped.current.get(key);
    if (!item) throw new Error("It was restored already, or mex no longer has its kept copy. Refresh the list.");
    dropped.current.delete(key);
    const at = new Date().toISOString();
    publish({ ...current.current, generatedAt: at, items: [item, ...current.current.items],
      forgotten: current.current.forgotten.filter(other => `${other.repoId}:${other.audience}:${other.id}` !== key) });
    return { type: "ok", item };
  }

  function changeItem(request: KnowledgeItemRequest, action: "permanent" | "check"): KnowledgeEditResult {
    const item = getCurrent(request.key);
    if (item.revision !== request.expectedRevision) throw new Error("This item changed. Open it again.");
    const at = new Date().toISOString();
    const updated: KnowledgeDetail = action === "permanent"
      ? { ...item, trial: false, revision: revision() }
      : { ...item, checkSummary: { status: item.status, checkedAt: at }, checks: item.checks.map(check => ({ ...check, checkedAt: at })) };
    replace(updated, at);
    return { type: "ok", item: updated };
  }

  function applyReview(at: string, note?: KnowledgeDetail, retireKeys: readonly string[] = []) {
    const retired = current.current.items.filter(({ key }) => retireKeys.includes(key));
    const items = current.current.items.filter(({ key }) => key !== note?.key && !retireKeys.includes(key));
    publish({
      ...current.current,
      generatedAt: at,
      items: note ? [note, ...items] : items,
      forgotten: [
        ...retired.map(({ id, repoId, audience, oneLine, kind }) => ({ id, repoId, audience, at, oneLine, kind })),
        ...current.current.forgotten,
      ],
    });
  }

  return {
    tools,
    getLanding: (scopeId) => landingOf(fixture, scopeId),
    getPage: (filters, cursor) => pageOf(fixture, filters, cursor),
    getDetail: (key) => fixture.items.find((item) => item.key === key),
    forgotten: fixture.forgotten,
    createNote,
    editNote,
    forgetItem: request => forgetItem(request),
    markWrong: request => forgetItem(request, true),
    restoreItem,
    makePermanent: request => changeItem(request, "permanent"),
    checkItem: request => changeItem(request, "check"),
    applyReview,
  };
}
