import {
  MachineSetupLearningDecisionSchema, MachineSetupQuoteRequestSchema, MachineSetupSkipRequestSchema,
  type MachineDeepOffer, type MachineSetupLearning, type MachineSetupQuote, type MachineSetupStep,
} from "@mex/hub-contracts/machine";
import { randomBytes } from "node:crypto";
import { SourceError } from "../../learn-deeper/forge.js";
import { checkoutRef, readRemote } from "../../learn-deeper/git.js";
import { LEARN_KIND, type LearningPlan } from "../../learn-deeper/plan.js";
import { deepAgentStatus, prepareLearningQuote, STALE_LEARNING } from "../../learn-deeper/quote.js";
import { dismissLearning, learningDismissed, queueLearning, saveLearningAgent } from "../../learn-deeper/queue.js";
import { ensureBackground } from "../../record/background.js";
import { openHooksReadOnly, openRecordReadOnly, type RecordReader, type RecordWriter } from "../../record/index.js";
import type { JobRow } from "../../record/jobs.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { waitForRecordWriter } from "../../record/writer-wait.js";
import { REPO_SETUP } from "../../repo-start/setup-job-state.js";
import { stepFromRow } from "../../repo-start/steps.js";
import { machineBusy } from "./agent-repair.js";
import { readStore } from "./read.js";
import { HubRequestError } from "./security.js";
import { hubSetupStep, readSetupTarget, setupOfferRevision, setupRevision } from "./setup-snapshot.js";

const QUOTE_TTL_MS = 5 * 60_000;
const QUOTE_LIMIT = 128;
const PARALLEL_QUOTES = 4;
const WAITING_QUOTES = 32;
type OfferReader = Pick<RecordReader, "all" | "get" | "setting">;
type Approval = {
  repoId: string;
  session: string;
  expires: number;
  offerRevision: string;
  plan: LearningPlan;
};

function readWriter(writer: RecordWriter): OfferReader {
  return {
    all: (sql, ...args) => writer.db.prepare(sql).all(...args) as never,
    get: (sql, ...args) => writer.db.prepare(sql).get(...args) as never,
    setting: (scope, key) => writer.setting(scope, key),
  };
}

function staleQuote() {
  return new HubRequestError(409, "REVISION_CONFLICT", "Deep analysis details changed", STALE_LEARNING);
}

function planRevision({ harvest, ...plan }: LearningPlan) {
  // The approved window is reused. A recalculated harvest gets a new ID even for the same inputs.
  const { id: _id, ...scan } = harvest ?? {};
  return setupRevision({ ...plan, harvest: scan });
}

function invalidRequest() {
  return new HubRequestError(400, "INVALID_REQUEST", "Invalid Deep analysis request", "Open the current Deep analysis offer.");
}

const consentKey = (session: string, revision: string) => "hub.setup.consent." + setupRevision([session, revision]);

function sourceProblem(error: unknown): MachineSetupLearning {
  if (!(error instanceof SourceError)) return { state: "unavailable", reason: "Couldn’t prepare Deep analysis. Try again.", retry: true };
  switch (error.problem) {
    case "offline": return { state: "unavailable", reason: "Deep analysis needs internet to start. It will check again when the connection returns.", retry: true };
    case "login": return { state: "unavailable", reason: "Sign in to GitHub or GitLab and make sure your account can open this repo.", retry: true };
    case "rate-limit": return { state: "unavailable", reason: "The source host asked mex to wait. Try again later.", retry: true };
    default: return { state: "unavailable", reason: "Couldn’t read the repo from its source host. Check the remote and try again.", retry: true };
  }
}

export class SetupLearning {
  #approvals = new Map<string, Approval>();
  #active = 0;
  #waiting: Array<() => void> = [];
  #agents?: { at: number; statuses: ReturnType<typeof deepAgentStatus> };

  constructor(
    private readonly location: LocationOptions, private readonly now: () => number, private readonly env: NodeJS.ProcessEnv,
    private readonly entry?: string,
    private readonly scheduleUsageRefresh?: () => void,
  ) {}

  async offer(repoId: string): Promise<MachineDeepOffer> {
    const metadata = this.#read(reader => this.#metadata(reader, repoId));
    const { revision, blocked, preparing, run, preferred } = metadata;
    return { revision, blocked, preparing, run, preferred, agents: await this.#agentStatuses() };
  }

  async quote(repoId: string, session: string, body: unknown): Promise<MachineSetupLearning> {
    const parsed = MachineSetupQuoteRequestSchema.safeParse(body);
    if (!parsed.success) throw invalidRequest();
    const { expectedRevision: offerRevision, agent } = parsed.data;
    return this.#withQuoteSlot(async () => {
      try {
        return await this.#read(async reader => {
          const { root, revision, blocked } = this.#metadata(reader, repoId);
          if (revision !== offerRevision) throw staleQuote();
          if (blocked) return { state: "unavailable", reason: blocked };
          const status = (await this.#agentStatuses()).find(item => item.id === agent)!;
          if (status.reason) return { state: "unavailable", reason: status.reason, retry: true };
          const current = await prepareLearningQuote(reader, { root, projectId: repoId, location: this.location, agent, env: this.env, now: this.now });
          if (current.state !== "offered") return current;
          const { plan, sources, consent } = current;
          const quote = {
            revision: randomBytes(32).toString("hex"), agent: status.name,
            privateRepo: plan.visibility === "private", sources,
            checkout: consent.checkout, head: consent.head, branch: consent.branch, detached: consent.detached,
            remote: consent.remote, source: consent.source, since: consent.since, until: consent.until,
            refresh: consent.refresh, partial: consent.partial, limits: consent.limits, cost: consent.cost,
          } satisfies MachineSetupQuote;
          for (const [key, approval] of this.#approvals) if (approval.expires <= this.now()) this.#approvals.delete(key);
          this.#approvals.set(quote.revision, { repoId, session, expires: this.now() + QUOTE_TTL_MS, offerRevision, plan });
          if (this.#approvals.size > QUOTE_LIMIT) this.#approvals.delete(this.#approvals.keys().next().value!);
          return { state: "offered", quote };
        });
      } catch (error) {
        if (error instanceof HubRequestError || machineBusy(error)) throw error;
        return sourceProblem(error);
      }
    });
  }

  async start(repoId: string, session: string, body: unknown): Promise<MachineSetupStep> {
    const parsed = MachineSetupLearningDecisionSchema.safeParse(body);
    if (!parsed.success) throw invalidRequest();
    const { quoteRevision } = parsed.data;
    const key = consentKey(session, quoteRevision);
    const saved = this.#read(reader => this.#started(reader, repoId, key));
    if (saved) return saved;
    const approval = this.#approvals.get(quoteRevision);
    if (!approval || approval.repoId !== repoId || approval.session !== session || approval.expires <= this.now()) throw staleQuote();
    const { plan, offerRevision } = approval;
    try {
      await this.#withQuoteSlot(() => this.#read(async reader => {
        const root = this.#requireOffer(reader, repoId, offerRevision);
        if ((await this.#agentStatuses()).find(item => item.id === plan.agent)?.reason) throw staleQuote();
        const current = await prepareLearningQuote(reader, { root, projectId: repoId, location: this.location, agent: plan.agent as "claude-code" | "codex",
          env: this.env, now: this.now, window: { since: plan.since, until: plan.until } });
        if (current.state !== "offered" || planRevision(current.plan) !== planRevision(plan)) throw staleQuote();
        const [checkedOut, remote] = await Promise.all([checkoutRef(root), readRemote(root)]);
        if (!checkedOut || checkedOut.head !== plan.head || !remote.ok || remote.ambiguous
          || remote.repo?.host !== plan.origin.host || remote.repo.slug !== plan.origin.slug
          || (plan.remoteName && remote.name !== plan.remoteName)
          || (plan.branch && checkedOut.branch !== plan.branch)
          || (plan.detached && !checkedOut.detached)
          || current.plan.source.host !== plan.source.host || current.plan.source.slug !== plan.source.slug) throw staleQuote();
      }));
      const writer = await waitForRecordWriter(this.location);
      let step: MachineSetupStep;
      try {
        const reader = readWriter(writer);
        const replay = this.#started(reader, repoId, key);
        if (replay) return replay;
        const { job, existing } = queueLearning(writer, repoId, { ...plan, waitForSetup: true }, (db, jobId) => {
          const root = this.#requireOffer(reader, repoId, offerRevision);
          if (root !== plan.checkout || approval.expires <= this.now()) throw staleQuote();
          // The estimate is for accounting. Consent covers this run’s review window,
          // independently of the budget used for subsequent weekly refreshes.
          const scope = plan.ceiling === "unlimited"
            ? { version: 2, scope: "full-run", since: plan.since, until: plan.until }
            : { version: 1, ceilingTokens: plan.ceiling };
          db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(
            repoId, key, JSON.stringify({ ...scope, source: "from the dashboard", action: LEARN_KIND, revision: quoteRevision,
              at: new Date(this.now()).toISOString(), jobId, checkout: root, agent: plan.agent, tokensEstimate: plan.estimate,
              weekly: plan.refresh }),
          );
          saveLearningAgent(db, repoId, plan.agent);
        });
        if (existing) throw staleQuote();
        step = hubSetupStep(stepFromRow(reader, job), job);
      } finally { writer.close(); }
      this.#approvals.delete(quoteRevision);
      ensureBackground({ ...this.location, env: this.env, entry: this.entry });
      this.scheduleUsageRefresh?.();
      return step;
    } catch (error) {
      if (error instanceof SourceError || error instanceof HubRequestError && error.status === 409) {
        const replay = this.#read(reader => this.#started(reader, repoId, key));
        if (replay) return replay;
        this.#approvals.delete(quoteRevision);
        throw staleQuote();
      }
      throw error;
    }
  }

  async skip(repoId: string, body: unknown) {
    const parsed = MachineSetupSkipRequestSchema.safeParse(body);
    if (!parsed.success) throw invalidRequest();
    const writer = await waitForRecordWriter(this.location);
    try {
      writer.db.exec("BEGIN IMMEDIATE");
      try {
        const { revision, run } = this.#metadata(readWriter(writer), repoId);
        if (revision !== parsed.data.expectedRevision || run) throw staleQuote();
        dismissLearning(writer, repoId, new Date(this.now()).toISOString());
        writer.db.exec("COMMIT");
      } catch (error) {
        writer.db.exec("ROLLBACK");
        throw error;
      }
    } finally { writer.close(); }
    return { saved: true };
  }

  #agentStatuses() {
    if (!this.#agents || this.now() - this.#agents.at >= 10_000) {
      this.#agents = { at: this.now(), statuses: deepAgentStatus(this.env) };
    }
    return this.#agents.statuses;
  }

  async #withQuoteSlot<T>(action: () => Promise<T>): Promise<T> {
    if (this.#active < PARALLEL_QUOTES) this.#active++;
    else {
      if (this.#waiting.length >= WAITING_QUOTES) throw new HubRequestError(503, "MEX_BUSY", "mex is busy", "Try preparing Deep analysis again in a moment.");
      await new Promise<void>(resolve => this.#waiting.push(resolve));
    }
    try { return await action(); }
    finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active--;
    }
  }

  #read<T>(use: (reader: RecordReader) => T): T {
    const reader = openRecordReadOnly(this.location);
    const close = () => reader?.close();
    try {
      if (reader?.diagnostic) throw new Error(reader.diagnostic);
      if (!reader) throw staleQuote();
      const result = use(reader);
      if (result instanceof Promise) return result.finally(close) as T;
      close();
      return result;
    } catch (error) { close(); throw error; }
  }

  #metadata(reader: OfferReader, repoId: string) {
    const location = recordLocation({ ...this.location, create: false });
    const target = readStore(openHooksReadOnly, this.location, hooks => readSetupTarget(reader, hooks, location, repoId, this.now()));
    if (!target) throw new HubRequestError(404, "INVALID_REQUEST", "Repo not found", "Choose a repo set up in mex.");
    const active = reader.get<{ id: string }>("SELECT id FROM jobs WHERE project_id=? AND kind=? AND state NOT IN ('done','done with gaps','cancelled') ORDER BY rowid DESC LIMIT 1", repoId, LEARN_KIND);
    const preferred = reader.setting(repoId, "learning.agent") ?? reader.setting("global", "learning.agent");
    const unavailable = active ? "Open this repo’s Deep analysis run." :
      target.missing ? "This repo’s folder is missing. Restore it or choose another repo." :
      !target.enabled || this.env.MEX_OFF === "1" ? "mex is off here. Run `mex on` in this repo first." :
      target.kind === "folder" && !target.checkout.provisional ? "Deep analysis needs a Git repo. Add a Git checkout to mex." : undefined;
    // The first scan saves the revision used by an approval after it queues the graph.
    // Wait for that revision, not the (potentially much longer) graph build.
    const preparing = !unavailable && !target.run && !!reader.get(`SELECT 1 FROM jobs WHERE kind=? AND state IN ('queued','running')
      AND json_extract(params,'$.path')=? LIMIT 1`, REPO_SETUP, target.checkout.path);
    const blocked = unavailable ?? (preparing ? "Waiting for the local scan…"
      : !target.run && !reader.get("SELECT 1 FROM jobs WHERE project_id=? AND kind='graph-build' LIMIT 1", repoId)
        ? "Run the local scan for this repository first." : undefined);
    const setup = setupOfferRevision(target);
    const revision = learningDismissed(reader, repoId) ? setupRevision([setup, "skipped"]) : setup;
    return { revision, root: target.checkout.path, blocked, preparing: preparing || undefined, run: active?.id,
      preferred: preferred === "codex" || preferred === "claude-code" ? preferred : undefined } as const;
  }

  #requireOffer(reader: OfferReader, repoId: string, expected: string) {
    const { root, revision, blocked } = this.#metadata(reader, repoId);
    if (blocked || revision !== expected) throw staleQuote();
    return root;
  }

  #started(reader: OfferReader, repoId: string, key: string) {
    const consent = reader.setting(repoId, key);
    if (!consent) return;
    const row = reader.get<JobRow>("SELECT * FROM jobs WHERE project_id=? AND id=? AND kind=?", repoId, JSON.parse(consent).jobId, LEARN_KIND);
    return row && hubSetupStep(stepFromRow(reader, row), row);
  }
}
