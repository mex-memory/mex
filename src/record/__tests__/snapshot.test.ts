import { afterEach, beforeEach, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRecord, readRecordSnapshot } from "../index.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "mex-snapshot-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));
const saved = (root: string) => readRecordSnapshot({ home: root }, "record", reader =>
  reader?.get<{ value: string }>("SELECT value FROM settings WHERE key='snapshot'")?.value);

it("reads a record whose write-ahead file lost its shared-memory file", () => {
  const writer = openRecord({ home });
  const copy = join(home, "copy");
  writer.db.exec("INSERT INTO settings VALUES('global','snapshot','kept')");
  // A crash or a file copy can leave only the write-ahead file.
  openRecord({ home: copy }).close();
  for (const name of ["record.db", "record.db-wal"]) copyFileSync(join(home, name), join(copy, name));
  writer.close();
  expect(saved(copy)).toBe("kept");
});

it("reads a closed record beside a leftover shared-memory file", () => {
  const writer = openRecord({ home });
  writer.db.exec("INSERT INTO settings VALUES('global','snapshot','kept')");
  writer.close();
  writeFileSync(join(home, "record.db-shm"), "");
  expect(saved(home)).toBe("kept");
});

it("leaves no new files beside a closed record", () => {
  const writer = openRecord({ home });
  writer.db.exec("INSERT INTO settings VALUES('global','snapshot','kept')");
  writer.close();
  const before = readdirSync(home).sort();
  expect(saved(home)).toBe("kept");
  expect(readdirSync(home).sort()).toEqual(before);
});
