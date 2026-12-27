import type { MachineKnowledgeLandingSchema } from "@mex/hub-contracts/machine";
import type { z } from "zod";
import type { KnowledgeData } from "./knowledge.js";
import { compareRows, ensureRepo, itemSummary, partialNotes, scopedRows } from "./knowledge-list.js";
import { emptyStatusCounts } from "./read.js";
import { countForgotten } from "./knowledge-forgotten.js";
import type { KnowledgeRow } from "./knowledge-snapshot.js";

type Landing = z.infer<typeof MachineKnowledgeLandingSchema>;
type Kind = KnowledgeRow["kind"];
const kinds: readonly Kind[] = ["rule", "decision", "recipe", "pitfall", "procedure", "fact", "hint"];
const MAX_SCANNED_AREAS = 2_048;
const MAX_SHOWN_AREAS = 48;

function emptyGroup() {
  return { count: 0, statusCounts: emptyStatusCounts(), topItems: [] as KnowledgeRow[] };
}
type Group = ReturnType<typeof emptyGroup>;

function insertTop(top: KnowledgeRow[], row: KnowledgeRow, compare = compareRows) {
  if (top.length === 3 && compare(row, top[2]) >= 0) return;
  top.push(row);
  top.sort(compare);
  if (top.length > 3) top.pop();
}

function addToGroup(group: Group, row: KnowledgeRow) {
  group.count++;
  group.statusCounts[row.status]++;
  insertTop(group.topItems, row);
}

function summarize({ topItems, ...counts }: Group) {
  return { ...counts, topItems: topItems.map(itemSummary) };
}

export function readKnowledgeLanding(data: KnowledgeData, repo?: string): Landing {
  ensureRepo(data.location, repo);
  const { snapshot, generatedAt, updatingSince } = data.get();
  const areas = new Map<string, { pattern: string; repoId?: string; group: Group }>();
  const byKind = new Map<Kind, Group>();
  const breakdown = { personal: 0, team: 0, trial: 0 };
  let omittedAreas = false;
  let proposalCount = 0;
  for (const row of scopedRows(snapshot, repo)) {
    if (row.proposal) { proposalCount++; continue; }
    if (row.audience === "team") breakdown.team++;
    else breakdown.personal++;
    if (row.trial) breakdown.trial++;
    let kind = byKind.get(row.kind);
    if (!kind) byKind.set(row.kind, kind = emptyGroup());
    addToGroup(kind, row);

    for (const pattern of new Set(row.scope)) {
      const repoId = pattern === "**" ? undefined : row.repoId;
      const key = repoId ? repoId + ":" + pattern : pattern;
      let area = areas.get(key);
      if (!area) {
        if (areas.size >= MAX_SCANNED_AREAS) { omittedAreas = true; continue; }
        areas.set(key, area = { pattern, repoId, group: emptyGroup() });
      }
      addToGroup(area.group, row);
    }

  }

  const partial = partialNotes(snapshot, repo) ?? [];
  if (omittedAreas || areas.size > MAX_SHOWN_AREAS) partial.push({ note: "Some areas aren’t shown. Browse all items to see their full scope." });
  return {
    generatedAt, updatingSince, partial: partial.length ? partial : undefined,
    breakdown, proposalCount, forgottenCount: countForgotten(data, snapshot, repo),
    groups: {
      byKind: kinds.flatMap((kind) => byKind.has(kind) ? [{ kind, ...summarize(byKind.get(kind)!) }] : []),
      byArea: [...areas.values()]
        .sort((a, b) => Number(b.pattern === "**") - Number(a.pattern === "**") || b.group.count - a.group.count
          || a.pattern.localeCompare(b.pattern) || (a.repoId ?? "").localeCompare(b.repoId ?? ""))
        .slice(0, MAX_SHOWN_AREAS)
        .map(({ pattern, repoId, group }) => ({ pattern, repoId, ...summarize(group) })),
    },
  };
}
