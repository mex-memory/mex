import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ruleFindings } from "../../repo-start/command.js";
import { formatRules } from "../rule-cache.js";
import { scanRuleFiles } from "../rule-files.js";

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** Paraphrased shapes from the review audit. Not text from any repository. */
function writeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "mex-rule-review-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function repo(files: Record<string, string>): string {
  const root = writeTree(files);
  execFileSync("git", ["init", "-q", root]);
  return root;
}

function stale(root: string): string[] {
  return scanRuleFiles(root).review.filter(item => item.kind === "stale").map(item => item.message).sort();
}

describe("rule review reports a miss only when it is very likely real", () => {
  it("drops negated, placeholder, ignored, submodule, foreign, vendored, and non-file mentions", () => {
    const root = repo({
      "package.json": JSON.stringify({ scripts: { dev: "vite", test: "vitest" } }),
      ".gitignore": "*.log\noutput/**\n.local/*.json\ntmp/\n",
      "packages/web/.gitignore": "build/\n",
      ".gitmodules": "[submodule \"fixtures/heavy\"]\n\tpath = fixtures/heavy\n\turl = https://example.invalid/heavy.git\n",
      "layouts/page.html": "<p>page</p>\n",
      "vendor/lib/AGENTS.md": "## Layout\n\nThe helper lives in `cmd/helper/run.sh`.\n",
      "third_party/lib/AGENTS.md": "## Upstream\n\nThe tool lives in `cmd/tool/run.sh`.\n",
      "AGENTS.md": [
        "## Commands",
        "",
        "There is **no `npm run build` script**. Use `npm run dev`.",
        "",
        "## Layout",
        "",
        "The layout file is `layouts/page.html`, not `layouts/_default/single.html`.",
        "",
        "## Middleware",
        "",
        "Middleware is no longer registered in `app/Http/Kernel.php`.",
        "",
        "## Examples",
        "",
        "Add a handler at `src/interfaces/request/xx.ts`.",
        "Name the example `test/examples/NN-topic.ts`.",
        "Drop a snapshot at `catalog/YYYY-MM-DD.yaml`.",
        "Save a sample as `TestCases/Pretty/MyTest.cs`.",
        "",
        "## Output",
        "",
        "Logs go to `var/run.log`. The bundle is `output/bundle.min.js`.",
        "Settings land in `.local/config.json`. A restart writes `tmp/restart.txt`.",
        "",
        "## Nested",
        "",
        "The web package writes `packages/web/build/app.js`.",
        "",
        "## Exclude",
        "",
        "Local overrides live in `secret/local.php`.",
        "",
        "## Runtime",
        "",
        "Do not touch `var/pid.txt` while a process is running.",
        "",
        "## Fixtures",
        "",
        "`fixtures/heavy` is a submodule and holds `samples/Demo.Core.dll`.",
        "The submodule ships `fixtures/heavy/Directory.Build.props`.",
        "",
        "## Elsewhere",
        "",
        "In the upstream source repository, the template is `crates/cli/src/guide.rs`.",
        "",
        "## Branches",
        "",
        "Prereleases use the branch `release/v4.6`.",
        "",
        "## Personal",
        "",
        "`notes/my-stories.md` is your own notes and is not part of the repo.",
        "A local lock can live in `.tool/agent.lock.json`.",
        "",
      ].join("\n"),
    });
    appendFileSync(join(root, ".git", "info", "exclude"), "\nsecret/local.php\n");
    expect(stale(root)).toEqual([]);
  });

  it("still reports a moved file, a renamed command, a wrong relative path, a removed file, and a missing rule file", () => {
    const root = repo({
      "package.json": JSON.stringify({ scripts: { "tasks:build": "echo ok", test: "vitest" } }),
      "Makefile": "test:\n\t@echo ok\n",
      ".gitmodules": "[submodule \"fixtures/heavy\"]\n\tpath = fixtures/heavy\n\turl = https://example.invalid/heavy.git\n",
      "src/new/widget.ts": "export {}\n",
      "web/app.css": "body{}\n",
      "web/AGENTS.md": "## Styles\n\nImport `src/app.css`.\n",
      "AGENTS.md": [
        "## Commands",
        "",
        "Run `npm run tools:build`, not `npm run build`.",
        "Run `npm test` and `make test` before `make migrate`.",
        "",
        "## Moved",
        "",
        "The pair names the feature, not the variant: `cmd/widget.ts`. The current file is `src/new/widget.ts`.",
        "",
        "## Removed",
        "",
        "The old models live in `api/db/models.py`.",
        "",
        "## Rules",
        "",
        "Update `web/CLAUDE.md` when the UI no longer needs a separate kit.",
        "",
        "## Mixed",
        "",
        "Use `src/missing.ts`, not `src/legacy/old.ts`.",
        "",
        "## Here",
        "",
        "In this repository, edit `src/local/gone.ts`.",
        "",
        "## Branches",
        "",
        "Prereleases use the branch `release/v4.6`. The notes are `docs/guide.md`.",
        "",
        "## Fixtures",
        "",
        "`fixtures/heavy` is a submodule and holds `samples/Demo.Core.dll`.",
        "The submodule ships `fixtures/heavy/Directory.Build.props`.",
        "The host entry point is `src/host/missing.ts`.",
        "The workflow is `.github/workflows/release.yml`.",
        "",
      ].join("\n"),
    });
    expect(stale(root)).toEqual([
      "Mentions .github/workflows/release.yml, which doesn't exist.",
      "Mentions api/db/models.py, which doesn't exist.",
      "Mentions cmd/widget.ts, which doesn't exist.",
      "Mentions docs/guide.md, which doesn't exist.",
      "Mentions src/app.css, which doesn't exist.",
      "Mentions src/host/missing.ts, which doesn't exist.",
      "Mentions src/local/gone.ts, which doesn't exist.",
      "Mentions src/missing.ts, which doesn't exist.",
      "Mentions web/CLAUDE.md, which doesn't exist.",
      'Names the command "make migrate", which the repo doesn\'t define.',
      'Names the command "npm run tools:build", which the repo doesn\'t define.',
    ]);
  });

  it("does not count a long or unreadable section as out of date", () => {
    const long = "Keep the notes together. ".repeat(500);
    const mixed = repo({ "AGENTS.md": `## Notes\n\n${long}\n\n## Paths\n\nSee \`src/gone.ts\`.\n` });
    const scan = scanRuleFiles(mixed);
    expect(scan.review.map(item => item.kind).sort()).toEqual(["note", "stale"]);
    expect(scan.review.find(item => item.kind === "note")?.message).toBe("This section is too long for one entry. Split it so MEX can use the parts.");
    const printed = formatRules(scan);
    expect(printed).toContain("note    ");
    expect(printed).not.toMatch(/stale\s+.*too long/u);
    const findings = ruleFindings(scan, mixed);
    expect(findings[0]).toMatchObject({ state: "attention", text: "1 line in your rule files is out of date" });
    expect(findings[0].details?.[0]).toContain("src/gone.ts");
    expect(findings.some(item => /2 lines/u.test(item.text))).toBe(false);

    const only = repo({ "AGENTS.md": `## Notes\n\n${long}\n` });
    expect(ruleFindings(scanRuleFiles(only), only)).toEqual([{ state: "ok", text: "1 rule file read (AGENTS.md); they agree" }]);

    const unreadable = repo({ "AGENTS.md": "## Odd\n\nHas a null \0 byte in the body.\n" });
    const unread = scanRuleFiles(unreadable);
    expect(unread.review.map(item => ({ kind: item.kind, message: item.message }))).toEqual([
      { kind: "note", message: "This section can't be read as an entry." },
    ]);
    expect(ruleFindings(unread, unreadable).some(item => /out of date/u.test(item.text))).toBe(false);
  });

  it("keeps a plain root ignore name when git cannot answer, and still reports a real miss", () => {
    const root = writeTree({
      ".gitignore": "tmp/\n*.log\n",
      "AGENTS.md": "## Files\n\nA restart writes `tmp/restart.txt`. Logs go to `var/run.log`. See `src/gone.ts`.\n",
    });
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = join(root, "not-a-repository");
    try {
      expect(stale(root)).toEqual([
        "Mentions src/gone.ts, which doesn't exist.",
        "Mentions var/run.log, which doesn't exist.",
      ]);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });
});
