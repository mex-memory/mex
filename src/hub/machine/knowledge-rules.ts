import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MachineRuleUpdateSchema, MachineRuleWriteSchema, type MachineKnowledgeCheckout, type MachineKnowledgeRules, type MachineRuleUpdate } from "@mex/hub-contracts/machine";
import { z } from "zod";
import { openRecord, openRecordReadOnly } from "../../record/index.js";
import { liveSessions } from "../../knowledge/agents-in-use.js";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { ControlSnapshot } from "./control-snapshot.js";
import { parseKnowledgeCheckout, registeredKnowledgeCheckout } from "./knowledge-checkout.js";
import type { RulesOperation, RulesResult } from "./knowledge-rules-operation.js";
import { HubRequestError, type HubProblem } from "./security.js";

const LIMIT = 8;
const APPROVALS = 128;
const LIFETIME = 20 * 60_000;
const UNAVAILABLE = "Rule files couldn’t be read.";
const empty: MachineKnowledgeRules = { files: [], generated: [], conflicts: [] };
const keyOf = ({ repoId, checkout }: MachineKnowledgeCheckout) => JSON.stringify([repoId, checkout]);
/** An update waiting for a session to end survives a MEX restart in the record. */
const WAITING_PREFIX = "knowledge.rules.waiting.";
const waitingKey = (checkout: string) => WAITING_PREFIX + createHash("sha256").update(checkout).digest("hex").slice(0, 32);
// The person approved it before the restart, from a session that no longer exists.
const RESTORED = "";
const SavedWait = z.object({
  repoId: z.string().min(1).max(64), checkout: z.string().min(1).max(4096), digest: z.string().regex(/^[a-f0-9]{64}$/u),
  view: MachineRuleUpdateSchema,
}).strict();
type Approval = { key: string; session: string; digest: string; expires: number; view: MachineRuleUpdate };
type Work = { scope: MachineKnowledgeCheckout; approval: Approval; timer?: NodeJS.Timeout; busySince?: number };
type Reply = { result: RulesResult } | { problem: { status: number; code: HubProblem; detail: string } };

export class RuleFilesData {
  #snapshots = new Map<string, ControlSnapshot<MachineKnowledgeRules>>();
  #approvals = new Map<string, Approval>();
  #waiting = new Map<string, Work>();
  #updates = new Map<string, MachineRuleUpdate>();
  #writes = new Set<string>();
  #children = new Set<ChildProcess>();
  #version = 0;
  #closed = false;

  constructor(private readonly location: LocationOptions, private readonly now: () => number,
    private readonly env?: NodeJS.ProcessEnv) {
    this.#restore();
  }

  /** Pick up the updates that were waiting when MEX stopped. */
  #restore() {
    let saved: Array<{ scope: string; key: string; value: string }> = [];
    try {
      const reader = openRecordReadOnly({ ...this.location, create: false });
      try {
        saved = reader?.all<{ scope: string; key: string; value: string }>(
          "SELECT scope,key,value FROM settings WHERE key>=? AND key<? ORDER BY key LIMIT ?", WAITING_PREFIX, "knowledge.rules.waiting/", LIMIT * 4) ?? [];
      } finally { reader?.close(); }
    } catch { return; }
    for (const row of saved) {
      let wait: z.infer<typeof SavedWait> | undefined;
      try { wait = SavedWait.parse(JSON.parse(row.value)); } catch { /* Forget a corrupt row below. */ }
      const scope = wait && { repoId: wait.repoId, checkout: wait.checkout };
      let valid = Boolean(wait && scope && row.scope === wait.repoId && row.key === waitingKey(wait.checkout) && this.#waiting.size < LIMIT);
      if (valid) {
        try { registeredKnowledgeCheckout(this.location, scope!); } catch { valid = false; }
      }
      if (!valid) { this.#forget(row.scope, row.key); continue; }
      const key = keyOf(scope!);
      const revision = randomUUID();
      const view = { ...wait!.view, revision, state: "waiting" as const };
      const approval: Approval = { key, session: RESTORED, digest: wait!.digest, expires: Infinity, view };
      this.#approvals.set(revision, approval);
      this.#schedule(key, { scope: scope!, approval });
      this.#publish(key, view);
    }
  }

  #save(scope: MachineKnowledgeCheckout, approval: Approval) {
    try {
      const writer = openRecord({ ...this.location, create: false, existingOnly: true });
      try {
        writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
          .run(scope.repoId, waitingKey(scope.checkout), JSON.stringify({ repoId: scope.repoId, checkout: scope.checkout,
            digest: approval.digest, view: { ...approval.view, revision: undefined } }));
      } finally { writer.close(); }
    } catch { /* It still waits in memory; only a restart would lose it. */ }
  }

  #forget(repoId: string, key: string) {
    try {
      const writer = openRecord({ ...this.location, create: false, existingOnly: true });
      try { writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(repoId, key); }
      finally { writer.close(); }
    } catch { /* A stale row is checked against the files before it's ever applied. */ }
  }

  get version() {
    return this.#version + [...this.#snapshots.values()].reduce((total, sample) => total + sample.version, 0);
  }

  get(scope: MachineKnowledgeCheckout): MachineKnowledgeRules {
    registeredKnowledgeCheckout(this.location, scope);
    const key = keyOf(scope);
    let sample = this.#snapshots.get(key);
    if (sample) this.#snapshots.delete(key);
    else if (this.#snapshots.size >= LIMIT) {
      const [oldKey, old] = this.#snapshots.entries().next().value!;
      this.#version += old.version;
      old.close();
      this.#snapshots.delete(oldKey);
    }
    sample ??= new ControlSnapshot(this.now, async signal => {
      const result = await this.#run({ action: "read", scope: this.#scope(scope), now: this.now() }, signal);
      if (!("rules" in result)) throw new Error(UNAVAILABLE);
      return result.rules;
    }, UNAVAILABLE);
    this.#snapshots.set(key, sample);
    return { ...empty, ...sample.get(), update: this.#updates.get(key) };
  }

  async write(input: unknown, session: string) {
    const request = MachineRuleWriteSchema.safeParse(input);
    if (!request.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid rule-file request", "Open Rule files and try again.");
    const { repoId, checkout } = request.data;
    const scope = parseKnowledgeCheckout({ repoId, checkout });
    const target = this.#scope(scope);
    const key = keyOf(scope);
    const now = this.now();

    if (request.data.action === "preview" || request.data.action === "refresh") {
      if (this.#writes.has(repoId) || this.#waiting.has(key)) throw busy();
      this.#writes.add(repoId);
      try {
        const result = await this.#run({ action: request.data.action, scope: target, now });
        if (!("update" in result)) throw failed();
        if (result.update.state === "preview") return this.#approve(key, session, result);
        this.#snapshots.get(key)?.refresh();
        return result.update;
      } finally { this.#writes.delete(repoId); }
    }
    if (request.data.action === "answer") {
      if (this.#writes.has(repoId) || this.#waiting.has(key)) throw busy();
      this.#writes.add(repoId);
      try {
        const result = await this.#run({ action: "answer", scope: target, now, answer: request.data });
        if (!("answer" in result)) throw failed();
        this.#refresh();
        return result;
      } finally { this.#writes.delete(repoId); }
    }

    const approval = this.#approvals.get(request.data.revision);
    const waiting = this.#waiting.get(key);
    if (!approval || approval.key !== key || approval.session !== session && approval.session !== RESTORED || !waiting && approval.expires <= now) {
      throw new HubRequestError(409, "STALE_PREVIEW", "Check the changes again", "Open Update rule files to see the current changes.");
    }
    if (approval.view.files.some(file => file.masked)) throw failed("Review the hidden change in your editor first.");
    if (waiting && waiting.approval !== approval) throw busy();
    return this.#apply(scope, approval, request.data.action === "now");
  }

  #scope(scope: MachineKnowledgeCheckout) {
    return { ...scope, home: recordLocation({ ...this.location, create: false }).home, cache: this.location.cache };
  }

  #approve(key: string, session: string, result: Extract<RulesResult, { update: unknown }>) {
    const revision = randomUUID();
    const view = { ...result.update, revision };
    this.#approvals.set(revision, { key, session, digest: result.digest, expires: this.now() + LIFETIME, view });
    if (this.#approvals.size > APPROVALS) {
      for (const [id, approval] of this.#approvals) {
        if (this.#waiting.get(approval.key)?.approval !== approval) { this.#approvals.delete(id); break; }
      }
    }
    return view;
  }

  async #apply(scope: MachineKnowledgeCheckout, approval: Approval, force: boolean, waiting = false) {
    if (this.#writes.has(scope.repoId)) throw busy();
    this.#writes.add(scope.repoId);
    const key = approval.key;
    try {
      const result = await this.#run({ action: "apply", scope: this.#scope(scope), now: this.now(), expected: approval.digest, force, waiting });
      if (!("update" in result)) throw failed();
      if (result.update.state === "waiting") {
        if (!this.#waiting.has(key) && this.#waiting.size >= LIMIT) throw busy();
        const view = { ...approval.view, state: "waiting" as const, agents: result.update.agents };
        if (!this.#waiting.has(key)) this.#save(scope, approval);
        this.#schedule(key, { scope, approval });
        this.#publish(key, view);
        return view;
      }
      if (this.#waiting.has(key)) this.#forget(scope.repoId, waitingKey(scope.checkout));
      this.#clearWait(key);
      this.#approvals.delete(approval.view.revision!);
      const view = result.update.state === "changed" ? this.#approve(key, approval.session, result) : result.update;
      this.#publish(key, view);
      this.#refresh();
      return view;
    } finally { this.#writes.delete(scope.repoId); }
  }

  #publish(key: string, view: MachineRuleUpdate) {
    if (JSON.stringify(this.#updates.get(key)) === JSON.stringify(view)) return;
    this.#updates.delete(key);
    this.#updates.set(key, view);
    if (this.#updates.size > 2 * LIMIT) {
      for (const key of this.#updates.keys()) {
        if (!this.#waiting.has(key)) { this.#updates.delete(key); break; }
      }
    }
    this.#version++;
  }

  #clearWait(key: string) {
    clearTimeout(this.#waiting.get(key)?.timer);
    this.#waiting.delete(key);
  }

  #schedule(key: string, work: Work) {
    this.#clearWait(key);
    if (this.#closed) return;
    work.timer = setTimeout(() => {
      // A session can last for hours. Start a process only once it has ended.
      const { home, checkout } = this.#scope(work.scope);
      const agents = liveSessions(checkout, home);
      if (agents.length) {
        this.#publish(key, { ...work.approval.view, state: "waiting", agents });
        this.#schedule(key, work);
        return;
      }
      void this.#apply(work.scope, work.approval, false, true).catch(error => {
        if (this.#closed || this.#waiting.get(key) !== work) return;
        if (error instanceof HubRequestError && error.code === "MEX_BUSY" && performance.now() - (work.busySince ??= performance.now()) < 5_000) {
          this.#publish(key, { ...work.approval.view, state: "waiting", agents: this.#updates.get(key)?.agents ?? [],
            message: "mex is busy, retrying…" });
          this.#schedule(key, work);
          return;
        }
        this.#clearWait(key);
        this.#forget(work.scope.repoId, waitingKey(work.scope.checkout));
        this.#publish(key, { state: "failed", files: [], agents: [], message: "Couldn't save; try again." });
      });
    }, 2_000);
    work.timer.unref();
    this.#waiting.set(key, work);
  }

  #refresh() {
    for (const sample of this.#snapshots.values()) sample.refresh();
  }

  #run(operation: RulesOperation, signal?: AbortSignal): Promise<RulesResult> {
    if (this.#closed || this.#children.size >= 4) return Promise.reject(busy());
    signal?.throwIfAborted();
    const sibling = new URL("./knowledge-rules-worker.js", import.meta.url);
    const script = existsSync(sibling) ? sibling : new URL("../../../dist/knowledge-rules-worker.js", import.meta.url);
    const env = { ...process.env, ...this.env, MEX_BACKGROUND: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_NAMESPACE", "GIT_PREFIX"]) delete (env as NodeJS.ProcessEnv)[key];
    const child = spawn(process.execPath, [fileURLToPath(script)], {
      windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore", "ipc"], env,
    });
    this.#children.add(child);
    return new Promise((resolve, reject) => {
      let reply: Reply | undefined;
      const kill = () => stop(child);
      const timer = setTimeout(kill, 42_000);
      timer.unref();
      signal?.addEventListener("abort", kill, { once: true });
      child.on("message", (message: Reply) => { reply = message; });
      child.on("error", () => { /* The close event handles startup failure. */ });
      child.once("close", () => {
        signal?.removeEventListener("abort", kill);
        clearTimeout(timer);
        this.#children.delete(child);
        if (reply && "result" in reply) resolve(reply.result);
        else if (reply && "problem" in reply) {
          const { code, status, detail } = reply.problem;
          reject(new HubRequestError(status, code, "Couldn’t update rule files", detail));
        } else reject(failed());
      });
      child.send(operation, error => { if (error) kill(); });
    });
  }

  touch() {
    for (const sample of this.#snapshots.values()) sample.touch();
  }

  close() {
    this.#closed = true;
    for (const key of this.#waiting.keys()) this.#clearWait(key);
    for (const sample of this.#snapshots.values()) sample.close();
    for (const child of this.#children) stop(child);
    this.#snapshots.clear();
    this.#approvals.clear();
  }
}

function stop(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("error", () => child.kill());
    killer.on("exit", code => { if (code !== 0) child.kill(); });
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

const failed = (detail = "Couldn’t finish reading or updating the rule files. Try again.") =>
  new HubRequestError(503, "RULE_FILES_UNAVAILABLE", "Rule files unavailable", detail);
const busy = () => new HubRequestError(503, "MEX_BUSY", "mex is busy", "Couldn't save; try again.");
