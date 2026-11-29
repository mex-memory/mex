import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GRAPH_CORPUS_LIMITS } from "../corpus-policy.js";
import { discoverGraphBuildSources, GraphSourceSpool } from "../engine-impl.js";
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

function write(root: string, path: string, source: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, source, "utf8");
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

describe.each([
  ["overlapped", true],
  ["sequential", false],
])("native source capture, %s", (_mode, overlap) => {
  it("captures in path order without holding the event loop", async () => {
    const root = temporaryRoot();
    const expected = new Map<string, string>();
    for (let index = 0; index < 600; index++) {
      const path = `src/m${String(index % 7)}/f${String(index).padStart(4, "0")}.ts`;
      const source = `export const value${index} = ${index};\n`;
      write(root, path, source);
      expected.set(path, source);
    }
    write(root, "src/huge.ts", "// x\n".repeat(Math.ceil(GRAPH_CORPUS_LIMITS.maxSourceFileBytes / 5) + 1));
    let yielded = false;
    setImmediate(() => { yielded = true; });
    const staged: Array<[string, string]> = [];
    const corpus = await discoverGraphBuildSources(root, (path, source, hash) => {
      expect(hash).toBe(sha256(source));
      staged.push([path, source]);
    }, undefined, overlap);
    // A synchronous walk would finish before any queued immediate could run.
    expect(yielded).toBe(true);
    const sorted = [...expected].sort(([a], [b]) => (a < b ? -1 : 1));
    expect(staged).toEqual(sorted);
    expect(corpus.files.map(file => [file.relPath, file.contentHash])).toEqual(sorted.map(([path, source]) => [path, sha256(source)]));
    expect(corpus.skipped.map(file => file.filePath)).toEqual(["src/huge.ts"]);
    let verifyYielded = false;
    setImmediate(() => { verifyYielded = true; });
    await expect(corpus.assertUnchanged()).resolves.toBeUndefined();
    expect(verifyYielded).toBe(true);
    write(root, "src/m0/f0000.ts", "export const changed = true;\n");
    await expect(corpus.assertUnchanged()).rejects.toThrow(GraphSourceStagingError);
    write(root, "src/m0/f0000.ts", expected.get("src/m0/f0000.ts")!);
    write(root, "src/huge.ts", "export const small = 1;\n");
    // A skipped file that became readable is a change too.
    await expect(corpus.assertUnchanged()).rejects.toThrow(GraphSourceStagingError);
  });

  it("reuses a precise prior observation without reading the file again", async () => {
    const root = temporaryRoot();
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "src/b.ts", "export const b = 1;\n");
    const first = await discoverGraphBuildSources(root, () => {}, undefined, overlap);
    const previous = new Map(first.files.map(({ relPath, contentHash, identity, utf8Size }) => [relPath, { contentHash, identity, utf8Size }]));
    const staged: string[] = [];
    const second = await discoverGraphBuildSources(root, path => staged.push(path), previous, overlap);
    expect(second.files.map(file => file.contentHash)).toEqual(first.files.map(file => file.contentHash));
    // Coarse-clock file systems keep reading; precise ones reuse the hash.
    const precise = first.files.every(file => {
      const [, ino, , , ctimeNs] = file.identity.split(":");
      return ino !== "0" && !ctimeNs!.endsWith("000000");
    });
    if (precise) expect(staged).toEqual([]);
  });
});
