import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MachineShareReplySchema, MachineShareRequestSchema, MachineShareSnapshotSchema, type MachineKnowledgeCheckout,
} from "@mex/hub-contracts/machine";
import { cleanShareScratch } from "../../knowledge/share.js";
import { parseKnowledgeCheckout } from "./knowledge-checkout.js";
import type { ShareApproval, ShareBranchApproval, ShareCheckout, ShareOperation, ShareOperationResult } from "./knowledge-share-operation.js";
import { HubRequestError } from "./security.js";

const lifetime = 20 * 60_000;
const maxApprovals = 128;
const maxProcesses = 4;
type WorkerReply =
  | { result: ShareOperationResult }
  | { problem: { status: number; code: string; detail: string } }
  | { busy: true };
type Approval = { scope: string; session: string; expires: number } & ({ preview: ShareApproval } | { branch: ShareBranchApproval });
const targetKey = ({ repoId, checkout }: MachineKnowledgeCheckout) => JSON.stringify([repoId, checkout]);

export class KnowledgeShare {
  #approvals = new Map<string, Approval>();
  #reads = new Map<string, Promise<ShareOperationResult>>();
  #writes = new Set<string>();
  #children = new Set<ChildProcess>();
  #closed = false;

  constructor(private readonly home: string, private readonly cache: string | undefined, private readonly now: () => number,
    private readonly env: NodeJS.ProcessEnv | undefined) {}

  async snapshot(input: unknown) {
    const scope = this.#scope(parseKnowledgeCheckout(input));
    const key = targetKey(scope);
    const waiting = this.#reads.get(key) ?? this.#run({ action: "snapshot", scope, now: this.now(), scratch: this.#scratch() });
    this.#reads.set(key, waiting);
    try {
      const result = await waiting;
      if ("snapshot" in result) return MachineShareSnapshotSchema.parse(result.snapshot);
      throw failed();
    } finally {
      if (this.#reads.get(key) === waiting) this.#reads.delete(key);
    }
  }

  async write(input: unknown, session: string) {
    const parsed = MachineShareRequestSchema.safeParse(input);
    if (!parsed.success) throw new HubRequestError(400, "INVALID_REQUEST", "Invalid share request", "Choose a repo and check the share again.");
    const { repoId, checkout } = parsed.data;
    const scope = this.#scope(parseKnowledgeCheckout({ repoId, checkout }));
    const key = targetKey(scope);
    const base = { scope, now: this.now(), scratch: this.#scratch() };
    const request = parsed.data;
    let work: ShareOperation;
    if (request.action === "create" || request.action === "open") {
      const saved = this.#approvals.get(request.revision);
      if (!saved || saved.scope !== key || saved.session !== session || saved.expires <= base.now) {
        throw new HubRequestError(409, "STALE_PREVIEW", "Share changed", "Check the notes again before creating or publishing a share.");
      }
      if (request.action === "create" && "preview" in saved) {
        work = { ...base, action: "create", approval: saved.preview, confirmed: request.confirmed };
      } else if (request.action === "open" && "branch" in saved) {
        work = { ...base, action: "open", approval: saved.branch };
      } else throw new HubRequestError(400, "INVALID_REQUEST", "Invalid share request", "Check the share again.");
    } else work = { ...request, ...base };

    // One mutation per project, even when two browsers use different
    // checkouts. The engine also checks the terminal's durable progress.
    const mutating = request.action !== "check";
    if (mutating && this.#writes.has(repoId)) throw conflict();
    if (mutating) this.#writes.add(repoId);
    let result;
    try { result = await this.#run(work); }
    finally { if (mutating) this.#writes.delete(repoId); }
    const owner = { scope: key, session, expires: this.now() + lifetime };
    if ("preview" in result) {
      const revision = randomUUID();
      if (result.approval) this.#remember(revision, { ...owner, preview: result.approval });
      return MachineShareReplySchema.parse({ ...result.preview, revision });
    }
    if ("branch" in result) {
      if (request.action === "create") this.#approvals.delete(request.revision);
      const revision = randomUUID();
      this.#remember(revision, { ...owner, branch: result.approval });
      return MachineShareReplySchema.parse({ ...result.branch, revision });
    }
    if ("reply" in result) return MachineShareReplySchema.parse(result.reply);
    throw failed();
  }

  #scope(scope: MachineKnowledgeCheckout): ShareCheckout {
    return { ...scope, home: this.home, cache: this.cache };
  }

  #scratch() {
    return join(tmpdir(), "mex-share-preview-" + randomUUID());
  }

  #remember(revision: string, approval: Approval) {
    for (const [key, saved] of this.#approvals) if (saved.expires <= this.now()) this.#approvals.delete(key);
    if (this.#approvals.size >= maxApprovals) this.#approvals.delete(this.#approvals.keys().next().value!);
    this.#approvals.set(revision, approval);
  }

  async #run(operation: ShareOperation): Promise<ShareOperationResult> {
    if (this.#closed) throw failed();
    if (this.#children.size >= maxProcesses) throw new HubRequestError(503, "MEX_BUSY", "MEX is busy", "Couldn't save; try again.");
    const sibling = new URL("./knowledge-share-worker.js", import.meta.url);
    const script = existsSync(sibling) ? sibling : new URL("../../../dist/knowledge-share-worker.js", import.meta.url);
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.env, MEX_BACKGROUND: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GH_PROMPT_DISABLED: "1" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_NAMESPACE", "GIT_PREFIX", "GH_REPO", "GH_HOST"]) delete env[key];
    const child = spawn(process.execPath, [fileURLToPath(script)], {
      windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "ignore", "ipc"],
      env,
    });
    this.#children.add(child);
    return new Promise((resolve, reject) => {
      let reply: Exclude<WorkerReply, { busy: true }> | undefined;
      const timer = setTimeout(() => stop(child), operation.action === "snapshot" ? 30_000 : 110_000);
      timer.unref();
      child.on("message", (message: WorkerReply) => { if (!("busy" in message)) reply = message; });
      child.on("error", () => { /* close below also covers a failure to spawn or send */ });
      child.once("close", () => {
        this.#children.delete(child);
        clearTimeout(timer);
        const response = reply;
        const cleanup = operation.action === "check" || operation.action === "create" ? cleanShareScratch(operation.scratch) : Promise.resolve();
        void cleanup.catch(() => {}).then(() => {
          if (response && "result" in response) resolve(response.result);
          else if (response && "problem" in response) {
            const { status, code, detail } = response.problem;
            reject(Object.assign(new Error(detail), { status, code, title: "Couldn’t share" }));
          } else reject(failed());
        });
      });
      child.send(operation, error => { if (error) stop(child); });
    });
  }

  close() {
    this.#closed = true;
    this.#approvals.clear();
    for (const child of this.#children) stop(child);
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

function failed() {
  return Object.assign(new Error("MEX couldn’t finish. Check for an unfinished share and try again."), { status: 503, code: "SHARE_UNAVAILABLE" });
}

function conflict() {
  return Object.assign(new Error("A share is still running. Wait for it to finish."), { status: 409, code: "SHARE_RUNNING" });
}
