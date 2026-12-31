import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRecord } from "../../record/index.js";
import { serializeEntry } from "../entry.js";
import { publishNotes, recoverNotes, snapshotNotes } from "../personal-store.js";
import { entry } from "./fixtures.js";

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

let scratch: string, checkout: string, home: string, project: string, parent: string, dir: string, writer: ReturnType<typeof openRecord>;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "mex-personal-store-")));
  checkout = join(scratch, "repo");
  home = join(scratch, "home");
  mkdirSync(checkout);
  writer = openRecord({ projectPath: checkout, home, create: true });
  project = writer.checkout(checkout)!.project_id;
  parent = join(writer.location.home, "projects", project);
  dir = join(parent, "notes");
  mkdirSync(dir, { recursive: true });
});
afterEach(() => {
  writer.close();
  rmSync(scratch, { recursive: true, force: true });
});

const raw = (id: string, text: string) => serializeEntry(entry(id, {}, text));
const pathOf = (id: string) => join(dir, `${id}.md`);
const bytes = (id: string) => readFileSync(pathOf(id));
function save(id: string, text: string, bom = false) {
  const content = raw(id, text);
  writeFileSync(pathOf(id), bom ? Buffer.concat([BOM, Buffer.from(content)]) : content);
  return content;
}

describe("personal note publication", () => {
  it("preserves BOM bytes on unchanged notes while publishing a replacement", () => {
    const kept = save("mx_keepbom1", "Keep the original BOM bytes.", true);
    save("mx_change01", "Original claim.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set("mx_change01", raw("mx_change01", "Replacement claim."));
    publishNotes(writer, project, before, files, () => {});
    expect(bytes("mx_keepbom1").equals(Buffer.concat([BOM, Buffer.from(kept)]))).toBe(true);
    expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe(raw("mx_change01", "Replacement claim."));
    expect(snapshotNotes(writer, project).digest).not.toBe(before.digest);
  });

  it.each(["bom", "text"] as const)("rejects a prepared %s edit on the note being replaced", kind => {
    save("mx_change01", "Original claim.");
    save("mx_keepnote", "Leave this note alone.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set("mx_change01", raw("mx_change01", "Replacement claim."));
    const original = bytes("mx_change01");
    const edited = kind === "bom" ? Buffer.concat([BOM, original]) : Buffer.from(raw("mx_change01", "A concurrent rewrite."));
    expect(() => publishNotes(writer, project, before, files, () => {}, {
      step: phase => { if (phase === "prepared") writeFileSync(pathOf("mx_change01"), edited); },
    })).toThrow(/changed/);
    expect(bytes("mx_change01").equals(edited)).toBe(true);
    expect(readFileSync(pathOf("mx_keepnote"), "utf8")).toBe(raw("mx_keepnote", "Leave this note alone."));
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
  });

  it("restores a concurrent original when the backup no longer matches every revision", () => {
    save("mx_change01", "Original claim.");
    save("mx_keepbom1", "Unchanged neighbour.", true);
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set("mx_change01", raw("mx_change01", "Replacement claim."));
    const neighbour = bytes("mx_keepbom1");
    expect(() => publishNotes(writer, project, before, files, () => {}, {
      step: phase => {
        if (phase !== "backed-up") return;
        const backup = readdirSync(parent).find(name => name.startsWith(".notes-backup-"))!;
        writeFileSync(join(parent, backup, "mx_keepbom1.md"), Buffer.concat([neighbour, Buffer.from("\n")]));
      },
    })).toThrow(/changed/);
    expect(bytes("mx_change01").equals(Buffer.from(raw("mx_change01", "Original claim.")))).toBe(true);
    expect(bytes("mx_keepbom1").equals(Buffer.concat([neighbour, Buffer.from("\n")]))).toBe(true);
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
  });

  it("rolls back injected publication failures and recovers old pending records", () => {
    save("mx_change01", "Original notes.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set("mx_change01", raw("mx_change01", "Replacement notes."));
    expect(() => publishNotes(writer, project, before, files, () => { writer.db.prepare("INSERT INTO settings VALUES(?, 'test-receipt','yes')").run(project); }, {
      step: phase => { if (phase === "backed-up") throw new Error("injected"); },
    })).toThrow("injected");
    expect(snapshotNotes(writer, project).digest).toBe(before.digest);
    expect(writer.setting(project, "test-receipt")).toBeUndefined();

    const id = "a".repeat(24), stage = join(parent, `.notes-stage-${id}`), backup = join(parent, `.notes-backup-${id}`);
    mkdirSync(stage);
    writeFileSync(join(stage, "mx_another0.md"), raw("mx_another0", "New note."));
    renameSync(dir, backup); renameSync(stage, dir);
    const after = snapshotNotes(writer, project);
    renameSync(dir, stage); renameSync(backup, dir);
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({ version: 1, id, before: before.digest, after: after.digest, hadNotes: true }));
    writeFileSync(join(parent, "notes.revision"), id);
    renameSync(dir, backup);
    recoverNotes(writer, project);
    expect(snapshotNotes(writer, project).digest).toBe(before.digest);
    expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe(raw("mx_change01", "Original notes."));
  });

  it("recovers a BOM note from an old publication and keeps a byte-changed backup", () => {
    const original = save("mx_keepbom1", "BOM notes survive recovery.", true);
    const before = snapshotNotes(writer, project);
    const id = "b".repeat(24);
    renameSync(dir, join(parent, `.notes-backup-${id}`));
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({ version: 1, id, before: before.digest, after: before.digest, hadNotes: true }));
    recoverNotes(writer, project);
    expect(bytes("mx_keepbom1").equals(Buffer.concat([BOM, Buffer.from(original)]))).toBe(true);

    const snapshot = snapshotNotes(writer, project);
    publishNotes(writer, project, snapshot, new Map(snapshot.files), () => {}, { step: phase => { if (phase === "committed") throw new Error("interruption"); } });
    const backup = readdirSync(parent).find(name => name.startsWith(".notes-backup-"));
    expect(backup).toBeDefined();
    const backupFile = join(parent, backup!, "mx_keepbom1.md");
    const changed = Buffer.from(original);
    writeFileSync(backupFile, changed);
    recoverNotes(writer, project);
    expect(bytes("mx_keepbom1").equals(Buffer.concat([BOM, Buffer.from(original)]))).toBe(true);
    expect(existsSync(backupFile)).toBe(true);
    expect(readFileSync(backupFile).equals(changed)).toBe(true);
  });

  it("rejects a backed-up BOM edit of the staged replacement", () => {
    save("mx_change01", "Original claim.");
    save("mx_keepbom1", "Unchanged neighbour.", true);
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set("mx_change01", raw("mx_change01", "Replacement claim."));
    const original = bytes("mx_change01");
    const neighbour = bytes("mx_keepbom1");
    expect(() => publishNotes(writer, project, before, files, () => {}, {
      step: phase => {
        if (phase !== "backed-up") return;
        const stage = readdirSync(parent).find(name => name.startsWith(".notes-stage-"))!;
        const staged = join(parent, stage, "mx_change01.md");
        writeFileSync(staged, Buffer.concat([BOM, readFileSync(staged)]));
      },
    })).toThrow(/changed/);
    expect(bytes("mx_change01").equals(original)).toBe(true);
    expect(bytes("mx_keepbom1").equals(neighbour)).toBe(true);
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
  });

  it("recovers a BOM note from an old exact-byte journal", () => {
    const original = save("mx_keepbom1", "BOM notes survive an older journal.", true);
    const before = snapshotNotes(writer, project);
    const rawBytes = bytes("mx_keepbom1");
    const revision = createHash("sha256").update(rawBytes).digest("hex");
    const exact = createHash("sha256").update(JSON.stringify([["mx_keepbom1", revision]])).digest("hex");
    const id = "d".repeat(24);
    renameSync(dir, join(parent, `.notes-backup-${id}`));
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({ version: 1, id, before: before.digest, after: before.digest, hadNotes: true }));
    writeFileSync(join(parent, `.notes-bytes-${id}`), JSON.stringify({
      version: 1, id, before: exact, after: exact,
      filesBefore: { mx_keepbom1: revision }, filesAfter: { mx_keepbom1: revision },
      bomBefore: { mx_keepbom1: rawBytes.toString("base64") }, bomAfter: { mx_keepbom1: rawBytes.toString("base64") },
    }));
    recoverNotes(writer, project);
    expect(bytes("mx_keepbom1").equals(Buffer.concat([BOM, Buffer.from(original)]))).toBe(true);
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
  });

  it("keeps copies when recovery metadata cannot prove the original bytes", () => {
    save("mx_keepbom1", "BOM notes stay recoverable.", true);
    const before = snapshotNotes(writer, project);
    const id = "c".repeat(24);
    renameSync(dir, join(parent, `.notes-backup-${id}`));
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({ version: 1, id, before: before.digest, after: before.digest, hadNotes: true }));
    writeFileSync(join(parent, `.notes-bytes-${id}`), "{not-json");
    expect(() => recoverNotes(writer, project)).toThrow(/invalid|kept/i);
    expect(existsSync(join(parent, `.notes-backup-${id}`, "mx_keepbom1.md"))).toBe(true);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
  });

  it("counts staged BOM bytes against the consolidation limit", () => {
    const kept = save("mx_change01", "Original claim.");
    save("mx_keepbom1", "€".repeat(64), true);
    const latest = snapshotNotes(writer, project);
    const next = new Map(latest.files);
    const grown = raw("mx_change01", "Original claim. grown");
    next.set("mx_change01", grown);
    const live = bytes("mx_change01").length + bytes("mx_keepbom1").length;
    const staged = Buffer.byteLength(grown) + bytes("mx_keepbom1").length;
    const bound = live + Buffer.byteLength(grown) - Buffer.byteLength(kept) - 1;
    expect(staged).toBeGreaterThan(bound);
    expect(staged - BOM.length).toBeLessThanOrEqual(bound);
    expect(() => publishNotes(writer, project, latest, next, () => {}, { scanBytes: bound })).toThrow(/limit|exceed/i);
    expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe(kept);
    expect(bytes("mx_keepbom1").subarray(0, 3).equals(BOM)).toBe(true);
  });

  it.each(["truncated", "yaml"] as const)("preserves the live notes path after a backed-up %s original", kind => {
    save("mx_change01", "Original claim.");
    save("mx_keepbom1", "Unchanged neighbour.", true);
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set("mx_change01", raw("mx_change01", "Replacement claim."));
    const neighbour = bytes("mx_keepbom1");
    expect(() => publishNotes(writer, project, before, files, () => {}, {
      step: phase => {
        if (phase !== "backed-up") return;
        const backup = readdirSync(parent).find(name => name.startsWith(".notes-backup-"))!;
        const target = join(parent, backup, "mx_change01.md");
        if (kind === "truncated") truncateSync(target, 12);
        else writeFileSync(target, "::: not yaml\n");
      },
    })).toThrow();
    expect(existsSync(dir)).toBe(true);
    if (kind === "truncated") expect(bytes("mx_change01").length).toBe(12);
    else expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe("::: not yaml\n");
    expect(bytes("mx_keepbom1").equals(neighbour)).toBe(true);
  });

  it("does not overwrite a replacement notes directory after a truncated backup", () => {
    save("mx_change01", "Original claim.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set("mx_change01", raw("mx_change01", "Replacement claim."));
    const replacement = raw("mx_change01", "A concurrent replacement.");
    expect(() => publishNotes(writer, project, before, files, () => {}, {
      step: phase => {
        if (phase !== "backed-up") return;
        const backup = readdirSync(parent).find(name => name.startsWith(".notes-backup-"))!;
        truncateSync(join(parent, backup, "mx_change01.md"), 12);
        mkdirSync(dir);
        writeFileSync(pathOf("mx_change01"), replacement);
      },
    })).toThrow();
    expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe(replacement);
    const backup = readdirSync(parent).find(name => name.startsWith(".notes-backup-"));
    expect(backup).toBeDefined();
    expect(readFileSync(join(parent, backup!, "mx_change01.md")).length).toBe(12);
  });

  it("keeps an edited staged copy when exclusive creation no longer matches", () => {
    save("mx_change01", "Original claim.");
    const before = snapshotNotes(writer, project);
    const next = new Map(before.files);
    next.set("mx_change01", raw("mx_change01", "Replacement claim."));
    const edited = raw("mx_change01", "A concurrent stage edit.");
    expect(() => publishNotes(writer, project, before, next, () => {}, {
      step: phase => {
        if (phase !== "staged") return;
        const stage = readdirSync(parent).find(name => name.startsWith(".notes-stage-"))!;
        writeFileSync(join(parent, stage, "mx_change01.md"), edited);
      },
    })).toThrow(/changed/);
    expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe(raw("mx_change01", "Original claim."));
    const stage = readdirSync(parent).find(name => name.startsWith(".notes-stage-"));
    expect(stage).toBeDefined();
    expect(readFileSync(join(parent, stage!, "mx_change01.md"), "utf8")).toBe(edited);
  });
});

describe("committed retirement recovery proof", () => {
  const target = "mx_change01", neighbor = "mx_keepnote";
  function publishInterrupted(recoveryTargets?: readonly string[]) {
    save(target, "Original claim.");
    save(neighbor, "Leave this note alone.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set(target, raw(target, "Replacement claim."));
    publishNotes(writer, project, before, files, () => {}, {
      recoveryTargets,
      step: phase => { if (phase === "committed") throw new Error("interruption"); },
    });
    const id = readFileSync(join(parent, "notes.revision"), "utf8");
    return { id, backup: join(parent, `.notes-backup-${id}`), journal: join(parent, `.notes-bytes-${id}`) };
  }

  it("clears a committed marker after a valid neighbor edit and keeps copies across repeated recovery", () => {
    const published = publishInterrupted([target]);
    const edited = raw(neighbor, "A later unrelated edit.");
    writeFileSync(pathOf(neighbor), edited);
    expect(recoverNotes(writer, project)).toBe(true);
    expect(recoverNotes(writer, project)).toBe(false);
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
    expect(readFileSync(pathOf(target), "utf8")).toBe(raw(target, "Replacement claim."));
    expect(readFileSync(pathOf(neighbor), "utf8")).toBe(edited);
    expect(existsSync(published.backup)).toBe(true);
    expect(existsSync(published.journal)).toBe(true);
    expect(snapshotNotes(writer, project).files.get(neighbor)).toBe(edited);
  });

  it("keeps exact recovery when a later publisher omits recovery targets", () => {
    publishInterrupted();
    writeFileSync(pathOf(neighbor), raw(neighbor, "A later unrelated edit."));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(readFileSync(pathOf(target), "utf8")).toBe(raw(target, "Replacement claim."));
  });

  it("fails closed when the notes directory is replaced even if targets are recreated", () => {
    const published = publishInterrupted([target]);
    const replaced = join(parent, "notes.replaced");
    renameSync(dir, replaced);
    mkdirSync(dir);
    for (const name of readdirSync(replaced)) writeFileSync(join(dir, name), readFileSync(join(replaced, name)));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(readFileSync(pathOf(target), "utf8")).toBe(raw(target, "Replacement claim."));
    expect(existsSync(published.backup)).toBe(true);
    expect(existsSync(published.journal)).toBe(true);
  });

  it("fails closed when the recovery proof is missing after a neighbor edit", () => {
    const published = publishInterrupted([target]);
    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, "knowledge.recovery");
    writeFileSync(pathOf(neighbor), raw(neighbor, "A later unrelated edit."));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(existsSync(published.backup)).toBe(true);
    expect(existsSync(published.journal)).toBe(true);
  });

  it.each(["text", "bom"] as const)("fails closed when a protected target changes by %s", kind => {
    const published = publishInterrupted([target]);
    const current = bytes(target);
    writeFileSync(pathOf(target), kind === "bom" ? Buffer.concat([BOM, current]) : raw(target, "A later target rewrite."));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(existsSync(published.backup)).toBe(true);
    expect(readFileSync(pathOf(neighbor), "utf8")).toBe(raw(neighbor, "Leave this note alone."));
  });

  it("fails closed on a missing or new unrelated note or a malformed neighbor", () => {
    publishInterrupted([target]);
    rmSync(pathOf(neighbor));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);

    save(neighbor, "Leave this note alone.");
    writeFileSync(pathOf("mx_brandnew1"), raw("mx_brandnew1", "A new unrelated note."));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    rmSync(pathOf("mx_brandnew1"));

    writeFileSync(pathOf(neighbor), "::: not yaml\n");
    expect(() => recoverNotes(writer, project)).toThrow();
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
  });

  it("fails closed when the committed journal is absent after a neighbor edit", () => {
    const published = publishInterrupted([target]);
    rmSync(published.journal);
    writeFileSync(pathOf(neighbor), raw(neighbor, "A later unrelated edit."));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(existsSync(published.backup)).toBe(true);
  });

  it("fails closed on an interrupted uncommitted swap even after a neighbor edit", () => {
    save(target, "Original claim.");
    save(neighbor, "Leave this note alone.");
    const before = snapshotNotes(writer, project);
    const id = "e".repeat(24), stage = join(parent, `.notes-stage-${id}`), backup = join(parent, `.notes-backup-${id}`);
    mkdirSync(stage);
    writeFileSync(join(stage, `${target}.md`), raw(target, "Replacement claim."));
    writeFileSync(join(stage, `${neighbor}.md`), raw(neighbor, "Leave this note alone."));
    renameSync(dir, backup); renameSync(stage, dir);
    const after = snapshotNotes(writer, project);
    renameSync(dir, stage); renameSync(backup, dir);
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({ version: 1, id, before: before.digest, after: after.digest, hadNotes: true }));
    writeFileSync(join(parent, "notes.revision"), id);
    renameSync(dir, backup); renameSync(stage, dir);
    writeFileSync(pathOf(neighbor), raw(neighbor, "A later unrelated edit."));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept|unexpected/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(readFileSync(pathOf(target), "utf8")).toBe(raw(target, "Replacement claim."));
    expect(existsSync(backup)).toBe(true);
  });

  it("fails closed when a committed journal is missing after a BOM-only edit", () => {
    save(target, "Original claim.");
    save(neighbor, "Leave this note alone.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set(target, raw(target, "Replacement claim."));
    publishNotes(writer, project, before, files, () => {}, {
      step: phase => { if (phase === "committed") throw new Error("interruption"); },
    });
    const id = readFileSync(join(parent, "notes.revision"), "utf8");
    rmSync(join(parent, `.notes-bytes-${id}`));
    writeFileSync(pathOf(target), Buffer.concat([BOM, bytes(target)]));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(existsSync(join(parent, `.notes-backup-${id}`))).toBe(true);
    expect(bytes(target).subarray(0, 3).equals(BOM)).toBe(true);
  });

  it.each(["truncated", "empty"] as const)("fails closed when the recovery proof is %s", kind => {
    const published = publishInterrupted([target]);
    const pending = JSON.parse(readFileSync(join(parent, "notes.pending"), "utf8")) as { proof: string };
    if (kind === "truncated") {
      writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)")
        .run(project, "knowledge.recovery", '{"version":1,"id":"' + published.id + '"');
    } else {
      const stored = JSON.parse(writer.setting(project, "knowledge.recovery")!) as { targets: Record<string, string> };
      stored.targets = {};
      const raw = JSON.stringify(stored);
      writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)").run(project, "knowledge.recovery", raw);
      pending.proof = createHash("sha256").update(raw).digest("hex");
      writeFileSync(join(parent, "notes.pending"), JSON.stringify(pending));
    }
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept|invalid/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(existsSync(published.backup)).toBe(true);
    expect(existsSync(published.journal)).toBe(true);
  });

  it("rejects empty recovery targets, missing notes and added notes", () => {
    save(target, "Original claim.");
    save(neighbor, "Leave this note alone.");
    const before = snapshotNotes(writer, project);
    const replacement = new Map(before.files);
    replacement.set(target, raw(target, "Replacement claim."));
    expect(() => publishNotes(writer, project, before, replacement, () => {}, { recoveryTargets: [] })).toThrow(/changed/);
    const missing = new Map(replacement);
    missing.delete(neighbor);
    expect(() => publishNotes(writer, project, before, missing, () => {}, { recoveryTargets: [target] })).toThrow(/changed/);
    const added = new Map(replacement);
    added.set("mx_brandnew1", raw("mx_brandnew1", "A new unrelated note."));
    expect(() => publishNotes(writer, project, before, added, () => {}, { recoveryTargets: [target, "mx_brandnew1"] })).toThrow(/changed/);
    expect(readFileSync(pathOf(target), "utf8")).toBe(raw(target, "Original claim."));
    expect(readFileSync(pathOf(neighbor), "utf8")).toBe(raw(neighbor, "Leave this note alone."));
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
  });

  it("keeps a substituted stage directory after an identical-byte replacement", () => {
    save(target, "Original claim.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set(target, raw(target, "Replacement claim."));
    expect(() => publishNotes(writer, project, before, files, () => {}, {
      recoveryTargets: [target],
      step: phase => {
        if (phase !== "staged") return;
        const stage = readdirSync(parent).find(name => name.startsWith(".notes-stage-"))!;
        const owned = join(parent, stage);
        const replaced = join(parent, `${stage}.replaced`);
        renameSync(owned, replaced);
        mkdirSync(owned);
        for (const name of readdirSync(replaced)) writeFileSync(join(owned, name), readFileSync(join(replaced, name)));
      },
    })).toThrow(/changed/);
    expect(readFileSync(pathOf(target), "utf8")).toBe(raw(target, "Original claim."));
    const stage = readdirSync(parent).find(name => name.startsWith(".notes-stage-") && !name.endsWith(".replaced"));
    expect(stage).toBeDefined();
    expect(readFileSync(join(parent, stage!, `${target}.md`), "utf8")).toBe(raw(target, "Replacement claim."));
  });

  it("cleans a locked retirement publication immediately and keeps copies after a substituted notes directory", () => {
    save(target, "Original claim.");
    save(neighbor, "Leave this note alone.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set(target, raw(target, "Replacement claim."));
    writer.db.exec("BEGIN IMMEDIATE");
    publishNotes(writer, project, before, files, () => {}, { locked: true, recoveryTargets: [target] });
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
    expect(readdirSync(parent).some(name => name.startsWith(".notes-backup-"))).toBe(false);
    expect(readFileSync(pathOf(target), "utf8")).toBe(raw(target, "Replacement claim."));

    const latest = snapshotNotes(writer, project);
    const next = new Map(latest.files);
    next.set(target, raw(target, "Second replacement."));
    writer.db.exec("BEGIN IMMEDIATE");
    publishNotes(writer, project, latest, next, () => {}, {
      locked: true, recoveryTargets: [target],
      step: phase => {
        if (phase !== "committed") return;
        const replaced = join(parent, "notes.replaced");
        renameSync(dir, replaced);
        mkdirSync(dir);
        for (const name of readdirSync(replaced)) writeFileSync(join(dir, name), readFileSync(join(replaced, name)));
      },
    });
    const id = readFileSync(join(parent, "notes.revision"), "utf8");
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(existsSync(join(parent, `.notes-backup-${id}`))).toBe(true);
    expect(existsSync(join(parent, `.notes-bytes-${id}`))).toBe(true);
    expect(readFileSync(pathOf(target), "utf8")).toBe(raw(target, "Second replacement."));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(existsSync(join(parent, `.notes-backup-${id}`))).toBe(true);
  });
});

describe("legacy committed publication recovery", () => {
  function interruptLegacyCommitted() {
    const original = save("mx_change01", "Original notes.");
    const before = snapshotNotes(writer, project);
    const id = "f".repeat(24), backup = join(parent, `.notes-backup-${id}`);
    renameSync(dir, backup);
    mkdirSync(dir);
    writeFileSync(pathOf("mx_change01"), raw("mx_change01", "Replacement notes."));
    const after = snapshotNotes(writer, project);
    writeFileSync(join(parent, "notes.pending"), JSON.stringify({
      version: 1, id, before: before.digest, after: after.digest, hadNotes: true,
    }));
    writeFileSync(join(parent, "notes.revision"), id);
    writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
      .run(project, "learning.publication", id);
    return { original, after, backup, id };
  }

  it("clears a legacy committed v1 marker when live notes still match and keeps the backup", () => {
    const published = interruptLegacyCommitted();
    expect(existsSync(join(parent, `.notes-bytes-${published.id}`))).toBe(false);
    expect(JSON.parse(readFileSync(join(parent, "notes.pending"), "utf8"))).toEqual({
      version: 1, id: published.id, before: expect.any(String), after: published.after.digest, hadNotes: true,
    });
    expect(recoverNotes(writer, project)).toBe(true);
    expect(existsSync(join(parent, "notes.pending"))).toBe(false);
    expect(snapshotNotes(writer, project).digest).toBe(published.after.digest);
    expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe(raw("mx_change01", "Replacement notes."));
    expect(existsSync(published.backup)).toBe(true);
    expect(readFileSync(join(published.backup, "mx_change01.md"), "utf8")).toBe(published.original);
  });

  it("keeps a legacy committed v1 marker when live notes changed after publication", () => {
    const published = interruptLegacyCommitted();
    writeFileSync(pathOf("mx_change01"), raw("mx_change01", "Changed after commit."));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe(raw("mx_change01", "Changed after commit."));
    expect(existsSync(published.backup)).toBe(true);
    expect(existsSync(join(parent, `.notes-bytes-${published.id}`))).toBe(false);
  });

  it("binds a new publication journal in the pending manifest and fails closed without it", () => {
    save("mx_change01", "Original claim.");
    const before = snapshotNotes(writer, project);
    const files = new Map(before.files);
    files.set("mx_change01", raw("mx_change01", "Replacement claim."));
    publishNotes(writer, project, before, files, () => {}, {
      step: phase => { if (phase === "committed") throw new Error("interruption"); },
    });
    const id = readFileSync(join(parent, "notes.revision"), "utf8");
    const pending = JSON.parse(readFileSync(join(parent, "notes.pending"), "utf8")) as { version: number; bytes?: string };
    const journal = readFileSync(join(parent, `.notes-bytes-${id}`), "utf8");
    expect(pending.version).toBe(1);
    expect(pending.bytes).toBe(createHash("sha256").update(journal).digest("hex"));
    rmSync(join(parent, `.notes-bytes-${id}`));
    expect(() => recoverNotes(writer, project)).toThrow(/changed|kept/i);
    expect(existsSync(join(parent, "notes.pending"))).toBe(true);
    expect(readFileSync(pathOf("mx_change01"), "utf8")).toBe(raw("mx_change01", "Replacement claim."));
    expect(existsSync(join(parent, `.notes-backup-${id}`))).toBe(true);
  });
});
