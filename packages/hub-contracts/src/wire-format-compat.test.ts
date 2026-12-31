import { describe, expect, it } from "vitest";
import { HubIsoTimestampSchema, HubProblemDetailsSchema } from "./index.js";
import {
  MachineBootstrapSchema,
  MachineKnowledgeDetailSchema,
  MachineKnowledgePageSchema,
  MachineKnowledgeSummarySchema,
  MachineReviewRowSchema,
} from "./machine.js";
import {
  OverviewActivityPanelSchema,
  OverviewGraphHealthDetailsSchema,
  OverviewResponseSchema,
  OverviewWikiHealthDetailsSchema,
} from "./overview.js";
import { SetupCommitDiffRequestSchema, SetupRunSchema } from "./setup.js";
import { SetupContactRequestSchema } from "./contact.js";
import { DiagramSummarySchema } from "./statechart.js";

const now = "2026-08-29T10:00:00.000Z";
const counts = { upToDate: 1, codeChanged: 0, outOfDate: 0, notChecked: 0 };
const filledCounts = { ...counts, limited: 0, noCheck: 0 };
const healthDetails = { indexStatus: "stale", observedAt: now, indexedAt: null, schemaVersion: 1 };
const graphDetails = {
  ...healthDetails,
  lastSuccessfulIndexAt: null, indexedBranch: null, indexedHead: null,
  currentBranch: "main", currentHead: "a".repeat(40),
  extractorVersion: "extractor-1", grammarVersion: "grammar-1",
  parseHealth: { total: 1, ok: 1, partial: 0, failed: 0, failedPaths: [], failedPathsTruncated: false },
  changes: {
    total: 1, added: ["src/new.ts"], modified: [], deleted: [], truncated: false,
    branchChanged: false, manifestChanged: false, configChanged: false, grammarChanged: false,
  },
  allowedJobKinds: ["graph_refresh"], recommendedJobKind: "graph_refresh",
};
const wikiDetails = {
  ...healthDetails, indexedRevision: "b".repeat(64),
  allowedJobKinds: ["wiki_refresh"], recommendedJobKind: "wiki_refresh",
};

describe("Hub contract wire formats", () => {
  it("loads overview schemas derived from refined parent objects", () => {
    expect(OverviewResponseSchema).toBeDefined();
    expect(OverviewActivityPanelSchema.parse({
      availability: "unavailable", observedAt: now, reason: "Activity is not connected.",
    }).availability).toBe("unavailable");
    const activity = {
      availability: "available", observedAt: now, items: [], nextCursor: null, hasMore: false,
      sourceTruncated: false, deterministicRevision: "d".repeat(64), diagnostics: [], diagnosticsTruncated: false,
    };
    expect(OverviewActivityPanelSchema.safeParse(activity).success).toBe(true);
    expect(OverviewActivityPanelSchema.safeParse({ ...activity, nextCursor: "next" }).success).toBe(false);
  });

  it("omits active job IDs and keeps refinements on derived health details", () => {
    expect(OverviewGraphHealthDetailsSchema.parse(graphDetails)).toEqual(graphDetails);
    for (const change of [
      { activeJobId: null },
      { recommendedJobKind: "graph_rebuild" },
      { parseHealth: { ...graphDetails.parseHealth, failed: 1 } },
    ]) expect(OverviewGraphHealthDetailsSchema.safeParse({ ...graphDetails, ...change }).success).toBe(false);

    expect(OverviewWikiHealthDetailsSchema.parse(wikiDetails)).toEqual(wikiDetails);
    for (const change of [{ activeJobId: null }, { recommendedJobKind: "wiki_rebuild" }]) {
      expect(OverviewWikiHealthDetailsSchema.safeParse({ ...wikiDetails, ...change }).success).toBe(false);
    }
  });

  it("keeps sparse enum-key maps and rejects unknown keys", () => {
    const summary = { ...counts, total: 1, onlyYou: 1, team: 0, byKind: { rule: counts } };
    expect(MachineKnowledgeSummarySchema.parse(summary)).toEqual({
      ...summary, ...filledCounts, byKind: { rule: filledCounts },
    });
    expect(MachineKnowledgeSummarySchema.safeParse({ ...summary, byKind: { mystery: counts } }).success).toBe(false);

    const page = {
      generatedAt: now, items: [], total: 1, nextCursor: null,
      counts: { status: counts, kind: { rule: 1 }, audience: {} },
    };
    expect(MachineKnowledgePageSchema.parse(page).counts).toEqual({ status: filledCounts, kind: { rule: 1 }, audience: {} });
    for (const change of [{ kind: { mystery: 1 } }, { audience: { mystery: 1 } }]) {
      expect(MachineKnowledgePageSchema.safeParse({ ...page, counts: { ...page.counts, ...change } }).success).toBe(false);
    }
  });

  it("keeps sparse review disabled maps and rejects unknown actions", () => {
    const { disabled } = MachineReviewRowSchema.shape;
    const sparse = { edit: "Wait until the check finishes." };
    expect(disabled.parse(sparse)).toEqual(sparse);
    expect(disabled.safeParse({ mystery: "Nope." }).success).toBe(false);
  });

  it("keeps the previous GUID grammar for request IDs and revisions", () => {
    const problem = { title: "Nope", status: 400, code: "INVALID_REQUEST", detail: "Bad request." };
    for (const requestId of ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"]) {
      expect(HubProblemDetailsSchema.parse({ ...problem, requestId }).requestId).toBe(requestId);
    }
    expect(HubProblemDetailsSchema.safeParse({ ...problem, requestId: "not-a-guid" }).success).toBe(false);

    const revision = "00000000-0000-0000-0000-000000000192";
    expect(SetupCommitDiffRequestSchema.parse({ revision, path: ".mex/config.json" }).revision).toBe(revision);
  });

  it("keeps accepted https source URL bytes, including uppercase hosts", () => {
    const { sourceUrl } = MachineKnowledgeDetailSchema.shape;
    const url = "https://ABC.Example/Path?Q=1#Frag";
    for (const value of [url, `${url} `]) expect(sourceUrl.parse(value)).toBe(value);
    for (const value of [` ${url}`, "http://example.com", "https://", "not a url"]) {
      expect(sourceUrl.safeParse(value).success).toBe(false);
    }
  });

  it("fills omitted contact defaults", () => {
    expect(SetupContactRequestSchema.parse({ email: "dev@example.test" })).toEqual({
      email: "dev@example.test", name: "",
    });
  });
});

describe("Hub contract timestamps", () => {
  const utcOnly = DiagramSummarySchema.shape.expiresAt;
  const diagram = { id: "a".repeat(32), title: "Check", summary: "A saved check.", kind: "saved", outcome: "passed" };
  const utcValues = [
    "2026-08-29T06:00:00.000Z",
    "2026-08-29T10:00:00Z",
    "2026-08-29T10:00Z",
    "2024-02-29T23:59Z",
    "2024-02-29T23:59:59Z",
  ];
  const offsetValues = [
    "2026-08-29T10:00:00.000+05:00",
    "2026-08-29T10:00:00.000+0530",
    "2026-08-29T10:00:00+05:30",
    "2026-08-29T10:00:00+00:00",
    "2026-08-29T10:00:00+0530",
    "2026-08-29T10:00:00-0530",
    "2026-08-29T10:00+05:00",
    "2026-08-29T10:00+0530",
    "2026-08-29T10:00-0530",
    "2026-08-29T10:00+2359",
  ];

  it.each([...utcValues, ...offsetValues])("keeps %s unchanged when offsets are allowed", (value) => {
    expect(HubIsoTimestampSchema.parse(value)).toBe(value);
  });

  it.each(utcValues)("keeps %s unchanged in Z-only mode", (value) => {
    expect(utcOnly.parse(value)).toBe(value);
  });

  it.each(offsetValues)("rejects offset %s in Z-only mode", (value) => {
    expect(utcOnly.safeParse(value).success).toBe(false);
  });

  it.each(["+05:99", "+2400", "+99:00", "+24:00", "+0560", "-2400", "+05", "+053", "+05300", "+5:30", "+05:3", "+053:0", "0530", "Z+0530"])(
    "rejects invalid offset %s with and without seconds",
    (zone) => {
      for (const clock of ["10:00", "10:00:00"]) {
        const value = `2026-08-29T${clock}${zone}`;
        expect(HubIsoTimestampSchema.safeParse(value).success).toBe(false);
        expect(utcOnly.safeParse(value).success).toBe(false);
      }
    },
  );

  it.each([
    "2026-02-29T10:00", "2100-02-29T10:00", "2026-02-30T10:00", "2026-04-31T10:00",
    "2026-13-01T10:00", "2026-00-10T10:00", "2026-08-00T10:00", "2026-08-32T10:00",
    "2026-08-29T24:00", "2026-08-29T10:60",
  ])("rejects impossible calendar or clock time %s in every form", (prefix) => {
    for (const suffix of ["Z", ":00Z", ":00.000Z"]) {
      expect(utcOnly.safeParse(prefix + suffix).success).toBe(false);
      expect(HubIsoTimestampSchema.safeParse(prefix + suffix).success).toBe(false);
    }
    for (const suffix of ["+05:30", "+0530", ":00+05:30", ":00+0530", ":00.000-0530"]) {
      expect(HubIsoTimestampSchema.safeParse(prefix + suffix).success).toBe(false);
    }
  });

  it.each([
    "2026-08-29T10:00:60Z", "2026-08-29T10:00:60+0530", "2026-08-29T10:00", "2026-08-29T10:00:00",
    "2026-08-29T10Z", "2026-08-29T10:00.5Z", "2026-08-29T10:00.5+0530", "2026-08-29T10:00z",
    "2026-08-29T10:00Z\n", " 2026-08-29T10:00Z", "2026-08-29",
  ])("rejects malformed timestamp %j in both modes", (value) => {
    expect(utcOnly.safeParse(value).success).toBe(false);
    expect(HubIsoTimestampSchema.safeParse(value).success).toBe(false);
  });

  it("applies the same timestamp rules on contract fields", () => {
    expect(MachineBootstrapSchema.parse({ csrfToken: "token", expiresAt: "2026-08-29T10:00+0530" }).expiresAt)
      .toBe("2026-08-29T10:00+0530");
    expect(SetupRunSchema.shape.startedAt.parse("2026-08-29T10:00Z")).toBe("2026-08-29T10:00Z");
    expect(SetupRunSchema.shape.finishedAt.parse("2026-08-29T10:00-0530")).toBe("2026-08-29T10:00-0530");
    expect(DiagramSummarySchema.parse({ ...diagram, expiresAt: "2026-08-29T10:00Z" }).expiresAt).toBe("2026-08-29T10:00Z");
    expect(DiagramSummarySchema.safeParse({ ...diagram, expiresAt: "2026-08-29T10:00+0530" }).success).toBe(false);
  });
});
