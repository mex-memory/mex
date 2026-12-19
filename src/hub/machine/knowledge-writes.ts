import { createHash } from "node:crypto";
import { nativeBinary, runNative } from "../../knowledge/check.js";
import { parseWrongReason } from "../../knowledge/agent-report.js";
import { teamEditRevision, teamRetireRevision } from "../../knowledge/edit-revision.js";
import { assertNoSecrets, hasSecret, stripHidden } from "../../knowledge/gates.js";
import {
  MachineKnowledgeEditRequestSchema, MachineKnowledgeForgetRequestSchema, MachineKnowledgeCreateRequestSchema, MachineKnowledgeWrongRequestSchema, MachineKnowledgeItemRequestSchema,
  MachineKnowledgeRestoreRequestSchema,
} from "@mex/hub-contracts/machine";
import type { z } from "zod";
import { KNOWLEDGE_LIMITS, KnowledgeError, serializeEntry } from "../../knowledge/entry.js";
import { confirmHint, forgetHint } from "../../knowledge/hints.js";
import { edit, forget, wrong, recordWrong, replacePersonalFields, restoreDropped, tickLearned } from "../../knowledge/mutations.js";
import { rebuildNative } from "../../knowledge/native.js";
import { queueNativeRebuild } from "../../knowledge/native-queue.js";
import { refreshKnowledgeChecks } from "../../knowledge/refresh-checks.js";
import { withPersonalNoteChecks } from "../../knowledge/personal-checks.js";
import { note, personalSnapshot, type KnowledgeOptions } from "../../knowledge/store.js";
import { applyTeamWrite, type TeamPreview } from "../../knowledge/team.js";
import { knowledgeProject } from "../../knowledge/context.js";
import { openRecord, openRecordReadOnly, projectIdentity } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";
import { revisionOf } from "../../team/artifacts/revision.js";
import { knowledgeTarget, readKnowledgeEntry, readKnowledgeItem, type ItemIdentity, type KnowledgeDetail } from "./knowledge-detail.js";
import { badKnowledgeRequest, knowledgeMissing, parseKnowledgeKey } from "./knowledge-list.js";
import { knowledgeKey, midnight, itemProposal, itemTrial, retirementDetails, PROJECT_ID } from "./knowledge-snapshot.js";
import { coverageOf, knowledgeStatus, readStore } from "./read.js";
import { HubRequestError } from "./security.js";

type EditBody = z.infer<typeof MachineKnowledgeEditRequestSchema>;
type ForgetBody = z.infer<typeof MachineKnowledgeForgetRequestSchema>;
type WrongBody = z.infer<typeof MachineKnowledgeWrongRequestSchema>;
type ItemBody = z.infer<typeof MachineKnowledgeItemRequestSchema>;
type Attempt = EditBody | ForgetBody | WrongBody | ItemBody;
const KEYS = 200;
const TTL = 10 * 60_000;
const MAX_REPLY_BYTES = 8 << 20;
const DEFAULT_REASON = "Removed with mex forget";

export class KnowledgeConflict extends HubRequestError {
  constructor(code: "REVISION_CONFLICT" | "STALE_PREVIEW", readonly current: KnowledgeDetail | undefined, readonly attempted: Attempt) {
    super(409, code, "This item changed", "Open the current item and review your change again.");
  }
}

export function knowledgeWriteProblem(error: unknown): unknown {
  const sqlite = error as { errcode?: number; code?: string } | undefined;
  if (sqlite?.errcode !== undefined && [5, 6].includes(sqlite.errcode & 0xff)
      || sqlite?.code === "SQLITE_BUSY" || sqlite?.code === "STORE_BUSY") {
    return new HubRequestError(503, "MEX_BUSY", "mex is busy", "mex is busy. Try again in a moment.");
  }
  if (error instanceof KnowledgeError) {
    if (error.code === "NOT_FOUND") return knowledgeMissing();
    if (error.code === "PROPOSED_ENTRY") return badKnowledgeRequest(error.message);
    if (error.code === "RETIRED_ENTRY") {
      return new HubRequestError(409, "REVISION_CONFLICT", "This item can’t be changed", "It has already been forgotten or is a proposed decision.");
    }
    if (error.code === "CONTRADICTION" || error.code === "DUPLICATE_ENTRY" || error.code === "DUPLICATE_RULE_LINE" || error.code === "SECRET_FOUND") {
      return new HubRequestError(400, "INVALID_REQUEST", "The note couldn’t be saved", hasSecret(stripHidden(error.message)) ? "The note contains a possible secret." : error.message);
    }
    return badKnowledgeRequest("Check the note text, scope, and the repo’s files.");
  }
  return error;
}

export function knowledgeReadProblem(error: unknown): unknown {
  return error instanceof KnowledgeError ? knowledgeMissing("This file couldn’t be read safely.") : error;
}

type SavedReply = { body: string; type: string | null; status: number };
interface Replay {
  signature: string;
  result: Promise<SavedReply>;
  expires: number;
  bytes: number;
}

export class KnowledgeReplays {
  #replies = new Map<string, Replay>();
  #bytes = 0;
  constructor(private readonly now: () => number) {}

  async run(session: string, key: string | undefined, path: string, payload: unknown, action: () => Promise<Response>) {
    if (key === undefined) return action();
    if (!/^[A-Za-z0-9._-]{1,128}$/u.test(key)) throw badKnowledgeRequest("The request key is invalid.");
    const id = session + ":" + key;
    const signature = createHash("sha256").update(JSON.stringify([path, payload])).digest("hex");
    for (const [id, saved] of this.#replies) if (saved.expires <= this.now()) this.#remove(id, saved);
    let replay = this.#replies.get(id);
    if (replay) {
      if (replay.signature !== signature) throw new HubRequestError(409, "REQUEST_KEY_USED", "Request already used", "Try the action again as a new request.");
      this.#replies.delete(id);
      this.#replies.set(id, replay);
    } else {
      this.#trim(KEYS - 1);
      if (this.#replies.size >= KEYS) throw new HubRequestError(503, "MEX_BUSY", "mex is busy", "mex is busy. Try again in a moment.");
      replay = { signature, expires: Infinity, bytes: 0, result: Promise.resolve().then(async () => {
        const response = await action();
        return { status: response.status, body: await response.text(), type: response.headers.get("content-type") };
      }) };
      this.#replies.set(id, replay);
      const pending = replay;
      void pending.result.then((reply) => {
        // A busy writer has made no change. Let the same action try again.
        if (reply.status === 503) { this.#remove(id, pending); return; }
        pending.expires = this.now() + TTL;
        pending.bytes = Buffer.byteLength(reply.body);
        this.#bytes += pending.bytes;
        this.#trim(KEYS);
      }, () => this.#remove(id, pending));
    }
    const reply = await replay.result;
    return new Response(reply.body, { status: reply.status, headers: reply.type ? { "content-type": reply.type } : undefined });
  }

  #remove(id: string, saved: Replay) {
    if (this.#replies.get(id) !== saved) return;
    this.#replies.delete(id);
    this.#bytes -= saved.bytes;
  }

  #trim(limit: number) {
    for (const [id, saved] of this.#replies) {
      if (this.#replies.size <= limit && this.#bytes <= MAX_REPLY_BYTES) break;
      if (Number.isFinite(saved.expires)) this.#remove(id, saved);
    }
  }
}

function input<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw badKnowledgeRequest("Provide valid note fields and the revision you opened.");
  return result.data;
}

function writePreview({ diff, path }: TeamPreview, checkout: string, revision: string) {
  const clean = stripHidden(diff);
  return { preview: { diff: hasSecret(clean) ? "The change contains a possible secret and can’t be displayed." : clean, path, checkout, revision } };
}

export class KnowledgeWrites {
  constructor(
    private readonly location: LocationOptions, private readonly now: () => number, private readonly env: NodeJS.ProcessEnv | undefined,
    private readonly changed: (repoId: string) => Promise<void>,
    private readonly local = false,
  ) {}

  #inFlight = 0;
  #stop = new AbortController();

  close() { this.#stop.abort(); }

  async #offThread<T>(action: "create" | "edit" | "forget" | "wrong" | "permanent" | "check" | "restore", key: string, body: unknown, inline: () => Promise<T>): Promise<T> {
    // Source tests exercise the same services directly. The packaged server
    // runs SQLite waits, git, scans and evaluator calls off its request thread.
    if (this.local || import.meta.url.endsWith(".ts")) return inline();
    if (this.#inFlight >= 2) throw new HubRequestError(503, "MEX_BUSY", "mex is busy", "Try again in a moment.");
    this.#inFlight++;
    try {
      const { runKnowledgeWrite } = await import("./knowledge-write-worker.js");
      return await runKnowledgeWrite<T>({ action, key, body, location: { home: this.location.home, cache: this.location.cache }, now: this.now(), env: this.env }, this.#stop.signal, this.changed);
    } finally { this.#inFlight--; }
  }

  #options(repoId: string, checkout?: string): KnowledgeOptions {
    return readStore(openRecordReadOnly, this.location, (reader) => {
      const target = knowledgeTarget(reader, this.location, repoId, this.now(), this.env, checkout);
      if (!target.checkout) throw knowledgeMissing("This repo needs an existing checkout with mex on.");
      if (projectIdentity(target.checkout).rootPath !== target.checkout) throw knowledgeMissing("Register the repo’s current root before making changes.");
      return { ...target, projectPath: target.checkout };
    });
  }

  #publishedRepo(options: KnowledgeOptions, original: string): string {
    // The Node writer may promote a registered provisional project.
    try {
      return readStore(openRecordReadOnly, this.location, (reader) => reader?.get<{ project_id: string }>(
        "SELECT project_id FROM checkouts WHERE path=?", options.projectPath,
      )?.project_id ?? original);
    } catch { return original; }
  }

  async #finish(repoId: string, options: KnowledgeOptions, shared: boolean, checkAfterSave = false) {
    const published = shared ? repoId : this.#publishedRepo(options, repoId);
    if (checkAfterSave) {
      // Evaluate the published revision, after releasing the writer lock.
      try {
        const writer = openRecord(options);
        try { await refreshKnowledgeChecks(writer, published, options.projectPath, AbortSignal.timeout(20_000)); }
        finally { writer.close(); }
      } catch { /* The save committed. An unavailable checker must not retry it. */ }
    }
    try {
      if (shared) rebuildNative(options, { sharedOnly: true, force: true });
      else queueNativeRebuild(options.projectPath, { local: true }, options);
    } catch {
      // The service committed the entry. Report the follow-up failure without retrying the mutation.
      throw new HubRequestError(500, "RULE_FILES_UNAVAILABLE", "The item was saved", "The rule files couldn’t be updated. Run mex rules --write to try again.");
    } finally {
      if (published !== repoId) await this.changed(repoId);
      await this.changed(published);
    }
    return published;
  }

  create(body: unknown) {
    return this.#offThread("create", "", body, () => this.#create(body));
  }

  async #create(body: unknown) {
    const { repoId, ...fields } = input(MachineKnowledgeCreateRequestSchema, body);
    if (!PROJECT_ID.test(repoId)) throw badKnowledgeRequest("Choose a registered repo.");
    const options = this.#options(repoId);
    const oneLine = fields.oneLine ?? fields.text.split(/\r?\n/u, 1)[0].slice(0, KNOWLEDGE_LIMITS.oneLineCharacters).trim();
    const saved = note({ ...fields, oneLine }, options, new Date(this.now()));
    const published = await this.#finish(repoId, options, false, saved.entry.mex.checks.length > 0);
    return this.#detail(knowledgeKey(published, "onlyYou", saved.entry.mex.id));
  }

  edit(key: string, body: unknown) {
    return this.#offThread("edit", key, body, () => this.#edit(key, body));
  }

  async #edit(key: string, body: unknown) {
    const identity = parseKnowledgeKey(key);
    const { repoId, audience, id } = identity;
    const request = input(MachineKnowledgeEditRequestSchema, body);
    assertNoSecrets([request.text, request.oneLine ?? "", request.checkout ?? "", ...(request.scope ?? [])].map(stripHidden));
    const options = this.#actionOptions(identity, request);
    const { expectedRevision, apply, previewRevision, checkout: _checkout, approveProposal, ...fields } = request;
    if (approveProposal && audience !== "onlyYou") throw badKnowledgeRequest("Only a personal suggestion can be accepted here.");
    const at = new Date(this.now());
    return this.#resolveConflict(key, request, async () => {
      let checkAfterSave = false;
      if (audience === "team") {
        const current = this.#teamEntry(identity, options, Boolean(apply));
        const { preview, token } = teamEditRevision(current, fields, options, previewRevision, at);
        this.#expect(preview, expectedRevision, Boolean(apply));
        if (!apply) return writePreview(preview, options.projectPath, token);
        applyTeamWrite(preview, preview.revision, options, fields.text);
      } else {
        const saved = audience === "hint"
          ? confirmHint(id, fields, options, at, expectedRevision)
          : edit(id, fields, options, at, expectedRevision, { approveProposal });
        checkAfterSave = saved.entry.mex.checks.length > 0;
      }
      const published = await this.#finish(repoId, options, audience === "team", checkAfterSave);
      return this.#detail(knowledgeKey(published, audience === "hint" ? "onlyYou" : audience, id), audience === "team" ? options.projectPath : undefined);
    });
  }

  forget(key: string, body: unknown) {
    return this.#offThread("forget", key, body, () => this.#forget(key, body));
  }

  async #forget(key: string, body: unknown) {
    return this.#retire(key, input(MachineKnowledgeForgetRequestSchema, body), "forget");
  }

  wrong(key: string, body: unknown) {
    return this.#offThread("wrong", key, body, () => this.#retire(key, input(MachineKnowledgeWrongRequestSchema, body), "wrong"));
  }

  async #retire(key: string, request: ForgetBody | WrongBody, action: "forget" | "wrong") {
    const identity = parseKnowledgeKey(key);
    const { repoId, audience, id } = identity;
    const options = this.#actionOptions(identity, request);
    const { expectedRevision, apply, previewRevision } = request;
    const reason = stripHidden(request.reason ?? DEFAULT_REASON).trim();
    if (hasSecret(reason)) throw new KnowledgeError("SECRET_FOUND", "The reason contains a possible secret.");
    if (action === "wrong") parseWrongReason(reason, options.projectPath, false);
    const now = new Date(this.now());
    return this.#resolveConflict(key, request, async () => {
      let retired;
      if (audience === "team") {
        const current = this.#teamEntry(identity, options, Boolean(apply));
        const { preview, token } = teamRetireRevision(current, reason, action, options, previewRevision, now);
        this.#expect(preview, expectedRevision, Boolean(apply));
        if (!apply) return writePreview(preview, options.projectPath, token);
        retired = applyTeamWrite(preview, preview.revision, options).entry.mex.retired!;
      } else if (audience === "hint") {
        retired = forgetHint(id, reason, options, now, action, expectedRevision).retired;
      } else {
        retired = (action === "wrong"
          ? wrong(id, reason, options, now, expectedRevision)
          : forget(id, reason, options, now, "forget", expectedRevision)).retired;
      }
      if (action === "wrong") {
        try { await recordWrong(id, "allAlong" in request && request.allAlong, options, audience === "hint"); }
        catch {
          await this.#finish(repoId, options, audience === "team");
          throw new HubRequestError(500, "RECORD_UNAVAILABLE", "The item was marked wrong", "mex couldn’t flag its earlier uses.");
        }
      }
      const published = await this.#finish(repoId, options, audience === "team");
      return { id, repoId: published, audience, at: midnight(retired.at), ...retirementDetails(retired) };
    });
  }

  permanent(key: string, body: unknown) {
    return this.#offThread("permanent", key, body, async () => {
      const identity = parseKnowledgeKey(key);
      const request = input(MachineKnowledgeItemRequestSchema, body);
      if (identity.audience !== "onlyYou") throw badKnowledgeRequest("Only a personal suggestion or temporary item can be made permanent.");
      const options = this.#actionOptions(identity, request);
      return this.#resolveConflict(key, request, async () => {
        const proposal = readStore(openRecordReadOnly, this.location, reader => {
          const target = knowledgeTarget(reader, this.location, identity.repoId, this.now(), this.env, options.projectPath);
          const current = readKnowledgeEntry(reader!, target, identity, this.now());
          if (current.revision !== request.expectedRevision) throw new KnowledgeError("STALE_ENTRY", "The item changed.");
          if (itemProposal(identity.audience, current.entry)) return true;
          if (!itemTrial(current.entry)) throw badKnowledgeRequest("This item is no longer waiting for approval. Open it again.");
          return false;
        });
        tickLearned(identity.id, options, new Date(this.now()), request.expectedRevision);
        const repoId = await this.#finish(identity.repoId, options, false, proposal);
        return this.#detail(knowledgeKey(repoId, identity.audience, identity.id));
      });
    });
  }

  /** Bring back a dropped trial from Forgotten or dropped, as it was when it was dropped. */
  restore(key: string, body: unknown) {
    return this.#offThread("restore", key, body, async () => {
      const identity = parseKnowledgeKey(key);
      input(MachineKnowledgeRestoreRequestSchema, body ?? {});
      if (identity.audience !== "onlyYou") throw badKnowledgeRequest("Only a dropped personal item can be restored.");
      const options = this.#options(identity.repoId);
      try { restoreDropped(identity.id, options); }
      catch (error) {
        if (error instanceof KnowledgeError && ["NOT_FOUND", "INVALID_STATE", "STALE_ENTRY", "INVALID_ENTRY"].includes(error.code)) {
          throw new HubRequestError(409, "REVISION_CONFLICT", "This item can’t be restored",
            "It was restored already, or mex no longer has its kept copy. Refresh the list.");
        }
        throw error;
      }
      const repoId = await this.#finish(identity.repoId, options, false);
      return this.#detail(knowledgeKey(repoId, "onlyYou", identity.id));
    });
  }

  check(key: string, body: unknown) {
    return this.#offThread("check", key, body, async () => {
      const identity = parseKnowledgeKey(key);
      const request = input(MachineKnowledgeItemRequestSchema, body);
      const options = this.#actionOptions(identity, request);
      return this.#resolveConflict(key, request, async () => {
        const current = await this.#detail(key, request.checkout);
        if (current.revision !== request.expectedRevision) throw new KnowledgeError("STALE_ENTRY", "The item changed.");
        if (current.proposal) throw badKnowledgeRequest("Accept this suggestion first. mex checks it when you do.");
        if (!current.checks.length && (identity.audience !== "onlyYou" || current.status !== "noCheck"
          || current.source.type !== "note" || current.editBlocked)) throw badKnowledgeRequest("This item has no recorded checks.");
        const binary = nativeBinary(options.env);
        if (!binary) throw new HubRequestError(503, "CHECKS_UNAVAILABLE", "Checks are unavailable", "Reinstall mex to restore the check tool.");
        const project = knowledgeProject(options);
        if (!current.checks.length) {
          // An explicit request can add missing checks to an older personal note.
          // Keep the original wording, author and dates. Never re-record a failed check.
          const before = personalSnapshot(identity.id, options, project);
          if (project.projectId !== identity.repoId || revisionOf(before.content) !== request.expectedRevision) {
            throw new KnowledgeError("STALE_ENTRY", "The item changed.");
          }
          const { checks } = withPersonalNoteChecks(before.entry, project, options).mex;
          if (!checks.length) return current;
          const saved = replacePersonalFields(identity.id, entry => {
            if (entry.mex.checks.length || entry.mex.source.type !== "person") throw badKnowledgeRequest("Open the current note and try again.");
            return { ...entry, mex: { ...entry.mex, checks } };
          }, options, before.content, { projectId: project.projectId, revision: request.expectedRevision });
          const published = await this.#finish(identity.repoId, options, false, true);
          const refreshed = await this.#detail(knowledgeKey(published, "onlyYou", identity.id));
          if (refreshed.revision !== revisionOf(serializeEntry(saved.entry))) throw new KnowledgeError("STALE_ENTRY", "The item changed.");
          return refreshed;
        }
        // An explicit check can be the first native write, before any agent session.
        // The evaluator owns check history and reports if it couldn't save.
        const started = this.now();
        const report = runNative(binary, { action: "evaluate", checkout: project.root, project_id: project.projectId,
          mex_home: project.location.home, record_directory: project.location.directory, store: true });
        const detail = await this.#detail(key, request.checkout);
        const level = identity.audience === "onlyYou" ? "personal" : identity.audience;
        const checked = report.items?.filter(item => item.id === identity.id) ?? [];
        const item = checked.find(item => item.level === level && item.entry_hash === "sha256:" + request.expectedRevision);
        if (detail.revision !== request.expectedRevision) throw new KnowledgeError("STALE_ENTRY", "The item changed.");
        if (!item) throw badKnowledgeRequest("This item couldn’t be checked. Open the current item and try again.");
        const status = knowledgeStatus(item.verdict, coverageOf(detail.checks, check => check.exact === true));
        const persisted = detail.checkSummary?.checkedAt;
        const saved = report.stored && checked.length === 1 && detail.checkSummary?.status === status
          && Boolean(persisted && Date.parse(persisted) >= Math.floor(started / 1_000) * 1_000);
        const checkedAt = saved ? persisted! : new Date(this.now()).toISOString();
        const results = checked.length === 1 ? report.results?.find(result => result.entry_id === identity.id)?.checks : undefined;
        const checks = detail.checks.map((check, index) => {
          const found = results?.find(result => result.index === index);
          return { ...check, checkedAt: found ? checkedAt : null,
            result: found?.status === "pass" ? "held" as const
              : found?.status === "fail" || found?.status === "gone"
                ? found.role === "supporting" || item.verdict === "changed" ? "changed" as const : "broken" as const
                : found?.files_changed?.length ? "changed" as const : null };
        });
        if (report.stored) await this.changed(identity.repoId);
        return { ...detail, status, checks, checkSummary: { status, checkedAt },
          ...(item.conflict ? { checkConflict: item.conflict.slice(0, 1024) } : {}), checkNotSaved: !saved };
      });
    });
  }

  #actionOptions(identity: ItemIdentity, request: Attempt) {
    if (identity.audience !== "team" && (request.checkout || "apply" in request && request.apply)) {
      throw badKnowledgeRequest("Choose a team item to apply a preview in a checkout.");
    }
    return this.#options(identity.repoId, request.checkout);
  }

  #teamEntry(identity: ItemIdentity, options: KnowledgeOptions, apply: boolean) {
    try {
      return readStore(openRecordReadOnly, this.location, (reader) => {
        if (!reader) throw knowledgeMissing();
        const target = knowledgeTarget(reader, this.location, identity.repoId, this.now(), this.env, options.projectPath);
        const { entry } = readKnowledgeEntry(reader, target, identity, this.now());
        if (entry.mex.status === "proposed") throw new KnowledgeError("PROPOSED_ENTRY", "This team item is still proposed.");
        return entry;
      });
    } catch (error) {
      if (apply && error instanceof HubRequestError && error.status === 404) {
        throw new KnowledgeError("STALE_PREVIEW", "The team file moved or was deleted.");
      }
      throw error;
    }
  }

  #expect(preview: TeamPreview, expectedRevision: string | undefined, apply: boolean) {
    if (preview.before === null || (expectedRevision !== undefined && revisionOf(preview.before) !== expectedRevision)) {
      throw new KnowledgeError(apply ? "STALE_PREVIEW" : "REVISION_CONFLICT", "The team file changed since it was opened.");
    }
  }

  #detail(key: string, checkout?: string) {
    return readKnowledgeItem(this.location, key, this.now(), this.env, checkout);
  }

  async #resolveConflict<T>(key: string, attempted: Attempt, action: () => Promise<T>): Promise<T> {
    try { return await action(); }
    catch (error) {
      if (error instanceof KnowledgeError && ["REVISION_CONFLICT", "STALE_ENTRY", "STALE_PREVIEW"].includes(error.code)) {
        let current: KnowledgeDetail | undefined;
        try { current = await this.#detail(key, attempted.checkout); } catch { /* The newer item may be gone or unreadable. */ }
        throw new KnowledgeConflict(error.code === "STALE_PREVIEW" ? "STALE_PREVIEW" : "REVISION_CONFLICT", current, attempted);
      }
      throw error;
    }
  }
}
