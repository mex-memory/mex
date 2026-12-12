import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backup, DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { lockRecordAccess, RECORD_SIDECARS, restoreMarker } from "../access.js";
import { BACKUP_DIRECTORY, lastRecordBackupAttempt, listRecordBackups, runRecordBackup } from "../backups.js";
import { recordDatabaseHealth } from "../health.js";
import { HOOK_CHECKOUTS_DIRECTORY } from "../hook-checkouts.js";
import { openRecord, openRecordReadOnly, type RecordWriter } from "../index.js";
import { restoreRecordBackup } from "../restore.js";

const day = "2026-12-11";
let home: string;
let writer: RecordWriter;
const copies = () => join(home, BACKUP_DIRECTORY);
const copyPath = () => join(copies(), `${day}.db`);
const live = () => join(home, "record.db");
const accessPath = () => join(home, ".record-access");
const options = () => ({ home, now: new Date(day) });

function setValue(value: string) {
  writer.db.prepare("INSERT OR REPLACE INTO settings VALUES('backup','value',?)").run(value);
}

function interruptRestore(requestId: string) {
  const recovery = join(home, "record-recovery", `${day}-${requestId}`);
  mkdirSync(recovery, { recursive: true, mode: 0o700 });
  const staged = join(recovery, "replacement.db");
  copyFileSync(copyPath(), staged);
  if (process.platform !== "win32") chmodSync(staged, 0o600);
  const { dev, ino } = lstatSync(staged, { bigint: true });
  writeFileSync(restoreMarker(live()), `${day} ${requestId} ${dev}:${ino}\n`, { mode: 0o600 });
  return { recovery, staged };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mex-backup-"));
  writer = openRecord({ home, isNetwork: () => false });
  setValue("before");
});
afterEach(() => {
  writer.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("daily record copies", () => {
  it("copies and checks an older record without creating its access lock", async () => {
    writer.close();
    unlinkSync(accessPath());
    expect(recordDatabaseHealth({ home })).toEqual({ readable: true });
    expect(await runRecordBackup(options())).toBe("created");
    expect(existsSync(accessPath())).toBe(false);
  });

  it("makes a standalone copy of committed WAL data and claims the day once", async () => {
    expect(statSync(live() + "-wal").size).toBeGreaterThan(0);
    const concurrent = await Promise.all([runRecordBackup(options()), runRecordBackup(options())]);
    expect(concurrent.sort()).toEqual(["already-attempted", "created"]);
    expect(await runRecordBackup(options())).toBe("already-attempted");
    const copy = new DatabaseSync(copyPath(), { readOnly: true });
    try {
      expect(copy.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("delete");
      expect(copy.prepare("SELECT value FROM settings WHERE scope='backup'").get()?.value).toBe("before");
    } finally { copy.close(); }
    expect(readdirSync(copies()).sort()).toEqual([`${day}.attempt`, `${day}.db`]);
    expect(listRecordBackups({ home })).toEqual([{ date: day }]);
    expect(lastRecordBackupAttempt({ home })).toEqual({ date: day, result: "created" });
  });

  it("keeps the latest seven successful daily copies and bounds attempt receipts", async () => {
    for (let index = 1; index <= 10; index++) {
      const now = new Date(Date.UTC(2026, 11, index));
      expect(await runRecordBackup({ home, now })).toBe("created");
    }
    expect(listRecordBackups({ home }).map(copy => copy.date)).toEqual(
      ["10", "09", "08", "07", "06", "05", "04"].map(suffix => `2026-12-${suffix}`),
    );
    expect(readdirSync(copies())).toHaveLength(14);
  });

  it("bounds attempt receipts while restore repeatedly holds the record lock", async () => {
    writer.close();
    const unlock = lockRecordAccess(live(), "exclusive", 0);
    try {
      for (let index = 1; index <= 10; index++) {
        const now = new Date(Date.UTC(2026, 11, index));
        expect(await runRecordBackup({ home, now })).toBe("busy");
      }
      expect(readdirSync(copies()).sort()).toEqual(
        ["04", "05", "06", "07", "08", "09", "10"].map(suffix => `2026-12-${suffix}.attempt`),
      );
    } finally { unlock(); }
  });

  it("keeps copies with the local database when a network home uses a cache", async () => {
    const networkHome = join(home, "network");
    const cache = join(home, "cache");
    const location = { home: networkHome, cache, isNetwork: () => true };
    const cachedWriter = openRecord(location);
    const cachedCopies = join(cachedWriter.location.directory, BACKUP_DIRECTORY);
    cachedWriter.close();
    expect(await runRecordBackup({ ...location, now: new Date(day) })).toBe("created");
    expect(listRecordBackups(location)).toEqual([{ date: day }]);
    expect(existsSync(join(cachedCopies, `${day}.db`))).toBe(true);
    expect(existsSync(join(networkHome, BACKUP_DIRECTORY))).toBe(false);
    expect(await restoreRecordBackup({ date: day }, location)).toMatchObject({ status: "restored" });
  });

  it("skips a real SQLite busy error and records the skipped date", async () => {
    writer.close();
    const lock = new DatabaseSync(live());
    try {
      lock.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
      expect(await runRecordBackup(options())).toBe("busy");
      expect(listRecordBackups({ home })).toEqual([]);
      expect(lastRecordBackupAttempt({ home })).toEqual({ date: day, result: "busy" });
      expect(await runRecordBackup(options())).toBe("already-attempted");
    } finally { lock.close(); }
  });

  it.each([{ code: "ENOSPC" }, { errcode: 13 }])("skips a simulated disk-full error %j", async error => {
    const copy = async (_source: DatabaseSync, target: string) => {
      writeFileSync(target, "incomplete");
      throw Object.assign(new Error("simulated full disk"), error);
    };
    expect(await runRecordBackup({ ...options(), copy })).toBe("disk-full");
    expect(readdirSync(copies())).toEqual([`${day}.attempt`]);
    expect(lastRecordBackupAttempt({ home })).toEqual({ date: day, result: "disk-full" });
  });

  it("discards a staged database whose readable schema conceals a corrupt page", async () => {
    const copy = async (source: DatabaseSync, target: string) => {
      const pageSize = Number(source.prepare("PRAGMA page_size").get()?.page_size);
      const tablePage = Number(source.prepare("SELECT rootpage FROM sqlite_schema WHERE name='judgements'").get()?.rootpage);
      await backup(source, target);
      const fd = openSync(target, "r+");
      try { writeSync(fd, Buffer.from([0]), 0, 1, (tablePage - 1) * pageSize); }
      finally { closeSync(fd); }
    };
    expect(await runRecordBackup({ ...options(), copy })).toBe("integrity");
    expect(readdirSync(copies())).toEqual([`${day}.attempt`]);
    expect(lastRecordBackupAttempt({ home })).toEqual({ date: day, result: "integrity" });
  });

  it("copies a consistent transaction snapshot while another writer commits to the WAL", async () => {
    const peer = new DatabaseSync(live());
    try {
      const copy = async (source: DatabaseSync, target: string) => {
        peer.exec("BEGIN IMMEDIATE; UPDATE settings SET value='after' WHERE scope='backup'; COMMIT");
        await backup(source, target);
      };
      expect(await runRecordBackup({ ...options(), copy })).toBe("created");
      const saved = new DatabaseSync(copyPath(), { readOnly: true });
      try {
        expect(saved.prepare("SELECT value FROM settings WHERE scope='backup'").get()?.value).toBe("before");
        expect(writer.setting("backup", "value")).toBe("after");
      } finally { saved.close(); }
    } finally { peer.close(); }
  });

  it.skipIf(process.platform === "win32")("keeps POSIX copies and receipts user-only", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    expect(statSync(copies()).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(copies())) expect(statSync(join(copies(), name)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("refuses an externally redirected backup directory", async () => {
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, copies());
    expect(await runRecordBackup(options())).toBe("unavailable");
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

describe("record recovery", () => {
  it("creates an access lock and gives lockless readers time to finish before locking", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    writer.close();
    unlinkSync(accessPath());
    const reader = openRecordReadOnly({ home })!;
    const sleep = vi.fn(async (ms: number) => {
      expect(ms).toBeGreaterThan(10_000);
      expect(lstatSync(accessPath()).size).toBe(0);
      const unlock = lockRecordAccess(live(), "shared", 0);
      unlock();
      expect(reader.setting("backup", "value")).toBe("before");
      reader.close();
    });
    try {
      expect(await restoreRecordBackup({ date: day }, { home, waitMs: 0, sleep })).toMatchObject({ status: "restored" });
      expect(sleep).toHaveBeenCalledOnce();
    } finally { reader.close(); }
  });

  it("honors the remaining grace period when another process recently created the access lock", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    writer.close();
    const clock = vi.spyOn(Date, "now").mockReturnValue(lstatSync(accessPath()).ctimeMs + 500);
    const sleep = vi.fn(async (_ms: number) => {});
    try {
      expect(await restoreRecordBackup({ date: day }, { home, waitMs: 0, sleep })).toMatchObject({ status: "restored" });
      expect(sleep).toHaveBeenCalledExactlyOnceWith(10_500);
    } finally { clock.mockRestore(); }
  });

  it("detects database health and restores the selected date with a stable receipt", async () => {
    expect(recordDatabaseHealth({ home })).toEqual({ readable: true });
    expect(await runRecordBackup(options())).toBe("created");
    setValue("later");
    writer.close();
    const restored = await restoreRecordBackup({ date: day }, { home, waitMs: 0 });
    expect(restored.status).toBe("restored");
    if (restored.status !== "restored") throw new Error("restore did not succeed");
    const old = new DatabaseSync(join(restored.recoveryDirectory, "record.db"), { readOnly: true });
    try { expect(old.prepare("SELECT value FROM settings WHERE scope='backup'").get()?.value).toBe("later"); }
    finally { old.close(); }
    const current = openRecord({ home });
    try {
      expect(current.setting("backup", "value")).toBe("before");
      current.db.exec("UPDATE settings SET value='new work' WHERE scope='backup'");
      expect(await restoreRecordBackup({ date: day }, { home, waitMs: 0 })).toMatchObject({ status: "already-restored" });
      expect(current.setting("backup", "value")).toBe("new work");
    } finally { current.close(); }
  });

  it.each(["broken current database", ""])("keeps all sidecars beside an unreadable main file (%j)", async current => {
    expect(await runRecordBackup(options())).toBe("created");
    writer.close();
    writeFileSync(live(), current);
    for (const suffix of RECORD_SIDECARS) writeFileSync(live() + suffix, `original ${suffix}`);
    expect(() => openRecordReadOnly({ home })).toThrow(/incomplete/);
    expect(() => openRecord({ home })).toThrow(/incomplete/);
    const tomorrow = new Date("2026-12-12");
    expect(await runRecordBackup({ home, now: tomorrow })).toBe("integrity");
    expect(recordDatabaseHealth({ home })).toMatchObject({
      readable: false, code: "RECORD_DB_UNREADABLE", copies: [{ date: day }],
    });
    const result = await restoreRecordBackup({ date: day }, { home, waitMs: 0 });
    if (result.status === "busy") throw new Error("restore did not succeed");
    expect(readFileSync(join(result.recoveryDirectory, "record.db"), "utf8")).toBe(current);
    for (const suffix of RECORD_SIDECARS) {
      expect(readFileSync(join(result.recoveryDirectory, "record.db" + suffix), "utf8")).toBe(`original ${suffix}`);
    }
    expect(recordDatabaseHealth({ home })).toEqual({ readable: true });
  });

  it("rejects a corrupt saved copy before moving the current file", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    writer.close();
    const current = readFileSync(live());
    writeFileSync(copyPath(), "corrupted after publication");
    await expect(restoreRecordBackup({ date: day }, { home, waitMs: 0 })).rejects.toThrow();
    expect(readFileSync(live())).toEqual(current);
    expect(existsSync(restoreMarker(live()))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps files outside a redirected hook checkout directory during restore", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    writer.close();
    const mirror = join(home, HOOK_CHECKOUTS_DIRECTORY);
    rmSync(mirror, { recursive: true });
    const elsewhere = join(home, "other-store");
    mkdirSync(elsewhere);
    const file = join(elsewhere, "other.json");
    writeFileSync(file, "untouched");
    symlinkSync(elsewhere, mirror);
    expect(await restoreRecordBackup({ date: day }, { home })).toMatchObject({ status: "restored" });
    expect(readFileSync(file, "utf8")).toBe("untouched");
  });

  it("waits for MEX readers and writers, and admits no replacement while any remain", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    const reader = openRecordReadOnly({ home })!;
    try {
      const request = { date: day };
      setValue("later");
      expect(await restoreRecordBackup(request, { home, waitMs: 0 })).toMatchObject({ status: "busy" });
      writer.close();
      expect(await restoreRecordBackup(request, { home, waitMs: 0 })).toMatchObject({ status: "busy" });
      const restoring = restoreRecordBackup(request, { home, waitMs: 500 });
      await delay(25);
      reader.close();
      expect(await restoring).toMatchObject({ status: "restored" });
    } finally { reader.close(); }
  });

  it.each(["WAL", "DELETE"])("refuses a legacy SQLite writer in %s mode", async journalMode => {
    expect(await runRecordBackup(options())).toBe("created");
    writer.close();
    const peer = new DatabaseSync(live());
    try {
      peer.exec(`PRAGMA journal_mode=${journalMode}; BEGIN IMMEDIATE; UPDATE settings SET value='peer' WHERE scope='backup'`);
      expect(await restoreRecordBackup({ date: day }, { home, waitMs: 0 })).toMatchObject({ status: "busy" });
      peer.exec("COMMIT");
      expect(peer.prepare("SELECT value FROM settings WHERE scope='backup'").get()?.value).toBe("peer");
    } finally { peer.close(); }
  });

  it("resumes a crash after taking the original file aside", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    setValue("later");
    writer.close();
    const requestId = "retry";
    const { recovery } = interruptRestore(requestId);
    renameSync(live(), join(recovery, "record.db"));
    expect(recordDatabaseHealth({ home })).toMatchObject({ code: "RECORD_RESTORE_PENDING", pendingRestore: { date: day, requestId } });
    expect(() => openRecord({ home })).toThrow(/unfinished/);
    const request = { date: day, requestId };
    expect(await restoreRecordBackup(request, { home, waitMs: 0 })).toMatchObject({ status: "restored" });
    expect(await restoreRecordBackup(request, { home, waitMs: 0 })).toMatchObject({ status: "already-restored" });
    expect(recordDatabaseHealth({ home })).toEqual({ readable: true });
    if (process.platform !== "win32") expect(statSync(recovery).mode & 0o777).toBe(0o700);
  });

  it("resumes a crash after the staged database was installed", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    writer.close();
    const requestId = "installed";
    const { recovery, staged } = interruptRestore(requestId);
    renameSync(live(), join(recovery, "record.db"));
    renameSync(staged, live());
    expect(await restoreRecordBackup({ date: day, requestId }, { home, waitMs: 0 })).toMatchObject({ status: "restored" });
    expect(recordDatabaseHealth({ home })).toEqual({ readable: true });
  });

  it("refuses to complete interrupted recovery if the staged database disappeared", async () => {
    expect(await runRecordBackup(options())).toBe("created");
    setValue("later");
    writer.close();
    if (process.platform !== "win32") chmodSync(live(), 0o600);
    const requestId = "missing";
    const { recovery, staged } = interruptRestore(requestId);
    unlinkSync(staged);
    await expect(restoreRecordBackup({ date: day, requestId }, { home, waitMs: 0 })).rejects.toThrow(/staged database is missing/);
    expect(existsSync(join(recovery, "complete"))).toBe(false);
    expect(recordDatabaseHealth({ home })).toMatchObject({ code: "RECORD_RESTORE_PENDING" });
  });

  it("blocks new record opens for the duration of exclusive replacement", () => {
    writer.close();
    const unlock = lockRecordAccess(live(), "exclusive", 0);
    try {
      expect(() => openRecordReadOnly({ home })).toThrow(/locked/);
      expect(() => openRecord({ home, busyTimeoutMs: 0 })).toThrow(/locked/);
      expect(recordDatabaseHealth({ home })).toMatchObject({ code: "RECORD_DB_BUSY" });
    } finally { unlock(); }
  });
});
