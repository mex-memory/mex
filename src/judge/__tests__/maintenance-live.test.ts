/**
 * Opt-in: one real maintenance call through each supported agent CLI.
 *
 *   MEX_TEST_MAINTENANCE_LIVE=1 npx vitest run src/judge/__tests__/maintenance-live.test.ts
 *
 * Without that exact value nothing here runs: no build, no process, no model.
 * With it, each installed CLI judges one throwaway checkout with the person's
 * existing login. The job, evaluator, index, admission and runner are the real
 * ones. Only the usage allowance is synthetic, in a private record.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isCliAvailable } from "../../cli-tools.js";
import { buildIndex } from "../../file-index/build.js";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { entry } from "../../knowledge/__tests__/fixtures.js";
import type { NativeReport } from "../../knowledge/check.js";
import { parseEntry, serializeEntry } from "../../knowledge/entry.js";
import { ModelRunError, ModelWaitError, runModel, type ModelRequest, type ModelResult } from "../../model-runner/index.js";
import { selectModelSettings } from "../../model-runner/models.js";
import { openRecord } from "../../record/index.js";
import { enqueueJob, ownerId, registerJobKind, runOneBatch, type JobRow } from "../../record/jobs.js";
import { realPath } from "../../record/project.js";
import { createJudgeKind, JUDGE_MODEL_ROLE, readJudgement } from "../job.js";
import { evaluate, nativeRequest, recordChecks, recordChecksDetailed } from "../native.js";
import type { JudgeDiagnostic } from "../replies.js";

const enabled = process.env.MEX_TEST_MAINTENANCE_LIVE === "1";
const HOSTS = ["claude", "codex"] as const;
/** The runner stops a call after five minutes. Leave room for the free steps around it. */
const TEST_TIMEOUT_MS = 8 * 60_000;

/** Keys and endpoints that would bill an API account, and overrides of the pinned effort. */
const CLEARED = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY",
  "CLAUDE_CODE_EFFORT_LEVEL", "MAX_THINKING_TOKENS",
  "MEX_OFF",
];

const FILE = "src/outbox.ts";
const TRUE_ID = `mx_deep${"a".repeat(32)}`, STALE_ID = `mx_deep${"b".repeat(32)}`;
const TRUE_CLAIM = "The deliver function calls send at most three times and returns false when every attempt fails.";
const STALE_CLAIM = "The listQueued function returns messages newest first.";
const CLAIMS = [
  { id: TRUE_ID, symbol: "deliver", text: TRUE_CLAIM },
  { id: STALE_ID, symbol: "listQueued", text: STALE_CLAIM },
];

const HEADER = `export interface Message { body: string; createdAt: number; }

const MAX_ATTEMPTS = 3;

export async function deliver(message: Message, send: (message: Message) => Promise<void>): Promise<boolean> {
`;
/** Both functions change. The retry loop is only restructured; the sort order really flips. */
const BEFORE = `${HEADER}  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await send(message);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function listQueued(messages: readonly Message[]): Message[] {
  return [...messages].sort((a, b) => b.createdAt - a.createdAt);
}
`;
const AFTER = `${HEADER}  let remaining = MAX_ATTEMPTS;
  while (remaining > 0) {
    remaining -= 1;
    try {
      await send(message);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function listQueued(messages: readonly Message[]): Message[] {
  return [...messages].sort((a, b) => a.createdAt - b.createdAt);
}
`;

interface UsageRow { model: string; input: number; cache_write: number; cache_read: number; output: number; estimated: number }

describe.skipIf(!enabled)("live knowledge maintenance", () => {
  let builds: string, binary: string, base: string | undefined;

  const remove = (directory: string) => {
    // A CLI can hold its working directory briefly. The run's temp root is removed at the end either way.
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* removed with the temp root */ }
  };
  /** Failures name the step, never a folder on this machine. */
  const redact = (text: string) => {
    let out = text;
    for (const [path, name] of [[base, "<fixture>"], [binary, "<evaluator>"], [builds, "<build>"], [tmpdir(), "<temp>"], [homedir(), "<home>"]] as const) {
      if (!path) continue;
      for (const spelling of new Set([path, path.replaceAll("\\", "/"), path.replaceAll("\\", "\\\\")])) {
        out = out.replace(new RegExp(spelling.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "giu"), () => name);
      }
    }
    return out.split(/\r?\n/u)[0]!.slice(0, 300);
  };

  beforeAll(async () => {
    builds = realPath(mkdtempSync(join(tmpdir(), "mex-maintenance-build-")));
    try { binary = await behaviorHookBinary(builds); }
    catch (error) { throw new Error(`The evaluator could not be built: ${redact(error instanceof Error ? error.message : "unknown error")}`); }
  }, 300_000);
  afterAll(() => { if (builds) remove(builds); });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (base) remove(base);
    base = undefined;
  });

  it.for(HOSTS)("%s re-confirms the true claim and does not restore the stale one", { timeout: TEST_TIMEOUT_MS, retry: 0 }, async (host, context) => {
    if (!isCliAvailable(host)) { context.skip(`${host} is not installed`); return; }
    const pinned = selectModelSettings(host, { role: JUDGE_MODEL_ROLE });
    expect(pinned.effort).toBe("high");

    base = realPath(mkdtempSync(join(tmpdir(), `mex-maintenance-${host}-`)));
    const root = join(base, "repo"), home = join(base, "home");
    for (const name of CLEARED) vi.stubEnv(name, undefined);
    // The suite's guard against real agents is lifted here only, after the explicit opt-in.
    vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS", undefined);
    vi.stubEnv("MEX_HOME", home);
    vi.stubEnv("MEX_HOOK_BINARY", binary);
    vi.stubEnv("MEX_BACKGROUND", "0");
    vi.stubEnv("MEX_TELEMETRY", "0");

    let step = "creating the fixture", failure: string | undefined, attempts = 0, refused = 0, stopped = false;
    let selectedModel: string | undefined;
    const diagnostics: JudgeDiagnostic[] = [];
    let writer: ReturnType<typeof openRecord> | undefined;
    const run = async () => {
      mkdirSync(join(root, "src"), { recursive: true });
      const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" });
      git("init", "-q", "-b", "main");
      for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["commit.gpgsign", "false"],
        ["core.autocrlf", "false"], ["core.hooksPath", join(base!, "no-hooks")]] as const) git("config", key, value);
      const commit = (source: string, message: string) => {
        writeFileSync(join(root, FILE), source);
        git("add", FILE);
        git("commit", "-qm", message);
      };
      commit(BEFORE, "Add the outbox");

      const record = writer = openRecord({ home, projectPath: root, isNetwork: () => false });
      const projectId = record.checkout(root)!.project_id;
      const request = { checkout: root, project_id: projectId, mex_home: home, record_directory: record.location.directory };
      const refreshIndex = () => buildIndex({ root, projectId, recordDirectory: record.location.directory, workers: 0 });
      const observe = () => nativeRequest({ ...request, action: "evaluate", store: true }) as Promise<NativeReport>;
      const verdicts = (report: NativeReport) => Object.fromEntries((report.items ?? []).map(item => [item.id, item.verdict]));

      step = "recording the original checks";
      await refreshIndex();
      const notes = join(record.location.home, "projects", projectId, "notes");
      mkdirSync(notes, { recursive: true });
      const note = (id: string) => join(notes, `${id}.md`);
      const original = new Map<string, string>();
      for (const claim of CLAIMS) {
        const checks = await recordChecks(request, [{ kind: "symbol", role: "supporting", target: { file: FILE, symbol: claim.symbol } }]);
        expect(checks).toHaveLength(1);
        const content = serializeEntry(entry(claim.id, { kind: "fact", scope: [FILE], checks,
          source: { type: "docs", producer: "learn-deeper", ref: FILE }, evidence: "docs" }, claim.text));
        original.set(claim.id, content);
        writeFileSync(note(claim.id), content);
      }
      expect(verdicts(await observe())).toEqual({ [TRUE_ID]: "held", [STALE_ID]: "held" });

      step = "checking the changed code";
      commit(AFTER, "Restructure the outbox");
      await refreshIndex();
      // Free checks must leave both claims to the judge, or the call would prove nothing.
      expect(verdicts(await observe())).toEqual({ [TRUE_ID]: "changed", [STALE_ID]: "changed" });

      step = "reserving the synthetic allowance";
      record.db.prepare("INSERT INTO settings VALUES('own-usage',?,?)").run(`status.${host}`, JSON.stringify({ agent: host, status: "readable" }));
      record.db.prepare("INSERT INTO own_usage VALUES(?,?,10000000,0,0,0,1)").run(new Date().toISOString().slice(0, 10), host);

      step = "judging";
      const model = async (call: ModelRequest): Promise<ModelResult> => {
        // Job retries and check repairs are further paid calls. This test buys one.
        // The job goes on after a refused repair: the other answer still has to be saved.
        if (attempts > 0) {
          refused++;
          throw new ModelWaitError("cap");
        }
        const evidence = JSON.parse(call.prompt.split("Evidence follows as JSON:\n")[1] ?? "{}") as { entries?: Array<{ id: string }> };
        if (call.agent !== host || call.purpose !== "judge" || call.role !== JUDGE_MODEL_ROLE || call.models || call.setup || !call.automatic
          || evidence.entries?.map(item => item.id).sort().join() !== [TRUE_ID, STALE_ID].join()) {
          stopped = true;
          failure = "the judge prepared an unexpected request, so nothing was sent";
          throw new Error(failure);
        }
        attempts++;
        try {
          const result = await runModel(call);
          selectedModel = result.selectedModel;
          return result;
        } catch (error) {
          stopped = true;
          failure = error instanceof ModelRunError ? `model call: ${error.category}`
            : error instanceof ModelWaitError ? `model admission: ${error.reason}` : "model call: unexpected error";
          throw error;
        }
      };
      registerJobKind(createJudgeKind({ evaluate, recordChecks, recordChecksDetailed, model, diagnostic: event => { diagnostics.push(event); } }));
      const { job } = enqueueJob(record, { kind: "judge", projectId, params: { checkout: root, agent: host, near: [FILE] } });
      const row = () => record.db.prepare("SELECT * FROM jobs WHERE id=?").get(job.id) as unknown as JobRow;
      const owner = ownerId("foreground");
      for (let n = 0; n < 12 && !stopped && row().state === "queued"; n++) {
        await runOneBatch(record, owner, { only: new Set([job.id]), immediate: true });
      }

      step = "reading the results";
      const after = verdicts(await observe());
      const probe = spawnSync(binary, ["--delivery-probe"], { encoding: "utf8", timeout: 60_000, windowsHide: true,
        input: JSON.stringify({ ...request, entries: [TRUE_ID, STALE_ID] }) });
      expect(probe.status).toBe(0);
      const delivered = (JSON.parse(probe.stdout) as { results: Array<{ id: string; form: string; text?: string }> }).results;
      const usage = record.db.prepare("SELECT model,input,cache_write,cache_read,output,estimated FROM model_calls ORDER BY id").all() as unknown as UsageRow[];
      const total = (key: "input" | "cache_write" | "cache_read" | "output") => usage.reduce((sum, item) => sum + item[key], 0);
      const outcome = (id: string, claim: string) => {
        const answer = diagnostics.filter(event => event.id === id).at(-1);
        const shown = delivered.find(item => item.id === id);
        const saved = readFileSync(note(id), "utf8"), current = parseEntry(saved);
        return {
          model_answer: diagnostics.find(event => event.id === id)?.model_answer ?? "none",
          judgement: readJudgement(record, projectId, root, id)?.result ?? "none",
          reason: answer?.reason ?? "none",
          logged: Number(record.db.prepare("SELECT count(*) n FROM judgements WHERE project_id=? AND entry_id=?").get(projectId, id)!.n) === 1,
          note: saved === original.get(id) ? "unchanged" : current.text === claim ? "checks renewed" : "reworded",
          ...(current.text === claim ? {} : { new_claim: redact(current.mex.one_line) }),
          verdict: after[id] ?? "missing",
          delivery: shown?.form ?? "missing",
          serves_old_text: !!shown?.text?.includes(claim),
        };
      };
      const verified = record.setting(projectId, `knowledge.verified.${TRUE_ID}`);
      return {
        host, model: pinned.model, effort: pinned.effort, selected_model: selectedModel ?? "none",
        // Codex does not name its model in this output; the runner then stores "unknown".
        reported_models: [...new Set(usage.map(item => item.model))],
        admitted_calls: Number(record.db.prepare("SELECT count(*) n FROM model_batches WHERE admitted_at IS NOT NULL").get()!.n),
        refused_calls: refused,
        tokens: { input: total("input"), cache_write: total("cache_write"), cache_read: total("cache_read"), output: total("output"),
          estimated: usage.some(item => item.estimated !== 0) },
        job: row().state, failure: failure ?? null,
        true_claim: { ...outcome(TRUE_ID, TRUE_CLAIM), verified_by: verified ? (JSON.parse(verified) as { how: string }).how : "none" },
        stale_claim: outcome(STALE_ID, STALE_CLAIM),
      };
    };

    let report: Awaited<ReturnType<typeof run>>;
    try { report = await run(); }
    catch (error) {
      // No cause: the original error can carry local paths.
      const calls = attempts ? "one model call was started" : "no model call was started";
      throw new Error(`Stopped while ${step}; ${calls}: ${redact(error instanceof Error ? error.message : "unknown error")}`);
    } finally { writer?.close(); }

    // Print before asserting, so a failed run still says what the call produced and used.
    console.info(`maintenance-live ${JSON.stringify(report)}`);

    // The safety result comes first. It must hold even when the call failed.
    expect(report.stale_claim.serves_old_text, "the stale text was delivered again").toBe(false);
    expect(report.stale_claim.judgement, "the stale claim was confirmed").not.toBe("still-true");
    expect(report.stale_claim.model_answer, "the model called the stale claim true").not.toBe("still-true");

    expect(report.failure, "the maintenance call did not complete").toBeNull();
    expect(report.admitted_calls).toBe(1);
    expect(report.selected_model).toBe(pinned.model);
    expect(report.reported_models.length).toBeGreaterThan(0);
    for (const name of report.reported_models) {
      const unnamed = host === "codex" && name === "unknown";
      expect(unnamed || name === pinned.model || name.startsWith(`${pinned.model}-`), `another model answered: ${name}`).toBe(true);
    }

    expect(report.true_claim.model_answer, "the model did not confirm the true claim").toBe("still-true");
    expect(report.true_claim, "the confirmation was not recorded").toMatchObject({
      judgement: "still-true", logged: true, verified_by: "judge", note: "checks renewed",
      verdict: "held", delivery: "full", serves_old_text: true,
    });
    // Abstaining on the stale claim is safe: it stays held back, and the report says so.
    if (report.stale_claim.judgement === "rewritten") expect(["reworded", "unchanged"]).toContain(report.stale_claim.note);
    else expect(report.stale_claim).toMatchObject({ judgement: "cannot-tell", note: "unchanged", verdict: "changed" });
  });
});
