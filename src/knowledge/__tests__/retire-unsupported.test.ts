import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import { openRecord } from "../../record/index.js";
import { ENTRIES_KEY, ENTRIES_VERSION } from "../../repo-start/history/freshness.js";
import { KNOWLEDGE_LIMITS, parseEntry, serializeEntry, type EntryCheck, type KnowledgeEntry } from "../entry.js";
import * as files from "../files.js";
import { propose, type GateContext, type Proposal } from "../gate.js";
import { selectNative } from "../native-select.js";
import * as store from "../personal-store.js";
import { producerEntryId } from "../producers.js";
import { refreshKnowledgeChecks } from "../refresh-checks.js";
import { retireUnsupportedInferences, UNSUPPORTED_RETIREMENT } from "../retire-unsupported.js";
import { isUnsupportedInference } from "../unsupported.js";
import { entry } from "./fixtures.js";

const hash = (text: string | Uint8Array) => "sha256:" + createHash("sha256").update(text).digest("hex");
const FAKE = "sha256:" + "ab".repeat(32);
const now = new Date("2026-12-30T12:00:00Z");

let scratch: string, checkout: string, home: string, project: string, dir: string, writer: ReturnType<typeof openRecord>;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "mex-retire-unsupported-")));
  checkout = join(scratch, "repo");
  home = join(scratch, "home");
  mkdirSync(checkout);
  writer = openRecord({ projectPath: checkout, home, create: true });
  const enabled = setCheckoutEnabled(writer, checkout, true);
  project = enabled.project_id;
  checkout = enabled.path;
  dir = join(writer.location.home, "projects", project, "notes");
  mkdirSync(dir, { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  writer.close();
  rmSync(scratch, { recursive: true, force: true });
});

const read = (id: string) => readFileSync(join(dir, id + ".md"));
const text = (id: string) => read(id).toString("utf8");
function receipt(id: string) {
  const value = writer.setting(project, "knowledge.gate." + id);
  return value ? JSON.parse(value) as { hash: string; evidence?: unknown; approved?: unknown; extra?: unknown } : undefined;
}
function save(note: KnowledgeEntry, owned: boolean | string = true) {
  const raw = serializeEntry(note);
  writeFileSync(join(dir, note.mex.id + ".md"), raw);
  if (owned !== false) {
    const value = typeof owned === "string" ? owned : JSON.stringify({
      hash: hash(raw), evidence: ["original"], approved: [{ id: "mx_other01", level: "team", revision: FAKE }], extra: "keep",
    });
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, "knowledge.gate." + note.mex.id, value);
  }
  return raw;
}

function template(pattern = "CHANGELOG.md"): KnowledgeEntry {
  const ref = ".github/pull_request_template.md";
  return entry(producerEntryId("code-facts", `follow\n${ref}\n${pattern}`), {
    kind: "procedure", evidence: "mined",
    source: { type: "docs", ref, producer: "code-facts" },
    scope: ["**"], when: [{ type: "file", match: "literal", pattern }],
    checks: [{ kind: "quote", role: "complete", target: { file: ref, exact: "Update CHANGELOG.md", prefix: "", suffix: "" }, saw: { hash: FAKE }, files: {} }],
  }, "This pull request must update the changelog.");
}
function history(path = "out/api.ts"): KnowledgeEntry {
  return entry(producerEntryId("code-facts", `generated\nhistory\n${path}`), {
    kind: "pitfall", evidence: "mined",
    source: { type: "mined", ref: path, producer: "code-facts" },
    scope: [path],
    checks: [{ kind: "source", role: "complete", target: { file: path }, saw: { hash: FAKE }, files: {} }],
  }, `\`${path}\` is generated from history.`);
}
function marker(): KnowledgeEntry {
  return entry(producerEntryId("code-facts", "generated\nmarker\nsrc/one.ts"), {
    kind: "pitfall", evidence: "mined",
    source: { type: "mined", ref: "src/one.ts", producer: "code-facts" },
    scope: ["src/one.ts"],
    checks: [{ kind: "pattern", role: "complete", target: { scope: "src/one.ts", pattern: "DO NOT EDIT" }, saw: { count: 1 }, files: {} }],
  }, "`src/one.ts` is generated.");
}

const context = (): GateContext => ({
  projectPath: checkout, home, isNetwork: () => false, now,
  observeChecks: checks => checks.map(check => ({
    check: { ...check, saw: check.kind === "source" || check.kind === "quote" ? { hash: FAKE } : check.kind === "pattern" ? { count: 1 } : { value: true }, files: {} } as EntryCheck,
  })),
});

describe("durable retirement of unsupported inferences", () => {
  it("retires owned untouched docs and history entries without a code-facts refresh", async () => {
    const docs = template(), mined = history(), kept = marker();
    expect(isUnsupportedInference(docs)).toBe(true);
    expect(isUnsupportedInference(mined)).toBe(true);
    expect(isUnsupportedInference(kept)).toBe(false);
    save(docs); save(mined); save(kept);
    const unrelated = entry("mx_notekeep01", {}, "Keep fixture names short.");
    save(unrelated, false);
    mkdirSync(join(checkout, ".mex", "learned"), { recursive: true });
    const team = serializeEntry(history("team/api.ts"));
    writeFileSync(join(checkout, ".mex", "learned", history("team/api.ts").mex.id + ".md"), team);

    await refreshKnowledgeChecks(writer, project, checkout);
    expect(parseEntry(text(docs.mex.id)).mex).toMatchObject({ status: "retired", retired: UNSUPPORTED_RETIREMENT });
    expect(parseEntry(text(mined.mex.id)).mex.status).toBe("retired");
    expect(text(kept.mex.id)).toBe(serializeEntry(kept));
    expect(text(unrelated.mex.id)).toBe(serializeEntry(unrelated));
    expect(readFileSync(join(checkout, ".mex", "learned", history("team/api.ts").mex.id + ".md"), "utf8")).toBe(team);
    expect(receipt(docs.mex.id)).toMatchObject({ hash: hash(text(docs.mex.id)), evidence: ["original"], extra: "keep" });
    expect(receipt(docs.mex.id)?.approved).toEqual([{ id: "mx_other01", level: "team", revision: FAKE }]);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(docs.mex.id)).mex.retired?.by).toBe(UNSUPPORTED_RETIREMENT.by);
  });

  it("retries after a missing receipt and leaves malformed receipts untouched", () => {
    const missing = template(), malformed = history();
    save(missing, false);
    save(malformed, "{not-json");
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(missing.mex.id)).mex.status).toBe("active");
    expect(text(malformed.mex.id)).toBe(serializeEntry(malformed));
    save(missing);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(parseEntry(text(missing.mex.id)).mex.status).toBe("retired");
    expect(parseEntry(text(malformed.mex.id)).mex.status).toBe("active");
  });

  it("preserves user edits, BOM bytes, person corrections and unrelated notes", () => {
    const edited = template(), bom = history(), person = template("docs/api.md"), note = entry("mx_noteedit1");
    save(edited);
    writeFileSync(join(dir, edited.mex.id + ".md"), serializeEntry({ ...edited, text: "A person rewrote this obligation." }));
    const original = save(bom);
    writeFileSync(join(dir, bom.mex.id + ".md"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(original)]));
    const corrected = { ...person, mex: { ...person.mex, source: { type: "person" as const, ref: "mex edit", quote: person.text }, evidence: "person" as const } };
    save(corrected);
    save(note, false);
    const before = { edited: text(edited.mex.id), bom: read(bom.mex.id), person: text(corrected.mex.id), note: text(note.mex.id) };
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(text(edited.mex.id)).toBe(before.edited);
    expect(read(bom.mex.id).equals(before.bom)).toBe(true);
    expect(text(corrected.mex.id)).toBe(before.person);
    expect(text(note.mex.id)).toBe(before.note);
  });

  it("aborts when the notes directory cannot be scanned completely", () => {
    const docs = template();
    save(docs);
    writeFileSync(join(dir, "readme.txt"), "unexpected");
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
  });

  it("does not retire while the writer lock is held, then retries", () => {
    const docs = template();
    save(docs);
    writer.db.exec("BEGIN IMMEDIATE");
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
    writer.db.exec("ROLLBACK");
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
  });

  it("skips the write lock on a clean store and still repairs a later eligible note", () => {
    const kept = marker(), note = entry("mx_notekeep01", {}, "Keep fixture names short.");
    save(kept); save(note, false);
    const fake = "mx_fact" + "0".repeat(32);
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, "knowledge.gate." + fake,
      JSON.stringify({ hash: FAKE, evidence: ["original"], path: join(dir, "..", "..", "escape.md") }));
    const exec = vi.spyOn(writer.db, "exec");
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(exec.mock.calls.some(([sql]) => sql === "BEGIN IMMEDIATE")).toBe(false);
    expect(text(kept.mex.id)).toBe(serializeEntry(kept));
    expect(text(note.mex.id)).toBe(serializeEntry(note));
    exec.mockClear();
    const docs = template();
    save(docs);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(exec.mock.calls.some(([sql]) => sql === "BEGIN IMMEDIATE")).toBe(true);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
  });

  it("lists receipt keys and byte lengths without loading receipt contents", () => {
    const docs = template();
    save(docs);
    const setting = vi.spyOn(writer, "setting");
    const prepare = vi.spyOn(writer.db, "prepare");
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(setting.mock.calls.some(([, key]) => String(key).startsWith("knowledge.gate."))).toBe(false);
    const sql = prepare.mock.calls.map(([text]) => String(text));
    const preflight = sql.find(text => text.includes("GLOB 'knowledge.gate.mx_fact*'"));
    expect(preflight).toContain("length(CAST(value AS BLOB)) AS bytes");
    expect(preflight).not.toContain("THEN value");
    expect(sql.some(text => text.includes("FROM settings WHERE scope=? AND key=?")
      && text.includes("CASE WHEN length(CAST(value AS BLOB))<=?") && text.includes("THEN value"))).toBe(true);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
  });

  it("leaves an oversized receipt untouched and retries after it is replaced", () => {
    const docs = template();
    const raw = save(docs);
    const oversized = JSON.stringify({ hash: hash(raw), evidence: ["original"], extra: "x".repeat(256 << 10) });
    expect(Buffer.byteLength(oversized)).toBeGreaterThan(256 << 10);
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, "knowledge.gate." + docs.mex.id, oversized);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toBe(oversized);
    save(docs);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
  });

  it("takes the write lock when receipt metadata exceeds the scan byte limit", () => {
    const kept = marker();
    save(kept);
    const chunk = "x".repeat(256 << 10);
    let bytes = Buffer.byteLength(writer.setting(project, "knowledge.gate." + kept.mex.id) ?? ""), n = 0;
    while (bytes <= KNOWLEDGE_LIMITS.scanBytes) {
      const id = "mx_fact" + n.toString(16).padStart(32, "0");
      writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, "knowledge.gate." + id, chunk);
      bytes += Buffer.byteLength(chunk);
      n++;
    }
    const exec = vi.spyOn(writer.db, "exec");
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(exec.mock.calls.some(([sql]) => sql === "BEGIN IMMEDIATE")).toBe(true);
    expect(text(kept.mex.id)).toBe(serializeEntry(kept));
  });

  it("rolls back files and receipts when publication fails", () => {
    const docs = template(), mined = history();
    const before = { docs: save(docs), mined: save(mined), docsReceipt: writer.setting(project, "knowledge.gate." + docs.mex.id) };
    const originalReplace = files.replaceEntryFile;
    const originalPublish = store.publishNotes;
    let writes = 0;
    vi.spyOn(files, "replaceEntryFile").mockImplementation((...args) => {
      if (++writes === 2) throw new Error("publication unavailable");
      return originalReplace(...args);
    });
    vi.spyOn(store, "publishNotes").mockImplementation((...args) => {
      const options = args[5] ?? {};
      return originalPublish(args[0], args[1], args[2], args[3], args[4], {
        ...options, step: phase => { if (phase === "backed-up") throw new Error("publication unavailable"); },
      });
    });
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(text(docs.mex.id)).toBe(before.docs);
    expect(text(mined.mex.id)).toBe(before.mined);
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toBe(before.docsReceipt);
  });

  it("finishes an interrupted retirement after rename and before the receipt commit", () => {
    const docs = template();
    const raw = save(docs);
    const after = serializeEntry({
      ...docs, mex: { ...docs.mex, status: "retired", retired: { ...UNSUPPORTED_RETIREMENT, at: "2026-12-30" } },
    });
    writeFileSync(join(dir, docs.mex.id + ".md"), after);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(text(docs.mex.id)).toBe(after);
    expect(receipt(docs.mex.id)).toMatchObject({ hash: hash(after), evidence: ["original"], extra: "keep" });
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(text(docs.mex.id)).toBe(after);
    expect(raw).not.toBe(after);
  });

  it("recovers a pending publication before requiring the notes directory", () => {
    const docs = template(), kept = marker();
    save(docs); save(kept);
    const parent = join(writer.location.home, "projects", project);
    const snapshot = store.snapshotNotes(writer, project);
    const id = "a".repeat(24);
    renameSync(dir, join(parent, `.notes-backup-${id}`));
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({
      version: 1, id, before: snapshot.digest, after: snapshot.digest, hadNotes: true,
    }));
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
    expect(text(kept.mex.id)).toBe(serializeEntry(kept));
  });

  it("preserves unknown receipt metadata and large numbers, and refuses duplicate keys", () => {
    const docs = template(), dup = history();
    const raw = serializeEntry(docs);
    writeFileSync(join(dir, docs.mex.id + ".md"), raw);
    const rich = `{"hash":"${hash(raw)}","evidence":["original"],"n":9007199254740993,"extra":"keep"}`;
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, "knowledge.gate." + docs.mex.id, rich);
    save(dup, `{"hash":"${hash(serializeEntry(dup))}","hash":"${hash(serializeEntry(dup))}","evidence":["original"]}`);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toContain("9007199254740993");
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toContain("extra");
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toContain("keep");
    expect(parseEntry(text(dup.mex.id)).mex.status).toBe("active");
  });

  it("refuses nested duplicate receipt keys and truncated JSON", () => {
    const nested = template(), truncated = history();
    const nestedReceipt = `{"hash":"${hash(serializeEntry(nested))}","evidence":["original"],"nested":{"k":1,"k":2}}`;
    const truncatedReceipt = `{"hash":"${hash(serializeEntry(truncated))}","evidence":["original"]`;
    save(nested, nestedReceipt);
    save(truncated, truncatedReceipt);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(text(nested.mex.id)).toBe(serializeEntry(nested));
    expect(text(truncated.mex.id)).toBe(serializeEntry(truncated));
    expect(writer.setting(project, "knowledge.gate." + nested.mex.id)).toBe(nestedReceipt);
    expect(writer.setting(project, "knowledge.gate." + truncated.mex.id)).toBe(truncatedReceipt);
  });

  it("leaves a receipt without an evidence array untouched", () => {
    const docs = template();
    save(docs, JSON.stringify({ hash: hash(serializeEntry(docs)) }));
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
  });

  it("does not retire a shared copy that has no local producer", () => {
    const shared = template();
    delete shared.mex.source.producer;
    save(shared);
    expect(isUnsupportedInference(shared)).toBe(true);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(text(shared.mex.id)).toBe(serializeEntry(shared));
  });

  it.each(["bom", "text"] as const)("does not retire a target after a prepared %s edit", kind => {
    const docs = template(), note = entry("mx_notekeep01", {}, "Keep fixture names short.");
    const original = save(docs);
    save(note, false);
    const originalPublish = store.publishNotes;
    vi.spyOn(store, "publishNotes").mockImplementation((...args) => {
      const options = args[5] ?? {};
      return originalPublish(args[0], args[1], args[2], args[3], args[4], {
        ...options, step: phase => {
          options.step?.(phase);
          if (phase !== "prepared") return;
          const edited = kind === "bom"
            ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(original)])
            : Buffer.from(serializeEntry({ ...docs, text: "A person rewrote this obligation." }));
          writeFileSync(join(dir, docs.mex.id + ".md"), edited);
        },
      });
    });
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    if (kind === "bom") expect(read(docs.mex.id).equals(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(original)]))).toBe(true);
    else expect(text(docs.mex.id)).toBe(serializeEntry({ ...docs, text: "A person rewrote this obligation." }));
    expect(parseEntry(kind === "bom" ? original : text(docs.mex.id)).mex.status).toBe("active");
    expect(text(note.mex.id)).toBe(serializeEntry(note));
  });

  it("retries instead of writing around a changed or missing unrelated note", () => {
    const docs = template(), note = entry("mx_notejump1", {}, "Keep fixture names short.");
    save(docs); save(note, false);
    const originalSnapshot = store.snapshotNotes;
    vi.spyOn(store, "snapshotNotes").mockImplementation((writer_, project_) => {
      const snapshot = originalSnapshot(writer_, project_);
      writeFileSync(join(dir, note.mex.id + ".md"), serializeEntry({ ...note, text: "A concurrent unrelated edit." }));
      return snapshot;
    });
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
    expect(text(note.mex.id)).toBe(serializeEntry({ ...note, text: "A concurrent unrelated edit." }));
    vi.restoreAllMocks();
    rmSync(join(dir, note.mex.id + ".md"));
    vi.spyOn(store, "snapshotNotes").mockImplementation((writer_, project_) => {
      const snapshot = originalSnapshot(writer_, project_);
      rmSync(join(dir, note.mex.id + ".md"), { force: true });
      return snapshot;
    });
    save(note, false);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
  });

  it("keeps an unrelated BOM note when retiring an exact owned inference", () => {
    const docs = template(), note = entry("mx_notebom01");
    save(docs);
    const original = save(note, false);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(original)]);
    writeFileSync(join(dir, note.mex.id + ".md"), bom);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
    expect(read(note.mex.id).equals(bom)).toBe(true);
  });

  it("writes nothing when retirement would exceed the personal store byte limit", () => {
    const docs = template();
    save(docs);
    const retired = serializeEntry({
      ...docs, mex: { ...docs.mex, status: "retired", retired: { ...UNSUPPORTED_RETIREMENT, at: "2026-12-30" } },
    });
    const delta = Buffer.byteLength(retired) - read(docs.mex.id).length;
    let bytes = read(docs.mex.id).length, n = 0;
    const fill = (id: string, body: string) => entry(id, {
      one_line: "Keep fixture names short.",
      source: { type: "person", ref: "mex note 2026-11-15", quote: "Keep fixture names short." },
    }, body);
    while (KNOWLEDGE_LIMITS.scanBytes - bytes >= delta && n < KNOWLEDGE_LIMITS.entries - 1) {
      const room = KNOWLEDGE_LIMITS.scanBytes - bytes;
      const body = "n".repeat(Math.min(8000, Math.max(1, room - 400)));
      const note = fill(`mx_fill${String(n).padStart(6, "0")}`, body);
      const raw = serializeEntry(note);
      if (Buffer.byteLength(raw) > room) break;
      writeFileSync(join(dir, note.mex.id + ".md"), raw);
      bytes += Buffer.byteLength(raw);
      n++;
    }
    if (n > 0 && bytes + delta <= KNOWLEDGE_LIMITS.scanBytes) {
      const id = `mx_fill${String(n - 1).padStart(6, "0")}`;
      const current = parseEntry(text(id));
      let need = KNOWLEDGE_LIMITS.scanBytes - delta + 1 - bytes;
      const textRoom = KNOWLEDGE_LIMITS.textCharacters - current.text.length;
      const addText = Math.min(need, Math.max(0, textRoom));
      const textGrown = current.text + "n".repeat(addText);
      need -= addText;
      const lineRoom = KNOWLEDGE_LIMITS.oneLineCharacters - current.mex.one_line.length;
      const one_line = current.mex.one_line + "n".repeat(Math.min(Math.max(need, 0), Math.max(0, lineRoom)));
      const grown = serializeEntry({ ...current, text: textGrown, mex: { ...current.mex, one_line } });
      writeFileSync(join(dir, id + ".md"), grown);
      bytes += Buffer.byteLength(grown) - Buffer.byteLength(serializeEntry(current));
    }
    expect(bytes + delta).toBeGreaterThan(KNOWLEDGE_LIMITS.scanBytes);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
    expect(readdirSync(dir).length).toBe(n + 1);
  });

  it("leaves notes and gate receipts owned by a newer entries version, withholds advice, and stays retryable", async () => {
    const docs = template(), mined = history();
    const docsRaw = save(docs), minedRaw = save(mined);
    const docsReceipt = writer.setting(project, "knowledge.gate." + docs.mex.id);
    const minedReceipt = writer.setting(project, "knowledge.gate." + mined.mex.id);
    const newer = JSON.stringify({ head: "b".repeat(40), version: ENTRIES_VERSION + 1, complete: false });
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, ENTRIES_KEY, newer);
    await refreshKnowledgeChecks(writer, project, checkout);
    const exec = vi.spyOn(writer.db, "exec");
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(exec.mock.calls.some(([sql]) => sql === "BEGIN IMMEDIATE")).toBe(false);
    expect(read(docs.mex.id).equals(Buffer.from(docsRaw))).toBe(true);
    expect(read(mined.mex.id).equals(Buffer.from(minedRaw))).toBe(true);
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toBe(docsReceipt);
    expect(writer.setting(project, "knowledge.gate." + mined.mex.id)).toBe(minedReceipt);
    expect(writer.setting(project, ENTRIES_KEY)).toBe(newer);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
    expect(parseEntry(text(mined.mex.id)).mex.status).toBe("active");
    for (const note of [docs, mined]) {
      const { selected, skipped } = selectNative([{ level: "personal", entry: parseEntry(text(note.mex.id)) }]);
      expect(selected).toEqual([]);
      expect(skipped).toEqual([{ id: note.mex.id, reason: "unsupported automatic code-fact" }]);
    }
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, ENTRIES_KEY);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(2);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
    expect(parseEntry(text(mined.mex.id)).mex.status).toBe("retired");
  });

  it("still retires when the entries receipt is this version", () => {
    const docs = template();
    save(docs);
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)")
      .run(project, ENTRIES_KEY, JSON.stringify({ head: "a".repeat(40), version: ENTRIES_VERSION, complete: true }));
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
  });

  it("revalidates a newer entries receipt under the write lock", () => {
    const docs = template(), mined = history();
    const docsRaw = save(docs), minedRaw = save(mined);
    const docsReceipt = writer.setting(project, "knowledge.gate." + docs.mex.id);
    const minedReceipt = writer.setting(project, "knowledge.gate." + mined.mex.id);
    const newer = JSON.stringify({ head: "c".repeat(40), version: ENTRIES_VERSION + 1, complete: false });
    const original = writer.db.exec.bind(writer.db);
    let injected = false;
    vi.spyOn(writer.db, "exec").mockImplementation(sql => {
      if (!injected && sql === "BEGIN IMMEDIATE") {
        injected = true;
        writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, ENTRIES_KEY, newer);
      }
      return original(sql);
    });
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(injected).toBe(true);
    expect(read(docs.mex.id).equals(Buffer.from(docsRaw))).toBe(true);
    expect(read(mined.mex.id).equals(Buffer.from(minedRaw))).toBe(true);
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toBe(docsReceipt);
    expect(writer.setting(project, "knowledge.gate." + mined.mex.id)).toBe(minedReceipt);
    expect(writer.setting(project, ENTRIES_KEY)).toBe(newer);
    vi.restoreAllMocks();
    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, ENTRIES_KEY);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(2);
  });

  it("does not finish an interrupted retirement receipt owned by a newer entries version", () => {
    const docs = template();
    const raw = save(docs);
    const after = serializeEntry({
      ...docs, mex: { ...docs.mex, status: "retired", retired: { ...UNSUPPORTED_RETIREMENT, at: "2026-12-30" } },
    });
    writeFileSync(join(dir, docs.mex.id + ".md"), after);
    const receiptBefore = writer.setting(project, "knowledge.gate." + docs.mex.id);
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)")
      .run(project, ENTRIES_KEY, JSON.stringify({ head: "d".repeat(40), version: ENTRIES_VERSION + 1, complete: false }));
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(text(docs.mex.id)).toBe(after);
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toBe(receiptBefore);
    expect(receipt(docs.mex.id)?.hash).toBe(hash(raw));
    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, ENTRIES_KEY);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(receipt(docs.mex.id)).toMatchObject({ hash: hash(after), evidence: ["original"], extra: "keep" });
  });

  it("recovers a pending publication owned by a newer entries version without retiring", () => {
    const docs = template(), kept = marker();
    const docsRaw = save(docs), keptRaw = save(kept);
    const docsReceipt = writer.setting(project, "knowledge.gate." + docs.mex.id);
    writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)")
      .run(project, ENTRIES_KEY, JSON.stringify({ head: "e".repeat(40), version: ENTRIES_VERSION + 1, complete: false }));
    const parent = join(writer.location.home, "projects", project);
    const snapshot = store.snapshotNotes(writer, project);
    const id = "a".repeat(24);
    renameSync(dir, join(parent, `.notes-backup-${id}`));
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({
      version: 1, id, before: snapshot.digest, after: snapshot.digest, hadNotes: true,
    }));
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(read(docs.mex.id).equals(Buffer.from(docsRaw))).toBe(true);
    expect(read(kept.mex.id).equals(Buffer.from(keptRaw))).toBe(true);
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toBe(docsReceipt);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("active");
    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, ENTRIES_KEY);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
    expect(text(kept.mex.id)).toBe(keptRaw);
  });

  it("recovers a committed retirement after a valid neighbor edit and keeps copies", () => {
    const docs = template(), finish = history(), note = entry("mx_notekeep01", {}, "Keep fixture names short.");
    save(docs); save(note, false);
    const finishRaw = save(finish);
    const retiredFinish = serializeEntry({
      ...finish, mex: { ...finish.mex, status: "retired", retired: { ...UNSUPPORTED_RETIREMENT, at: "2026-12-30" } },
    });
    writeFileSync(join(dir, finish.mex.id + ".md"), retiredFinish);
    const originalPublish = store.publishNotes;
    vi.spyOn(store, "publishNotes").mockImplementation((...args) => {
      const options = args[5] ?? {};
      expect(options.recoveryTargets).toEqual(expect.arrayContaining([docs.mex.id, finish.mex.id]));
      expect(options.recoveryTargets).toHaveLength(2);
      return originalPublish(args[0], args[1], args[2], args[3], args[4], {
        ...options, step: phase => { if (phase === "committed") throw new Error("interruption"); },
      });
    });
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(2);
    expect(parseEntry(text(docs.mex.id)).mex.status).toBe("retired");
    expect(text(finish.mex.id)).toBe(retiredFinish);
    expect(receipt(docs.mex.id)?.hash).toBe(hash(text(docs.mex.id)));
    expect(receipt(finish.mex.id)?.hash).toBe(hash(retiredFinish));
    const parent = join(writer.location.home, "projects", project);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    const id = readFileSync(join(parent, "notes.revision"), "utf8");
    const edited = serializeEntry({ ...note, text: "A later unrelated edit." });
    writeFileSync(join(dir, note.mex.id + ".md"), edited);
    vi.restoreAllMocks();
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
    expect(text(note.mex.id)).toBe(edited);
    expect(text(docs.mex.id)).not.toBe(serializeEntry(docs));
    expect(text(finish.mex.id)).toBe(retiredFinish);
    expect(existsSync(join(parent, `.notes-backup-${id}`))).toBe(true);
    expect(existsSync(join(parent, `.notes-bytes-${id}`))).toBe(true);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(finishRaw).not.toBe(retiredFinish);
  });

  function pendingManifest(parent: string): { path: string; value: { proof?: string; bytes?: string; id: string } } {
    const pending = join(parent, "notes.pending");
    let path = pending;
    try {
      const names = readdirSync(pending);
      if (names.length === 1 && /^[a-f0-9]{24}$/u.test(names[0]!)) path = join(pending, names[0]!);
    } catch { /* file marker */ }
    return { path, value: JSON.parse(readFileSync(path, "utf8")) as { proof?: string; bytes?: string; id: string } };
  }

  it("fails closed when a committed retirement marker loses proof and notes are replaced with the same bytes", () => {
    const docs = template(), note = entry("mx_notekeep01", {}, "Keep fixture names short.");
    save(docs); save(note, false);
    const originalPublish = store.publishNotes;
    vi.spyOn(store, "publishNotes").mockImplementation((...args) => {
      const options = args[5] ?? {};
      return originalPublish(args[0], args[1], args[2], args[3], args[4], {
        ...options, step: phase => { if (phase === "committed") throw new Error("interruption"); },
      });
    });
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    const parent = join(writer.location.home, "projects", project);
    const pending = pendingManifest(parent);
    expect(pending.value.proof).toMatch(/^[a-f0-9]{64}$/u);
    const proof = writer.setting(project, "knowledge.recovery");
    expect(proof).toBeTruthy();
    expect(JSON.parse(proof!).id).toBe(pending.value.id);
    const { proof: _proof, ...stripped } = pending.value;
    writeFileSync(pending.path, JSON.stringify(stripped));
    const live = read(docs.mex.id);
    const neighbor = read(note.mex.id);
    const replaced = join(parent, "notes.replaced");
    renameSync(dir, replaced);
    mkdirSync(dir);
    for (const name of readdirSync(replaced)) writeFileSync(join(dir, name), readFileSync(join(replaced, name)));
    vi.restoreAllMocks();
    expect(() => store.recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(pendingManifest(parent).value).toEqual(stripped);
    expect(read(docs.mex.id).equals(live)).toBe(true);
    expect(read(note.mex.id).equals(neighbor)).toBe(true);
    expect(existsSync(join(parent, `.notes-backup-${pending.value.id}`))).toBe(true);
    expect(existsSync(join(parent, `.notes-bytes-${pending.value.id}`))).toBe(true);
    expect(writer.setting(project, "knowledge.recovery")).toBe(proof);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(0);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(existsSync(join(parent, `.notes-backup-${pending.value.id}`))).toBe(true);
    expect(existsSync(join(parent, `.notes-bytes-${pending.value.id}`))).toBe(true);
  });

  it("still recovers a generic publication when leftover recovery proof refers to another id", () => {
    const docs = template();
    save(docs);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    const leftover = writer.setting(project, "knowledge.recovery");
    expect(leftover).toBeTruthy();
    const leftoverId = JSON.parse(leftover!).id as string;
    const note = entry("mx_notekeep01", {}, "Keep fixture names short.");
    save(note, false);
    const parent = join(writer.location.home, "projects", project);
    const before = store.snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set(note.mex.id, serializeEntry({ ...note, text: "Updated fixture note." }));
    store.publishNotes(writer, project, before, files, () => {}, {
      step: phase => { if (phase === "committed") throw new Error("interruption"); },
    });
    const pending = pendingManifest(parent);
    expect(pending.value.proof).toBeUndefined();
    expect(pending.value.id).not.toBe(leftoverId);
    expect(store.recoverNotes(writer, project)).toBe(true);
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
    expect(text(note.mex.id)).toBe(serializeEntry({ ...note, text: "Updated fixture note." }));
    expect(writer.setting(project, "knowledge.recovery")).toBe(leftover);
  });

  it("still recovers a legacy committed v1 marker when leftover recovery proof refers to another id", () => {
    const docs = template(), kept = marker();
    const docsRaw = save(docs), keptRaw = save(kept);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    const leftover = writer.setting(project, "knowledge.recovery");
    expect(leftover).toBeTruthy();
    const leftoverId = JSON.parse(leftover!).id as string;
    const parent = join(writer.location.home, "projects", project);
    const snapshot = store.snapshotNotes(writer, project);
    const id = "f".repeat(24);
    expect(id).not.toBe(leftoverId);
    const backup = join(parent, `.notes-backup-${id}`);
    renameSync(dir, backup);
    mkdirSync(dir);
    writeFileSync(join(dir, docs.mex.id + ".md"), readFileSync(join(backup, docs.mex.id + ".md")));
    writeFileSync(join(dir, kept.mex.id + ".md"), readFileSync(join(backup, kept.mex.id + ".md")));
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({
      version: 1, id, before: snapshot.digest, after: snapshot.digest, hadNotes: true,
    }));
    writeFileSync(join(parent, "notes.revision"), id);
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
      .run(project, "learning.publication", id);
    expect(existsSync(join(parent, `.notes-bytes-${id}`))).toBe(false);
    expect(store.recoverNotes(writer, project)).toBe(true);
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
    expect(read(docs.mex.id).equals(readFileSync(join(backup, docs.mex.id + ".md")))).toBe(true);
    expect(text(kept.mex.id)).toBe(keptRaw);
    expect(existsSync(backup)).toBe(true);
    expect(writer.setting(project, "knowledge.recovery")).toBe(leftover);
    expect(docsRaw).not.toBe(text(docs.mex.id));
  });
});

describe("gate withholding of unsupported inferences", () => {
  it("drops a revived unsupported proposal and keeps a retired id retired", async () => {
    const docs = template();
    save(docs);
    expect(retireUnsupportedInferences(writer, project, checkout, undefined, now)).toBe(1);
    const retired = text(docs.mex.id);
    writer.close();
    const proposal: Proposal = {
      producer: "code-facts", id: docs.mex.id, kind: "procedure", text: docs.text, model: "none",
      source: { type: "docs", ref: docs.mex.source.ref }, anchors: { scope: ["**"], when: docs.mex.when },
      checks: [{ kind: "quote", role: "complete", target: { file: docs.mex.source.ref, exact: "Update CHANGELOG.md", prefix: "", suffix: "" }, saw: { hash: FAKE } }],
    };
    expect(await propose([proposal], context())).toMatchObject([{ status: "dropped", reason: "forgotten" }]);
    expect(text(docs.mex.id)).toBe(retired);
    writer = openRecord({ projectPath: checkout, home, create: true });
  });

  it("leaves unsupported notes and rich receipts for custom repair after a full code-facts refresh", async () => {
    const docs = template(), stale = marker();
    const before = save(docs), receiptBefore = writer.setting(project, "knowledge.gate." + docs.mex.id);
    save(stale);
    writer.close();
    await propose([], { ...context(), sweep: { producer: "code-facts" } });
    expect(text(docs.mex.id)).toBe(before);
    writer = openRecord({ projectPath: checkout, home, create: true });
    expect(writer.setting(project, "knowledge.gate." + docs.mex.id)).toBe(receiptBefore);
    expect(parseEntry(text(stale.mex.id)).mex.status).toBe("retired");
    await refreshKnowledgeChecks(writer, project, checkout);
    expect(parseEntry(text(docs.mex.id)).mex).toMatchObject({ status: "retired", retired: UNSUPPORTED_RETIREMENT });
    expect(receipt(docs.mex.id)).toMatchObject({ hash: hash(text(docs.mex.id)), evidence: ["original"], extra: "keep" });
  });

  it("lets an explicit same-target rule save while an unsupported claim is still on disk", async () => {
    const stale = history();
    save(stale, false);
    expect(isUnsupportedInference(stale)).toBe(true);
    writer.close();
    const next: Proposal = {
      producer: "code-facts", key: "generated\nmarker\nout/api.ts", kind: "pitfall", model: "none",
      text: "`out/api.ts` is generated (it carries a \"DO NOT EDIT\" header).",
      source: { type: "mined", ref: "out/api.ts" }, anchors: { scope: ["out/api.ts"] },
      checks: [{ kind: "source", role: "complete", target: { file: "out/api.ts" } }],
    };
    const result = await propose([next], context());
    expect(result[0]).toMatchObject({ status: "accepted", change: "new" });
    expect(parseEntry(text(stale.mex.id)).mex.status).toBe("active");
    expect(parseEntry(text(producerEntryId("code-facts", next.key!))).mex.status).toBe("active");
    writer = openRecord({ projectPath: checkout, home, create: true });
  });
});
