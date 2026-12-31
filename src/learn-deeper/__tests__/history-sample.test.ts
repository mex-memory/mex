import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openRecord } from "../../record/index.js";
import { realPath } from "../../record/project.js";
import { writeFactFile } from "../../repo-start/facts.js";
import type { CodeFactsFile } from "../../repo-start/history/job.js";
import * as gitReads from "../git.js";
import { FILE_BYTES, PinnedTree } from "../git.js";
import { historySample } from "../history-sample.js";
import { readMirrorGroups } from "../mirrors.js";

const temps: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}
function commit(root: string, files: Record<string, string | NodeJS.ArrayBufferView>, message: string): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
}

describe("history sampling", () => {
  it("keeps marker and .gitattributes files, and ignores same-HEAD history-only cache hints", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-history-sample-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q"); git(root, "config", "core.autocrlf", "false");
    commit(root, {
      "src/marked.ts": "// @generated\nexport {};\n",
      "src/hand.ts": "export const hand = 1;\n",
      "api.proto": "syntax = \"proto3\";\n",
      ".gitattributes": "*.snap linguist-generated\n",
      "ui/a.snap": "x\n",
    }, "init");
    commit(root, { "api.proto": "syntax = \"proto3\"; // 1\n", "src/hand.ts": "export const hand = 2;\n" }, "joint 1");
    commit(root, { "api.proto": "syntax = \"proto3\"; // 2\n", "src/hand.ts": "export const hand = 3;\n" }, "joint 2");
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const project = writer.checkout(root)!.project_id;
      const head = git(root, "rev-parse", "HEAD");
      const facts: CodeFactsFile = {
        version: 1, built_at: "2026-12-09T00:00:00Z", checkout: root, head, commits_read: 3, skipped: null,
        change_together: [], layer_rules: [],
        generated: [
          { path: "src/marked.ts", signal: "marker" },
          { path: "src/hand.ts", signal: "history" },
          { path: "ui/a.snap", signal: "gitattributes" },
        ],
      };
      writeFactFile(writer.location, project, "code-facts.json", facts);
      const tree = (await PinnedTree.open(root, head))!;
      const sample = (await historySample(writer, project, tree))!;
      expect([...sample.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      expect(sample.generated.has("src/hand.ts")).toBe(false);
      expect(sample.commits.length).toBe(3);
      expect(sample.complete).toBe(true);

      const bare = (await historySample(writer, "missing-project", tree))!;
      expect([...bare.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      expect(bare.generated.has("src/hand.ts")).toBe(false);
      expect(bare.complete).toBe(true);
    } finally { writer.close(); }
  });

  it("recomputes markers when a same-HEAD cache is malformed or uses a future signal, and keeps the human sample", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-history-sample-malformed-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q"); git(root, "config", "core.autocrlf", "false");
    commit(root, {
      "src/marked.ts": "// @generated\nexport {};\n",
      "src/hand.ts": "export const hand = 1;\n",
      ".gitattributes": "*.snap linguist-generated\n",
      "ui/a.snap": "x\n",
    }, "init");
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const project = writer.checkout(root)!.project_id;
      const head = git(root, "rev-parse", "HEAD");
      const tree = (await PinnedTree.open(root, head))!;
      const write = (generated: unknown) => writeFactFile(writer.location, project, "code-facts.json", {
        version: 1, built_at: "2026-12-09T00:00:00Z", checkout: root, head, commits_read: 1, skipped: null,
        change_together: [], layer_rules: [], generated,
      });
      const sampleOf = async () => (await historySample(writer, project, tree))!;

      write(null);
      let sample = await sampleOf();
      expect([...sample.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      expect(sample.generated.has("src/hand.ts")).toBe(false);
      expect(sample.commits.length).toBe(1);
      expect(sample.complete).toBe(true);

      write([{ path: "src/hand.ts", signal: "marker" }, { path: "src/marked.ts", signal: "codegen" }]);
      sample = await sampleOf();
      expect([...sample.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      expect(sample.generated.has("src/hand.ts")).toBe(false);

      write([{ path: "", signal: "marker" }, { path: "src/marked.ts" }]);
      sample = await sampleOf();
      expect([...sample.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      expect(sample.generated.has("src/hand.ts")).toBe(false);

      write([{ path: "src/marked.ts", signal: "marker", origin: "future" }, { path: "ui/a.snap", signal: "gitattributes" }]);
      sample = await sampleOf();
      expect([...sample.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      expect(sample.generated.has("src/hand.ts")).toBe(false);
    } finally { writer.close(); }
  });

  it("does not treat competing schemas, a rename, or a later independent edit as generated", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-history-sample-schemas-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q"); git(root, "config", "core.autocrlf", "false");
    commit(root, {
      "api.proto": "syntax = \"proto3\";\n",
      "other.proto": "syntax = \"proto3\";\n",
      "src/hand.ts": "export const hand = 1;\n",
      "src/once.ts": "export const once = 1;\n",
      "src/later.ts": "export const later = 1;\n",
      "src/old.ts": "export const renamed = 1;\n",
      "src/marked.ts": "// Code generated by tool. DO NOT EDIT.\nexport {};\n",
      ".gitattributes": "*.snap linguist-generated\n",
      "ui/a.snap": "x\n",
    }, "init");
    commit(root, { "api.proto": "syntax = \"proto3\"; // 1\n", "src/hand.ts": "export const hand = 2;\n", "src/later.ts": "export const later = 2;\n" }, "joint 1");
    commit(root, { "api.proto": "syntax = \"proto3\"; // 2\n", "other.proto": "syntax = \"proto3\"; // 2\n", "src/hand.ts": "export const hand = 3;\n" }, "joint 2 with two schemas");
    commit(root, { "api.proto": "syntax = \"proto3\"; // once\n", "src/once.ts": "export const once = 2;\n" }, "one joint edit");
    commit(root, { "src/later.ts": "export const later = 3;\n" }, "independent later edit");
    git(root, "mv", "src/old.ts", "src/new.ts");
    git(root, "commit", "-qm", "rename handwritten file");
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const project = writer.checkout(root)!.project_id;
      const head = git(root, "rev-parse", "HEAD");
      writeFactFile(writer.location, project, "code-facts.json", {
        version: 2, built_at: "2026-12-09T00:00:00Z", checkout: root, head, commits_read: 6, skipped: null,
        change_together: [], layer_rules: [],
        generated: [{ path: "src/hand.ts", signal: "history" }, { path: "src/new.ts", signal: "marker" }],
      });
      const tree = (await PinnedTree.open(root, head))!;
      const sample = (await historySample(writer, project, tree))!;
      expect([...sample.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      for (const path of ["src/hand.ts", "src/once.ts", "src/later.ts", "src/new.ts", "src/old.ts"]) {
        expect(sample.generated.has(path)).toBe(false);
      }
      expect(sample.complete).toBe(true);
    } finally { writer.close(); }
  });

  it("reads history candidates in batches and leaves unrelated tracked files unread", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-history-sample-batch-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q"); git(root, "config", "core.autocrlf", "false");
    const unrelated = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`vendor/u${String(i).padStart(2, "0")}.ts`, `export const u${i} = ${i};\n`]));
    commit(root, {
      ...unrelated,
      "src/marked.ts": "// @generated\nexport {};\n",
      "src/hand.ts": "export const hand = 1;\n",
      "api.proto": "syntax = \"proto3\";\n",
      ".gitattributes": "*.snap linguist-generated\n",
      "ui/a.snap": "x\n",
    }, "init");
    commit(root, { "src/hand.ts": "export const hand = 2;\n" }, "hand only");
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const project = writer.checkout(root)!.project_id;
      const head = git(root, "rev-parse", "HEAD");
      const init = git(root, "rev-parse", "HEAD~1");
      const tree = (await PinnedTree.open(root, head))!;
      const log = [
        `\x1e${head}\x1f1\x1fhand only`,
        "src/hand.ts",
        `\x1e${init}\x1f1\x1finit`,
        "src/marked.ts",
        "src/hand.ts",
        "api.proto",
        ".gitattributes",
        "ui/a.snap",
        "",
      ].join("\n");
      vi.spyOn(gitReads, "historyPrefix").mockResolvedValue({ text: log, truncated: false });
      const read = vi.spyOn(tree, "read");
      const many = vi.spyOn(tree, "readMany");
      const sample = (await historySample(writer, project, tree))!;
      expect([...sample.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      expect(sample.generated.has("src/hand.ts")).toBe(false);
      expect(sample.complete).toBe(true);
      const named = [...read.mock.calls.map(call => call[0]), ...many.mock.calls.flatMap(call => [...call[0]])];
      expect(named.some(path => path.startsWith("vendor/"))).toBe(false);
      expect(read.mock.calls.filter(call => call[0] !== ".gitattributes")).toEqual([]);
      expect(many.mock.calls.length).toBeGreaterThan(0);
      expect(many.mock.calls.every(call => call[0].length <= 32)).toBe(true);
      expect(many.mock.calls.flatMap(call => [...call[0]]).sort()).toEqual([".gitattributes", "api.proto", "src/hand.ts", "src/marked.ts", "ui/a.snap"]);
    } finally { writer.close(); }
  });

  it("does not declare a cold scan complete when a candidate header or .gitattributes cannot be read", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-history-sample-unread-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q"); git(root, "config", "core.autocrlf", "false");
    commit(root, {
      "src/marked.ts": "// @generated\nexport {};\n",
      "src/hand.ts": "export const hand = 1;\n",
      ".gitattributes": "*.snap linguist-generated\n",
      "ui/a.snap": "x\n",
    }, "init");
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const project = writer.checkout(root)!.project_id;
      const head = git(root, "rev-parse", "HEAD");
      const tree = (await PinnedTree.open(root, head))!;
      const many = tree.readMany.bind(tree);
      vi.spyOn(tree, "readMany").mockImplementation(async paths => (await many(paths)).map((text, index) => paths[index] === "src/marked.ts" ? undefined : text));
      let sample = (await historySample(writer, project, tree))!;
      expect(sample.generated.has("src/marked.ts")).toBe(false);
      expect(sample.generated.has("ui/a.snap")).toBe(true);
      expect(sample.complete).toBe(false);

      vi.restoreAllMocks();
      const read = tree.read.bind(tree);
      vi.spyOn(tree, "read").mockImplementation(async path => path === ".gitattributes" ? undefined : read(path));
      sample = (await historySample(writer, project, tree))!;
      expect(sample.generated.has("src/marked.ts")).toBe(true);
      expect(sample.generated.has("ui/a.snap")).toBe(false);
      expect(sample.complete).toBe(false);
    } finally { writer.close(); }
  });

  it("keeps a cold scan complete beside an unrelated PNG and large lockfile, and still finds a folder mirror", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-history-sample-exclusions-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q"); git(root, "config", "core.autocrlf", "false");
    const page = (folder: string, name: string, version: number) =>
      `Configure the templater with jinja_options and ignore_paths before running sqlfluff lint on ${folder} ${name} revision ${version}.\n`;
    const mirrors = (version: number) => ({
      "manual/source/topics/setup.rst": page("manual", "setup", version),
      "manual/source/topics/options.rst": page("manual", "options", version),
      "manual/source/topics/usage.rst": page("manual", "usage", version),
      "handbook/topics/setup.md": page("handbook", "setup", version),
      "handbook/topics/options.md": page("handbook", "options", version),
      "handbook/topics/usage.md": page("handbook", "usage", version),
    });
    const lock = `{\n  "lockfileVersion": 3,\n  "packages": {\n${"    \"pkg\": {\"version\": \"1.0.0\"},\n".repeat(4000)}    "end": {}\n  }\n}\n`;
    expect(Buffer.byteLength(lock)).toBeGreaterThan(FILE_BYTES);
    commit(root, {
      ...mirrors(1),
      "src/marked.ts": "// @generated\nexport {};\n",
      "src/hand.ts": "export const hand = 1;\n",
      ".gitattributes": "*.snap linguist-generated\n",
      "ui/a.snap": "x\n",
      "package-lock.json": lock,
      "assets/logo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]),
    }, "init");
    for (const version of [2, 3, 4, 5]) commit(root, mirrors(version), `guides ${version}`);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const project = writer.checkout(root)!.project_id;
      const head = git(root, "rev-parse", "HEAD");
      const tree = (await PinnedTree.open(root, head))!;
      expect(await tree.read("assets/logo.png")).toBeUndefined();
      expect(await tree.read("package-lock.json")).toBeUndefined();
      const readMany = tree.readMany.bind(tree);
      const many = vi.spyOn(tree, "readMany");
      const sample = (await historySample(writer, project, tree))!;
      expect([...sample.generated].sort()).toEqual(["src/marked.ts", "ui/a.snap"]);
      expect(sample.generated.has("src/hand.ts")).toBe(false);
      expect(sample.generated.has("package-lock.json")).toBe(false);
      expect(sample.generated.has("assets/logo.png")).toBe(false);
      expect(sample.complete).toBe(true);
      const named = many.mock.calls.flatMap(call => [...call[0]]);
      expect(named).not.toContain("assets/logo.png");
      expect(named).not.toContain("package-lock.json");
      expect(named.some(path => path.startsWith("manual/") || path.startsWith("handbook/"))).toBe(true);
      expect(many.mock.calls.every(call => call[0].length <= 32)).toBe(true);
      const mirrorsScan = await readMirrorGroups(tree, sample);
      expect(mirrorsScan.complete).toBe(true);
      expect(mirrorsScan.groups).toMatchObject([{ roots: ["handbook", "manual/source"] }]);

      vi.spyOn(tree, "readMany").mockImplementation(async paths => (await readMany(paths)).map((text, index) => paths[index] === "src/hand.ts" ? undefined : text));
      const partial = (await historySample(writer, project, tree))!;
      expect(partial.generated.has("src/marked.ts")).toBe(true);
      expect(partial.generated.has("ui/a.snap")).toBe(true);
      expect(partial.complete).toBe(false);
    } finally { writer.close(); }
  });

  it("does not declare a cold scan complete when a source header exceeds the pinned read bound", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-history-sample-oversize-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q"); git(root, "config", "core.autocrlf", "false");
    const huge = `${"export const pad = 1;\n".repeat(6000)}`;
    expect(Buffer.byteLength(huge)).toBeGreaterThan(FILE_BYTES);
    commit(root, {
      "src/marked.ts": "// @generated\nexport {};\n",
      "src/hand.ts": huge,
      ".gitattributes": "*.snap linguist-generated\n",
      "ui/a.snap": "x\n",
    }, "init");
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const project = writer.checkout(root)!.project_id;
      const head = git(root, "rev-parse", "HEAD");
      const tree = (await PinnedTree.open(root, head))!;
      expect(await tree.read("src/hand.ts")).toBeUndefined();
      const sample = (await historySample(writer, project, tree))!;
      expect(sample.generated.has("src/marked.ts")).toBe(true);
      expect(sample.generated.has("ui/a.snap")).toBe(true);
      expect(sample.complete).toBe(false);
    } finally { writer.close(); }
  });
});
