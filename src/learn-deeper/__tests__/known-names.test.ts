import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Proposal } from "../../knowledge/gate-types.js";
import { openRecord } from "../../record/index.js";
import { FILE_BYTES, PinnedTree } from "../git.js";
import { createNameScan, NAME_READ_BATCH, partitionKnownNames, shownNames, unknownNames, type NameTree } from "../known-names.js";
import { publicationDropsKey, readPublicationDrops, recordPublicationDrops } from "../publication-drops.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function tree(files: Record<string, string | undefined>): NameTree & { reads: string[][] } {
  const reads: string[][] = [];
  return {
    reads,
    paths: () => Object.keys(files),
    readMany: async paths => {
      reads.push([...paths]);
      return paths.map(path => files[path]);
    },
  };
}

const rule = (text: string, evidence = ""): Parameters<typeof unknownNames>[1] =>
  ({ text, oneLine: text, source: evidence ? { quote: evidence, text: evidence } : undefined });

it("drops a name the repository does not have and keeps one the cited text does", async () => {
  const files = tree({ "src/config.py": "excluded_urls = []\n" });
  const scan = createNameScan();
  const missing = await unknownNames(files, rule("Support `exclude_urls` and `url_filter`."), scan);
  expect(missing).toEqual(["exclude_urls", "url_filter"]);
  const reads = files.reads.length;
  expect(reads).toBeGreaterThan(0);
  expect(await unknownNames(files, rule("Support `exclude_urls`.", "Set exclude_urls on the client."), createNameScan())).toEqual([]);
  expect(files.reads.length).toBe(reads);
});

it("keeps a name that is only a tracked path, and does not check a command with spaces", async () => {
  const files = tree({ "docs/CHANGELOG.md": "# Notes\n" });
  const scan = createNameScan();
  expect(await unknownNames(files, rule("Update `CHANGELOG.md` when the behavior changes."), scan)).toEqual([]);
  expect(files.reads).toEqual([]);
  expect(shownNames("Run `uv run pytest` before you push.")).toEqual([]);
  expect(await unknownNames(files, rule("Run `uv run pytest` before you push."), scan)).toEqual([]);
  expect(shownNames("Use `for` and `map` here.")).toEqual([]);
  expect(shownNames("Call `widget()`.")).toEqual(["widget"]);
  expect(shownNames("Return `true` from `ok`.")).toEqual(["true"]);
  shownNames("`" + "n".repeat(80) + "`");
  expect(shownNames("`id_ok`")).toEqual(["id_ok"]);
});

it("keeps a linter rule the entry's own check records as not in the config yet", async () => {
  const files = tree({ ".eslintrc.json": "{\"rules\":{\"eqeqeq\":\"error\"}}\n" });
  const lint = {
    text: "Avoid console output. This repo's linter can enforce it: enable `no-console` in `.eslintrc.json`.",
    checks: [{ kind: "pattern", target: { scope: ".eslintrc.json", pattern: "no-console", match: "literal", expect: "exact" }, saw: { count: 0 } }],
  };
  expect(await unknownNames(files, lint, createNameScan())).toEqual([]);
  const same = { text: lint.text };
  expect(await unknownNames(files, same, createNameScan())).toEqual(["no-console"]);
  const mixed = { ...lint, text: "Support `exclude_urls`. " + lint.text };
  expect(await unknownNames(files, mixed, createNameScan())).toEqual(["exclude_urls"]);
});

it("keeps a path cited as a GitHub URL, a numbered placeholder, and a new file in a real directory", async () => {
  const files = tree({
    "tests/Functional/Issue5926Test.php": "<?php\n",
    "kubernetes/docs/proposals/YYYYMMDD-template.md": "# Template\n",
    "kubernetes/DEVELOPMENT.md": "Name it `YYYYMMDD-title.md`.\n",
    "src/Metadata/Parameter.php": "function withCastToArray() {}\n",
  });
  const quote = "Read https://github.com/open-telemetry/community/blob/main/guides/contributor/README.md before contributing.";
  const scan = createNameScan();
  expect(await unknownNames(files, rule("Read `open-telemetry/community/guides/contributor/README.md`.", quote), scan)).toEqual([]);
  expect(files.reads).toEqual([]);
  expect(await unknownNames(files, rule("Do not add `IssueNNNNTest.php`."), scan)).toEqual([]);
  expect(await unknownNames(files, rule("Write `kubernetes/docs/proposals/YYYYMMDD-title.md`."), scan)).toEqual([]);
  expect(await unknownNames(files, rule("Call `Parameter::castToArray`."), scan)).toEqual(["Parameter::castToArray"]);
  expect(await unknownNames(files, rule("Do not add an `Issues/` entry."), scan)).toEqual(["Issues/"]);
});

it("does not read the tree when nothing backticked needs checking", async () => {
  let listed = false;
  const files: NameTree = { paths: () => { listed = true; return []; }, readMany: async () => [] };
  const { kept, dropped } = await partitionKnownNames(files, [{ text: "Use the stable renderer." }], createNameScan());
  expect(kept).toHaveLength(1);
  expect(dropped).toEqual([]);
  expect(listed).toBe(false);
});

it("matches a quoted passage, a fixture, and cited text without treating a different case as the same name", async () => {
  const files = tree({ "src/a.ts": "excluded_urls\n" });
  const quote = { text: "Support `exclude_urls`.", checks: [{ kind: "quote", target: { exact: "the exclude_urls list", prefix: "", suffix: "" } }] };
  expect(await unknownNames(files, quote, createNameScan())).toEqual([]);
  const fixture = { text: "Do not call `oldHelper()`.", checks: [{ kind: "fixture", target: { pairs: [{ path: "src/a.ts", before: { text: "oldHelper()" }, after: { text: "newHelper()" } }] } }] };
  expect(await unknownNames(files, fixture, createNameScan())).toEqual([]);
  const extra = await unknownNames(files, rule("Support `exclude_urls`."), createNameScan(), () => "title: exclude_urls");
  expect(extra).toEqual([]);
  expect(files.reads).toEqual([]);
  expect(await unknownNames(files, rule("Support `Exclude_Urls`."), createNameScan())).toEqual(["Exclude_Urls"]);
});

it("reads each file once per run and stops when every name has been seen", async () => {
  const paths = ["hit.ts", ...Array.from({ length: NAME_READ_BATCH + 5 }, (_, i) => "rest-" + i + ".ts")];
  const files = tree(Object.fromEntries(paths.map(path => [path, path === "hit.ts" ? "class Widget {}" : "other"])));
  const scan = createNameScan();
  expect(await unknownNames(files, rule("Use `Widget`."), scan)).toEqual([]);
  expect(files.reads).toHaveLength(1);
  expect(files.reads[0]).toHaveLength(NAME_READ_BATCH);
  const again = files.reads.length;
  expect(await unknownNames(files, rule("Use `MissingOne`."), scan)).toEqual(["MissingOne"]);
  expect(files.reads[again]).toHaveLength(paths.length - NAME_READ_BATCH);
  const afterMiss = files.reads.length;
  expect(afterMiss).toBeGreaterThan(again);
  expect(await unknownNames(files, rule("Use `MissingTwo`."), scan)).toEqual(["MissingTwo"]);
  expect(files.reads.length).toBe(afterMiss);
});

it("keeps a name in a normal file when a binary file and an oversized file are in the tree", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-names-")));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  git("init", "-q", "--initial-branch=main");
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "src", "ok.ts"), "export const widget = 1;\nexcluded_urls\n");
  writeFileSync(join(root, "docs", "CHANGELOG.md"), "# Notes\n");
  writeFileSync(join(root, "bin.dat"), "onlybin\0");
  const huge = Buffer.alloc(FILE_BYTES + 1, 0x61);
  huge.write("onlyhuge\n");
  writeFileSync(join(root, "huge.txt"), huge);
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const pinned = (await PinnedTree.open(root, git("rev-parse", "HEAD").trim()))!;
  const scan = createNameScan();
  expect(await unknownNames(pinned, rule("Use `widget`."), scan)).toEqual([]);
  expect(await unknownNames(pinned, rule("Read `onlybin`."), scan)).toEqual(["onlybin"]);
  expect(await unknownNames(pinned, rule("Read `onlyhuge`."), scan)).toEqual(["onlyhuge"]);
  expect(await unknownNames(pinned, rule("Support `exclude_urls`."), scan)).toEqual(["exclude_urls"]);
  expect(await unknownNames(pinned, rule("Update `CHANGELOG.md`."), scan)).toEqual([]);
});

it("records the failing names and leaves private text out of the drop log", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-name-drops-")));
  roots.push(root);
  const checkout = join(root, "repo");
  mkdirSync(checkout);
  const writer = openRecord({ projectPath: checkout, home: join(root, "home"), create: true });
  try {
    const project = writer.checkout(checkout)!.project_id;
    const proposal = (id: string): Proposal => ({ id, producer: "learn-deeper", kind: "rule", text: "Support `exclude_urls`.",
      model: "none", source: { type: "review", ref: "https://example.invalid/pull/1" } });
    const detail = "This rule names exclude_urls, url_filter, which is not in the repository or the cited text.";
    recordPublicationDrops(writer, project, "job-1", [proposal("mx_example1"), proposal("mx_example2")], [
      { status: "dropped", reason: "unknown-name", detail: "C:\\secret\\notes", names: ["exclude_urls", "url_filter"] },
      { status: "dropped", reason: "unknown-name", detail: "bad name stays out", names: ["bad name"] },
    ]);
    const stored = writer.setting(project, publicationDropsKey("job-1"))!;
    expect(stored).not.toContain("secret");
    expect(stored).not.toContain("bad name");
    expect(readPublicationDrops(stored)).toEqual([
      { entryId: "mx_example1", reason: "unknown-name", detail },
      { entryId: "mx_example2", reason: "unknown-name", detail: "This rule names something that is not in the repository or the cited text." },
    ]);
    expect(readPublicationDrops("x".repeat(16385))).toEqual([]);
  } finally { writer.close(); }
});

it("reaches the name check from docs, norms, patterns, the gate, triage, and recent decisions", () => {
  const source = readFileSync(new URL("../pipeline.ts", import.meta.url), "utf8");
  const body = (name: string) => {
    const start = source.search(new RegExp("async function " + name + "(?:<|\\()", "u"));
    expect(start, name).toBeGreaterThan(-1);
    const next = source.indexOf("\nasync function ", start + 20);
    return source.slice(start, next < 0 ? source.length : next);
  };
  expect(body("withPublicationChecks")).toContain("partitionKnownNames");
  for (const name of ["writeProcedure", "publishDrafts", "publishRecent"]) expect(body(name)).toContain("withPublicationChecks");
  const window = body("writeWindow");
  expect(window).toContain("publishDrafts");
  expect(window).toContain("writeDrafts");
  expect(window).toContain("proveDrafts");
  expect(window).toContain("evaluateDrafts");
  expect(body("writeDrafts")).toContain("parseDocs");
  expect(body("writeDrafts")).toContain("parseNorms");
  expect(body("proveDrafts")).toContain("pattern.");
  const batch = body("runPipelineBatch");
  expect(batch).toContain("writeWindow");
  expect(batch).toContain("publishRecent");
  expect(batch).toContain("triage(");
});
