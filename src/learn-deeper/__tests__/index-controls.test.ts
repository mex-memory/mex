import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import "../../file-index/job.js";
import { queueLearnedIndex } from "../../file-index/learned.js";
import { checkoutKey, indexDirectory, pointerFile } from "../../file-index/store.js";
import { enqueueJob, ownerId, requestJob, runOneBatch, type BatchContext, type JobRow } from "../../record/jobs.js";
import { LEARN_KIND } from "../plan.js";
import { openWeekly, repo, useLearningFixture } from "./fixtures/learning.js";

useLearningFixture();

function setup() {
  const writer = openWeekly();
  const { path: checkout, project_id: project } = writer.checkout(repo)!;
  const job = enqueueJob(writer, { kind: LEARN_KIND, projectId: project, params: { checkout } }).job;
  const owner = ownerId("foreground");
  writer.db.prepare("UPDATE jobs SET state='running',owner=? WHERE id=?").run(owner, job.id);
  const context: BatchContext = { writer, job: { ...job, owner, state: "running" }, params: { checkout }, checkpoint: undefined };
  const file = pointerFile(indexDirectory(writer.location.directory, project), checkoutKey(checkout));
  const indexes = () => writer.db.prepare("SELECT * FROM jobs WHERE kind='file-index'").all() as unknown as JobRow[];
  const queue = () => queueLearnedIndex(context, checkout);
  return { writer, checkout, project, file, indexes, queue, context, job };
}

it.each(["cancelled", "failed", "paused", "waiting"])("respects a %s build and never retries it from learning", async state => {
  const { writer, checkout, project, indexes, queue } = setup();
  try {
    const index = enqueueJob(writer, { kind: "file-index", projectId: project, params: { checkout } }).job;
    writer.db.prepare("UPDATE jobs SET state=?,reason='stopped' WHERE id=?").run(state, index.id);
    await queue();
    expect(indexes()).toMatchObject([{ id: index.id, state }]);
  } finally { writer.close(); }
});

it("leaves unreadable or newer index metadata alone", async () => {
  const { writer, file, indexes, queue } = setup();
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{"version":9999}');
    await queue();
    expect(indexes()).toHaveLength(0);
  } finally { writer.close(); }
});

it("respects a pending cancellation, a lost learning owner and a stopped runner", async () => {
  const { writer, job, indexes, queue, context } = setup();
  try {
    await queueLearnedIndex({ ...context, signal: AbortSignal.abort() }, writer.checkout(repo)!.path);
    writer.db.prepare("UPDATE jobs SET owner='other' WHERE id=?").run(job.id);
    await queue();
    writer.db.prepare("UPDATE jobs SET owner=? WHERE id=?").run(context.job.owner, job.id);
    requestJob(writer, job.id, "cancel");
    await queue();
    expect(indexes()).toHaveLength(0);
  } finally { writer.close(); }
});

it.each(["off", "undone", "moved"])("skips a queued scan if the checkout is %s before it starts", async why => {
  const { writer, job, file, checkout, indexes, queue } = setup();
  try {
    await queue();
    await queue();
    expect(indexes()).toHaveLength(1);
    const index = indexes()[0]!;
    writer.db.prepare("UPDATE jobs SET state=?,owner=NULL WHERE id=?").run(why === "undone" ? "cancelled" : "done", job.id);
    if (why === "moved") renameSync(checkout, checkout + "-moved");
    if (why === "off") writer.db.prepare("UPDATE checkouts SET state='off' WHERE path=?").run(checkout);
    await runOneBatch(writer, ownerId("foreground"), { only: new Set([index.id]) });
    expect(indexes()[0]).toMatchObject({ state: "done", results: 0 });
    expect(existsSync(file)).toBe(false);
  } finally { writer.close(); }
});

it.each(["pause", "cancel"] as const)("does not override a later %s of a requested index build", async action => {
  const { writer, job, file, checkout, project, indexes, queue } = setup();
  try {
    await queue();
    const index = indexes()[0]!;
    writer.db.prepare("UPDATE jobs SET state='done',owner=NULL WHERE id=?").run(job.id);
    const manual = enqueueJob(writer, { kind: "file-index", projectId: project, params: { checkout } });
    expect(manual.existing).toBe(false);
    requestJob(writer, manual.job.id, action);
    await runOneBatch(writer, ownerId("foreground"), { only: new Set([index.id]) });
    expect(indexes().find(row => row.id === index.id)).toMatchObject({ state: "done", results: 0 });
    expect(indexes().find(row => row.id === manual.job.id)?.state).toBe(action === "pause" ? "paused" : "cancelled");
    expect(existsSync(file)).toBe(false);
  } finally { writer.close(); }
});

it("does not absorb another worktree's index job or satisfy a later explicit request", async () => {
  const { writer, checkout, project, indexes, queue } = setup();
  try {
    const sibling = enqueueJob(writer, { kind: "file-index", projectId: project, params: { checkout: checkout + "-other" } }).job;
    await queue();
    expect(indexes()).toHaveLength(2);
    requestJob(writer, sibling.id, "cancel");
    const explicit = enqueueJob(writer, { kind: "file-index", projectId: project, params: { checkout } });
    expect(explicit.existing).toBe(false);
    expect(JSON.parse(explicit.job.params)).toEqual({ checkout });
  } finally { writer.close(); }
});
