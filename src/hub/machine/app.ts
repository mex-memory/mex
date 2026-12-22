import {
  MachineAgentIdSchema, MachineAgentRepairRequestSchema, MachineHookRestoreRequestSchema, MachineBriefFoldersRequestSchema, MachineJobActionRequestSchema, MachineSettingsApplyRequestSchema, OPEN_MEX_COMMAND,
  MachineRepoActionRequestSchema, MachineRestoreRequestSchema, MachineUninstallRequestSchema, type MachineHealth,
  MachinePickFolderRequestSchema, MachinePickFolderSchema, MachineUsageRefreshRequestSchema,
  MachineSetupCandidatesSchema, MachineSetupFoldersRequestSchema, MachineSetupFoldersSchema, MachineSetupPathRequestSchema, MachineSetupPathSchema,
  type MachineSession,
} from "@mex/hub-contracts/machine";
import { Hono, type Context } from "hono";
import { generateCookie, getCookie } from "hono/cookie";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { backgroundUninstalled } from "../../record/background-stop.js";
import { openRecord, openRecordReadOnly, readRecordSnapshot, type RecordReader, type RecordWriter } from "../../record/index.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { readBoundedJson, readStrictQuery } from "../http/request.js";
import { validateHubRequestPath, type HubAssetManifest } from "../static/assets.js";
import { AgentRepair, machineBusy } from "./agent-repair.js";
import { refreshedAgent, takeAgentsSnapshot, type AgentsSnapshotOptions } from "./agents-snapshot.js";
import { readHookGuardView, readHookProblems } from "./hook-guard-view.js";
import { checkHookGuard, HOOK_GUARD_PERIOD_MS, resolveHookRestore } from "../../install/hook-guard.js";
import { backgroundStatus } from "../../record/background.js";
import { ControlSnapshot } from "./control-snapshot.js";
import { HubEvents } from "./events.js";
import { SetupFolders } from "./folders.js";
import { systemFolderPicker, type FolderPicker } from "./folder-picker.js";
import { HomeData } from "./home.js";
import { locateCheckout } from "./locate.js";
import { homeLostOnRebuild } from "./home-durability.js";
import { FolderPresence, LegacyFiles, listProjects } from "./project-list.js";
import { changeHubJob, readHubJobs } from "./jobs.js";
import { KnowledgeData } from "./knowledge.js";
import { KnowledgeBriefs } from "./knowledge-brief.js";
import { parseKnowledgeCheckout, registeredKnowledgeCheckout } from "./knowledge-checkout.js";
import { readKnowledgeItem } from "./knowledge-detail.js";
import { readForgotten } from "./knowledge-forgotten.js";
import { readKnowledgeLanding } from "./knowledge-landing.js";
import { readKnowledgePage } from "./knowledge-list.js";
import { KnowledgeSearch } from "./knowledge-search.js";
import { RuleFilesData } from "./knowledge-rules.js";
import { KnowledgeConflict, KnowledgeReplays, KnowledgeWrites, knowledgeReadProblem, knowledgeWriteProblem } from "./knowledge-writes.js";
import { invalidReview, readReviewResponse, readReviewPage, reviewUnavailable, type ReviewDetailRead } from "./review.js";
import type { ReviewDetailReader } from "./review-worker.js";
import { ReviewProblem, ReviewWrites, reviewWriteProblem } from "./review-writes.js";
import type { ReviewDependencies } from "../../review/actions.js";
import { checkHost, checkPageOrigin, checkWrite, HubRequestError, isBootstrapToken, type HubProblem, type HubSession, type HubSessions, type RequestAddress } from "./security.js";
import { rotateHubSecret } from "./secret.js";
import { agentSession, readAgentSessions } from "./sessions.js";
import { pauseAgentSession } from "./sessions-pause.js";
import { answerHubSetup } from "./setup-question-actions.js";
import { readDeepAnalysis } from "./deep-analysis.js";
import { SetupLearning } from "./setup-learning.js";
import { changeSetupStep } from "./setup-step-actions.js";
import { SetupData, setupRepoId } from "./setup-data.js";
import { changeSetupRun, kickSetup, readSetupRuns, setupWriteError, startSetupRuns, withSetupWriter } from "./setup-runs.js";
import { settingsFingerprint, takeSettingsSnapshot } from "./settings-snapshot.js";
import { bugReport, readDatabaseHealth, readHealth } from "./health-snapshot.js";
import { runRepoAction } from "./repo-data.js";
import { runBrowserUninstall } from "./uninstall-run.js";
import { restoreRecordBackup } from "../../record/restore.js";
import { applyRecordSetting, applyTelemetrySetting, refreshCheckoutRules } from "./settings-writes.js";
import { takeUninstallSnapshot } from "./uninstall-snapshot.js";
import { readActivityUsage, refreshActivityUsage } from "./usage.js";
import { consumeBootstrap, isDefaultHome, keepHubOpen, TAB_KEEPALIVE_MS, type HubMode } from "./state.js";

/**
 * The machine Hub's HTTP surface. Every request passes the Host check; every API request
 * except the handshake and sign-in needs a session; every write needs Origin plus CSRF.
 * Reads open record.db read-only; the few writes use a short-lived writer.
 */

export const CONTENT_SECURITY_POLICY = "default-src 'self'; base-uri 'none'; connect-src 'self'; font-src 'self'; "
  + "form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self'";

export interface MachineHubOptions extends LocationOptions {
  readonly sessions: HubSessions;
  readonly homeId: string;
  readonly version: string;
  readonly mode: HubMode;
  readonly assets?: HubAssetManifest;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** The uninstall flow can retain this status after purging the on-disk marker. */
  readonly isRemoved?: () => boolean;
  readonly agentEntry?: string;
  readonly agentUserHome?: string;
  readonly pickFolder?: FolderPicker;
  readonly reviewDependencies?: Partial<ReviewDependencies>;
}

interface Variables {
  requestId: string;
  address: RequestAddress;
  session: HubSession;
}

export function createMachineHubApp(options: MachineHubOptions) {
  const app = new Hono<{ Variables: Variables }>();
  const now = options.now ?? Date.now;
  const location: LocationOptions = { home: options.home, cache: options.cache, isNetwork: options.isNetwork };
  const record = recordLocation({ ...location, create: false });
  const hubHome = record.home;
  const homeInfo = {
    path: hubHome, isDefault: isDefaultHome(hubHome, options.env),
    ...(homeLostOnRebuild(hubHome, { env: options.env }) ? { lostOnRebuild: true as const } : {}),
  };
  const removed = () => new HubRequestError(410, "MEX_REMOVED", "mex was removed", `Type \`${OPEN_MEX_COMMAND}\` in a terminal to start again.`);
  // Set once this page ran the uninstall, so every tab sees "mex was removed", also after a purge.
  let removedHere = false;
  const requireHome = () => {
    if (removedHere || options.isRemoved?.()) throw removed();
    if (!existsSync(hubHome)) throw new HubRequestError(410, "MISSING_HOME", "mex’s home folder is missing", `Type \`${OPEN_MEX_COMMAND}\` in a terminal to start again.`);
  };
  const checkRecord = (activity = false) => {
    requireHome();
    const check = (reader: RecordReader | undefined) => {
      if (reader?.diagnostic) throw new HubRequestError(409, "NEEDS_NEWER_MEX", "mex needs an upgrade", reader.diagnostic);
      if (reader && backgroundUninstalled(reader)) throw removed();
    };
    if (activity) return readRecordSnapshot(location, "record", check);
    const reader = openRecordReadOnly(location);
    try { check(reader); } finally { reader?.close(); }
  };
  const withWriter = <T>(use: (writer: RecordWriter) => T, busyTimeoutMs?: number): T => {
    requireHome();
    const writer = openRecord({ ...location, existingOnly: true, busyTimeoutMs });
    try { return use(writer); } finally { writer.close(); }
  };

  const home = new HomeData(location, now, options.env);
  const knowledge = new KnowledgeData(location, now, options.env);
  const knowledgeSearch = new KnowledgeSearch(location, now, options.env);
  const briefs = new KnowledgeBriefs(location, options.env, () => knowledge.get().snapshot);
  const ruleFiles = new RuleFilesData(location, now, options.env);
  const agentOptions: AgentsSnapshotOptions = { ...location, env: options.env, entry: options.agentEntry, userHome: options.agentUserHome, version: options.version };
  const agentRead = new ControlSnapshot(now, signal => takeAgentsSnapshot(agentOptions, signal), "Agent settings couldn’t be read. Try again or run mex doctor.");
  const settingsRead = new ControlSnapshot(now,
    signal => takeSettingsSnapshot({ ...location, now, env: options.env, version: options.version, mode: options.mode }, signal),
    "The machine settings couldn’t be read. Try again or run mex doctor.");
  const uninstallRead = new ControlSnapshot(now, async signal => ({ ...await takeUninstallSnapshot(location, signal), issue: undefined }),
    "The install record couldn’t be read. Run mex uninstall --dry-run in your terminal.");
  const setup = new SetupData(location, now, options.env ?? process.env);
  const pickFolder = options.pickFolder ?? systemFolderPicker(options.env ?? process.env);
  let pendingPicker: AbortController | undefined;
  const folders = new SetupFolders({
    ...location, home: hubHome, recordDirectory: record.directory, now, userHome: options.agentUserHome, env: options.env,
  });
  const repair = new AgentRepair(agentOptions, now);
  const followUps = new Set<NodeJS.Immediate>();
  const presence = new FolderPresence();
  const legacyFiles = new LegacyFiles();
  const keepOpen = () => withWriter((writer) => keepHubOpen(writer, now() + TAB_KEEPALIVE_MS));
  const healthOptions = { ...location, env: options.env, now, version: options.version, entry: options.agentEntry, userHome: options.agentUserHome };
  const healthRead = new ControlSnapshot<{ health: MachineHealth; issue?: string }>(now, async () => ({ health: readHealth(healthOptions), issue: undefined }),
    "mex’s checks couldn’t run. Run mex doctor in a terminal.");
  const events = new HubEvents(location, home, knowledge, now, keepOpen, { agents: agentRead, settings: settingsRead, uninstall: uninstallRead, setup, ruleFiles },
    [{ read: () => settingsFingerprint(location), changed: () => { settingsRead.refresh(); uninstallRead.refresh(); } }]);
  // A dashboard opened from the terminal with no background process still checks the hooks:
  // at most once per background period, after the page has its answer, and never on the request path.
  let hookCheckAt = Number.NEGATIVE_INFINITY;
  let hookCheck: Promise<void> | undefined;
  let closed = false;
  const production = !import.meta.url.endsWith(".ts");
  let reviewDetail: ReviewDetailReader | undefined;
  let reviewDetailLoad: Promise<ReviewDetailReader | undefined> | undefined;
  const loadReviewDetail = () => {
    if (!production || closed) return Promise.resolve(undefined);
    reviewDetailLoad ??= import("./review-worker.js").then(({ ReviewDetailReader }) => {
      if (closed) return undefined;
      return reviewDetail ??= new ReviewDetailReader();
    }).catch(() => { reviewDetailLoad = undefined; return undefined; });
    return reviewDetailLoad;
  };
  const warmReviewDetail = () => { void loadReviewDetail().then(reader => { reader?.warm(); }, () => {}); };
  const readReviewDetail: ReviewDetailRead | undefined = production
    ? async (input, signal) => {
      const reader = await loadReviewDetail();
      if (closed) throw reviewUnavailable();
      if (reader) return reader.read(input, signal);
      const { runReviewWorker } = await import("./review-worker.js");
      return runReviewWorker({ type: "detail", ...input }, signal);
    }
    : undefined;
  const refreshUsage = (writer: RecordWriter, onApproval = false) => {
    refreshActivityUsage(writer, now(), agentOptions, onApproval);
    settingsRead.refresh();
    events.activityChanged();
  };
  let usageQueued = false;
  const setupLearning = new SetupLearning(location, now, options.env ?? process.env, options.agentEntry, () => {
    if (usageQueued || closed) return;
    usageQueued = true;
    const followUp = setImmediate(() => {
      followUps.delete(followUp);
      usageQueued = false;
      // Approval has returned. Never wait for the writer or interrupt the approved job.
      try { withWriter(writer => refreshUsage(writer, true), 0); }
      catch { /* A busy record or missing profile can be retried from Usage. */ }
    });
    followUp.unref();
    followUps.add(followUp);
  });
  const dashboardHookCheck = () => {
    if (options.mode !== "terminal" || hookCheck || closed || now() - hookCheckAt < HOOK_GUARD_PERIOD_MS) return;
    hookCheckAt = now();
    hookCheck = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (closed || removedHere) return;
      const reader = openRecordReadOnly(location);
      let running = false;
      try { running = !!reader && !reader.diagnostic && backgroundStatus(reader, now()).running; } finally { reader?.close(); }
      if (running || closed) return;
      await checkHookGuard({ home: hubHome, env: options.env, userHome: options.agentUserHome, entry: options.agentEntry, now: now(), trigger: "dashboard" });
      if (closed) return;
      agentRead.refresh();
      healthRead.refresh();
      events.controlsChanged("agents");
    }).catch(() => { /* A busy record or a missing install never troubles the page. */ }).finally(() => { hookCheck = undefined; });
  };
  const changed = async (repoId: string, notesChanged: boolean) => {
    await home.refreshProject(repoId);
    if (notesChanged) await knowledge.refreshProject(repoId);
    events.reviewChanged(notesChanged);
  };
  const knowledgeWrites = new KnowledgeWrites(location, now, options.env, (repoId) => changed(repoId, true));
  const reviewWrites = new ReviewWrites(home, location, now, options.env, options.reviewDependencies, changed, knowledgeWrites);
  const knowledgeReplays = new KnowledgeReplays(now);
  const knowledgePost = async (context: Context<{ Variables: Variables }>, action: (body: unknown) => Promise<unknown>, status: 200 | 201 = 200) => {
    const key = context.req.header("Idempotency-Key");
    if (!key) throw new HubRequestError(400, "INVALID_REQUEST", "Request key required", "Reload mex and try again.");
    const body = await readBoundedJson(context.req.raw, 64 << 10);
    return knowledgeReplays.run(context.get("session").id, key, context.req.path, body, async () => {
      try { return context.json(await action(body), status); }
      catch (error) {
        if (error instanceof KnowledgeConflict) return problem(context, error, error.current && { current: error.current, attempted: error.attempted });
        return problem(context, knowledgeWriteProblem(error));
      }
    });
  };

  const machinePost = async (context: Context<{ Variables: Variables }>, action: (body: unknown) => Promise<unknown>, limit = 64 << 10) => {
    requireHome();
    const key = context.req.header("Idempotency-Key");
    if (!key) throw new HubRequestError(400, "INVALID_REQUEST", "Request key required", "Provide a request key for this action.");
    const body = await readBoundedJson(context.req.raw, limit);
    return knowledgeReplays.run(context.get("session").id, key, context.req.path, body, async () => {
      try { return context.json(await action(body)); }
      catch (error) { return problem(context, machineBusy(error) ?? error); }
    });
  };
  const readAgentId = (id: string) => {
    const parsed = MachineAgentIdSchema.safeParse(id);
    if (!parsed.success) throw new HubRequestError(404, "INVALID_REQUEST", "Agent not found", "Choose a supported agent.");
    return parsed.data;
  };

  app.use("*", async (context, next) => {
    const requestId = randomUUID();
    context.set("requestId", requestId);
    try {
      context.set("address", checkHost(context.req.raw.headers, { env: options.env }));
    } catch (error) {
      const response = isPageNavigation(context) && error instanceof HubRequestError && error.title === "Wrong address"
        ? wrongAddressPage()
        : problem(context, error);
      applySecurityHeaders(response, requestId);
      return response;
    }
    await next();
    applySecurityHeaders(context.res, requestId);
  });

  app.onError((error, context) => {
    const response = problem(context, error);
    applySecurityHeaders(response, context.get("requestId") ?? randomUUID());
    return response;
  });

  // Unauthenticated: lets `mex hub` confirm that a port holds this home's Hub, of this version.
  app.get("/api/v1/hello", (context) => {
    requireHome();
    return context.json({ app: "mex-hub", version: options.version, homeId: options.homeId, mode: options.mode });
  });

  app.post("/api/v1/session/bootstrap", async (context) => {
    checkWrite(context.req.raw.headers, context.get("address"), undefined);
    checkRecord();
    const body = await readBoundedJson(context.req.raw, 1_024) as { token?: unknown };
    const token = body?.token;
    if (!isBootstrapToken(token) || !withWriter((writer) => consumeBootstrap(writer, token, now()))) {
      throw new HubRequestError(401, "UNAUTHORIZED", "Sign-in link used or expired",
        `Each link works once, for 5 minutes. Type \`${OPEN_MEX_COMMAND}\` in a terminal for a new one.`);
    }
    const { session, cookie } = options.sessions.create();
    context.header("set-cookie", sessionCookie(options.sessions, session, cookie, context.get("address")));
    return context.json({ csrfToken: session.csrfToken, expiresAt: new Date(session.expiresAt).toISOString() }, 201);
  });

  // These still answer when the database can't be read, so the page can show Health and restore a copy.
  const databaseFree = new Set(["/api/v1/session", "/api/v1/settings/health", "/api/v1/settings/health/report", "/api/v1/settings/health/restore", "/api/v1/settings/health/check"]);
  app.use("/api/*", async (context, next) => {
    const activity = context.req.path === "/api/v1/usage" || context.req.path === "/api/v1/usage/refresh" || /^\/api\/v1\/sessions(?:\/|$)/u.test(context.req.path);
    try { checkRecord(activity); }
    catch (error) {
      if (error instanceof HubRequestError) throw error;
      const database = readDatabaseHealth(location);
      if (database.readable) throw error;
      if (!databaseFree.has(context.req.path)) {
        throw new HubRequestError(503, (database.code ?? "RECORD_DB_UNREADABLE") as HubProblem, "mex can’t read its database", database.message ?? "Open Settings › Health to restore a copy.");
      }
    }
    const session = options.sessions.verify(getCookie(context, options.sessions.cookieName));
    if (session === undefined) {
      throw new HubRequestError(401, "UNAUTHORIZED", "Open mex from the terminal", `Type \`${OPEN_MEX_COMMAND}\` in a terminal to sign in on this browser.`);
    }
    if (context.req.method !== "GET" && context.req.method !== "HEAD") {
      checkWrite(context.req.raw.headers, context.get("address"), session);
    }
    context.set("session", session);
    if (!activity && !["/api/v1/setup", "/api/v1/setup/candidates", "/api/v1/setup/folders", "/api/v1/setup/pick-folder", "/api/v1/setup/check-path"].includes(context.req.path)
      && context.req.path !== "/api/v1/knowledge/rules"
      && !(context.req.path === "/api/v1/jobs" && context.req.query("job") !== undefined)) {
      home.touch();
      agentRead.touch();
      settingsRead.touch();
      uninstallRead.touch();
      healthRead.touch();
    }
    await next();
  });

  app.get("/api/v1/session", (context) => {
    let session = context.get("session");
    const renewed = options.sessions.renew(session);
    if (renewed) {
      session = renewed.session;
      context.header("set-cookie", sessionCookie(options.sessions, renewed.session, renewed.cookie, context.get("address")));
    }
    const response = {
      csrfToken: session.csrfToken,
      expiresAt: new Date(session.expiresAt).toISOString(),
      version: options.version,
      mode: options.mode,
      home: homeInfo,
    } satisfies Required<MachineSession>;
    dashboardHookCheck();
    return context.json({ ...response, homePath: hubHome });
  });

  app.post("/api/v1/session/heartbeat", (context) => {
    keepOpen();
    return context.body(null, 204);
  });

  // Cookies are signed, not stored, so this browser forgets its cookie, and
  // signing out everywhere replaces the secret every cookie and link is signed with.
  const signedOut = (context: Context<{ Variables: Variables }>, cookieName: string) => {
    context.header("set-cookie", generateCookie(cookieName, "", {
      httpOnly: true, sameSite: "Strict", path: "/api/v1", secure: secureCookie(context.get("address")), maxAge: 0,
    }));
    return context.body(null, 204);
  };

  app.post("/api/v1/session/sign-out", (context) => signedOut(context, options.sessions.cookieName));

  app.post("/api/v1/session/sign-out-everywhere", (context) => {
    requireHome();
    const cookieName = options.sessions.cookieName;
    rotateHubSecret(options.sessions.home);
    options.sessions.refresh();
    return signedOut(context, cookieName);
  });

  app.get("/api/v1/projects", async (context) => context.json({ projects: await listProjects(location, presence, legacyFiles) }));

  app.get("/api/v1/home", (context) => context.json(home.get(context.req.query("tz"))));

  app.get("/api/v1/review", (context) => {
    const query = readStrictQuery(context.req.raw, ["repo", "cursor", "limit"]);
    try {
      const page = readReviewPage(home, location, query);
      if (page.total > 0) warmReviewDetail();
      return context.json(page);
    }
    catch (error) { throw error instanceof HubRequestError ? error : reviewUnavailable(); }
  });

  app.get("/api/v1/review/cards/:key", async (context) => {
    try {
      return context.json(await readReviewResponse(home, location, context.req.param("key"), now(), options.env,
        readReviewDetail, context.req.raw.signal));
    }
    catch (error) { throw error instanceof HubRequestError ? error : reviewUnavailable(); }
  });

  app.post("/api/v1/review/cards/:key/:action", async (context) => {
    const idempotency = context.req.header("Idempotency-Key");
    if (!idempotency) throw invalidReview("Provide a request key for this action.");
    const body = await readBoundedJson(context.req.raw, 64 << 10);
    return knowledgeReplays.run(context.get("session").id, idempotency, context.req.path, body, async () => {
      try { return context.json(await reviewWrites.run(context.req.param("key"), context.req.param("action"), body, context.get("session").id)); }
      catch (error) {
        return problem(context, reviewWriteProblem(error), error instanceof ReviewProblem ? error.extensions : undefined);
      }
    });
  });

  app.get("/api/v1/knowledge", async (context) => context.json(await readKnowledgePage(knowledge,
    readStrictQuery(context.req.raw, ["repo", "q", "kind", "audience", "status", "area", "source", "trial", "cursor", "limit"]), knowledgeSearch),
  ));

  app.get("/api/v1/knowledge/landing", (context) => {
    const { repo } = readStrictQuery(context.req.raw, ["repo"]);
    return context.json(readKnowledgeLanding(knowledge, repo));
  });

  app.get("/api/v1/knowledge/items/:key", async (context) => {
    knowledge.get();
    try { return context.json(await readKnowledgeItem(location, context.req.param("key"), now(), options.env)); }
    catch (error) { return problem(context, knowledgeReadProblem(error)); }
  });

  app.get("/api/v1/knowledge/forgotten", (context) => {
    const { repo, cursor } = readStrictQuery(context.req.raw, ["repo", "cursor"]);
    return context.json(readForgotten(knowledge, repo, cursor));
  });

  app.get("/api/v1/knowledge/rules", (context) => {
    const { repo, checkout } = readStrictQuery(context.req.raw, ["repo", "checkout"]);
    return context.json(ruleFiles.get(parseKnowledgeCheckout({ repoId: repo, checkout })));
  });

  app.post("/api/v1/knowledge/rules", (context) => machinePost(context, async body => {
    const result = await ruleFiles.write(body, context.get("session").id);
    events.ruleFilesChanged();
    if ("answer" in result) void changed((body as { repoId: string }).repoId, true).catch(() => {});
    return result;
  }));

  app.post("/api/v1/knowledge/brief/folders", (context) => machinePost(context, async body => {
    const parsed = MachineBriefFoldersRequestSchema.safeParse(body);
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid folder request", "Choose a folder inside this checkout.");
    const { path, after, ...scope } = parsed.data;
    const { root } = registeredKnowledgeCheckout(location, parseKnowledgeCheckout(scope));
    return MachineSetupFoldersSchema.parse(await folders.list(path, after, root));
  }));

  app.post("/api/v1/knowledge/brief", (context) => machinePost(context, (body) => briefs.preview(body)));

  app.post("/api/v1/knowledge/notes", (context) => knowledgePost(context, (body) => knowledgeWrites.create(body), 201));
  app.post("/api/v1/knowledge/items/:key/edit", (context) => knowledgePost(context, (body) => knowledgeWrites.edit(context.req.param("key"), body)));
  app.post("/api/v1/knowledge/items/:key/forget", (context) => knowledgePost(context, (body) => knowledgeWrites.forget(context.req.param("key"), body)));
  for (const action of ["wrong", "permanent", "check", "restore"] as const) {
    app.post(`/api/v1/knowledge/items/:key/${action}`, (context) =>
      knowledgePost(context, (body) => knowledgeWrites[action](context.req.param("key"), body)));
  }

  app.get("/api/v1/agents", async (context) => {
    const { refresh } = readStrictQuery(context.req.raw, ["refresh"]);
    if (refresh !== undefined && refresh !== "1") {
      throw new HubRequestError(400, "INVALID_REQUEST", "Invalid agent check", "Open Agents to check your hooks.");
    }
    if (refresh) {
      // "Check again" re-detects right then, so the answer reflects what is installed now.
      agentRead.get();
      const fresh = await takeAgentsSnapshot(agentOptions, AbortSignal.any([context.req.raw.signal, AbortSignal.timeout(45_000)]));
      agentRead.replace({ ...fresh, issue: fresh.issue });
      healthRead.refresh();
    }
    return context.json(agentRead.get());
  });

  // The hook guard's restores (for Activity) and open questions (for "needs you"). Read-only.
  app.get("/api/v1/hook-guard", (context) => {
    readStrictQuery(context.req.raw, []);
    return context.json(readHookGuardView({ ...agentOptions, platform: process.platform }));
  });

  // Hook problems this week, one row per agent and code. The agent card counts them; Settings > Health lists them.
  app.get("/api/v1/hook-problems", (context) => {
    readStrictQuery(context.req.raw, []);
    return context.json(readHookProblems({ ...location, now: now() }));
  });

  // Put back / Leave off, for the current "removed again" question only. The terminal path is `mex doctor hooks`.
  app.post("/api/v1/hook-guard/:agent/answer", (context) => machinePost(context, async (body) => {
    const agent = readAgentId(context.req.param("agent"));
    const parsed = MachineHookRestoreRequestSchema.safeParse(body);
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid answer", "Choose Put them back or Leave them off.");
    const resolved = await resolveHookRestore(agent, parsed.data.questionId, parsed.data.action, {
      home: hubHome, env: options.env, userHome: options.agentUserHome, entry: options.agentEntry, now: now(), trigger: "dashboard",
    });
    agentRead.refresh();
    events.controlsChanged("agents");
    return { resolved, hookGuard: readHookGuardView({ ...agentOptions, platform: process.platform }) };
  }));

  app.get("/api/v1/agents/:agent", (context) => {
    readStrictQuery(context.req.raw, []);
    const id = readAgentId(context.req.param("agent"));
    const { agents, ...state } = agentRead.get();
    return context.json({ ...state, agent: agents?.find(agent => agent.id === id) });
  });

  app.post("/api/v1/agents/:agent/repair/preview", (context) => machinePost(context, async (body) => {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) {
      throw new HubRequestError(400, "INVALID_REQUEST", "Invalid repair request", "Choose an agent to preview its repair.");
    }
    return repair.preview(readAgentId(context.req.param("agent")), context.get("session").id);
  }));

  app.post("/api/v1/agents/:agent/repair", (context) => machinePost(context, async (body) => {
    const id = readAgentId(context.req.param("agent"));
    const parsed = MachineAgentRepairRequestSchema.safeParse(body);
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid repair request", "Open and confirm a repair preview first.");
    const { revision, previewToken } = parsed.data;
    const files = [...(agentRead.get().agents?.find(agent => agent.id === id)?.files ?? [])];
    const changes = await repair.apply(id, context.get("session").id, revision, previewToken);
    for (const { path } of changes) if (!files.some(file => file.path === path) && files.length < 128) {
      files.push({ path, kind: "hookConfig", hiddenFromGit: null });
    }
    const agent = refreshedAgent(id, agentOptions, files);
    agentRead.update(current => ({ ...current, agents: current.agents?.map(row => row.id === id ? agent : row) }));
    agentRead.refresh();
    uninstallRead.refresh();
    events.controlsChanged("agents", "settings");
    return { agent };
  }));

  app.get("/api/v1/settings", (context) => {
    readStrictQuery(context.req.raw, []);
    return context.json(settingsRead.get());
  });

  app.get("/api/v1/settings/uninstall", (context) => {
    readStrictQuery(context.req.raw, []);
    return context.json(uninstallRead.get());
  });

  app.post("/api/v1/settings", (context) => machinePost(context, async (body) => {
    const parsed = MachineSettingsApplyRequestSchema.safeParse(body);
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid setting change", "Provide the setting and its current revision.");
    const { change, expectedRevision } = parsed.data;
    const env = options.env ?? process.env;
    let notice;
    if (change.type === "telemetry") notice = await applyTelemetrySetting(location, env, change.enabled, expectedRevision);
    else {
      const changedCheckouts = await applyRecordSetting(location, env, now, change, expectedRevision);
      const checkouts = typeof changedCheckouts === "string" ? [changedCheckouts] : changedCheckouts ?? [];
      if (checkouts.length) {
        const followUp = setImmediate(() => {
          followUps.delete(followUp);
          if (!existsSync(hubHome)) return;
          for (const checkout of checkouts) refreshCheckoutRules(location, checkout);
          agentRead.refresh();
          uninstallRead.refresh();
        });
        followUp.unref();
        followUps.add(followUp);
      }
    }
    settingsRead.refresh();
    events.controlsChanged("settings", "home");
    return { saved: true, notice };
  }));

  app.post("/api/v1/settings/repos/:repo/actions", (context) => machinePost(context, async (body) => {
    const parsed = MachineRepoActionRequestSchema.safeParse(body);
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Confirm the action first", "Choose what to do and confirm it.");
    const notice = await runRepoAction(location, context.req.param("repo"), parsed.data, { env: options.env });
    settingsRead.refresh();
    uninstallRead.refresh();
    agentRead.refresh();
    events.controlsChanged("settings", "home", "jobs", "knowledge", "setup");
    return { done: true, notice };
  }));

  app.get("/api/v1/settings/health", (context) => {
    readStrictQuery(context.req.raw, []);
    return context.json(healthRead.get());
  });

  // Running the checks again only re-reads them; it changes nothing.
  app.post("/api/v1/settings/health/check", (context) => machinePost(context, async () => {
    healthRead.replace({ health: readHealth(healthOptions) });
    agentRead.refresh();
    return { health: healthRead.get().health };
  }));

  app.get("/api/v1/settings/health/report", (context) => {
    readStrictQuery(context.req.raw, []);
    const health = healthRead.get().health ?? readHealth(healthOptions);
    return context.json({ text: bugReport(health, { version: options.version, home: hubHome, env: options.env }) });
  });

  app.post("/api/v1/settings/health/restore", (context) => machinePost(context, async (body) => {
    const parsed = MachineRestoreRequestSchema.safeParse(body);
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Choose a copy to restore", "Pick one of the dated copies and confirm.");
    const { date, requestId } = parsed.data;
    let result;
    try { result = await restoreRecordBackup({ date, requestId }, location); }
    catch (error) {
      throw new HubRequestError(409, "RESTORE_FAILED", "That copy couldn’t be restored",
        `${error instanceof Error ? error.message : "mex couldn’t use it."} Run mex doctor backups in a terminal for the next step.`.slice(0, 500));
    }
    if (result.status === "busy") throw new HubRequestError(409, "RECORD_DB_BUSY", "mex still has the database open", "Close other mex commands, then try again.");
    healthRead.replace({ health: readHealth(healthOptions) });
    for (const snapshot of [settingsRead, uninstallRead, agentRead]) snapshot.refresh();
    events.controlsChanged("settings", "home", "jobs", "knowledge", "review", "agents", "setup");
    return { restored: true, date, ...(result.status === "already-restored" ? { already: true } : {}) };
  }));

  app.post("/api/v1/settings/uninstall", (context) => machinePost(context, async (body) => {
    const parsed = MachineUninstallRequestSchema.safeParse(body);
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Confirm the uninstall first", "Review what mex puts back, then confirm.");
    const result = await runBrowserUninstall(location, { purge: parsed.data.purge, typed: parsed.data.typed, purgeOnExit: options.mode === "background" });
    removedHere = true;
    // Open tabs lose their stream, check their session and show "mex was removed".
    const close = setImmediate(() => { followUps.delete(close); events.close(); });
    followUps.add(close);
    return result;
  }));

  app.get("/api/v1/setup", (context) => {
    const { repo } = readStrictQuery(context.req.raw, ["repo"]);
    return context.json(setup.get(repo));
  });

  app.post("/api/v1/setup/start", async (context) => {
    const body = await readBoundedJson(context.req.raw, 64 << 10);
    const env = options.env ?? process.env;
    try {
      const result = await withSetupWriter(location, writer => startSetupRuns(writer, body, env));
      if (result.repos.some(repo => repo.outcome === "queued")) {
        kickSetup(location, env, options.agentEntry);
        events.controlsChanged("setup", "jobs");
      }
      return context.json(result);
    } catch (error) { return problem(context, setupWriteError(error)); }
  });

  app.get("/api/v1/setup/runs", context => context.json(readSetupRuns(location)));

  app.post("/api/v1/projects/:repo/locate", (context) => machinePost(context, async (body) => {
    const env = options.env ?? process.env;
    const repoId = setupRepoId(context.req.param("repo"));
    const result = await withSetupWriter(location, writer => locateCheckout(writer, repoId, body, env));
    if (result.outcome === "queued") kickSetup(location, env, options.agentEntry);
    events.controlsChanged("setup", "jobs", "home");
    return result;
  }));

  app.post("/api/v1/setup/runs/:runId", async (context) => {
    const body = await readBoundedJson(context.req.raw, 64 << 10);
    try {
      const updated = await withSetupWriter(location, writer => changeSetupRun(writer, context.req.param("runId"), body));
      kickSetup(location, options.env ?? process.env, options.agentEntry);
      events.controlsChanged("setup", "jobs");
      return context.json(updated);
    } catch (error) { return problem(context, setupWriteError(error)); }
  });

  app.get("/api/v1/setup/candidates", async (context) => {
    const address = context.get("address");
    const headers = new Headers(context.req.raw.headers);
    // Browsers omit Origin on a same-origin GET. In that case require the
    // browser's same-origin Fetch Metadata signal as well as the CSRF token.
    if (!headers.has("origin") && headers.get("sec-fetch-site") === "same-origin") headers.set("origin", address.origin);
    checkWrite(headers, address, context.get("session"));
    readStrictQuery(context.req.raw, []);
    return context.json(MachineSetupCandidatesSchema.parse({ candidates: await folders.candidates(), nativePicker: !!pickFolder }));
  });
  app.post("/api/v1/setup/pick-folder", async (context) => {
    readStrictQuery(context.req.raw, []);
    if (!MachinePickFolderRequestSchema.safeParse(await readBoundedJson(context.req.raw, 1_024)).success) {
      throw new HubRequestError(400, "INVALID_REQUEST", "Invalid folder request", "Use Browse to choose a folder.");
    }
    if (!pickFolder || closed) return context.json({ status: "unavailable" });
    if (pendingPicker) return context.json({ status: "busy" });
    pendingPicker = new AbortController();
    try {
      const signal = AbortSignal.any([pendingPicker.signal, context.req.raw.signal, AbortSignal.timeout(180_000)]);
      const result = await pickFolder(signal);
      // The session could have expired or been revoked while the dialog was open.
      if (!options.sessions.verify(getCookie(context, options.sessions.cookieName))) {
        throw new HubRequestError(401, "UNAUTHORIZED", "Sign in again", "Open mex from your terminal.");
      }
      return context.json(MachinePickFolderSchema.parse(signal.aborted ? { status: "unavailable" } : result));
    } finally { pendingPicker = undefined; }
  });
  app.post("/api/v1/setup/folders", async (context) => {
    const parsed = MachineSetupFoldersRequestSchema.safeParse(await readBoundedJson(context.req.raw, 256 << 10));
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid folder request", "Choose a folder or enter a full path.");
    return context.json(MachineSetupFoldersSchema.parse(await folders.list(parsed.data.path, parsed.data.after)));
  });
  app.post("/api/v1/setup/check-path", async (context) => {
    const parsed = MachineSetupPathRequestSchema.safeParse(await readBoundedJson(context.req.raw, 256 << 10));
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid folder path", "Enter a full folder path.");
    return context.json(MachineSetupPathSchema.parse(await folders.check(parsed.data.path)));
  });

  app.get("/api/v1/repos/:repo/deep-analysis", context => {
    const { job, unopened } = readStrictQuery(context.req.raw, ["job", "unopened"]);
    if (job !== undefined && !/^[A-Za-z0-9._-]{1,128}$/u.test(job) || unopened !== undefined && (unopened !== "1" || job)) {
      throw new HubRequestError(400, "INVALID_REQUEST", "Invalid job", "Open a run from the dashboard.");
    }
    return context.json(readDeepAnalysis(location, setupRepoId(context.req.param("repo")), job, unopened === "1"));
  });

  app.post("/api/v1/setup/:repo/analysis-offer", (context) => machinePost(context, body => {
    if (typeof body !== "object" || body === null || Object.keys(body).length !== 0) {
      throw new HubRequestError(400, "INVALID_REQUEST", "Invalid Deep analysis request", "Open the current Deep analysis offer.");
    }
    return setupLearning.offer(setupRepoId(context.req.param("repo")));
  }));

  app.post("/api/v1/setup/:repo/quote", (context) => machinePost(context, body =>
    setupLearning.quote(setupRepoId(context.req.param("repo")), context.get("session").id, body)));

  app.post("/api/v1/setup/:repo/learn", (context) => machinePost(context, async (body) => {
    const repoId = setupRepoId(context.req.param("repo"));
    const step = await setupLearning.start(repoId, context.get("session").id, body);
    setup.change(repoId, repo => ({ ...repo, steps: [...repo.steps.filter(current => current.kind !== step.kind), step], offerRevision: undefined, learnDeeper: undefined }));
    events.controlsChanged("setup", "jobs");
    return step;
  }));

  app.post("/api/v1/setup/:repo/skip-learning", (context) => machinePost(context, async (body) => {
    const repoId = setupRepoId(context.req.param("repo"));
    const saved = await setupLearning.skip(repoId, body);
    setup.change(repoId, repo => ({ ...repo, offerRevision: undefined, learnDeeper: { state: "skipped" } }));
    events.controlsChanged("setup");
    return saved;
  }));

  app.post("/api/v1/setup/:repo/questions", (context) => machinePost(context, async (body) => {
    const repoId = setupRepoId(context.req.param("repo"));
    const result = await answerHubSetup(location, now, options.env ?? process.env, options.agentEntry, repoId, body);
    const answered = new Set(result.questions.map(({ id }) => id));
    setup.change(repoId, repo => ({ ...repo, questions: repo.questions.filter(({ id }) => !answered.has(id)) }));
    events.controlsChanged("setup");
    if (result.questions.some(({ outcome }) => outcome?.status !== "skipped")) {
      events.controlsChanged("jobs");
    }
    void changed(repoId, result.questions.some(({ outcome }) => outcome?.status !== "skipped"))
      .catch(() => { /* The next snapshot picks up the durable answer. */ });
    return result;
  }));

  app.post("/api/v1/setup/:repo/steps/:id", (context) => machinePost(context, async (body) => {
    const repoId = setupRepoId(context.req.param("repo"));
    const step = await changeSetupStep(location, options.env, options.agentEntry, repoId, context.req.param("id"), body);
    setup.change(repoId, repo => ({ ...repo, steps: repo.steps.map(current => current.jobId === step.jobId ? step : current) }));
    events.controlsChanged("setup", "jobs");
    return step;
  }));

  app.get("/api/v1/jobs", (context) => {
    const { job } = readStrictQuery(context.req.raw, ["job"]);
    if (job !== undefined && !/^[A-Za-z0-9._-]{1,128}$/u.test(job)) {
      throw new HubRequestError(400, "INVALID_REQUEST", "Invalid job", "Open a job from the dashboard.");
    }
    return context.json(readHubJobs(location, job));
  });

  app.post("/api/v1/jobs/:id/actions", async (context) => {
    const parsed = MachineJobActionRequestSchema.safeParse(await readBoundedJson(context.req.raw, 1_024));
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid job action", "Choose a job action and provide its current state.");
    const apply = () => {
      const result = changeHubJob(location, withWriter, options.env, context.req.param("id"), parsed.data);
      if (result.status === 404) throw new HubRequestError(404, "INVALID_REQUEST", "Job not found", "That job no longer exists.");
      if (result.status === 409) return problem(context,
        new HubRequestError(409, "JOB_CONFLICT", "The job changed", "Refresh Jobs to see its current state."), { job: result.job });
      events.controlsChanged("jobs");
      return context.json(result.job);
    };
    const key = context.req.header("Idempotency-Key");
    // Older clients still get the state comparison. Current clients can safely replay a lost reply.
    return key ? knowledgeReplays.run(context.get("session").id, key, context.req.path, parsed.data, async () => apply()) : apply();
  });

  app.get("/api/v1/sessions", context => context.json(readAgentSessions(location,
    readStrictQuery(context.req.raw, ["repo", "agent", "days", "limit", "before"]), now())));

  app.get("/api/v1/sessions/:id", context => {
    const { before } = readStrictQuery(context.req.raw, ["before"]);
    return context.json(agentSession(location, context.req.param("id"), now(), before, options.env).detail);
  });

  app.post("/api/v1/sessions/:id/pause", async context => {
    readStrictQuery(context.req.raw, []);
    const session = await pauseAgentSession(location, context.req.param("id"), await readBoundedJson(context.req.raw, 1024), now, options.env);
    events.activityChanged();
    return context.json(session);
  });

  app.post("/api/v1/usage/refresh", context => machinePost(context, async body => {
    readStrictQuery(context.req.raw, []);
    if (!MachineUsageRefreshRequestSchema.safeParse(body).success) {
      throw new HubRequestError(400, "INVALID_REQUEST", "Invalid usage request", "Refresh usage from the dashboard.");
    }
    withWriter(refreshUsage);
    return { refreshed: true };
  }, 1024));

  app.get("/api/v1/usage", context => {
    const { repo } = readStrictQuery(context.req.raw, ["repo"]);
    return context.json(readActivityUsage(location, repo, now()));
  });

  app.get("/api/v1/events", (context) => {
    checkPageOrigin(context.req.raw.headers, context.get("address"), false);
    const cookie = getCookie(context, options.sessions.cookieName);
    return events.open(context.req.raw.signal, () => options.sessions.verify(cookie) !== undefined, context.req.method === "HEAD");
  });

  app.all("/api/*", () => {
    throw new HubRequestError(404, "INVALID_REQUEST", "Not found", "mex has no such resource.");
  });

  app.get("*", (context) => {
    if (options.assets === undefined) {
      throw new HubRequestError(404, "INVALID_REQUEST", "Not found", "The mex pages are unavailable.");
    }
    const path = validateHubRequestPath(context.req.raw.url);
    const requested = path === "/" ? "/index.html" : path;
    const shell = !options.assets.has(requested)
      && context.req.header("accept")?.includes("text/html") === true
      && !requested.slice(requested.lastIndexOf("/") + 1).includes(".");
    const asset = options.assets.read(shell ? "/index.html" : requested);
    return new Response(asset.bytes as BodyInit, { headers: { "content-type": asset.contentType, "cache-control": asset.cacheControl } });
  });

  return Object.assign(app, { close(reason?: "updated") {
    closed = true;
    pendingPicker?.abort();
    events.close(reason);
    home.close();
    knowledge.close();
    knowledgeWrites.close();
    briefs.close();
    knowledgeSearch.close();
    ruleFiles.close();
    agentRead.close();
    settingsRead.close();
    uninstallRead.close();
    healthRead.close();
    setup.close();
    reviewDetail?.close();
    for (const followUp of followUps) clearImmediate(followUp);
  },
  /** Settles when the dashboard's own hook check (if one is running) is done. For tests and shutdown. */
  hookCheckSettled: () => hookCheck ?? Promise.resolve() });
}

export { listProjects, type ProjectSummary } from "./project-list.js";

function secureCookie(address: RequestAddress): boolean {
  return address.origin.startsWith("https:");
}

function sessionCookie(sessions: HubSessions, session: HubSession, value: string, address: RequestAddress): string {
  return generateCookie(sessions.cookieName, value, {
    httpOnly: true, sameSite: "Strict", path: "/api/v1", secure: secureCookie(address), maxAge: sessions.maxAgeSeconds(session),
  });
}

function problem(context: Context, error: unknown, extensions?: Record<string, unknown>): Response {
  if (error instanceof Error && /^record\.db schema version \d+ is newer/u.test(error.message)) {
    error = new HubRequestError(409, "NEEDS_NEWER_MEX", "mex needs an upgrade", error.message);
  }
  const known = error instanceof HubRequestError
    || (typeof (error as { status?: unknown })?.status === "number" && typeof (error as { code?: unknown })?.code === "string");
  const status = known ? (error as { status: number }).status : 500;
  const body = {
    type: "about:blank",
    title: known ? ((error as { title?: string }).title ?? "Request failed") : "mex hit an error",
    status,
    code: known ? (error as { code: string }).code : "INTERNAL_ERROR",
    detail: known ? (error as Error).message : "Try again. If it keeps happening, run `mex doctor`.",
    requestId: context.get("requestId"),
    ...extensions,
  };
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/problem+json; charset=UTF-8" } });
}

function applySecurityHeaders(response: Response, requestId: string): void {
  response.headers.set("content-security-policy", CONTENT_SECURITY_POLICY);
  response.headers.set("cross-origin-resource-policy", "same-origin");
  response.headers.set("cross-origin-opener-policy", "same-origin");
  response.headers.set("permissions-policy", "camera=(), geolocation=(), microphone=(), payment=(), usb=()");
  response.headers.set("referrer-policy", "no-referrer");
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("x-frame-options", "DENY");
  response.headers.set("x-request-id", requestId);
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("application/")) response.headers.set("cache-control", "no-store");
}

function isPageNavigation(context: Context): boolean {
  return (context.req.method === "GET" || context.req.method === "HEAD")
    && !context.req.path.startsWith("/api/")
    && context.req.header("accept")?.includes("text/html") === true;
}

/** Plain HTML with no script or inline style, so the CSP still holds. */
function wrongAddressPage(): Response {
  const body = [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="UTF-8" /><title>Open mex from the terminal</title></head><body>',
    "<h1>Open mex from the terminal</h1>",
    "<p>mex answers at <code>127.0.0.1</code> on this machine.</p>",
    `<p>Type <code>${OPEN_MEX_COMMAND}</code> in a terminal and open the link it prints.</p>`,
    "</body></html>",
  ].join("\n");
  return new Response(body, { status: 400, headers: { "content-type": "text/html; charset=UTF-8", "cache-control": "no-store" } });
}
