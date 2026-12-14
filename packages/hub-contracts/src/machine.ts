import { z } from "zod";

const hubModeSchema = z.enum(["background", "terminal"]);
const versionSchema = z.string().min(1);

/** What a person types to open the dashboard. The pages and the server both show it. */
export const OPEN_MEX_COMMAND = "mex";

export const MachineHelloSchema = z.object({
  app: z.literal("mex-hub"),
  version: versionSchema,
  homeId: z.string().min(1),
  mode: hubModeSchema,
});

export const MachineBootstrapSchema = z.object({
  csrfToken: z.string().min(1),
  expiresAt: z.string().datetime({ offset: true }),
});

export const MachineSessionSchema = MachineBootstrapSchema.extend({
  version: versionSchema,
  mode: hubModeSchema,
  // A tab can still read the version from a listener started by an older MEX.
  home: z.object({ path: z.string().min(1), isDefault: z.boolean(), lostOnRebuild: z.literal(true).optional() }).optional(),
});

const checkoutSchema = z.object({
  path: z.string().min(1),
  state: z.enum(["on", "off", "off until"]),
  offUntil: z.string().nullable(),
  exists: z.boolean(),
  /** The checkout still has MEX 0.8 files that no upgrade has handled. */
  legacy: z.literal(true).optional(),
});

const projectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["git", "folder"]),
  shared: z.boolean(),
  provisional: z.enum(["unborn", "shallow"]).nullable(),
  checkouts: z.array(checkoutSchema),
});

export const MachineProjectsSchema = z.object({ projects: z.array(projectSchema) });

export const MachineProblemSchema = z.object({
  title: z.string(),
  status: z.number().int(),
  code: z.string(),
  detail: z.string(),
  requestId: z.string(),
});

export type MachineSession = z.infer<typeof MachineSessionSchema>;
export type MachineProject = z.infer<typeof projectSchema>;
export type MachineCheckout = z.infer<typeof checkoutSchema>;
export type MachineProblem = z.infer<typeof MachineProblemSchema>;

const countSchema = z.number().int().nonnegative();
const isoTimeSchema = z.string().datetime({ offset: true });

export const MachineKnowledgeKindSchema = z.enum(["rule", "recipe", "decision", "pitfall", "procedure", "fact", "hint"]);
export const MachineKnowledgeAudienceSchema = z.enum(["onlyYou", "team", "hint"]);
export const MachineKnowledgeStatusSchema = z.enum(["upToDate", "codeChanged", "outOfDate", "notChecked"]);
export const MachineKnowledgeStatusCountsSchema = z.object({
  upToDate: countSchema,
  codeChanged: countSchema,
  outOfDate: countSchema,
  notChecked: countSchema,
});

export const MachineKnowledgeSummarySchema = MachineKnowledgeStatusCountsSchema.extend({
  total: countSchema,
  onlyYou: countSchema,
  team: countSchema,
  updatingSince: isoTimeSchema.optional(),
  byKind: z.record(MachineKnowledgeKindSchema, MachineKnowledgeStatusCountsSchema),
});

const knowledgeRevisionSchema = z.string().min(1).max(256);
const knowledgeKeySchema = z.string().min(1).max(512);
const knowledgeContentSchema = z.object({
  oneLine: z.string().trim().min(1).max(1024).regex(/^[^\r\n]+$/u),
  text: z.string().trim().min(1).max(8192),
  kind: MachineKnowledgeKindSchema,
  scope: z.array(z.string().trim().min(1).max(512)).min(1).max(32),
});

export const MachineKnowledgeSourceSchema = z.enum(["notes", "reviews", "code", "ruleFiles", "memory"]);

export const MachineKnowledgeItemSchema = knowledgeContentSchema.pick({ oneLine: true, kind: true, scope: true }).extend({
  id: z.string().min(1),
  key: knowledgeKeySchema,
  repoId: z.string().min(1),
  audience: MachineKnowledgeAudienceSchema,
  status: MachineKnowledgeStatusSchema,
  lastUsedAt: isoTimeSchema.nullable(),
  revision: knowledgeRevisionSchema,
  checkout: z.string().min(1).optional(),
  useCount30Days: countSchema.optional(),
  givenIn7Days: countSchema.optional(),
  origin: MachineKnowledgeSourceSchema.optional(),
  trial: z.boolean().optional(),
});

const knowledgeReadState = {
  generatedAt: isoTimeSchema,
  updatingSince: isoTimeSchema.optional(),
  partial: z.array(z.object({ repoId: z.string().optional(), note: z.string() })).optional(),
};

const knowledgeGroupSchema = z.object({
  count: countSchema,
  statusCounts: MachineKnowledgeStatusCountsSchema,
  topItems: z.array(MachineKnowledgeItemSchema).max(3),
});

export const MachineKnowledgeLandingSchema = z.object({
  ...knowledgeReadState,
  groups: z.object({
    byKind: z.array(knowledgeGroupSchema.extend({ kind: MachineKnowledgeKindSchema })).max(7),
    byArea: z.array(knowledgeGroupSchema.extend({
      pattern: z.string().min(1).max(512),
      repoId: z.string().min(1).optional(),
    })),
  }),
  breakdown: z.object({ personal: countSchema, team: countSchema, trial: countSchema }).optional(),
  forgottenCount: countSchema.optional(),
});

const knowledgeSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("recorded"), at: isoTimeSchema, description: z.string().min(1) }),
  z.object({ type: z.literal("note"), at: isoTimeSchema, via: z.enum(["cli", "hub"]).optional(), edited: z.boolean().optional() }),
  z.object({ type: z.literal("session"), at: isoTimeSchema, checkedByModel: z.boolean() }),
  z.object({ type: z.literal("team"), path: z.string().min(1), checkout: z.string().min(1) }),
  z.object({ type: z.literal("agent-memory"), agent: z.string().min(1), observations: countSchema.positive() }),
]);

const knowledgeHistorySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("added"), at: isoTimeSchema }),
  z.object({ type: z.literal("edited"), at: isoTimeSchema }),
  z.object({ type: z.literal("learned"), at: isoTimeSchema }),
  z.object({ type: z.literal("evidence"), at: isoTimeSchema }),
  z.object({ type: z.literal("model-check"), at: isoTimeSchema, outcome: z.enum(["still true", "needs attention", "couldn’t tell"]) }),
  z.object({ type: z.literal("git"), at: isoTimeSchema, action: z.enum(["added", "edited"]), actor: z.string(), sha: z.string() }),
]);

export const MachineKnowledgeDetailSchema = MachineKnowledgeItemSchema.merge(knowledgeContentSchema).extend({
  revision: knowledgeRevisionSchema,
  source: knowledgeSourceSchema,
  evidence: z.string().max(8192).optional(),
  sourceUrl: z.string().url().startsWith("https://").optional(),
  trialWrong: z.boolean().optional(),
  shareBlocked: z.string().optional(),
  checkNotSaved: z.boolean().optional(),
  checks: z.array(z.object({
    kind: z.enum(["key", "command", "section", "source", "value", "symbol", "legacy-grounding", "pattern", "relation", "scope", "until", "quote", "fixture"]),
    target: z.string().min(1).max(2048),
    result: z.enum(["held", "changed", "broken"]).nullable(),
    checkedAt: isoTimeSchema.nullable(),
  })).max(32),
  checkSummary: z.object({ status: MachineKnowledgeStatusSchema, checkedAt: isoTimeSchema.nullable() }).optional(),
  useCount30Days: countSchema,
  useNote: z.string().min(1).optional(),
  editBlocked: z.string().min(1).optional(),
  history: z.array(knowledgeHistorySchema).max(24),
});

export const MachineKnowledgePageSchema = z.object({
  ...knowledgeReadState,
  items: z.array(MachineKnowledgeItemSchema).max(100),
  total: countSchema,
  // A search leaves out matches that are out of date, as mex recall does; this counts them.
  heldBack: countSchema.optional(),
  nextCursor: z.string().nullable(),
  counts: z.object({
    status: MachineKnowledgeStatusCountsSchema,
    kind: z.record(MachineKnowledgeKindSchema, countSchema),
    audience: z.record(MachineKnowledgeAudienceSchema, countSchema),
  }),
});

export const MachineForgottenItemSchema = MachineKnowledgeItemSchema.pick({ id: true, repoId: true, audience: true })
  .extend({
    at: isoTimeSchema, reason: z.string().optional(), disposition: z.enum(["forgotten", "dropped"]).optional(),
    // What the item said, when MEX still has it.
    oneLine: z.string().min(1).max(1024).optional(), kind: MachineKnowledgeKindSchema.optional(),
    // A dropped trial MEX kept whole, so it can come back as it was.
    restorable: z.literal(true).optional(),
  }).strict();

export const MachineForgottenPageSchema = z.object({
  ...knowledgeReadState,
  items: z.array(MachineForgottenItemSchema).max(50),
  nextCursor: z.string().nullable(),
});

const fileRevision = z.string().regex(/^[a-f0-9]{64}$/u);
const teamApply = {
  checkout: z.string().min(1).max(4_096).optional(),
  apply: z.literal(true).optional(),
  previewRevision: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z~[a-f0-9]{64}$/u).optional(),
};
export const MachineKnowledgeCreateRequestSchema = knowledgeContentSchema.partial({ oneLine: true, scope: true })
  .extend({ repoId: z.string().min(1).max(64) }).strict();
export const MachineKnowledgeEditRequestSchema = knowledgeContentSchema.partial({ oneLine: true, kind: true, scope: true })
  .extend({ expectedRevision: fileRevision, ...teamApply }).strict()
  .refine(({ apply, previewRevision }) => Boolean(apply) === Boolean(previewRevision));
export const MachineKnowledgeForgetRequestSchema = z.object({
  reason: z.string().trim().min(1).max(512).optional(), expectedRevision: fileRevision, ...teamApply,
}).strict()
  .refine(({ apply, previewRevision }) => Boolean(apply) === Boolean(previewRevision));
export const MachineKnowledgeWritePreviewSchema = z.object({
  diff: z.string(),
  path: z.string(),
  checkout: z.string(),
  revision: z.string().min(1).max(256),
});
export const MachineKnowledgePreviewReplySchema = z.object({ preview: MachineKnowledgeWritePreviewSchema });
export const MachineKnowledgeCreateResponseSchema = MachineKnowledgeDetailSchema;
export const MachineKnowledgeEditResponseSchema = z.union([MachineKnowledgeDetailSchema, MachineKnowledgePreviewReplySchema]);
export const MachineKnowledgeForgetResponseSchema = z.union([MachineForgottenItemSchema, MachineKnowledgePreviewReplySchema]);
export const MachineKnowledgeWrongRequestSchema = z.object({
  reason: z.string().trim().min(1).max(512), allAlong: z.boolean(), expectedRevision: fileRevision, ...teamApply,
}).strict().refine(({ apply, previewRevision }) => Boolean(apply) === Boolean(previewRevision));
export const MachineKnowledgeItemRequestSchema = z.object({
  expectedRevision: fileRevision, checkout: teamApply.checkout,
}).strict();
export const MachineKnowledgeRestoreRequestSchema = z.object({}).strict();

export const MachineKnowledgeConflictSchema = MachineProblemSchema.extend({
  current: MachineKnowledgeDetailSchema,
  attempted: z.union([MachineKnowledgeEditRequestSchema, MachineKnowledgeForgetRequestSchema, MachineKnowledgeWrongRequestSchema, MachineKnowledgeItemRequestSchema]),
});

const knowledgePathSchema = z.string().min(1).max(4096);
export const MachineKnowledgeCheckoutSchema = z.object({
  repoId: z.string().min(1).max(64),
  checkout: knowledgePathSchema,
}).strict();

export const MachineKnowledgeBriefRequestSchema = MachineKnowledgeCheckoutSchema.extend({
  agent: z.enum(["claude-code", "codex"]),
  path: knowledgePathSchema.optional(),
}).strict();

export const MachineKnowledgeBriefSchema = z.object({
  text: z.string().max(512 * 1024),
  included: countSchema,
  // Items counts, never tokens. Left out while MEX is still reading the repo's knowledge.
  later: countSchema.optional(),
  heldBack: countSchema.optional(),
});

export type MachineKnowledgeCheckout = z.infer<typeof MachineKnowledgeCheckoutSchema>;
export type MachineKnowledgeBriefRequest = z.infer<typeof MachineKnowledgeBriefRequestSchema>;
export type MachineKnowledgeBrief = z.infer<typeof MachineKnowledgeBriefSchema>;

const reviewAction = z.enum(["share", "keep", "edit", "use", "keepCurrent", "retire", "restore", "verify", "approvePreview", "answer", "keepBoth", "mergeLater"]);
const reviewContent = knowledgeContentSchema.omit({ oneLine: true }).extend({ claim: knowledgeContentSchema.shape.oneLine });
const reviewNote = z.object({ key: knowledgeKeySchema, audience: MachineKnowledgeAudienceSchema });

const reviewRowSchema = reviewContent.omit({ text: true }).extend({
  key: z.string().min(3).max(512),
  cardId: z.string().min(1),
  repoId: z.string().min(1),
  revision: knowledgeRevisionSchema,
  checkout: z.string().min(1),
  reason: z.string().min(1),
  checkedByModel: z.boolean(),
  sources: z.object({ count: countSchema, producer: z.string().min(1), checkouts: z.array(z.string().min(1)) }),
  createdAt: isoTimeSchema,
  expiresAt: isoTimeSchema,
  contradiction: z.object({ current: z.array(reviewNote.extend({
    claim: reviewContent.shape.claim, text: reviewContent.shape.text.optional(),
  })).min(1) }).optional(),
  category: z.enum(["share", "changed", "doubtful", "noise", "age", "report", "rulePreview", "question", "dataConflict"]).optional(),
  choices: z.array(z.object({ key: z.string().max(64), label: z.string().max(1000), evidence: z.string().max(4096).optional() })).max(10).optional(),
  retireTarget: reviewNote.optional(),
  actions: z.array(reviewAction),
  disabled: z.record(reviewAction, z.string().min(1)).optional(),
});
const reviewKeyMatches = ({ key, repoId, cardId }: z.infer<typeof reviewRowSchema>) => key === `${repoId}:${cardId}`;
export const MachineReviewRowSchema = reviewRowSchema.refine(reviewKeyMatches);
export const MachineReviewCardSchema = reviewRowSchema.extend({
  text: reviewContent.shape.text,
  checks: z.array(z.string().max(4096)).max(64).optional(),
  evidence: z.array(z.object({ label: z.string().max(256), text: z.string().max(32768) })).max(8).optional(),
  diff: z.string().max(131072).optional(),
}).refine(reviewKeyMatches);

export const MachineReviewAnswerSchema = z.object({
  id: z.string().max(512), repoId: z.string().min(1), at: isoTimeSchema,
  choice: z.string().min(1).max(1000), claim: z.string().max(500).optional(), knowledgeKey: knowledgeKeySchema.optional(),
});
export type MachineReviewAnswer = z.infer<typeof MachineReviewAnswerSchema>;
export const MachineReviewCountsSchema = z.object({ total: countSchema, byRepo: z.record(countSchema) });
export const MachineReviewQueueSchema = MachineReviewCountsSchema.extend({
  cards: z.array(MachineReviewRowSchema).max(100).readonly(),
  nextCursor: z.string().nullable(),
  oldest: isoTimeSchema.nullable(),
  updatingSince: isoTimeSchema.optional(),
  partial: knowledgeReadState.partial,
  answered: z.object({ total: countSchema, items: z.array(MachineReviewAnswerSchema).max(100) }).optional(),
});

export const MachineReviewActionRequestSchema = z.object({
  action: reviewAction,
  expectedRevision: knowledgeRevisionSchema,
  edited: reviewContent.strict().optional(),
  then: z.enum(["keep", "share"]).optional(),
  apply: z.literal(true).optional(),
  previewRevision: knowledgeRevisionSchema.optional(),
  reason: z.string().trim().min(1).max(512).optional(),
  choice: z.string().min(1).max(64).optional(),
}).strict();

const reviewEffectsSchema = z.object({
  save: reviewNote.extend({ audience: z.literal("onlyYou"), claim: reviewContent.shape.claim }),
  retire: z.array(reviewNote.extend({ claim: reviewContent.shape.claim })).max(129),
  cost: z.literal(0),
});

export const MachineReviewPreviewReplySchema = z.object({
  preview: MachineKnowledgeWritePreviewSchema.extend({
    revision: knowledgeRevisionSchema,
    effects: reviewEffectsSchema.optional(),
    checks: z.array(z.object({
      id: z.enum(["secrets", "repository", "checks"]),
      status: z.enum(["pass", "warn", "fail"]),
      label: z.string().min(1),
    })).max(3),
  }),
});
export type MachineReviewPreviewReply = z.infer<typeof MachineReviewPreviewReplySchema>;

export const MachineReviewPreviewSchema = MachineKnowledgeWritePreviewSchema.extend({
  type: z.literal("preview"),
  revision: knowledgeRevisionSchema,
  effects: reviewEffectsSchema.optional(),
  checks: z.array(z.object({
    id: z.enum(["privacy", "repository", "checks"]),
    status: z.enum(["passed", "warning", "blocked"]),
    message: z.string().min(1),
  })),
});
const reviewApplied = z.object({
  type: z.literal("applied"),
  outcome: z.enum(["kept", "shared", "used", "keptCurrent", "retired", "answered"]),
  toast: z.string().min(1),
  knowledgeKey: knowledgeKeySchema.optional(),
});
const reviewHandled = z.object({
  type: z.literal("alreadyHandled"),
  outcome: z.enum(["Kept", "Shared", "Used"]).optional(),
});
export const MachineReviewActionResponseSchema = z.discriminatedUnion("type", [MachineReviewPreviewSchema, reviewApplied, reviewHandled]);

export type MachineReviewRow = z.infer<typeof MachineReviewRowSchema>;
export type MachineReviewCard = z.infer<typeof MachineReviewCardSchema>;
export type MachineReviewQueue = z.infer<typeof MachineReviewQueueSchema>;
export type MachineReviewActionRequest = z.infer<typeof MachineReviewActionRequestSchema>;
export type MachineReviewActionResponse = z.infer<typeof MachineReviewActionResponseSchema>;

export const MachineDailyActivitySchema = z.object({
  day: z.string().date(),
  sessions: countSchema,
  gave: countSchema,
  heldBack: countSchema,
});

const homeMetricsSchema = z.object({
  activity: z.array(MachineDailyActivitySchema).length(7).readonly(),
  agents: z.array(z.string()).readonly(),
  setUpAt: isoTimeSchema.optional(),
});

export const MachineHomeSchema = homeMetricsSchema.extend({
  generatedAt: isoTimeSchema,
  pending: z.boolean().optional(),
  activityUpdating: z.boolean().optional(),
  activityReady: z.boolean().optional(),
  byRepo: z.record(homeMetricsSchema).readonly(),
  needs: z.array(z.object({
    id: z.string(),
    repoId: z.string(),
    rule: z.string(),
    waitingSince: isoTimeSchema,
    kind: z.enum(["rule", "missingFolder"]).optional(),
  })).max(20).readonly(),
  needsCount: z.record(z.object({ count: countSchema, oldest: isoTimeSchema })).readonly(),
  knowledge: z.record(MachineKnowledgeSummarySchema.extend({
    onTrial: countSchema.optional(),
    checkedAt: isoTimeSchema.optional(),
  })).readonly(),
});

const hubJobStateSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("running"), pausing: z.boolean().optional(), stopping: z.boolean().optional() }),
  z.object({ phase: z.enum(["paused", "queued", "done", "doneWithGaps", "stopped"]) }),
  z.object({ phase: z.literal("waiting"), reason: z.string() }),
  z.object({ phase: z.literal("failed"), cause: z.string(), identicalFailures: countSchema }),
]);

export const MachineJobSchema = z.object({
  id: z.string(),
  repoId: z.string(),
  label: z.string(),
  kind: z.string(),
  state: hubJobStateSchema,
  activity: z.string().optional(),
  pending: z.enum(["pause", "cancel"]).optional(),
  progress: z.object({ completed: countSchema, total: countSchema.positive() }).optional(),
  result: z.object({ count: countSchema, unit: z.enum(["rule", "file", "fact"]), verb: z.enum(["Learned", "Mapped", "Checked"]) }).optional(),
  started: isoTimeSchema.optional(),
  finished: isoTimeSchema.optional(),
  agent: z.enum(["Claude Code", "Codex"]).optional(),
  startedByYou: z.boolean().optional(),
  seconds: countSchema.optional(),
  progressUnit: z.enum(["pull requests", "sources", "batches"]).optional(),
  wait: z.object({ reason: z.string(), until: isoTimeSchema.optional(), position: countSchema.optional() }).optional(),
  resumed: z.boolean().optional(),
  schedule: z.object({ since: isoTimeSchema, due: isoTimeSchema, waitsForIdle: z.boolean(), scheduledOnly: z.boolean().optional() }).optional(),
  completionOpened: z.boolean().optional(),
  failure: z.object({ code: z.string(), meaning: z.string() }).optional(),
});

export const MachineJobsSchema = z.array(MachineJobSchema).max(100).readonly();
export const MachineJobActionRequestSchema = z.object({
  action: z.enum(["pause", "resume", "stop", "reset", "openCompletion"]),
  expectedState: z.enum(["queued", "running", "paused", "waiting", "done", "done with gaps", "failed", "cancelled"]),
}).strict();
export const MachineJobActionResponseSchema = MachineJobSchema;
export const MachineJobConflictSchema = MachineProblemSchema.extend({ job: MachineJobSchema });

const setupRevision = z.string().regex(/^[a-f0-9]{64}$/u);
const setupJobState = MachineJobActionRequestSchema.shape.expectedState;
export const MachineSetupRepoIdSchema = z.string().regex(/^[gf]-[a-f0-9]{24}$/u);

export const MachineSetupStepKindSchema = z.enum(["file-index", "code-facts", "graph-build", "learn-deeper"]);
export const MachineSetupStepSchema = z.object({
  kind: MachineSetupStepKindSchema,
  jobId: z.string().min(1),
  label: z.string().min(1),
  scope: z.string().nullable(),
  state: setupJobState,
  revision: setupRevision.optional(),
  pending: z.enum(["pause", "cancel"]).optional(),
  estimate: z.object({ tokens: countSchema.optional(), seconds: countSchema.optional() }).optional(),
  progress: z.object({
    done: countSchema.optional(),
    total: countSchema.optional(),
    unit: z.string().optional(),
    message: z.string(),
  }).optional(),
  summary: z.string().optional(),
  cost: z.object({ uncachedInput: countSchema, cacheWrite: countSchema, cacheRead: countSchema, output: countSchema }).optional(),
  startedAt: isoTimeSchema,
  finishedAt: isoTimeSchema.nullable(),
  error: z.string().optional(),
});

export const MachineDeepAgentIdSchema = z.enum(["claude-code", "codex"]);
const deepAgentName = z.enum(["Claude Code", "Codex"]);
export const MachineDeepOfferSchema = z.object({
  revision: setupRevision,
  preferred: MachineDeepAgentIdSchema.optional(),
  agents: z.array(z.object({
    id: MachineDeepAgentIdSchema, name: deepAgentName, reason: z.string().optional(),
  })).max(2),
  blocked: z.string().optional(),
  run: z.string().optional(),
});

export const MachineSetupQuoteSchema = z.object({
  agent: deepAgentName,
  revision: setupRevision.optional(),
  seconds: z.number().int().positive(),
  privateRepo: z.boolean(),
  sources: z.array(z.object({
    kind: z.enum(["reviews", "docs", "fixes", "issues", "history"]),
    count: countSchema.optional(),
  })).max(5).optional(),
});

export const MachineSetupLearningSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("offered"), quote: MachineSetupQuoteSchema }),
  z.object({ state: z.literal("no-review-remote") }),
  z.object({ state: z.literal("unavailable"), reason: z.string().min(1), retry: z.boolean().optional() }),
  z.object({ state: z.literal("skipped") }),
]);

export const MachineSetupQuestionSchema = z.object({
  id: z.string().min(1),
  revision: setupRevision.optional(),
  type: z.enum(["rule-conflict", "test-command", "layer-exception", "hand-edited"]),
  question: z.string().min(1),
  details: z.array(z.string()),
  choices: z.array(z.object({ key: z.string().min(1), label: z.string().min(1), evidence: z.string().optional() })).min(2).max(3),
  suggested: z.string().optional(),
  outcome: z.discriminatedUnion("status", [
    z.object({ status: z.literal("skipped") }),
    z.object({ status: z.literal("saved"), line: z.string() }),
    z.object({ status: z.literal("noted"), line: z.string() }),
    z.object({ status: z.literal("not saved"), line: z.string() }),
  ]).optional(),
});

export const MachineSetupSummarySchema = z.object({
  elapsedMs: countSchema.optional(),
  findings: z.array(z.object({ label: z.string(), text: z.string() })).max(16),
  commandsSaved: z.boolean().optional(),
});

export const MachineRepoSetupSchema = z.object({
  repoId: z.string().min(1),
  checkout: z.string().min(1),
  steps: z.array(MachineSetupStepSchema).max(4),
  unavailableSteps: z.array(z.object({
    kind: MachineSetupStepKindSchema.exclude(["learn-deeper"]),
    reason: z.string().min(1),
  })).max(3).optional(),
  learnDeeper: MachineSetupLearningSchema.optional(),
  offerRevision: setupRevision.optional(),
  missingCheckout: z.boolean().optional(),
  questions: z.array(MachineSetupQuestionSchema).max(5),
  summary: MachineSetupSummarySchema,
});

export const MachineSetupSchema = z.object({ repos: z.array(MachineRepoSetupSchema).max(128).readonly() });
export type MachineSetup = z.infer<typeof MachineSetupSchema>;
export type MachineRepoSetup = z.infer<typeof MachineRepoSetupSchema>;
export type MachineSetupStep = z.infer<typeof MachineSetupStepSchema>;
export type MachineDeepAgentId = z.infer<typeof MachineDeepAgentIdSchema>;
export type MachineDeepOffer = z.infer<typeof MachineDeepOfferSchema>;
export type MachineSetupQuote = z.infer<typeof MachineSetupQuoteSchema>;
export type MachineSetupQuestion = z.infer<typeof MachineSetupQuestionSchema>;

export const MachineSetupRepoStatusSchema = z.object({
  repoId: MachineSetupRepoIdSchema,
  checkout: z.string().optional(),
  status: z.enum(["missing", "notStarted", "failed", "running", "stopped", "doneWithGaps", "done"]),
});

export const MachineSetupSnapshotSchema = z.object({
  repos: z.array(MachineSetupRepoStatusSchema).max(128).readonly().optional(),
  repo: MachineRepoSetupSchema.nullable().optional(),
  updatingSince: isoTimeSchema.optional(),
  issue: z.string().optional(),
});

export const MachineSetupStepActionSchema = z.object({
  action: z.enum(["pause", "resume", "cancel"]),
  expectedRevision: setupRevision,
}).strict();

export const MachineSetupQuoteRequestSchema = z.object({
  expectedRevision: setupRevision, agent: MachineDeepAgentIdSchema,
}).strict();
export const MachineSetupSkipRequestSchema = z.object({ expectedRevision: setupRevision }).strict();
export const MachineSetupLearningDecisionSchema = z.object({ quoteRevision: setupRevision }).strict();
export const MachineSetupSavedSchema = z.object({ saved: z.literal(true) });

const setupPath = z.string().min(1).max(32_767);

/** One folder in Choose repos. A folder can be opened without being a repo MEX may set up, such as the home folder. */
export const MachineSetupFolderSchema = z.object({
  path: setupPath,
  displayPath: z.string().min(1),
  name: z.string().min(1),
  git: z.boolean(),
  canOpen: z.boolean(),
  canAdd: z.boolean(),
  status: z.enum(["new", "settingUp", "setUp"]),
  repoId: MachineSetupRepoIdSchema.optional(),
  /** Why it can't be opened or added, or what is off for a folder without Git. */
  reason: z.string().min(1).optional(),
});
export const MachineSetupCandidateSchema = MachineSetupFolderSchema.extend({
  agents: z.array(z.object({ agent: z.enum(["claude-code", "codex"]), lastAt: isoTimeSchema })).max(2),
});
export const MachineSetupCandidatesSchema = z.object({ candidates: z.array(MachineSetupCandidateSchema).max(50).readonly() });

/** `path: null` lists the starting places: drives on Windows, and the home folder and the root elsewhere. */
export const MachineSetupFoldersRequestSchema = z.object({ path: setupPath.nullable(), after: z.string().min(1).max(1_024).optional() }).strict();
export const MachineSetupFoldersSchema = z.object({
  current: MachineSetupFolderSchema.nullable(),
  crumbs: z.array(z.object({ name: z.string().min(1), path: setupPath })),
  folders: z.array(MachineSetupFolderSchema).max(200).readonly(),
  /** Pass back as `after` for the next page. */
  next: z.string().min(1).nullable(),
  /** The folder itself couldn't be listed. `retry` is set when trying again can help, as with a slow drive. */
  problem: z.object({ message: z.string().min(1), retry: z.boolean() }).optional(),
});
export const MachineSetupPathRequestSchema = z.object({ path: setupPath }).strict();
export const MachineSetupPathSchema = z.object({ folder: MachineSetupFolderSchema.optional(), problem: z.string().min(1).optional() });

export const MachineSetupStartRequestSchema = z.object({
  requestId: z.string().uuid(),
  repos: z.array(z.object({
    path: setupPath, withoutGit: z.boolean().optional(),
    /** Explicitly repeat free setup for this registered checkout. */
    rerunFor: MachineSetupRepoIdSchema.optional(),
  }).strict()).min(1).max(32),
}).strict();
/** C4: point a repo whose folder moved at its new folder. */
export const MachineLocateRequestSchema = z.object({
  requestId: z.string().uuid(),
  from: z.string().min(1).max(4096),
  path: setupPath,
}).strict();
export const MachineLocateSchema = z.object({
  path: z.string().min(1),
  outcome: z.enum(["queued", "alreadySettingUp", "alreadySetUp"]),
  runId: z.string().min(1).optional(),
});
export type MachineLocate = z.infer<typeof MachineLocateSchema>;

export const MachineSetupStartSchema = z.object({
  repos: z.array(z.object({
    path: setupPath,
    outcome: z.enum(["queued", "alreadySettingUp", "alreadySetUp", "refused"]),
    runId: z.string().min(1).optional(),
    repoId: MachineSetupRepoIdSchema.optional(),
    reason: z.string().min(1).optional(),
  })),
});

/** One repo's quick setup, from the click until its free steps are done. */
export const MachineSetupRunSchema = z.object({
  runId: z.string().min(1),
  /** The same for every repo one click started. Null for a setup started in a terminal. */
  groupId: z.string().min(1).nullable(),
  path: setupPath,
  displayPath: z.string().min(1),
  name: z.string().min(1),
  git: z.boolean(),
  /** Known once the repo is registered. */
  repoId: MachineSetupRepoIdSchema.nullable(),
  state: z.enum(["queued", "running", "waiting", "needsYou", "done", "doneWithGaps", "failed"]),
  findings: z.object({ commands: countSchema, ruleFiles: countSchema }).optional(),
  /** Repos ahead of it, while queued. */
  ahead: countSchema.optional(),
  steps: z.array(z.object({
    kind: z.enum(["agents", "files", "rules", "facts", "codeMap"]),
    state: z.enum(["pending", "running", "done", "gaps", "failed", "skipped"]),
    text: z.string().min(1),
    details: z.array(z.string()).max(8).optional(),
    count: countSchema.optional(),
    progress: z.object({ done: countSchema, total: countSchema }).optional(),
  })).min(1).max(5),
  problem: z.object({
    message: z.string().min(1),
    folder: z.string().min(1).optional(),
    actions: z.array(z.enum(["retry", "skipFolder"])).max(2),
    /** Text for Copy details. */
    details: z.string().min(1).optional(),
  }).optional(),
  note: z.string().min(1).optional(),
  revision: setupRevision,
  startedAt: isoTimeSchema,
  updatedAt: isoTimeSchema,
});
export const MachineSetupRunsSchema = z.object({ runs: z.array(MachineSetupRunSchema).max(64).readonly() });
export const MachineSetupRunActionSchema = z.object({ action: z.enum(["retry", "skipFolder"]), expectedRevision: setupRevision }).strict();

export type MachineSetupFolder = z.infer<typeof MachineSetupFolderSchema>;
export type MachineSetupCandidate = z.infer<typeof MachineSetupCandidateSchema>;
export type MachineSetupFolders = z.infer<typeof MachineSetupFoldersSchema>;
export type MachineSetupPath = z.infer<typeof MachineSetupPathSchema>;
export type MachineSetupStartRequest = z.infer<typeof MachineSetupStartRequestSchema>;
export type MachineSetupStart = z.infer<typeof MachineSetupStartSchema>;
export type MachineSetupRun = z.infer<typeof MachineSetupRunSchema>;

const setupQuestionRef = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/u), revision: setupRevision }).strict();
const setupAnswer = z.object({ question: setupQuestionRef, choice: z.enum(["1", "2", "3", "skip"]) }).strict();
export const MachineSetupAnswerRequestSchema = z.discriminatedUnion("action", [
  setupAnswer.extend({ action: z.literal("answer") }),
  z.object({ action: z.literal("answerMany"), answers: z.array(setupAnswer).min(1).max(5) }).strict(),
  z.object({ action: z.literal("skipAll"), questions: z.array(setupQuestionRef).min(1).max(5) }).strict(),
]);
export const MachineSetupAnswerResultSchema = z.object({ questions: z.array(MachineSetupQuestionSchema).max(5) });

export type MachineSetupRepoStatus = z.infer<typeof MachineSetupRepoStatusSchema>;
export type MachineSetupSnapshot = z.infer<typeof MachineSetupSnapshotSchema>;
export type MachineSetupLearning = z.infer<typeof MachineSetupLearningSchema>;
export type MachineSetupStepAction = z.infer<typeof MachineSetupStepActionSchema>;
export type MachineSetupAnswerRequest = z.infer<typeof MachineSetupAnswerRequestSchema>;

export const MachineChangeEventSchema = z.object({ topics: z.array(z.enum(["jobs", "home", "knowledge", "review", "agents", "settings", "setup", "sessions", "usage"])).min(1).max(9) });

export type MachineHome = z.infer<typeof MachineHomeSchema>;
export type MachineJob = z.infer<typeof MachineJobSchema>;
export type MachineJobActionRequest = z.infer<typeof MachineJobActionRequestSchema>;
export type MachineChangeEvent = z.infer<typeof MachineChangeEventSchema>;

/** Full support: Claude Code and Codex. Every other agent gets a placeholder card. */
export const MachineAgentIdSchema = z.enum(["claude-code", "codex"]);
export const MachineOtherAgentIdSchema = z.enum(["cursor", "gemini", "copilot", "devin", "antigravity", "kiro", "opencode"]);
const machinePathSchema = z.string().min(1).max(4096);
const machineLabelSchema = z.string().min(1).max(512);
const agentFileSchema = z.object({
  path: machinePathSchema,
  kind: z.enum(["hookConfig", "rule", "gitExclude", "agentSettings"]),
  hiddenFromGit: z.boolean().nullable(),
  repo: machineLabelSchema.optional(),
});

export const MachineAgentSchema = z.object({
  id: MachineAgentIdSchema,
  name: machineLabelSchema,
  detected: z.boolean().optional(),
  statusNote: machineLabelSchema.optional(),
  /** blocked: something only the person or their administrator can change stops the hooks. */
  state: z.enum(["working", "needsRepair", "needsApproval", "blocked", "notSetUp", "notFound"]),
  hooks: z.object({
    canVerify: z.boolean(),
    events: z.array(z.object({
      name: machineLabelSchema,
      status: z.enum(["installed", "missing", "unverified"]),
    })).max(32),
  }),
  trust: z.enum(["approved", "needsApproval", "unknown"]),
  lastFiredAt: isoTimeSchema.nullable(),
  errors: z.array(z.object({ at: isoTimeSchema, message: machineLabelSchema })).max(5),
  files: z.array(agentFileSchema).max(128),
  repair: z.enum(["browser", "terminal", "unavailable"]),
  /** The agent's own version, read from its install folder; null when it can't be read. */
  version: z.string().min(1).max(64).nullable().optional(),
  /** Where the agent's settings live for the dashboard's environment. */
  settingsPath: machinePathSchema.optional(),
  /** "What MEX changed": the exact hook entries MEX added, as JSON lines. Nothing else from the file. */
  mexLines: z.array(z.string().max(2048)).max(600).optional(),
  /** Distinct problem codes this week, for the calm "N problems this week" line. */
  problemsThisWeek: z.number().int().nonnegative().max(9999).optional(),
  /** Why the hooks don't work, with its one fix. Absent when they do. */
  problem: z.object({
    code: z.string().min(1).max(64),
    message: machineLabelSchema,
    path: machinePathSchema.optional(),
    line: z.number().int().positive().optional(),
    /** False when only the person or their administrator can fix it. */
    fixable: z.boolean(),
  }).optional(),
  /** Settings folders seen for this agent (CLAUDE_CONFIG_DIR / CODEX_HOME per terminal), each with its install state. */
  homes: z.array(z.object({
    path: machinePathSchema,
    current: z.boolean(),
    installed: z.number().int().nonnegative().max(32),
    total: z.number().int().nonnegative().max(32),
  })).max(8).optional(),
  /** Repositories whose own settings turn hooks off. MEX never overrides them. */
  repoSwitches: z.array(z.object({ repo: machineLabelSchema, path: machinePathSchema, message: machineLabelSchema })).max(16).optional(),
});

export const MachineOtherAgentSchema = z.object({
  id: MachineOtherAgentIdSchema,
  name: machineLabelSchema,
  found: z.boolean(),
});

const hookGuardAgent = MachineAgentIdSchema;
export const MachineHookGuardActivitySchema = z.object({
  id: z.string().min(1).max(256),
  agent: hookGuardAgent,
  at: isoTimeSchema,
  events: z.array(z.string().max(64)).max(12),
  message: machineLabelSchema,
});
export const MachineHookGuardNeedSchema = z.object({
  id: z.string().min(1).max(256),
  agent: hookGuardAgent,
  at: isoTimeSchema,
  code: z.string().min(1).max(64),
  message: machineLabelSchema,
  path: machinePathSchema.optional(),
  line: z.number().int().positive().optional(),
  errorCode: z.string().max(32).optional(),
  actions: z.array(z.enum(["put-back", "leave-off", "repair", "copy-bug-report"])).max(2),
  /** False when only the person or their administrator can fix it. */
  fixable: z.boolean(),
  bugReport: z.string().max(8192).optional(),
});
export const MachineHookGuardSchema = z.object({
  activity: z.array(MachineHookGuardActivitySchema).max(64),
  needsYou: z.array(MachineHookGuardNeedSchema).max(32),
});
export const MachineHookRestoreRequestSchema = z.object({
  questionId: z.string().min(1).max(256),
  action: z.enum(["put-back", "leave-off"]),
}).strict();
export const MachineHookRestoreResultSchema = z.object({ resolved: z.boolean(), hookGuard: MachineHookGuardSchema });
/** One row per problem code and agent, for the agent card's count and Settings > Health. */
export const MachineHookProblemSchema = z.object({
  agent: hookGuardAgent,
  code: z.string().min(1).max(32),
  meaning: machineLabelSchema,
  fix: machineLabelSchema,
  /** Sightings this week that MEX still has on record (it keeps the latest few per code). */
  count: z.number().int().nonnegative().max(99999),
  lastAt: isoTimeSchema,
  escalated: z.boolean(),
});
export const MachineHookProblemsSchema = z.object({
  since: isoTimeSchema,
  problems: z.array(MachineHookProblemSchema).max(64),
});
export type MachineOtherAgent = z.infer<typeof MachineOtherAgentSchema>;
export type MachineHookGuard = z.infer<typeof MachineHookGuardSchema>;
export type MachineHookGuardNeed = z.infer<typeof MachineHookGuardNeedSchema>;
export type MachineHookGuardActivity = z.infer<typeof MachineHookGuardActivitySchema>;
export type MachineHookProblems = z.infer<typeof MachineHookProblemsSchema>;

const machineSnapshot = {
  updatingSince: isoTimeSchema.optional(),
  issue: machineLabelSchema.optional(),
};
export const MachineAgentsSnapshotSchema = z.object({
  ...machineSnapshot,
  agents: z.array(MachineAgentSchema).max(2).optional(),
  otherAgents: z.array(MachineOtherAgentSchema).max(7).optional(),
  hookGuard: MachineHookGuardSchema.optional(),
  pathWarning: z.object({
    paths: z.array(machinePathSchema).min(1).max(8),
    hubEntry: machinePathSchema,
  }).optional(),
});
export const MachineAgentSnapshotSchema = MachineAgentsSnapshotSchema.omit({ agents: true, otherAgents: true }).extend({ agent: MachineAgentSchema.optional() });

const repairChangeSchema = z.object({ path: machinePathSchema }).and(z.union([
  z.object({ diff: z.string().min(1).max(64 * 1024) }),
  z.object({ description: machineLabelSchema }),
]));

export const MachineAgentRepairPreviewSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("browser"),
    agentId: MachineAgentIdSchema,
    revision: z.string().min(1).max(256),
    previewToken: z.string().uuid().optional(),
    changes: z.array(repairChangeSchema).min(1).max(16),
  }),
  z.object({
    type: z.literal("terminal"),
    agentId: MachineAgentIdSchema,
    reason: machineLabelSchema,
    command: machineLabelSchema,
  }),
]);

export const MachineAgentRepairRequestSchema = z.object({
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
  previewToken: z.string().uuid(),
}).strict();

export const MachineAgentRepairResultSchema = z.object({ agent: MachineAgentSchema });

const settingSourceSchema = z.enum(["default", "global", "repo", "checkout", "environment", "policy"]);
const settingAvailabilitySchema = z.object({
  source: settingSourceSchema,
  disabledReason: machineLabelSchema.optional(),
  revision: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});
const machineToggleSchema = settingAvailabilitySchema.extend({ enabled: z.boolean() });
const checkoutPowerSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("on") }).strict(),
  z.object({ state: z.literal("off") }).strict(),
  z.object({ state: z.literal("offUntil"), until: isoTimeSchema }).strict(),
]);
const sharingModeSchema = z.enum(["automatic", "manual"]);

const aiLimitSchema = z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(10)]);

export const MachineStorageSchema = z.object({
  recordBytes: countSchema,
  hooksBytes: countSchema,
  indexes: z.array(z.object({ repoId: machineLabelSchema, repo: machineLabelSchema, bytes: countSchema, path: machinePathSchema.optional() })).max(128),
  notesBytes: countSchema,
  telemetryBytes: countSchema,
  totalBytes: countSchema,
  paths: z.object({
    record: machinePathSchema, hooks: machinePathSchema, indexes: machinePathSchema,
    notes: machinePathSchema, telemetry: z.array(machinePathSchema).max(2),
  }).optional(),
  partial: z.boolean().optional(),
  /** Per repo: knowledge (notes, hints, records) and cache (code map and file index, which rebuild). */
  repos: z.array(z.object({
    repoId: machineLabelSchema, repo: machineLabelSchema, knowledgeBytes: countSchema, cacheBytes: countSchema,
    personalItems: countSchema, deepAnalysisRunning: z.boolean(),
  })).max(128).optional(),
  /** The database, hook records and telemetry, which belong to no repo. */
  mexBytes: countSchema.optional(),
  retention: z.object({
    deliveryDays: countSchema.positive(),
    captureDays: countSchema.positive(),
    captureMegabytes: countSchema.positive(),
  }),
});

export const MachineOutboundSchema = z.object({
  telemetry: z.array(z.object({
    id: machineLabelSchema,
    at: isoTimeSchema,
    event: machineLabelSchema,
    fields: z.array(machineLabelSchema).max(32),
  })).max(100),
  modelCalls: z.array(z.object({
    id: machineLabelSchema,
    at: isoTimeSchema,
    purpose: machineLabelSchema,
    agent: machineLabelSchema,
    tokens: countSchema,
    estimated: z.boolean(),
  })).max(100),
});

export const MachineSettingsSchema = z.object({
  browser: z.object({
    signOut: settingAvailabilitySchema,
    signOutEverywhere: settingAvailabilitySchema,
  }),
  everywhere: machineToggleSchema,
  capture: machineToggleSchema,
  repos: z.array(z.object({
    id: machineLabelSchema,
    name: machineLabelSchema,
    checkouts: z.array(settingAvailabilitySchema.extend({
      path: machinePathSchema,
      power: checkoutPowerSchema,
    })).max(64),
    capture: machineToggleSchema,
    sharing: settingAvailabilitySchema.extend({ mode: sharingModeSchema }),
    weekly: z.object({ nextRunAt: isoTimeSchema }).nullable(),
    weeklyUnavailable: z.boolean().optional(),
    /** MEX in this repo: on when any checkout is on. Changing it changes every checkout. */
    power: machineToggleSchema,
    alwaysOn: machineToggleSchema,
    weeklyRefresh: machineToggleSchema,
    deepAgent: settingAvailabilitySchema.extend({ agent: MachineDeepAgentIdSchema.nullable() }),
  })).max(128),
  ai: z.object({ percent: z.number().finite().nonnegative().nullable(), capPercent: z.number().positive() }),
  telemetry: machineToggleSchema.extend({ explanation: machineLabelSchema.optional() }),
  outbound: MachineOutboundSchema,
  hints: z.object({
    active: countSchema.nullable(),
    confirmed: countSchema.nullable(),
    expiryMonths: z.number().int().min(1).max(120).nullable(),
    source: settingSourceSchema,
    repos: z.array(z.object({
      id: machineLabelSchema, name: machineLabelSchema, expiryMonths: z.number().int().min(1).max(120),
    })).max(128).optional(),
  }),
  storage: MachineStorageSchema,
  general: z.object({
    aiLimit: settingAvailabilitySchema.extend({ percent: aiLimitSchema }),
    background: machineToggleSchema,
    learnFromTyping: machineToggleSchema,
  }),
  privacy: z.object({
    agentMemory: machineToggleSchema,
    hintExpiry: settingAvailabilitySchema.extend({ months: z.number().int().min(1).max(120) }),
    /** What left this computer in the last 7 days, by destination. Never token counts. */
    sent: z.object({
      github: z.array(z.object({ repo: machineLabelSchema, pullRequests: countSchema.optional() })).max(32),
      agents: z.array(z.object({ agent: machineLabelSchema, purposes: z.array(machineLabelSchema).max(8), repos: z.array(machineLabelSchema).max(8) })).max(8),
      reports: countSchema,
    }),
  }),
  deepAgents: z.array(z.object({ id: MachineDeepAgentIdSchema, name: machineLabelSchema, reason: machineLabelSchema.optional() })).max(2),
  about: z.object({
    version: versionSchema,
    homePath: machinePathSchema,
    background: z.object({ startedAt: isoTimeSchema, version: versionSchema }).nullable(),
    hubMode: hubModeSchema,
    backgroundUnavailable: z.boolean().optional(),
  }),
});

export const MachineSignOutRequestSchema = z.object({
  type: z.literal("signOut"),
  scope: z.enum(["thisBrowser", "everywhere"]),
}).strict();
export const MachineGlobalPowerRequestSchema = z.object({
  type: z.literal("globalPower"),
  enabled: z.boolean(),
}).strict();
export const MachineCheckoutPowerRequestSchema = z.object({
  type: z.literal("checkoutPower"),
  path: machinePathSchema,
  power: checkoutPowerSchema,
}).strict();
export const MachineCaptureRequestSchema = z.object({
  type: z.literal("capture"),
  enabled: z.boolean(),
  repoId: machineLabelSchema.optional(),
}).strict();
export const MachineSharingRequestSchema = z.object({
  type: z.literal("sharing"),
  repoId: machineLabelSchema,
  mode: sharingModeSchema,
}).strict();
export const MachineTelemetryRequestSchema = z.object({
  type: z.literal("telemetry"),
  enabled: z.boolean(),
}).strict();
const repoIdSchema = z.string().regex(/^[gf]-[a-f0-9]{24}$/u);
export const MachineRepoPowerRequestSchema = z.object({ type: z.literal("repoPower"), repoId: repoIdSchema, enabled: z.boolean() }).strict();
export const MachineRepoSwitchRequestSchema = z.object({
  type: z.enum(["alwaysOn", "weeklyRefresh"]), repoId: repoIdSchema, enabled: z.boolean(),
}).strict();
export const MachineDeepAgentRequestSchema = z.object({ type: z.literal("deepAgent"), repoId: repoIdSchema, agent: MachineDeepAgentIdSchema }).strict();
export const MachineMachineSwitchRequestSchema = z.object({
  type: z.enum(["background", "learnFromTyping", "agentMemory"]), enabled: z.boolean(),
}).strict();
/** Numbers are checked by the same parser as `mex config set`, so a wrong one gets its plain message. */
export const MachineAiLimitRequestSchema = z.object({ type: z.literal("aiLimit"), percent: z.number() }).strict();
export const MachineHintExpiryRequestSchema = z.object({ type: z.literal("hintExpiry"), months: z.number() }).strict();
const settingChanges = [
  MachineGlobalPowerRequestSchema, MachineCheckoutPowerRequestSchema, MachineCaptureRequestSchema,
  MachineSharingRequestSchema, MachineTelemetryRequestSchema, MachineRepoPowerRequestSchema, MachineRepoSwitchRequestSchema,
  MachineDeepAgentRequestSchema, MachineMachineSwitchRequestSchema, MachineAiLimitRequestSchema, MachineHintExpiryRequestSchema,
] as const;
export const MachineSettingsWriteRequestSchema = z.discriminatedUnion("type", [MachineSignOutRequestSchema, ...settingChanges]);

export const MachineSettingsSnapshotSchema = z.object({
  ...machineSnapshot,
  settings: MachineSettingsSchema.optional(),
});

export const MachineSettingsApplyRequestSchema = z.object({
  change: z.discriminatedUnion("type", [...settingChanges]),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

export const MachineSettingsApplyResultSchema = z.object({ saved: z.literal(true), notice: machineLabelSchema.optional() });

export const MachineUninstallPreviewSchema = z.object({
  changes: z.array(z.object({
    id: machineLabelSchema,
    group: machineLabelSchema,
    path: machinePathSchema,
    entry: machineLabelSchema,
    before: z.string().max(4096).nullable(),
    mexValue: z.string().min(1).max(4096),
    note: machineLabelSchema.optional(),
    restores: z.string().max(4096).nullable(),
  })).max(512),
  notRemoved: z.array(z.object({ path: machinePathSchema, kind: z.enum(["personalRule", "gitExclude", "teamRule", "teamKnowledge"]) })).max(512),
  dataPath: machinePathSchema,
  dataSize: countSchema,
  additionalDataPath: machinePathSchema.optional(),
  partial: z.boolean().optional(),
  /** MEX's hooks per agent settings file, counted. */
  agents: z.array(z.object({ name: machineLabelSchema, hooks: countSchema })).max(8).optional(),
  /** Repos whose deep analysis runs now. It stops first. */
  deepAnalysis: z.array(machineLabelSchema).max(128).optional(),
  /** Agent sessions active in the last 10 minutes. */
  runningSessions: countSchema.optional(),
});

export const MachineUninstallSnapshotSchema = z.object({
  ...machineSnapshot,
  preview: MachineUninstallPreviewSchema.optional(),
});

const deepCount = z.object({
  done: countSchema, total: countSchema.optional(), unit: z.enum(["pull requests", "sources", "batches"]),
});
const deepRule = z.object({
  id: z.string(), text: z.string(), status: z.enum(["checking", "trial", "question", "dropped"]),
  entryId: z.string().optional(), reason: z.string().optional(),
});
export const MachineDeepRunSchema = z.object({
  run: z.object({
    id: z.string(), state: setupJobState, pending: z.enum(["pause", "cancel"]).optional(),
    agent: z.string().optional(), stage: z.string().optional(),
    current: z.object({ subject: z.string(), title: z.string().optional() }).optional(),
    progress: deepCount.optional(), seconds: countSchema.optional(), resumed: z.boolean().optional(),
    wait: z.object({
      reason: z.string(), until: isoTimeSchema.optional(), position: countSchema.optional(),
      ahead: z.object({ name: z.string(), seconds: countSchema.optional() }).optional(),
    }).optional(),
    error: z.string().optional(), canRetry: z.boolean(),
    rules: z.array(deepRule).max(60),
    questions: z.array(deepRule).max(5),
    outcome: z.object({ sources: countSchema, learned: countSchema, dropped: countSchema, trials: countSchema }).optional(),
    wouldFire: z.array(z.object({ entryId: z.string(), commit: z.string(), path: z.string(), line: countSchema.optional() })).max(3).optional(),
  }).nullable(),
});
export type MachineDeepRun = NonNullable<z.infer<typeof MachineDeepRunSchema>["run"]>;

// Activity: what MEX did in each agent session, and how much AI and time MEX itself uses.
const activityAgentSchema = z.object({ id: z.string().min(1).max(64), name: machineLabelSchema });
const sessionItemSchema = z.object({
  id: z.string().min(1).max(128), title: z.string().min(1).max(400), reason: z.string().max(400).optional(),
});
/** A problem in one step: the code `mex doctor` uses, what it means, and what to do. */
const sessionProblemSchema = z.object({ code: z.string().min(1).max(64), meaning: machineLabelSchema, action: machineLabelSchema.optional() });

export const MachineAgentSessionSchema = z.object({
  id: z.string().min(1).max(512),
  repoId: z.string(),
  agent: activityAgentSchema,
  /** The agent's settings folder, only when this computer uses more than one for this agent. */
  agentHome: machinePathSchema.optional(),
  checkout: machinePathSchema,
  /** Unknown for sessions recorded before MEX kept it. */
  branch: z.string().min(1).max(255).optional(),
  startedAt: isoTimeSchema,
  lastSeenAt: isoTimeSchema,
  running: z.boolean(),
  paused: z.boolean(),
  gave: countSchema,
  heldBack: countSchema,
  problems: countSchema,
});
export const MachineAgentSessionsSchema = z.object({
  sessions: z.array(MachineAgentSessionSchema).max(100).readonly(),
  next: z.string().min(1).max(512).optional(),
  /** When the scoped repos were set up, for "No sessions since setup on …". */
  setUpAt: isoTimeSchema.optional(),
  partial: z.boolean().optional(),
});

/** One hook call that did something. Steps appear only once their record is saved, never half of one. */
export const MachineAgentSessionStepSchema = z.object({
  id: z.string().min(1).max(128),
  at: isoTimeSchema,
  moment: z.enum(["start", "message", "read", "edit", "search", "command", "compact", "finish", "other"]),
  subagent: z.boolean().optional(),
  files: z.array(z.string().min(1).max(4096)).max(16).optional(),
  given: z.array(sessionItemSchema).max(50),
  heldBack: z.array(sessionItemSchema).max(50),
  /** A long output or file MEX shortened. The size only. */
  shortened: z.object({ bytes: countSchema.optional(), path: z.string().max(4096).optional() }).optional(),
  /** An edit MEX stopped, or a rule the agent went ahead against. */
  stopped: z.array(sessionItemSchema.extend({ outcome: z.enum(["followed", "skipped", "deliberate"]).optional() })).max(20).optional(),
  /** What MEX asked the agent to do before finishing. */
  sentBack: z.array(sessionItemSchema.extend({ outcome: z.enum(["followed", "skipped", "deliberate"]).optional() })).max(20).optional(),
  problem: sessionProblemSchema.optional(),
});
export const MachineAgentSessionDetailSchema = z.object({
  session: MachineAgentSessionSchema,
  steps: z.array(MachineAgentSessionStepSchema).max(100).readonly(),
  next: z.string().min(1).max(512).optional(),
  partial: z.boolean().optional(),
  /** Why Pause can't be used now, in plain words. */
  pauseBlocked: machineLabelSchema.optional(),
});
export const MachineAgentSessionPauseRequestSchema = z.object({ paused: z.boolean() }).strict();

const sharePercent = z.number().finite().nonnegative().nullable();
/** Shares only. Never token counts, prices or savings. */
export const MachineUsageSchema = z.object({
  asOf: isoTimeSchema,
  limitPercent: z.number().positive(),
  /** The last four weeks together, and each of them, oldest first. Null when the agents' own use can't be read. */
  percent: sharePercent,
  weeks: z.array(z.object({ from: z.string().date(), percent: sharePercent })).length(4).readonly(),
  jobs: z.array(z.object({
    id: z.string().min(1).max(128), label: machineLabelSchema, repoId: z.string().optional(), jobId: z.string().optional(),
    running: z.boolean().optional(), agents: z.array(activityAgentSchema).max(8), percent: sharePercent,
  })).max(50).readonly(),
  /** True when some of MEX's runs didn't report exact use. */
  estimated: z.boolean(),
  /** Time MEX adds when an agent opens or edits a file. Absent until enough calls were timed. */
  speed: z.object({ usualMs: z.number().nonnegative(), slowMs: z.number().nonnegative() }).optional(),
});

export type MachineAgentSession = z.infer<typeof MachineAgentSessionSchema>;
export type MachineAgentSessions = z.infer<typeof MachineAgentSessionsSchema>;
export type MachineAgentSessionStep = z.infer<typeof MachineAgentSessionStepSchema>;
export type MachineAgentSessionDetail = z.infer<typeof MachineAgentSessionDetailSchema>;
export type MachineUsage = z.infer<typeof MachineUsageSchema>;

/* Knowledge › Share */
const shareIdSchema = z.string().regex(/^mx_[a-z0-9]{6,64}$/u);
const shareBranchName = z.string().regex(/^mex\/share-\d{4}-\d{2}-\d{2}(?:-\d+)?$/u);
const shareRevision = z.string().uuid();
const shareCommit = z.string().regex(/^[a-f0-9]{40,64}$/u);
const shareReason = z.enum(["secret", "email", "folder", "hidden", "server", "quote"]);
const shareNote = z.object({ id: shareIdSchema, title: z.string().max(500), given: z.number().int().nonnegative(), wrong: z.boolean(), trial: z.boolean().optional() });
const shareNoteRevision = z.string().regex(/^[a-f0-9]{64}$/u);
/** The title is left out when the note may hold a secret. */
const shareBlocked = z.object({ id: shareIdSchema, title: z.string().max(500).optional(), reasons: z.array(shareReason).min(1).max(6), revision: shareNoteRevision.optional() });
const shareVisibility = z.enum(["public", "private", "unknown"]);
const shareLocalBranch = z.object({
  type: z.literal("branch"), branch: shareBranchName, commit: shareCommit, revision: shareRevision,
  pushCommand: z.string().max(180).optional(), pullRequestBlocked: z.string().max(240).optional(),
  visibility: shareVisibility,
});

export const MachineShareSnapshotSchema = z.object({
  visibility: shareVisibility,
  identityMissing: z.boolean(),
  offered: z.array(shareNote).max(10_000),
  excluded: z.array(z.object({ id: shareIdSchema, title: z.string().max(500), reason: z.string().max(300) })).max(10_000),
  blocked: z.array(shareBlocked).max(10_000),
  pending: z.object({
    branch: shareBranchName, started: z.string().date(), running: z.boolean(), branchExists: z.boolean(),
    branchKept: z.boolean(), revision: z.string().regex(/^[a-f0-9]{64}$/u),
  }).optional(),
});

export const MachineShareRequestSchema = z.discriminatedUnion("action", [
  MachineKnowledgeCheckoutSchema.extend({ action: z.literal("check"), selected: z.array(shareIdSchema).max(10_000) }).strict(),
  MachineKnowledgeCheckoutSchema.extend({ action: z.literal("create"), revision: shareRevision, confirmed: z.boolean() }).strict(),
  MachineKnowledgeCheckoutSchema.extend({
    action: z.enum(["finish", "discard"]), revision: z.string().regex(/^[a-f0-9]{64}$/u), confirmed: z.boolean(),
  }).strict(),
  MachineKnowledgeCheckoutSchema.extend({ action: z.literal("open"), revision: shareRevision }).strict(),
  MachineKnowledgeCheckoutSchema.extend({
    action: z.literal("edit"), id: shareIdSchema, revision: shareNoteRevision, text: z.string().trim().min(1).max(8192),
  }).strict(),
]);

export const MachineShareReplySchema = z.discriminatedUnion("type", [
  shareLocalBranch,
  z.object({
    type: z.literal("preview"), revision: shareRevision, changed: z.boolean(), snapshot: MachineShareSnapshotSchema,
    selected: z.array(shareIdSchema).max(10_000),
    files: z.array(z.object({ path: z.string().max(4096), patch: z.string().max(512 << 10) })).max(10_000),
  }),
  z.object({ type: z.literal("discarded"), branch: shareBranchName, branchKept: z.boolean() }),
  z.object({ type: z.literal("edited") }),
  z.object({
    type: z.literal("pullRequest"), status: z.enum(["opened", "pushRejected", "pushed"]),
    detail: z.string().max(500).optional(), url: z.string().url().startsWith("https://github.com/").optional(),
    command: z.string().max(180).optional(),
  }),
]);

export type MachineShareSnapshot = z.infer<typeof MachineShareSnapshotSchema>;
export type MachineShareRequest = z.infer<typeof MachineShareRequestSchema>;
export type MachineShareReply = z.infer<typeof MachineShareReplySchema>;

const ruleFile = z.object({
  path: knowledgePathSchema,
  rules: countSchema,
  unreadable: z.boolean().optional(),
  findings: z.array(z.object({ line: z.string().optional(), reason: z.string() })),
});
const ruleUpdate = z.object({
  state: z.enum(["preview", "waiting", "updated", "changed", "failed"]),
  revision: z.string().uuid().optional(),
  files: z.array(z.object({ path: knowledgePathSchema, patch: z.string(), masked: z.boolean().optional() })),
  agents: z.array(z.enum(["claude-code", "codex", "copilot", "cursor", "gemini", "opencode"])),
  message: z.string().optional(),
});
export const MachineRuleWriteSchema = z.discriminatedUnion("action", [
  MachineKnowledgeCheckoutSchema.extend({ action: z.literal("preview") }),
  MachineKnowledgeCheckoutSchema.extend({ action: z.enum(["apply", "now"]), revision: z.string().uuid() }),
  MachineKnowledgeCheckoutSchema.extend({ action: z.literal("answer"), id: z.string().regex(/^[a-f0-9]{24}$/u),
    revision: z.string().regex(/^[a-f0-9]{64}$/u), choice: z.enum(["1", "2"]) }),
]);
export const MachineRuleUpdateSchema = ruleUpdate;
export const MachineRuleWriteReplySchema = z.union([ruleUpdate, z.object({ answer: z.string() })]);
export const MachineKnowledgeRulesSchema = z.object({
  files: z.array(ruleFile).max(200),
  generated: z.array(z.object({ path: knowledgePathSchema, sharing: z.enum(["shared", "local"]) })),
  conflicts: z.array(z.object({
    id: z.string(), revision: z.string(), details: z.array(z.string()), question: z.string(),
    choices: z.array(z.object({ key: z.enum(["1", "2"]), label: z.string() })),
    chosen: z.string().optional(), gives: z.string().optional(),
  })),
  update: ruleUpdate.optional(),
  updatingSince: isoTimeSchema.optional(),
  issue: z.string().optional(),
});
export const MachineBriefFoldersRequestSchema = MachineKnowledgeCheckoutSchema.extend(MachineSetupFoldersRequestSchema.shape);
export type MachineKnowledgeRules = z.infer<typeof MachineKnowledgeRulesSchema>;
export type MachineRuleWrite = z.infer<typeof MachineRuleWriteSchema>;
export type MachineRuleUpdate = z.infer<typeof MachineRuleUpdateSchema>;
export type MachineRuleWriteReply = z.infer<typeof MachineRuleWriteReplySchema>;

/* Settings › Storage, This repo › Remove, Health and Uninstall */
export const MachineRepoActionRequestSchema = z.object({
  action: z.enum(["clearCache", "remove"]),
  /** Remove only: keep the repo's knowledge on this computer. */
  keepData: z.boolean().optional(),
  confirmed: z.literal(true),
}).strict();
export const MachineRepoActionResultSchema = z.object({ done: z.literal(true), notice: machineLabelSchema });

const healthState = z.enum(["ok", "warn", "fail"]);
export const MachineHealthSchema = z.object({
  checkedAt: isoTimeSchema,
  database: z.object({
    readable: z.boolean(),
    code: z.string().min(1).max(64).optional(),
    message: machineLabelSchema.optional(),
    path: machinePathSchema.optional(),
    /** Daily copies, newest first (UTC dates). */
    copies: z.array(z.string().date()).max(16),
    pendingRestore: z.object({ date: z.string().date(), requestId: z.string().min(1).max(128) }).optional(),
  }),
  checks: z.array(z.object({
    id: z.string().min(1).max(64), state: healthState, text: machineLabelSchema,
    action: z.object({ label: machineLabelSchema, href: z.string().max(256).optional(), command: z.string().max(256).optional() }).optional(),
  })).max(16),
  problems: z.array(z.object({
    code: z.string().min(1).max(64), agent: machineLabelSchema.optional(), meaning: machineLabelSchema, action: machineLabelSchema,
    times: countSchema, last: isoTimeSchema.optional(), since: isoTimeSchema.optional(),
  })).max(32),
  /** Every error code MEX can show, with its plain meaning. */
  codes: z.array(z.object({ code: z.string().min(1).max(64), meaning: machineLabelSchema, action: machineLabelSchema })).max(64),
  /** Another `mex` comes first on PATH (H3). */
  pathWarning: z.object({ paths: z.array(machinePathSchema).min(1).max(8) }).optional(),
});
export const MachineHealthSnapshotSchema = z.object({ ...machineSnapshot, health: MachineHealthSchema.optional() });
export const MachineBugReportSchema = z.object({ text: z.string().min(1).max(32 << 10) });
export const MachineRestoreRequestSchema = z.object({
  date: z.string().date(), requestId: z.string().uuid(), confirmed: z.literal(true),
}).strict();
export const MachineRestoreResultSchema = z.object({ restored: z.literal(true), date: z.string().date(), already: z.boolean().optional() });

export const MachineUninstallRequestSchema = z.object({
  purge: z.boolean(),
  /** Required with purge: the word the person typed. */
  typed: z.string().max(32).optional(),
}).strict();
export const MachineUninstallResultSchema = z.object({
  removed: z.literal(true), purged: z.boolean(), dataPath: machinePathSchema, dataSize: countSchema,
  /** The command that removes the program itself. */
  programCommand: machineLabelSchema,
});

export type MachineHealth = z.infer<typeof MachineHealthSchema>;
export type MachineRepoActionRequest = z.infer<typeof MachineRepoActionRequestSchema>;
export type MachineUninstallResult = z.infer<typeof MachineUninstallResultSchema>;
