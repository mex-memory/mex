import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openRecord } from "../../../record/index.js";
import { projectIdentity, realPath } from "../../../record/project.js";
import { buildIndex } from "../../../file-index/build.js";
import { readFactFile, writeFactFile } from "../../facts.js";
import { setCheckoutEnabled } from "../../../controls/index.js";
import { queueJob } from "../../../record/background.js";
import { resultFindings } from "../../finish.js";
import { ownerId, runOneBatch } from "../../../record/jobs.js";
import { buildCodeFacts, skippedFacts } from "../job.js";
import { cachedGenerated, ENTRIES_KEY, ENTRIES_VERSION, queueStaleCodeFacts, readEntriesProposed, REMINE_MS } from "../freshness.js";
import {
  attributeGenerated, changeTogether, hasGeneratedMarker, heldOutPrecision, importTarget, isLockfile, isTestPath,
  layerRules, pairKind, PARAM_GRID, parseLog, precisionOn, testSplit, unitOf, validationSplit, wilsonLower, type Commit,
} from "../mine.js";

const temps: string[] = [];
afterAll(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });
const c = (hash: number, ...files: string[]): Commit => ({ hash: hash.toString(16).padStart(40, "0"), files });

describe("mining history", () => {
  it("parses git log output and skips merges and blank records", () => {
    const text = `\x1e${"a".repeat(40)}\n\nsrc/a.ts\nsrc/b.ts\n\x1e${"b".repeat(40)}\n\nREADME.md\n\x1enot-a-hash\nx\n`;
    expect(parseLog(text)).toEqual([{ hash: "a".repeat(40), files: ["src/a.ts", "src/b.ts"] }, { hash: "b".repeat(40), files: ["README.md"] }]);
  });

  it("keeps directional pairs at 95% and at least 4 commits, ignoring bulk commits", () => {
    const bulk = c(99, ...Array.from({ length: 31 }, (_, i) => `f${i}`), "schema.ts", "types.ts");
    const commits = [
      c(1, "schema.ts", "types.ts"), c(2, "schema.ts", "types.ts"), c(3, "schema.ts", "types.ts", "x.ts"), c(8, "schema.ts", "types.ts"),
      c(4, "types.ts"), c(5, "types.ts", "y.ts"), c(6, "a.ts", "b.ts"), c(7, "a.ts", "b.ts"), bulk,
    ];
    expect(changeTogether(commits)).toEqual([{ a: "schema.ts", b: "types.ts", confidence: 1, support: 4, kind: "related" }]);
    expect(changeTogether(commits, path => path !== "types.ts")).toEqual([]);
  });

  it("labels test and mirror pairs, and never pairs lockfiles or generated files", () => {
    expect(pairKind("src/cookie.test.ts", "src/cookie.ts")).toBe("test");
    expect(pairKind("tests/test_views.py", "django/views.py")).toBe("test");
    expect(pairKind("pkg/server_test.go", "pkg/server.go")).toBe("test");
    expect(pairKind("src/test/java/FooTest.java", "src/main/java/Foo.java")).toBe("test");
    expect(pairKind("src/middleware/cors/index.ts", "deno_dist/middleware/cors/index.ts")).toBe("mirror");
    expect(pairKind("src/client/index.ts", "src/server/index.ts")).toBe("related");
    expect(pairKind("src/latest.ts", "src/contest.ts")).toBe("related");
    expect(isTestPath("src/latest.ts")).toBe(false);
    expect(isLockfile("apps/web/pnpm-lock.yaml") && isLockfile("Cargo.lock") && !isLockfile("lock.ts")).toBe(true);
    const commits = Array.from({ length: 4 }, (_, i) => c(i + 1, "package.json", "pnpm-lock.yaml", "src/api.ts", "gen/api.ts"));
    const pairs = changeTogether(commits, undefined, undefined, path => path.startsWith("gen/"));
    expect(pairs.map(pair => `${pair.a}>${pair.b}`).sort()).toEqual(["package.json>src/api.ts", "src/api.ts>package.json"]);
  });

  it("measures held-out precision over firings, learning only from older commits", () => {
    // Newest first: 2 test commits, 8 training commits.
    const commits = [
      c(10, "a.ts", "b.ts"), c(9, "a.ts", "c.ts"),
      ...Array.from({ length: 8 }, (_, i) => c(i + 1, "a.ts", "b.ts")),
    ];
    expect(heldOutPrecision(commits)).toMatchObject({ learn: 8, test: 2, rules: 2, firings: 3, hits: 2, precision: 0.667 });
  });

  it("keeps the test set out of validation and discounts precision with few firings", () => {
    const commits = Array.from({ length: 100 }, (_, i) => c(100 - i, `f${i}`));
    const { test, older } = testSplit(commits);
    const { learn, validation } = validationSplit(commits);
    expect([test.length, validation.length, learn.length]).toEqual([20, 20, 60]);
    expect(validation[0]).toBe(older[0]);
    expect(new Set([...learn, ...validation].filter(commit => test.includes(commit)))).toEqual(new Set());
    expect(wilsonLower(3, 3)).toBeLessThan(wilsonLower(90, 100));
    expect(wilsonLower(0, 0)).toBe(0);
    expect(PARAM_GRID).toHaveLength(120);
    // A learning cap never changes which test commits are counted.
    const bulky = [c(1, ...Array.from({ length: 25 }, (_, i) => `g${i}`)), c(2, "a", "b"), c(3, "a", "b"), c(4, "a", "b")];
    expect(precisionOn(bulky.slice(1), bulky.slice(0, 1), { confidence: 0.9, support: 3, bulkFiles: 5 }).test).toBe(1);
  });

  it("finds generated files by marker and .gitattributes, never by history alone", () => {
    expect(hasGeneratedMarker("// Code generated by protoc-gen-go. DO NOT EDIT.\npackage x\n")).toBe(true);
    expect(hasGeneratedMarker("/**\n * @generated\n */")).toBe(true);
    expect(hasGeneratedMarker("a\nb\nc\nd\ne\n// DO NOT EDIT")).toBe(false);
    expect(attributeGenerated("*.pb.go linguist-generated\n/docs/** linguist-generated=true\ndocs/keep.md -linguist-generated\n", ["a/x.pb.go", "docs/a.md", "docs/keep.md", "src/a.go"]))
      .toEqual(["a/x.pb.go", "docs/a.md"]);
  });

  it("derives one-way layer rules at the package or top-level grain", () => {
    const edges = new Map([["app", new Map([["core", 5], ["ui", 1]])], ["ui", new Map([["core", 3], ["app", 2]])]]);
    expect(layerRules(edges)).toEqual([{ from: "core", to: "app", imports: 5 }, { from: "core", to: "ui", imports: 3 }]);
    const packages = [{ path: "packages/core", name: "@x/core" }, { path: "packages/app", name: "@x/app" }];
    expect(unitOf("packages/core/src/a.ts", packages.map(p => p.path))).toBe("packages/core");
    expect(unitOf("scripts/a.ts", packages.map(p => p.path))).toBe("scripts");
    expect(importTarget("packages/app/src/a.ts", "@x/core/sub", packages)).toBe("packages/core");
    expect(importTarget("packages/app/src/a.ts", "../../core/src/b", packages)).toBe("packages/core");
    expect(importTarget("packages/app/src/a.ts", "react", packages)).toBeUndefined();
    expect(importTarget("a.ts", "../../outside", packages)).toBeUndefined();
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
}
function commit(root: string, files: Record<string, string>, message: string): void {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  git(root, "add", "-A"); git(root, "commit", "-qm", message);
}

describe("the code-facts job on a real repository", () => {
  it("finds the known pairs, layer rule and generated files, and skips a shallow clone", { timeout: 60_000 }, async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q");
    commit(root, {
      "core/model.ts": "export const model = 1;\n",
      "app/main.ts": "import { model } from \"../core/model\";\nimport { a } from \"../core/a\";\nimport { b } from \"../core/b\";\nimport \"../testdata/a\";\nimport \"../testdata/b\";\nimport \"../testdata/c\";\nexport const main = model;\n",
      "core/a.ts": "export const a = 1;\n", "core/b.ts": "export const b = 1;\n",
      "api.proto": "syntax = \"proto3\";\n", "gen/api.ts": "export {};\n",
      "src/marked.ts": "// Code generated by tool. DO NOT EDIT.\nexport {};\n",
      ".gitattributes": "*.snap linguist-generated\n", "ui/a.snap": "x\n",
      "testdata/a.ts": "// @generated\nexport {};\n",
      "testdata/b.ts": "export {};\n", "testdata/c.ts": "export {};\n",
      "src/testdata/baseline.snap": "expected output\n",
      "src/testdata-copy/marked.ts": "// @generated\nexport {};\n",
    }, "init");
    for (let i = 0; i < 4; i++) commit(root, { "core/model.ts": `export const model = ${i + 2};\n`, "app/main.ts": `${readFileSync(join(root, "app/main.ts"), "utf8")}// ${i}\n` }, `pair ${i}`);
    for (let i = 0; i < 2; i++) commit(root, { "api.proto": `syntax = "proto3"; // ${i}\n`, "gen/api.ts": `export {}; // ${i}\n` }, `gen ${i}`);
    commit(root, { "app/main.ts": `${readFileSync(join(root, "app/main.ts"), "utf8")}// alone\n` }, "app alone");

    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    const projectId = writer.checkout(root)!.project_id, location = writer.location;
    writer.close();
    await buildIndex({ root, projectId, recordDirectory: location.directory, workers: 0 });
    const progress: string[] = [];
    const facts = await buildCodeFacts(root, projectId, location, text => progress.push(text));
    expect(progress).toContain("0 of 10 files checked for generated code");
    expect(facts).toMatchObject({ version: 1, skipped: null, commits_read: 8, head: git(root, "rev-parse", "HEAD"), checkout: root });
    expect(facts.change_together).toContainEqual({ a: "core/model.ts", b: "app/main.ts", confidence: 1, support: 5, kind: "related" });
    expect(facts.change_together.find(pair => pair.a === "app/main.ts" && pair.b === "core/model.ts")).toBeUndefined();
    expect(facts.layer_rules).toEqual([{ from: "core", to: "app", imports: 3 }]);
    expect(facts.generated).toEqual([
      { path: "src/marked.ts", signal: "marker" },
      { path: "src/testdata-copy/marked.ts", signal: "marker" },
      { path: "ui/a.snap", signal: "gitattributes" },
    ]);
    expect(facts.generated.some(item => item.path === "gen/api.ts")).toBe(false);
    expect(facts.generated_partial).toBeUndefined();

    const shallow = join(base, "shallow");
    git(base, "clone", "-q", "--depth", "1", `file://${root}`, shallow);
    expect(await buildCodeFacts(shallow, projectId, location)).toMatchObject({ skipped: "shallow clone", commits_read: 0, change_together: [] });
  });

  it("does not classify handwritten files from shared schema edits, competing schemas, a rename, or a later independent edit", { timeout: 60_000 }, async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-history-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q");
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
    const projectId = writer.checkout(root)!.project_id, location = writer.location;
    writer.close();
    const facts = await buildCodeFacts(root, projectId, location);
    expect(facts.generated).toEqual([
      { path: "src/marked.ts", signal: "marker" },
      { path: "ui/a.snap", signal: "gitattributes" },
    ]);
    for (const path of ["src/hand.ts", "src/once.ts", "src/later.ts", "src/new.ts", "src/old.ts"]) {
      expect(facts.generated.map(item => item.path)).not.toContain(path);
    }
  });

  it("marks generated facts partial when a tracked header or .gitattributes cannot be read", { timeout: 60_000 }, async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-unread-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q");
    commit(root, {
      "src/marked.ts": "// Code generated by tool. DO NOT EDIT.\nexport {};\n",
      "src/hand.ts": "export const hand = 1;\n",
      "ui/a.snap": "x\n",
    }, "init");
    writeFileSync(join(root, ".gitattributes"), "*.snap linguist-generated\n");
    git(root, "add", ".gitattributes");

    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    const projectId = writer.checkout(root)!.project_id, location = writer.location;
    writer.close();

    const readable = await buildCodeFacts(root, projectId, location);
    expect(readable.generated_partial).toBeUndefined();
    expect(readable.generated).toEqual([
      { path: "src/marked.ts", signal: "marker" },
      { path: "ui/a.snap", signal: "gitattributes" },
    ]);

    rmSync(join(root, "src/marked.ts"));
    const unreadHeader = await buildCodeFacts(root, projectId, location);
    expect(unreadHeader.generated_partial).toBe(true);
    expect(unreadHeader.generated).toEqual([{ path: "ui/a.snap", signal: "gitattributes" }]);
    expect(unreadHeader.generated.map(item => item.path)).not.toContain("src/hand.ts");

    writeFileSync(join(root, "src/marked.ts"), "// Code generated by tool. DO NOT EDIT.\nexport {};\n");
    rmSync(join(root, ".gitattributes"));
    const unreadAttributes = await buildCodeFacts(root, projectId, location);
    expect(unreadAttributes.generated_partial).toBe(true);
    expect(unreadAttributes.generated).toEqual([{ path: "src/marked.ts", signal: "marker" }]);

    writeFileSync(join(root, ".gitattributes"), "*.snap linguist-generated\n");
    git(root, "add", ".gitattributes");
    git(root, "commit", "-qm", "declare generated snapshots");
    const restored = await buildCodeFacts(root, projectId, location);
    expect(restored.generated_partial).toBeUndefined();
    expect(restored.generated).toEqual([
      { path: "src/marked.ts", signal: "marker" },
      { path: "ui/a.snap", signal: "gitattributes" },
    ]);
  });

  it("names the newest commits when the repo has more than the read", async () => {
    process.env.MEX_TEST_HISTORY_COMMITS = "2";
    try {
      const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-cap-"))); temps.push(base);
      const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q");
      for (let i = 0; i < 4; i++) commit(root, { "a.ts": `export const a = ${i};\n` }, `c ${i}`);
      const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
      const projectId = writer.checkout(root)!.project_id, location = writer.location;
      writer.close();
      const lines: string[] = [];
      const facts = await buildCodeFacts(root, projectId, location, text => lines.push(text));
      expect(facts.commits_read).toBe(2);
      expect(facts.commits_total).toBe(4);
      expect(lines[0]).toBe("reading the newest 2 of 4 commits");
    } finally { delete process.env.MEX_TEST_HISTORY_COMMITS; }
  });

});

describe("keeping code facts fresh", () => {
  it("queues a re-read once the mined checkout's HEAD moves, at most every ten minutes", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-fresh-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const now = Date.parse("2026-11-15T12:00:00Z");
      const facts = (minutesAgo: number, head = "a".repeat(40)) => writeFactFile(writer.location, projectId, "code-facts.json",
        { ...skippedFacts("no git"), skipped: null, head, checkout: root, built_at: new Date(now - minutesAgo * 60_000).toISOString() });
      const queued: string[] = [];
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => { queued.push(`${options.kind}:${(options.params as { checkout: string }).checkout}`); return queueJob(w, options); };
      const moved = () => "b".repeat(40);

      const proposed = (value: unknown) => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify(value));
      // Entries already proposed in full by this version at the mined HEAD.
      proposed({ head: "b".repeat(40), version: ENTRIES_VERSION, complete: true });
      facts(REMINE_MS / 60_000 - 1);
      expect(queueStaleCodeFacts(writer, queue, now, moved)).toBe(0);
      facts(REMINE_MS / 60_000 + 1, "b".repeat(40));
      expect(queueStaleCodeFacts(writer, queue, now, moved)).toBe(0);
      facts(REMINE_MS / 60_000 + 1);
      setCheckoutEnabled(writer, root, false);
      expect(queueStaleCodeFacts(writer, queue, now, moved)).toBe(0);
      setCheckoutEnabled(writer, root, true);
      expect(queueStaleCodeFacts(writer, queue, now, moved)).toBe(1);
      expect(queued).toEqual([`code-facts:${root}`]);
      // An open job is not queued twice.
      expect(queueStaleCodeFacts(writer, queue, now, moved)).toBe(0);
    } finally { writer.close(); }
  });

  it("queues at an unmoved HEAD when this version never proposed the facts as entries", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-entries-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const now = Date.parse("2026-11-15T12:00:00Z"), head = "a".repeat(40);
      writeFactFile(writer.location, projectId, "code-facts.json",
        { ...skippedFacts("no git"), skipped: null, head, checkout: root, built_at: new Date(now - REMINE_MS - 60_000).toISOString() });
      const proposed = (value: unknown) => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify(value));
      let jobs = 0;
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => { jobs++; return { existing: false } as ReturnType<typeof queueJob>; };
      const same = () => head;
      // Facts mined before entries existed: queued once HEAD is read, though it hasn't moved.
      expect(queueStaleCodeFacts(writer, queue, now, same)).toBe(1);
      // An older entries version is proposed again.
      proposed({ head, version: ENTRIES_VERSION - 1, complete: true });
      expect(queueStaleCodeFacts(writer, queue, now, same)).toBe(1);
      // Tried by this version but incomplete: retry at the same HEAD after the re-mine gap.
      proposed({ head, version: ENTRIES_VERSION, complete: false });
      expect(queueStaleCodeFacts(writer, queue, now, same)).toBe(1);
      proposed({ head, version: ENTRIES_VERSION, complete: true });
      expect(queueStaleCodeFacts(writer, queue, now, same)).toBe(0);
      expect(jobs).toBe(3);
    } finally { writer.close(); }
  });

  it("re-reads a same-HEAD cache that still carries history-only generated hints", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-history-cache-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const now = Date.parse("2026-11-15T12:00:00Z"), head = "a".repeat(40);
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root,
        built_at: new Date(now - REMINE_MS - 60_000).toISOString(),
        generated: [{ path: "src/hand.ts", signal: "history" }, { path: "src/marked.ts", signal: "marker" }],
      });
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify({ head, version: ENTRIES_VERSION, complete: true }));
      let jobs = 0;
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => { jobs++; return { existing: false } as ReturnType<typeof queueJob>; };
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
      expect(jobs).toBe(1);
    } finally { writer.close(); }
  });

  it("counts only marker and .gitattributes files on the finish screen, including an old cache", () => {
    const row = { kind: "code-facts", state: "done", results: 0, reason: null } as never;
    const facts = {
      version: 1 as const, built_at: "", head: "a", commits_read: 3, skipped: null, change_together: [], layer_rules: [],
      generated: [
        { path: "src/marked.ts", signal: "marker" as const },
        { path: "src/hand.ts", signal: "history" as const },
        { path: "ui/a.snap", signal: "gitattributes" as const },
      ],
    };
    expect(resultFindings([row], facts)).toEqual([
      { state: "ok", text: "Git history (3 commits): no files change together often enough yet, 2 generated files" },
    ]);
    expect(resultFindings([row], { ...facts, generated: undefined as never })).toEqual([
      { state: "ok", text: "Git history (3 commits): no files change together often enough yet" },
    ]);
  });

  it("rejects a cached generated list that is null, empty, unknown, or not a repo path", () => {
    expect(cachedGenerated(null)).toBeUndefined();
    expect(cachedGenerated(undefined)).toBeUndefined();
    expect(cachedGenerated({ generated: null })).toBeUndefined();
    expect(cachedGenerated({ generated: "src/marked.ts" })).toBeUndefined();
    expect(cachedGenerated({ generated: [{ path: "src/marked.ts" }] })).toBeUndefined();
    expect(cachedGenerated({ generated: [{ path: "", signal: "marker" }] })).toBeUndefined();
    expect(cachedGenerated({ generated: [{ path: "src/marked.ts", signal: "" }] })).toBeUndefined();
    expect(cachedGenerated({ generated: [{ path: "src/marked.ts", signal: "codegen" }] })).toBeUndefined();
    expect(cachedGenerated({ generated: [{ path: "../secret.ts", signal: "marker" }] })).toBeUndefined();
    expect(cachedGenerated({ generated: [{ path: "/tmp/marked.ts", signal: "marker" }] })).toBeUndefined();
    expect(cachedGenerated({ generated: [null] })).toBeUndefined();
    expect(cachedGenerated({ generated: [{ path: "src/marked.ts", signal: "marker", extra: true }, { path: "ui/a.snap", signal: "gitattributes" }, { path: "src/hand.ts", signal: "history" }] }))
      .toEqual([{ path: "src/marked.ts", signal: "marker" }, { path: "ui/a.snap", signal: "gitattributes" }, { path: "src/hand.ts", signal: "history" }]);
  });

  it("re-reads a same-HEAD cache whose generated rows use an unknown signal or an empty path", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-unknown-cache-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const now = Date.parse("2026-11-15T12:00:00Z"), head = "a".repeat(40);
      const aged = new Date(now - REMINE_MS - 60_000).toISOString();
      const proposed = () => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify({ head, version: ENTRIES_VERSION, complete: true }));
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => ({ existing: false } as ReturnType<typeof queueJob>);
      proposed();
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root, built_at: aged,
        generated: [{ path: "src/marked.ts", signal: "codegen" as never }],
      });
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root, built_at: aged,
        generated: [{ path: "", signal: "marker" }],
      });
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root, built_at: aged,
        generated: [{ path: "src/marked.ts", signal: "marker" }],
      });
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(0);
    } finally { writer.close(); }
  });

  it("rebuilds a malformed v1 cache and still queues an unrelated project", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-malformed-"))); temps.push(base);
    const root = join(base, "repo"), other = join(base, "other");
    mkdirSync(root); mkdirSync(other);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const rootPath = writer.checkout(root)!.path;
      writer.register(projectIdentity(other));
      const otherId = writer.checkout(other)!.project_id;
      const otherPath = writer.checkout(other)!.path;
      const now = Date.parse("2026-11-15T12:00:00Z"), head = "a".repeat(40), moved = "b".repeat(40);
      const aged = new Date(now - REMINE_MS - 60_000).toISOString();
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: rootPath, built_at: aged, generated: undefined,
      });
      writeFactFile(writer.location, otherId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: otherPath, built_at: aged,
      });
      const proposed = (id: string, value: unknown) => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(id, ENTRIES_KEY, JSON.stringify(value));
      proposed(projectId, { head, version: ENTRIES_VERSION, complete: true });
      proposed(otherId, { head, version: ENTRIES_VERSION, complete: true });
      const queued: string[] = [];
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => {
        queued.push((options.params as { checkout: string }).checkout);
        return { existing: false } as ReturnType<typeof queueJob>;
      };
      expect(queueStaleCodeFacts(writer, queue, now, checkout => checkout === otherPath ? moved : head)).toBe(2);
      expect(queued.sort()).toEqual([otherPath, rootPath].sort());

      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: rootPath, built_at: aged,
        generated: [{ path: "src/marked.ts" }],
      });
      queued.length = 0;
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
      expect(queued).toEqual([rootPath]);
    } finally { writer.close(); }
  });

  it("leaves a future entries receipt alone, even when it is incomplete", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-future-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const now = Date.parse("2026-11-15T12:00:00Z"), head = "a".repeat(40);
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root,
        built_at: new Date(now - REMINE_MS - 60_000).toISOString(),
      });
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify({ head, version: ENTRIES_VERSION + 1, complete: false }));
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => ({ existing: false } as ReturnType<typeof queueJob>);
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(0);
    } finally { writer.close(); }
  });

  it("does not queue a future receipt after HEAD moves, the cache is missing, or the facts HEAD differs", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-future-scope-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const now = Date.parse("2026-11-15T12:00:00Z"), headA = "a".repeat(40), headB = "b".repeat(40);
      const aged = new Date(now - REMINE_MS - 60_000).toISOString();
      const proposed = (value: unknown) => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify(value));
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => ({ existing: false } as ReturnType<typeof queueJob>);
      proposed({ head: headA, version: ENTRIES_VERSION + 1, complete: false });
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head: headA, checkout: root, built_at: aged,
      });
      expect(queueStaleCodeFacts(writer, queue, now, () => headB)).toBe(0);
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head: headB, checkout: root, built_at: aged,
      });
      expect(queueStaleCodeFacts(writer, queue, now, () => headB)).toBe(0);
      rmSync(join(writer.location.home, "projects", projectId, "code-facts.json"));
      expect(readFactFile(writer.location, projectId, "code-facts.json")).toBeUndefined();
      expect(queueStaleCodeFacts(writer, queue, now, () => headB)).toBe(0);
    } finally { writer.close(); }
  });

  it("retries a current receipt unless complete is explicitly true, and keeps older receipts compatible", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-complete-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const now = Date.parse("2026-11-15T12:00:00Z"), head = "a".repeat(40);
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root,
        built_at: new Date(now - REMINE_MS - 60_000).toISOString(),
      });
      const proposed = (value: unknown) => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify(value));
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => ({ existing: false } as ReturnType<typeof queueJob>);
      proposed({ head, version: ENTRIES_VERSION - 1 });
      expect(readEntriesProposed(writer, projectId)).toMatchObject({ head, version: ENTRIES_VERSION - 1, complete: true });
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
      proposed({ head, version: ENTRIES_VERSION });
      expect(readEntriesProposed(writer, projectId)?.complete).toBe(false);
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
      proposed({ head, version: ENTRIES_VERSION, complete: "true" });
      expect(readEntriesProposed(writer, projectId)?.complete).toBe(false);
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
      proposed({ head, version: ENTRIES_VERSION, complete: true });
      expect(readEntriesProposed(writer, projectId)?.complete).toBe(true);
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(0);
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root,
        built_at: new Date(now - REMINE_MS / 2).toISOString(),
      });
      proposed({ head, version: ENTRIES_VERSION, complete: false });
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(0);
    } finally { writer.close(); }
  });

  it("retries when the receipt HEAD does not match the facts, and waits out the re-mine gap", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-receipt-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root);
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const now = Date.parse("2026-11-15T12:00:00Z"), head = "a".repeat(40);
      const facts = (minutesAgo: number) => writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root,
        built_at: new Date(now - minutesAgo * 60_000).toISOString(),
      });
      const proposed = (value: unknown) => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify(value));
      const queue = (w: typeof writer, options: Parameters<typeof queueJob>[1]) => ({ existing: false } as ReturnType<typeof queueJob>);
      facts(REMINE_MS / 60_000 + 1);
      proposed({ head: "b".repeat(40), version: ENTRIES_VERSION, complete: true });
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
      proposed({ head, version: ENTRIES_VERSION, complete: false });
      facts(REMINE_MS / 60_000 - 1);
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(0);
      facts(REMINE_MS / 60_000 + 1);
      expect(queueStaleCodeFacts(writer, queue, now, () => head)).toBe(1);
    } finally { writer.close(); }
  });
});

describe("the code-facts job cache", () => {
  it("rebuilds a malformed same-HEAD cache and skips a future receipt at that HEAD", { timeout: 60_000 }, async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-job-cache-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q");
    commit(root, { "src/marked.ts": "// @generated\nexport {};\n" }, "init");
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const head = git(root, "rev-parse", "HEAD");
      const self = ownerId("foreground");
      const run = async () => {
        const queued = queueJob(writer, { kind: "code-facts", projectId, params: { checkout: root } }).job;
        expect(await runOneBatch(writer, self, { only: new Set([queued.id]) })).toBe("ran");
        return (writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC").get(queued.id) as { summary: string }).summary;
      };
      writeFactFile(writer.location, projectId, "code-facts.json", {
        ...skippedFacts("no git"), skipped: null, head, checkout: root, built_at: "2026-11-15T12:00:00.000Z", generated: undefined,
      });
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify({ head, version: ENTRIES_VERSION, complete: true }));
      expect(await run()).not.toMatch(/^unchanged since /u);
      expect(readFactFile<{ version: number; generated: unknown }>(writer.location, projectId, "code-facts.json")?.generated).toEqual([
        { path: "src/marked.ts", signal: "marker" },
      ]);

      const kept = readFactFile<{ version: number; built_at: string }>(writer.location, projectId, "code-facts.json")!;
      writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify({ head, version: ENTRIES_VERSION + 1, complete: false }));
      expect(await run()).toMatch(/^unchanged since [0-9a-f]{7}$/u);
      expect(readFactFile<{ version: number; built_at: string }>(writer.location, projectId, "code-facts.json")!.built_at).toBe(kept.built_at);
    } finally { writer.close(); }
  });

  it("leaves a future receipt, cache and entries untouched after HEAD moves, a missing cache, or a queued job", { timeout: 60_000 }, async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-code-facts-future-job-"))); temps.push(base);
    const root = join(base, "repo"); mkdirSync(root); git(root, "init", "-q");
    commit(root, { "src/marked.ts": "// @generated\nexport {};\n" }, "init");
    const writer = openRecord({ home: join(base, "home"), projectPath: root, isNetwork: () => false });
    try {
      const projectId = writer.checkout(root)!.project_id;
      const headA = git(root, "rev-parse", "HEAD");
      const self = ownerId("foreground");
      const receipt = { head: headA, version: ENTRIES_VERSION + 1, complete: false };
      const proposed = () => writer.db.prepare("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value")
        .run(projectId, ENTRIES_KEY, JSON.stringify(receipt));
      const run = async (checkout = root) => {
        const queued = queueJob(writer, { kind: "code-facts", projectId, params: { checkout } }).job;
        expect(await runOneBatch(writer, self, { only: new Set([queued.id]) })).toBe("ran");
        return (writer.db.prepare("SELECT summary FROM job_results WHERE job_id=? ORDER BY batch DESC").get(queued.id) as { summary: string }).summary;
      };
      const factsPath = join(writer.location.home, "projects", projectId, "code-facts.json");
      const keptFacts = {
        ...skippedFacts("no git"), skipped: null, head: headA, checkout: root, built_at: "2026-11-15T12:00:00.000Z",
        generated: [{ path: "src/from-future.ts", signal: "marker" as const }],
      };

      const queuedFirst = queueJob(writer, { kind: "code-facts", projectId, params: { checkout: root } }).job;
      writeFactFile(writer.location, projectId, "code-facts.json", keptFacts);
      proposed();
      expect(await runOneBatch(writer, self, { only: new Set([queuedFirst.id]) })).toBe("ran");
      expect(readFactFile(writer.location, projectId, "code-facts.json")).toMatchObject(keptFacts);
      expect(writer.setting(projectId, ENTRIES_KEY)).toBe(JSON.stringify(receipt));

      commit(root, { "src/marked.ts": "// @generated\nexport {};\n// moved\n" }, "head b");
      expect(await run()).toMatch(/^unchanged since [0-9a-f]{7}$/u);
      expect(readFactFile(writer.location, projectId, "code-facts.json")).toMatchObject(keptFacts);
      expect(writer.setting(projectId, ENTRIES_KEY)).toBe(JSON.stringify(receipt));

      rmSync(factsPath);
      expect(await run()).toMatch(/^unchanged since [0-9a-f]{7}$/u);
      expect(readFactFile(writer.location, projectId, "code-facts.json")).toBeUndefined();
      expect(writer.setting(projectId, ENTRIES_KEY)).toBe(JSON.stringify(receipt));

      writeFactFile(writer.location, projectId, "code-facts.json", keptFacts);
      const other = join(base, "other"); mkdirSync(other); git(other, "init", "-q");
      commit(other, { "src/other.ts": "export {};\n" }, "other");
      expect(await run(other)).toMatch(/^unchanged since [0-9a-f]{7}$/u);
      expect(readFactFile(writer.location, projectId, "code-facts.json")).toMatchObject(keptFacts);
      expect(writer.setting(projectId, ENTRIES_KEY)).toBe(JSON.stringify(receipt));
    } finally { writer.close(); }
  });
});
