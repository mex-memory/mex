import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Stopped } from "../forge.js";
import { FILE_BYTES, PinnedTree } from "../git.js";
import * as gitReads from "../git.js";
import { Gaps } from "../harvest/evidence.js";
import { docKind } from "../harvest/documents.js";
import { localInventory } from "../harvest/local.js";
import type { HarvestOptions } from "../harvest/types.js";

let root = "";

function git(args: string[]): void {
  execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, ".none"), GIT_TERMINAL_PROMPT: "0" } });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "mex-read-many-"));
  git(["init", "-q", "--initial-branch=main"]);
  mkdirSync(join(root, "docs/developer"), { recursive: true });
  writeFileSync(join(root, "docs/setup.md"), "# Local setup\n\nRun the tests.\n");
  writeFileSync(join(root, "docs/developer/api-keys.mdx"), "# API keys\n\nCreate an API key in the dashboard.\n");
  writeFileSync(join(root, "docs/developer/development-setup.mdx"), "# Setup\n\nRun the repository checks.\n");
  writeFileSync(join(root, "docs/notes.md"), "# Overview\n\nHello.\n");
  writeFileSync(join(root, "docs/empty.md"), "");
  writeFileSync(join(root, "docs/binary.md"), "# Local setup\n\0");
  const exact = Buffer.alloc(FILE_BYTES, 0x62);
  exact.write("# Local setup\n");
  writeFileSync(join(root, "docs/exact.md"), exact);
  const huge = Buffer.alloc(FILE_BYTES + 1, 0x61);
  huge.write("# Local setup\n");
  writeFileSync(join(root, "docs/huge.md"), huge);
  writeFileSync(join(root, "README.md"), "# Readme\n\nInstall the package.\n");
  git(["add", "."]);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture", "-c", "commit.gpgsign=false", "commit", "-qm", "Add docs"]);
});

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

it("reads many blobs the same way as one file at a time", async () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const tree = (await PinnedTree.open(root, head))!;
  const paths = ["docs/setup.md", "docs/setup.md", "docs/notes.md", "docs/empty.md", "docs/binary.md", "docs/exact.md", "docs/huge.md", "docs/missing.md", "README.md"];
  const many = await tree.readMany(paths);
  const one = await Promise.all(paths.map(path => tree.read(path)));
  expect(many).toEqual(one);
  expect(many[0]).toContain("Local setup");
  expect(many[1]).toBe(many[0]);
  expect(many[3]).toBe("");
  expect(many[4]).toBeUndefined();
  expect(many[5]?.length).toBe(FILE_BYTES);
  expect(many[6]).toBeUndefined();
  expect(many[7]).toBeUndefined();

  const expected: string[] = [];
  for (const path of tree.paths()) {
    const kind = docKind(path, await tree.read(path));
    if (kind === "doc" || kind === "adr") expected.push(path);
  }
  const options = { checkout: root, head, since: "2020-01-01T00:00:00.000Z", until: "2027-01-01T00:00:00.000Z" } as unknown as HarvestOptions;
  const inventory = await localInventory(options, head, tree, new Gaps());
  expect([...inventory.local.doc, ...inventory.local.adr].map(point => point.id).sort()).toEqual(expected.sort());
  expect(expected).toContain("docs/setup.md");
  expect(expected).toContain("docs/developer/development-setup.mdx");
  expect(expected).not.toContain("docs/developer/api-keys.mdx");
  expect(expected).not.toContain("docs/huge.md");
  expect(expected).not.toContain("docs/binary.md");
  const single = vi.spyOn(tree, "read").mockRejectedValue(new Error("single"));
  const batched = await tree.readMany(["docs/setup.md", "docs/notes.md"]);
  expect(batched[0]).toContain("Local setup");
  expect(batched[1]).toContain("Overview");
  expect(single).not.toHaveBeenCalled();
});

it("stops before reading history when the count was cancelled", async () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const tree = (await PinnedTree.open(root, head))!;
  const options = { checkout: root, head, since: "2020-01-01T00:00:00.000Z", until: "2027-01-01T00:00:00.000Z" } as unknown as HarvestOptions;
  await expect(localInventory(options, head, tree, new Gaps(), AbortSignal.abort())).rejects.toBeInstanceOf(Stopped);
});

it("streams a tree larger than the old output limit without checking its files out", async () => {
  const run = (args: string[], input?: string, maxBuffer?: number) =>
    execFileSync("git", args, { cwd: root, input, maxBuffer, windowsHide: true });
  const oid = run(["rev-parse", "HEAD:README.md"]).toString().trim();
  const prefix = "docs/" + "directory".repeat(14) + "/";
  const path = (i: number) => prefix + `part-${String(i).padStart(5, "0")}.md`;
  const count = 24_000;
  const unicode = "docs/zz-caf\u00e9.md";
  const index = Array.from({ length: count }, (_, i) => `100644 ${oid}\t${path(i)}\0`).join("")
    + `100644 ${oid}\t${unicode}\0` + `100644 ${oid}\t.mex/pattern.md\0`
    + `120000 ${oid}\tsymbolic\0`;
  run(["update-index", "-z", "--index-info"], index);
  const head = run(["write-tree"]).toString().trim();
  try {
    expect(run(["ls-tree", "-rz", head], undefined, 8 << 20).length).toBeGreaterThan(4 << 20);
    const tree = await PinnedTree.open(root, head);
    expect(tree?.has(path(0))).toBe(true);
    expect(tree?.has(path(count - 1))).toBe(true);
    expect(tree?.has(unicode)).toBe(true);
    expect(tree?.has("symbolic")).toBe(false);
    expect(tree?.knowledgePaths()).toEqual(["pattern.md"]);
    await expect(tree?.read(path(count - 1))).resolves.toContain("# Readme");
  } finally { run(["read-tree", "HEAD"]); }
  await expect(PinnedTree.open(root, "0".repeat(40))).resolves.toBeUndefined();
}, 20_000);

it("uses complete local commits when the Git history sample exceeds its byte limit", async () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const log = await gitReads.historyPrefix(root, ["log", "-1", "--format=%H%n%H", head], 50, 10_000);
  expect(log).toEqual({ text: head + "\n" + head.slice(0, 9), truncated: true });
  const complete = "a".repeat(40);
  const partial = "b".repeat(40);
  const history = vi.spyOn(gitReads, "historyPrefix").mockResolvedValue({
    truncated: true,
    text: ["", complete, "1700000000", "c".repeat(40), "Fix regression caused by initial setup", "", "\nsrc/app.ts",
      "", partial, "1690000000", "d".repeat(40), "Fix regression caused by initial startup", "", "\nsrc/par"].join("\0"),
  });
  try {
    const tree = new PinnedTree(root, head, new Map());
    const gaps = new Gaps();
    const options = { checkout: root, head, since: "2020-01-01T00:00:00.000Z", until: "2027-01-01T00:00:00.000Z" } as HarvestOptions;
    const inventory = await localInventory(options, head, tree, gaps);
    expect(inventory.local.cause.map(point => point.id)).toEqual([complete]);
    expect([...gaps.messages]).toEqual(["Local history was limited to the newest commit."]);
  } finally { history.mockRestore(); }
});
