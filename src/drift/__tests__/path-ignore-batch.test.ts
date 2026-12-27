import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPaths } from "../checkers/path.js";
import type { Claim } from "../../types.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mex-ignore-batch-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, ".mex"));
  writeFileSync(join(root, ".gitignore"), ".mex/graph.db\n.mex/local/\n");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("batched ignore checks", () => {
  it.each([
    "/index.html",
    "\\index.html",
    "C:/index.html",
    "C:\\index.html",
    "C:index.html",
    "../outside.html",
    "nested/../../outside.html",
    "nested\\..\\..\\outside.html",
  ])("keeps ignored state out of findings when the batch includes %s", (outside) => {
    const values = [outside, ".mex/graph.db", ".mex/local/", "about/index.html"];
    const claims: Claim[] = values.map((value) => ({
      kind: "path", value, source: ".mex/guide.md", line: 1,
      section: "Paths", negated: false,
    }));
    const issues = checkPaths(claims, root, join(root, ".mex"));
    expect(issues.map((issue) => issue.claim?.value)).toEqual([
      ...(outside === "/index.html" ? [] : [outside]), "about/index.html",
    ]);
  });

  it("still checks relative paths with parent segments contained in the root", () => {
    const claims: Claim[] = [{
      kind: "path", value: ".mex/../.mex/graph.db", source: ".mex/guide.md",
      line: 1, section: "Paths", negated: false,
    }];
    expect(checkPaths(claims, root, join(root, ".mex"))).toEqual([]);
  });

  const missing = (values: string[]) => {
    const claims: Claim[] = values.map((value) => ({
      kind: "path", value, source: ".mex/guide.md", line: 1,
      section: "Paths", negated: false,
    }));
    return checkPaths(claims, root, join(root, ".mex")).map((issue) => issue.claim?.value ?? issue.code);
  };

  it("applies a directory-only rule to an absent directory named without a slash", () => {
    expect(missing([".mex/local", ".mex/missing"])).toEqual([".mex/missing"]);
  });

  it("applies the directory-only rule setup writes to .mex/.gitignore", () => {
    writeFileSync(join(root, ".gitignore"), "");
    writeFileSync(join(root, ".mex", ".gitignore"), "graph.db*\nlocal/\n.cache/\n");
    expect(missing([".mex/local", ".mex/.cache", ".mex/missing"])).toEqual([".mex/missing"]);
  });

  it("does not read a missing file as an ignored directory", () => {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", ".gitignore"), "*/\n");
    expect(missing(["src/foo.ts", "src/generated"])).toEqual(["src/foo.ts"]);
  });

  it.each(["present", "gone"])("keeps the batch intact when a claim names a symlink whose target is %s", (target) => {
    mkdirSync(join(root, "present"));
    symlinkSync(join(root, target), join(root, ".mex", "link"), "junction");
    const values = missing([".mex/link", ".mex/local", "about/index.html"]);
    expect(values).not.toContain("GIT_UNREAD");
    expect(values).not.toContain(".mex/local");
    expect(values).toContain("about/index.html");
  });
});
