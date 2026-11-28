import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GraphSourceSpool } from "../engine-impl.js";
import { GraphSourceStagingError } from "../source-errors.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "mex-native-capture-"));
  roots.push(root);
  return root;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("the disk source spool", () => {
  it("stages every source into one pack and reads back exactly those bytes", () => {
    const root = temporaryRoot();
    const spool = new GraphSourceSpool(root, true);
    try {
      const sources = { "a.ts": "export const a = 1;\n", "b/c.ts": "export const c = '\u{1F680}';\n", "d.py": "" };
      for (const [path, source] of Object.entries(sources)) spool.stage(path, source);
      expect(readdirSync(spool.directory).filter(name => name !== ".owner")).toEqual([GraphSourceSpool.packName]);
      let offset = 0;
      for (const [path, source] of Object.entries(sources)) {
        const length = Buffer.byteLength(source, "utf8");
        expect(spool.capturedRange(path)).toEqual([offset, length]);
        offset += length;
        expect(spool.read({ relPath: path, contentHash: sha256(source), size: length, modifiedAt: 0 })).toBe(source);
      }
      expect(() => spool.stage("a.ts", "again")).toThrow(/Duplicate staged source/);
    } finally { spool.dispose(); }
    expect(() => spool.capturedRange("a.ts")).toThrow(/unavailable/);
  });

  it("refuses packed bytes that no longer match their hash", () => {
    const root = temporaryRoot();
    const spool = new GraphSourceSpool(root, true);
    try {
      spool.stage("a.ts", "export const a = 1;\n");
      writeFileSync(join(spool.directory, GraphSourceSpool.packName), "export const a = 2;\n");
      expect(() => spool.read({ relPath: "a.ts", contentHash: sha256("export const a = 1;\n"), size: 20, modifiedAt: 0 }))
        .toThrow(GraphSourceStagingError);
    } finally { spool.dispose(); }
  });
});
