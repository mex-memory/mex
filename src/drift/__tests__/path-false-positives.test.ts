import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractClaims } from "../claims.js";
import { checkPaths } from "../checkers/path.js";

/**
 * Cases from issue #143 (MISSING_PATH false positives) plus the
 * version-shaped-ref case found on 0.8.x. Each scaffold is its own git
 * repository so `git check-ignore` resolves against the fixture rather than
 * whatever repository the temp directory happens to sit inside.
 */
function runScaffold(markdown: string, extraFiles: Record<string, string> = {}) {
  const projectRoot = mkdtempSync(join(tmpdir(), "mex-drift-"));
  execFileSync("git", ["init", "-q"], { cwd: projectRoot });

  const scaffoldRoot = join(projectRoot, ".mex");
  mkdirSync(scaffoldRoot, { recursive: true });

  for (const [relative, contents] of Object.entries(extraFiles)) {
    const target = join(projectRoot, relative);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, contents);
  }

  const docPath = join(scaffoldRoot, "ROUTER.md");
  writeFileSync(docPath, markdown);

  const claims = extractClaims(docPath, ".mex/ROUTER.md");
  return checkPaths(claims, projectRoot, scaffoldRoot);
}

const missingPaths = (markdown: string, extraFiles?: Record<string, string>) =>
  runScaffold(markdown, extraFiles)
    .filter((issue) => issue.code === "MISSING_PATH")
    .map((issue) => issue.claim?.value);

describe("MISSING_PATH false positives", () => {
  it("downgrades capitalized bare prose names but keeps missing files as errors", () => {
    const issues = runScaffold("Requires `Runtime.js` 18. The file `utils.js` and `src/app.js` are used.");
    expect(issues.map((issue) => [issue.claim?.value, issue.severity])).toEqual([
      ["Runtime.js", "warning"], ["utils.js", "error"], ["src/app.js", "error"],
    ]);
  });

  it("does not claim alternation shorthand as a single path (#202 defect 4)", () => {
    expect(missingPaths("The existing unit tests in `tests/grounding|traversal|edges|store.test.ts`.")).toEqual([]);
    expect(missingPaths("See `src/missing.ts` and `tests/a|b.test.ts`.")).toEqual(["src/missing.ts"]);
  });

  it("treats an unrooted leading slash as a route but checks paths in real directories", () => {
    expect(missingPaths("Serve `/index.html`, then load `/src/app.js` and `/src/real.js`.", { "src/real.js": "" }))
      .toEqual(["/src/app.js"]);
    expect(missingPaths("Serve `/index.html`.", { "index.html": "" })).toEqual([]);
  });

  it("does not claim a file the document says was deleted (#143 defect 1)", () => {
    expect(
      missingPaths("# Changelog\n\n- Deleted orphaned files: `check_commands.js`\n")
    ).toEqual([]);
  });

  it("does not claim a bare trailing directory (#143 defect 2)", () => {
    expect(missingPaths("# Layout\n\n- Screenshots live in `screenshots/`\n")).toEqual([]);
  });

  it("does not claim a numeric delta (#143 defect 2)", () => {
    expect(missingPaths("# Rating\n\n- Net movement was `+12/-5` this week\n")).toEqual([]);
  });

  it("finds a file inside a dot-directory (#143 defect 3)", () => {
    expect(
      missingPaths("# CI\n\n- The workflow is `deploy.yml`\n", {
        ".github/workflows/deploy.yml": "name: deploy\n",
      })
    ).toEqual([]);
  });

  // Not part of #143. A trailing version number used to read as a file
  // extension, so `release/2.1.0` never reached the unrooted check (#201).
  it("does not claim a version-shaped branch name", () => {
    expect(
      missingPaths("# Release\n\n- Work landed on `release/2.1.0` and `python/3.11`\n")
    ).toEqual([]);
  });

  it("still claims a missing file whose extension has a digit in it", () => {
    expect(
      missingPaths("# Assets\n\n- The intro is `media/intro.mp4`, the notes `docs/setup.md`\n")
    ).toEqual(["media/intro.mp4", "docs/setup.md"]);
  });

  it("still checks a version-shaped value rooted at a directory that exists", () => {
    expect(
      missingPaths("# API\n\n- Clients call `api/v1.2`\n", { "api/README.md": "# API\n" })
    ).toEqual(["api/v1.2"]);
  });

  it("does not claim a pseudo-path pair such as overall/overall", () => {
    expect(missingPaths("# Stats\n\n- Rating shown as `overall/overall`\n")).toEqual([]);
  });

  it("does not claim middot-separated pseudo-paths", () => {
    expect(missingPaths("# Modes\n\n- Queues: `8ball/pro` · `9ball/pro`\n")).toEqual([]);
  });

  it("does not claim a glob", () => {
    expect(
      missingPaths("# Routes\n\n- Admin routes live in `web/routes/admin/*.js`\n")
    ).toEqual([]);
  });

  // Markdown wraps prose freely, so negation has to be scoped to the enclosing
  // paragraph. Scoping it to the raw line missed both of these.
  it("honours negation when the reference is on a continuation line", () => {
    expect(
      missingPaths(
        "# Cleanup\n\n- Deleted orphaned files during the sweep:\n  `check_commands.js`\n"
      )
    ).toEqual([]);
  });

  it("honours negation across a wrapped sentence", () => {
    expect(
      missingPaths("# Cleanup\n\n- The helper was removed, so\n  `legacy_client.py` is gone\n")
    ).toEqual([]);
  });

  it("still checks a directory reference rooted at a directory that exists", () => {
    // The trailing-separator change must not turn every documented directory
    // into prose: `.mex/local/` roots at a real directory and stays a claim.
    expect(missingPaths("# State\n\n- Local state lives in `.mex/local/`\n")).toEqual([
      ".mex/local/",
    ]);
  });
});
