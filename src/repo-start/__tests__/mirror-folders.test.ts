import { describe, expect, it } from "vitest";
import { mirrorFolders, mirrorGroups } from "../history/mirrors.js";
import { PAIR_PARAMS, type Commit } from "../history/mine.js";

const headTime = 2_000_000_000;
const dates = 180 * 86400;
const names = ["setup", "options", "usage", "setup", "usage"];
const history = (files: string[][]): Commit[] =>
  files.map((paths, index) => ({ hash: (index + 1).toString(16).padStart(40, "0"), time: headTime - index, files: paths }));
const docs = () => history(names.map(name => [`docs/source/topic/${name}.rst`, `docsv/topic/${name}.md`]));
const tracked = (commits: Commit[]) => new Set(commits.flatMap(commit => commit.files));
const mine = (commits: Commit[], files = tracked(commits), generated = new Set<string>()) => mirrorFolders(commits, files, headTime, generated);

describe("mining folder mirrors", () => {
  it("learns one folder pair from five commits changing the same relative pages across extensions", () => {
    const commits = docs();
    expect(mine(commits)).toMatchObject([{
      a: "docs/source", b: "docsv", commits: commits.map(commit => commit.hash), stems: ["options", "setup", "usage"], share: 1,
      example: ["docs/source/topic/setup.rst", "docsv/topic/setup.md"],
    }]);
  });

  it("measures the share on files that have a twin, ignores twinless files and bulk changes", () => {
    const commits = docs();
    commits.push({ hash: "f".repeat(40), time: headTime, files: ["docsv/topic/setup.md"] });
    commits.push({ hash: "e".repeat(40), time: headTime, files: ["docs/source/topic/setup.rst", "docsv/topic/setup.md",
      ...Array.from({ length: PAIR_PARAMS.bulkFiles }, (_, index) => `bulk/${index}.md`)] });
    expect(mine(commits)).toMatchObject([{ commits: commits.slice(0, 5).map(commit => commit.hash), share: 5 / 6 }]);
    // Pages only one tree has, and the new tree's own config, are no evidence either way.
    for (let i = 0; i < 15; i++) commits.push({ hash: `solo-${i}`, time: headTime, files: ["docsv/solo.md", "docsv/.vitepress/config.ts"] });
    expect(mine(commits)).toMatchObject([{ share: 5 / 6 }]);
    // One-sided edits of twinned pages lower it: 5 of 21 still passes, 5 of 26 does not.
    for (let i = 0; i < 15; i++) commits.push({ hash: `one-${i}`, time: headTime, files: ["docs/source/topic/usage.rst"] });
    expect(mine(commits)).toMatchObject([{ share: 5 / 21 }]);
    for (let i = 0; i < 5; i++) commits.push({ hash: `two-${i}`, time: headTime, files: ["docs/source/topic/options.rst"] });
    expect(mine(commits)).toEqual([]);
  });

  it("learns a copy nested inside its original and keeps the copy's files off the original's side", () => {
    const commits = history(names.map(name => [`pkg/adapters/${name}.py`, `pkg/sync/adapters/${name}.py`]));
    expect(mine(commits)).toMatchObject([{ a: "pkg", b: "pkg/sync", share: 1 }]);
    // An edit inside pkg/sync/ alone is a one-sided edit of the copy, not of both sides.
    commits.push({ hash: "f".repeat(40), time: headTime, files: ["pkg/sync/adapters/setup.py"] });
    expect(mine(commits)).toMatchObject([{ share: 5 / 6 }]);
  });

  it("uses the head inventory to detect generic names, even with an extra rare stem", () => {
    const names = ["index.ts", "composer.json", "README.rst", "specific.md"];
    const commits = history([...names, "index.ts"].map(name => [`first/${name}`, `second/${name}`]));
    const files = tracked(commits);
    for (const name of names.slice(0, 3)) for (let i = 0; i < 6; i++) files.add(`other/${i}/${name}`);
    expect(mine(commits, files)).toEqual([]);
    expect(mine(commits)).toHaveLength(1);
  });

  it("discards sweeps of four pairs and keeps the same evidence when only three are present", () => {
    const files = names.map(name => Array.from({ length: 4 }, (_, i) => [`source/left${i}/${name}${i}.ts`, `target/right${i}/${name}${i}.ts`]).flat());
    expect(mine(history(files))).toEqual([]);
    expect(mine(history(files.map(paths => paths.slice(0, 6))))).toHaveLength(3);
  });

  it.each([
    ["tests against code", "src", "test"],
  ])("rejects %s", (_reason, a, b) => {
    expect(mine(history(names.map(name => [`${a}/${name}.php`, `${b}/${name}.php`])))).toEqual([]);
  });

  it("treats two fixture trees as peers and distinguishes prefix-sharing roots", () => {
    const commits = history(names.map(name => [`tests/Entity/${name}.php`, `tests/Entity-data/${name}.php`]));
    expect(mine(commits)).toMatchObject([{ a: "tests/Entity", b: "tests/Entity-data", share: 1 }]);
  });

  it("requires existing twins at the pin and a joint commit in the last 180 days", () => {
    const commits = docs();
    expect(mine(commits, new Set([...tracked(commits)].filter(path => !path.startsWith("docsv/"))))).toEqual([]);
    expect(mine(commits, new Set([...tracked(commits)].filter(path => !path.endsWith("usage.md")).concat("docsv/other.md")))).toEqual([]);
    const aged = commits.map(commit => ({ ...commit, time: commit.time! - dates }));
    expect(mine(aged)).toHaveLength(1);
    expect(mine(aged.map(commit => ({ ...commit, time: commit.time! - 1 })))).toEqual([]);
  });

  it("requires four distinct commits and three stems, never counting generated files or lockfiles", () => {
    const commits = history(["main.ts", "options.ts", "package-lock.json", "generated.ts", "main.ts"]
      .map(name => [`first/${name}`, `second/${name}`]));
    expect(mine(commits)).toHaveLength(1);
    expect(mine(commits, tracked(commits), new Set(["first/generated.ts"]))).toEqual([]);
    expect(mine([...docs().slice(0, 3), ...docs().slice(0, 3)])).toEqual([]);
  });

  it("groups four mutual peers, keeps chains separate, and caps by strongest commit count", () => {
    const roots = ["docs/sdks/rest", "docs/sdks/typescript", "docs/sdks/kotlin", "docs/sdks/swift"];
    const commits = history(roots.flatMap(omitted => names.map(name =>
      roots.filter(root => root !== omitted).map(root => `${root}/${name}.mdx`))));
    const pairs = mine(commits);
    expect(pairs).toHaveLength(6);
    expect(mirrorGroups(pairs, commits)).toMatchObject([{ roots: [...roots].sort(), commits: commits.map(commit => commit.hash), extensions: [".mdx"] }]);
    expect(mirrorGroups(pairs.filter(pair => pair.a === roots[2]), commits)).toHaveLength(3);
    const separate = history([4, 5, 6, 7].flatMap((count, i) =>
      Array.from({ length: count }, (_, j) => [`left/left-${i}/name-${i}-${j}.md`, `right/right-${i}/name-${i}-${j}.md`])));
    expect(mirrorGroups(mine(separate), separate).map(group => group.commits.length)).toEqual([7, 6, 5]);
  });
});
