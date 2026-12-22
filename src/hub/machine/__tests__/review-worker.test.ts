import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { hash } from "../../../judge/evidence.js";
import { serializeEntry, type KnowledgeEntry } from "../../../knowledge/entry.js";
import { openRecord, type RecordWriter } from "../../../record/index.js";
import { checkoutKey } from "../../../record/project.js";
import { groupId, learningReviewId, stageReview } from "../../../review/state.js";
import { takeHomeSnapshot } from "../home-snapshot.js";

const bundled = resolve("dist/review-worker.js");
const NOW = Date.parse("2026-11-24T18:00:00.000Z");
const at = (offset = 0) => new Date(NOW + offset).toISOString();
const delay = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

type ReviewWorker = typeof import("../review-worker.js");
let workerApi: ReviewWorker;
let reader: InstanceType<ReviewWorker["ReviewDetailReader"]>;
let base: string, home: string, writer: RecordWriter, hooks: DatabaseSync;
const location = () => ({ home, cache: home, isNetwork: () => false });

beforeAll(async () => {
  if (!existsSync(bundled)) throw new Error("Build dist/review-worker.js before the production Review worker tests.");
  workerApi = await import(pathToFileURL(bundled).href) as ReviewWorker;
});

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-review-worker-")));
  home = join(base, "home");
  writer = openRecord(location());
  hooks = new DatabaseSync(writer.location.hooks);
  const schema = resolve("native/record/schema/hooks");
  for (const file of readdirSync(schema).filter((name) => name.endsWith(".sql")).sort()) {
    hooks.exec(readFileSync(join(schema, file), "utf8"));
    hooks.exec(`PRAGMA user_version=${Number(file.slice(0, 4))}`);
  }
  hooks.exec("PRAGMA journal_mode=WAL");
  reader = new workerApi.ReviewDetailReader();
});

afterEach(() => {
  reader?.close();
  hooks.close();
  writer.close();
  rmSync(base, { recursive: true, force: true });
});

const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, ...args], { stdio: "pipe", windowsHide: true, timeout: 5_000 });

function project(name: string) {
  const path = join(base, name);
  mkdirSync(path);
  git(path, "init", "-q");
  writeFileSync(join(path, "package.json"), JSON.stringify({ name, scripts: { test: "vitest" } }));
  git(path, "add", ".");
  git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", name);
  const registration = openRecord({ ...location(), projectPath: path });
  const id = registration.checkout(path)!.project_id;
  registration.close();
  writer.db.prepare("UPDATE projects SET shared=1 WHERE id=?").run(id);
  return { id, path: checkoutKey(path) };
}

function entry(id: string, text: string): KnowledgeEntry {
  return {
    mex: {
      id: `mx_${id}`, kind: "rule", scope: ["**"], source: { type: "person", ref: "fixture", quote: text, producer: "note" },
      evidence: "person", one_line: text, checks: [], status: "active", created: at().slice(0, 10),
    },
    text,
  };
}

function stage(repo: { id: string; path: string }, item: KnowledgeEntry, time: string) {
  const folder = join(home, "projects", repo.id, "notes");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, item.mex.id + ".md");
  const raw = serializeEntry(item);
  writeFileSync(file, raw);
  const key = "learning.offer." + item.mex.id;
  const id = learningReviewId(repo.id, item);
  writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(repo.id, key, JSON.stringify({
    state: "review", id: item.mex.id, checkout: repo.path, personal_hash: hash(raw), review_at: Date.parse(time),
  }));
  writer.db.prepare("INSERT INTO settings VALUES(?,?,?)").run(repo.id, "learning.note." + item.mex.id, JSON.stringify({
    at: time, holds: [], sessions: [], sources: [{ quote: item.mex.source.quote, label: "lasting",
      source: { session: null, row: null, at: time, marks: "", delivered: [], private_tag: false, note_id: item.mex.id } }],
  }));
  stageReview(writer, repo.id, id, item, { producer: "learning", key, checkout: repo.path, level: "personal", path: file, original_hash: hash(raw) }, "public-session", true, Date.parse(time));
  return { file, raw, cardId: groupId(repo.id, item) };
}

async function card(repoId: string, cardId: string) {
  const snapshot = await takeHomeSnapshot(location(), undefined, () => NOW, AbortSignal.timeout(5_000));
  const point = snapshot.projects.get(repoId)?.review.cards.get(cardId);
  if (!point) throw new Error("Expected a staged Review card.");
  return point.row;
}

function detail(repoId: string, cardId: string, row: Awaited<ReturnType<typeof card>>, signal?: AbortSignal, target = reader) {
  return target.read({ location: location(), repoId, cardId, row, now: NOW }, signal);
}

it("reuses one detail worker and rereads live card state", async () => {
  const repo = project("tools");
  const first = stage(repo, entry("firstnote", "run the linter."), at(-2000));
  const second = stage(repo, entry("secondnote", "run the compiler."), at(-1000));
  const firstRow = await card(repo.id, first.cardId);
  const secondRow = await card(repo.id, second.cardId);

  reader.warm();
  const warmed = reader.threadId;
  expect(warmed).toEqual(expect.any(Number));

  const opened = await detail(repo.id, first.cardId, firstRow);
  expect(opened.card).toMatchObject({ cardId: first.cardId, text: "run the linter." });
  expect(reader.threadId).toBe(warmed);
  const again = await detail(repo.id, first.cardId, firstRow);
  expect(again.card.text).toBe("run the linter.");
  const other = await detail(repo.id, second.cardId, secondRow);
  expect(other.card).toMatchObject({ cardId: second.cardId, text: "run the compiler." });
  expect(reader.threadId).toBe(warmed);

  writeFileSync(first.file, first.raw.replace("run the linter.", "run the formatter."));
  await expect(detail(repo.id, first.cardId, firstRow)).rejects.toMatchObject({ status: 404 });
  expect((await detail(repo.id, second.cardId, secondRow)).card.text).toBe("run the compiler.");
  expect(reader.threadId).toBe(warmed);
});

it("keeps concurrent detail replies isolated and still serves later reads", async () => {
  const repo = project("pair");
  const left = stage(repo, entry("leftnote", "keep the left rule."), at(-2000));
  const right = stage(repo, entry("rightnote", "keep the right rule."), at(-1000));
  const leftRow = await card(repo.id, left.cardId);
  const rightRow = await card(repo.id, right.cardId);
  const [a, b] = await Promise.all([
    detail(repo.id, left.cardId, leftRow),
    detail(repo.id, right.cardId, rightRow),
  ]);
  expect(a.card.text).toBe("keep the left rule.");
  expect(b.card.text).toBe("keep the right rule.");
  const thread = reader.threadId;
  expect((await detail(repo.id, left.cardId, leftRow)).card.cardId).toBe(left.cardId);
  expect(reader.threadId).toBe(thread);
});

it("isolates readers, drops work on abort or close, and starts a clean worker later", async () => {
  const repo = project("recover");
  const staged = stage(repo, entry("keepnote", "run the tests."), at(-1000));
  const row = await card(repo.id, staged.cardId);
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run the tests.");
  const firstThread = reader.threadId;

  const other = new workerApi.ReviewDetailReader();
  try {
    other.warm();
    expect(other.threadId).toEqual(expect.any(Number));
    expect(other.threadId).not.toBe(firstThread);
    expect((await detail(repo.id, staged.cardId, row, undefined, other)).card.text).toBe("run the tests.");
  } finally { other.close(); }

  const aborted = new AbortController();
  const pending = detail(repo.id, staged.cardId, row, aborted.signal);
  aborted.abort();
  await expect(pending).rejects.toMatchObject({ code: "REVIEW_UNAVAILABLE" });
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run the tests.");

  await expect(detail(repo.id, staged.cardId, { ...row, checkout: join(base, "missing") })).rejects.toMatchObject({ status: 404 });
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run the tests.");

  const closing = detail(repo.id, staged.cardId, row);
  reader.close();
  await expect(closing).rejects.toMatchObject({ code: "REVIEW_UNAVAILABLE" });
  expect(reader.threadId).toBeUndefined();
  await expect(detail(repo.id, staged.cardId, row)).rejects.toMatchObject({ code: "REVIEW_UNAVAILABLE" });

  reader = new workerApi.ReviewDetailReader();
  reader.warm();
  reader.close();
  expect(reader.threadId).toBeUndefined();
  await expect(detail(repo.id, staged.cardId, row)).rejects.toMatchObject({ code: "REVIEW_UNAVAILABLE" });

  reader = new workerApi.ReviewDetailReader();
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run the tests.");
  expect(reader.threadId).not.toBe(firstThread);
});

it("drops a queued abort without cancelling the active read", async () => {
  const repo = project("queued");
  const staged = stage(repo, entry("queuednote", "keep the active read."), at(-1000));
  const row = await card(repo.id, staged.cardId);
  const active = detail(repo.id, staged.cardId, row);
  const aborted = new AbortController();
  const queued = detail(repo.id, staged.cardId, row, aborted.signal);
  aborted.abort();
  await expect(queued).rejects.toMatchObject({ code: "REVIEW_UNAVAILABLE" });
  expect((await active).card.text).toBe("keep the active read.");
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("keep the active read.");
});

it("expires queued detail reads from enqueue and serves later work", async () => {
  const repo = project("deadline");
  const staged = stage(repo, entry("deadnote", "run after timeout."), at(-1000));
  const row = await card(repo.id, staged.cardId);
  reader.close();
  reader = new workerApi.ReviewDetailReader({ timeoutMs: 1 });
  const first = detail(repo.id, staged.cardId, row);
  const second = detail(repo.id, staged.cardId, row);
  await expect(first).rejects.toMatchObject({ code: "REVIEW_UNAVAILABLE" });
  await expect(second).rejects.toMatchObject({ code: "REVIEW_UNAVAILABLE" });
  reader.close();
  reader = new workerApi.ReviewDetailReader();
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run after timeout.");
});

it("fails busy when the detail queue is full and later reads still work", async () => {
  const repo = project("busy");
  const staged = stage(repo, entry("busynote", "run the queue."), at(-1000));
  const row = await card(repo.id, staged.cardId);
  reader.close();
  reader = new workerApi.ReviewDetailReader({ queueLimit: 1 });
  const first = detail(repo.id, staged.cardId, row);
  await expect(detail(repo.id, staged.cardId, row)).rejects.toMatchObject({ code: "MEX_BUSY" });
  expect((await first).card.text).toBe("run the queue.");
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run the queue.");
});

it("terminates an idle worker and starts a new one for the next read", async () => {
  const repo = project("idle");
  const staged = stage(repo, entry("idlenote", "run the idle check."), at(-1000));
  const row = await card(repo.id, staged.cardId);
  reader.close();
  reader = new workerApi.ReviewDetailReader({ idleMs: 40 });
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run the idle check.");
  const firstThread = reader.threadId;
  expect(firstThread).toEqual(expect.any(Number));
  await delay(120);
  expect(reader.threadId).toBeUndefined();
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run the idle check.");
  expect(reader.threadId).not.toBe(firstThread);
});

it("still runs snapshot and one-shot detail work without the Hub reader", async () => {
  const repo = project("queue");
  const staged = stage(repo, entry("snapnote", "run the snapshot."), at(-1000));
  const snapshot = await workerApi.runReviewWorker({ type: "snapshot", location: location(), now: NOW });
  expect(snapshot.projects.get(repo.id)?.review.cards.has(staged.cardId)).toBe(true);
  expect(reader.threadId).toBeUndefined();
  const row = snapshot.projects.get(repo.id)!.review.cards.get(staged.cardId)!.row;
  const once = await workerApi.runReviewWorker({ type: "detail", location: location(), repoId: repo.id, cardId: staged.cardId, row, now: NOW });
  expect(once.card.text).toBe("run the snapshot.");
  expect(reader.threadId).toBeUndefined();
  expect((await detail(repo.id, staged.cardId, row)).card.text).toBe("run the snapshot.");
  const again = await workerApi.runReviewWorker({ type: "snapshot", location: location(), now: NOW });
  expect(again.projects.get(repo.id)?.review.cards.has(staged.cardId)).toBe(true);
});
