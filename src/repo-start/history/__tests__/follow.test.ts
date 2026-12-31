import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseEntry, type EntryCheck, type KnowledgeEntry } from "../../../knowledge/entry.js";
import { propose, type GateContext } from "../../../knowledge/gate.js";
import { readNotes } from "../../../knowledge/personal-store.js";
import { openRecord } from "../../../record/index.js";
import { realPath } from "../../../record/project.js";
import { writeFactFile } from "../../facts.js";
import { proposeCodeFacts } from "../entries.js";
import type { CodeFactsFile } from "../job.js";
import { followUpProposals, templateReviews, type FollowPackage } from "../follow.js";

const FAKE = `sha256:${"ab".repeat(32)}`;
const packages: FollowPackage[] = [
  { path: "", name: "root", kind: "node" },
  { path: "packages/api", name: "@acme/api", kind: "node" },
  { path: "packages/web", name: "@acme/web", kind: "node" },
  { path: "crates/core", name: "core", kind: "cargo" },
];

let root = "";
function repo(files: Record<string, string>): string {
  if (root) rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), "mex-follow-"));
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return root;
}
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ""; });

describe("changeset follow-ups", () => {
  it("requires a changeset for the packages the config still versions", () => {
    const proposal = followUpProposals(repo({ ".changeset/config.json": "{}" }), packages)
      .find(item => item.source.ref === ".changeset/config.json");
    expect(proposal).toMatchObject({
      producer: "code-facts", kind: "procedure", model: "none",
      oneLine: "This repo adds a changeset for changes there",
      source: { type: "config", ref: ".changeset/config.json" },
      anchors: {
        scope: ["packages/api/**", "packages/web/**"],
        when: [{ type: "file", match: "literal", pattern: ".changeset/*.md" }],
      },
      checks: [{ kind: "source", role: "complete", target: { file: ".changeset/config.json" } }],
    });
    expect(proposal?.text).toContain("`.changeset/*.md`");
    const narrowed = followUpProposals(repo({
      ".changeset/config.json": JSON.stringify({ ignore: ["@acme/web"], privatePackages: { version: false } }),
      "packages/api/package.json": JSON.stringify({ name: "@acme/api", private: true }),
    }), packages).find(item => item.source.ref === ".changeset/config.json");
    expect(narrowed?.anchors?.scope).toEqual(["**"]);
  });

  it("skips a repo with no changeset config, no packages, or only ignored packages", () => {
    expect(followUpProposals(repo({ "README.md": "hi\n" }), packages)).toEqual([]);
    expect(followUpProposals(repo({ ".changeset/config.json": "{}" }), [])).toEqual([]);
    expect(followUpProposals(repo({ ".changeset/config.json": JSON.stringify({ ignore: ["@acme/api"] }) }), [
      { path: "packages/api", name: "@acme/api", kind: "node" },
    ])).toEqual([]);
    expect(followUpProposals(repo({ ".changeset/config.json": "not json" }), packages)).toEqual([]);
  });

  it("keeps a single root package and drops the root when other packages remain", () => {
    const only = followUpProposals(repo({ ".changeset/config.json": "{}" }), [{ path: "", name: "app", kind: "node" }]);
    expect(only[0]?.anchors?.scope).toEqual(["**"]);
    const both = followUpProposals(repo({ ".changeset/config.json": "{}" }), packages);
    expect(both[0]?.anchors?.scope).toEqual(["packages/api/**", "packages/web/**"]);
  });
});

describe("pull request template follow-ups", () => {
  const template = (body: string, extra: Record<string, string> = {}) => followUpProposals(repo({
    ".github/pull_request_template.md": body, ...extra,
  }), []);
  const review = (body: string, extra: Record<string, string> = {}) => templateReviews(repo({
    ".github/pull_request_template.md": body, ...extra,
  }));

  it("keeps a named file available for review and does not turn it into an obligation", () => {
    const body = [
      "# Pull request",
      "- [ ] Update CHANGELOG.md",
      "- [ ] I tested my change",
      "- [ ] Run `npm test`",
      "- [ ] See `src/app.ts`",
      "```",
      "- [ ] Update `docs/hidden.md`",
      "```",
      "- [ ] Add `db/migrate/*.down.sql`",
    ].join("\n");
    expect(template(body)).toEqual([]);
    expect(review(body)).toEqual([{
      path: ".github/pull_request_template.md",
      items: ["Update CHANGELOG.md", "I tested my change", "Run `npm test`", "See `src/app.ts`", "Add `db/migrate/*.down.sql`"],
    }]);
  });

  it("does not turn negative, conditional or vague checklist text into obligations", () => {
    const log = { "CHANGELOG.md": "# Changes\n", "docs/guide.md": "Guide\n", "ETHOS.md": "Be kind\n", "CONTRIBUTING.md": "Read me\n" };
    for (const item of [
      "No ETHOS.md edits",
      "read CONTRIBUTING.md",
      "Update the docs if the public API changed",
      "Update N/A",
      "Update docs and/or CHANGELOG.md",
      "Changelogs have been updated", "See the changelog guidelines", "Update the changelog if applicable",
      "Update CHANGELOG.md or apply the skip label", "Do not edit `CHANGELOG.md`", "Review CHANGELOG.md",
      "Add a changelog fragment", "Update the changelog unless this is documentation only", "See CHANGES.md",
    ]) {
      expect(template("- [ ] " + item, log), item).toEqual([]);
      expect(review("- [ ] " + item, log)[0]?.items, item).toEqual([item]);
    }
    expect(template("- [ ] Update the changelog", { ...log, "docs/CHANGELOG.md": "" })).toEqual([]);
    expect(template("- [ ] Do not update docs/CHANGELOG.md", { "docs/CHANGELOG.md": "" })).toEqual([]);
    expect(template("- [ ] Update CHANGELOG.md.", log)).toEqual([]);
    expect(template("- [ ] Update `docs/CHANGELOG.md`", { ...log, "docs/CHANGELOG.md": "" })).toEqual([]);
    expect(review("- [ ] Update CHANGELOG.md.", log)[0]?.items).toEqual(["Update CHANGELOG.md."]);
  });

  it("never turns a fragment workflow into a demand to edit the generated changelog", () => {
    const files = {
      "CHANGELOG.md": "# Changes\n",
      ".changelog/123.fixed": "Fix\n",
      "CONTRIBUTING.md": "Add a changelog fragment. Doc entries are not required. Do not edit CHANGELOG.md directly.",
    };
    expect(template("- [ ] Changelogs have been updated", files)).toEqual([]);
    expect(template("- [ ] Update the changelog", files)).toEqual([]);
    expect(template("- [ ] Update CHANGELOG.md", files)).toEqual([]);
    expect(template("- [ ] Update the changelog", { "CHANGELOG.md": "", "towncrier.toml": "" })).toEqual([]);
    expect(template("- [ ] Update CHANGELOG.md", { "pyproject.toml": "[tool.towncrier]\n" })).toEqual([]);
    expect(template("- [ ] Add `.changelog/*.md`", files)).toEqual([]);
    expect(review("- [ ] Add `.changelog/*.md`", files)[0]?.items).toEqual(["Add `.changelog/*.md`"]);
  });

  it("does not map changelog, docs or a down migration into obligations even when the repo has them", () => {
    const missing = template("- [ ] Update the changelog\n- [ ] Update the docs\n- [ ] Add the down migration\n");
    expect(missing).toEqual([]);
    const present = repo({
      ".github/PULL_REQUEST_TEMPLATE/api.md": "- [ ] Update the changelog\n- [ ] Update the docs\n- [ ] Add the down migration\n",
      "CHANGELOG.md": "# Changes\n",
      "docs/guide.md": "Guide\n",
      "db/migrate/001.up.sql": "up\n",
      "db/migrate/001.down.sql": "down\n",
    });
    expect(followUpProposals(present, [])).toEqual([]);
    expect(templateReviews(present)).toEqual([{
      path: ".github/PULL_REQUEST_TEMPLATE/api.md",
      items: ["Update the changelog", "Update the docs", "Add the down migration"],
    }]);
  });

  it("reads the other template locations, including casing, and ignores hidden or malformed lines", () => {
    const docs = repo({
      "docs/pull_request_template.md": "- [ ] Update `docs/api.md`\n- [x] I tested my change\n",
    });
    expect(followUpProposals(docs, [])).toEqual([]);
    expect(templateReviews(docs)).toEqual([{
      path: "docs/pull_request_template.md",
      items: ["Update `docs/api.md`", "I tested my change"],
    }]);

    const variants = repo({
      "pull_request_template.md": "- [ ] Update README.md\n",
      ".github/PULL_REQUEST_TEMPLATE.md": "- [ ] Update CONTRIBUTING.md\n",
      "docs/Pull_Request_Template.txt": "- [ ] Update docs/guide.md\n",
      ".github/pull_request_template/web.md": "- [ ] Update packages/web/README.md\n",
    });
    expect(followUpProposals(variants, [])).toEqual([]);
    expect(templateReviews(variants).map(item => item.path).sort()).toEqual([
      ".github/PULL_REQUEST_TEMPLATE.md",
      ".github/pull_request_template/web.md",
      "docs/Pull_Request_Template.txt",
      "pull_request_template.md",
    ]);

    const hidden = review([
      "- [ ] Update CHANGELOG.md",
      "<!--",
      "- [ ] Update ETHOS.md",
      "-->",
      "- [ ] <!-- Update docs/hidden.md --> visible",
      "- [ malformed",
      "- [] Update N/A",
      "* [ ] Update docs/guide.md",
    ].join("\n"));
    expect(hidden[0]?.items).toEqual(["Update CHANGELOG.md", "visible", "Update docs/guide.md"]);
    expect(template(hidden[0]!.items.map(item => `- [ ] ${item}`).join("\n"))).toEqual([]);
  });

  it("keeps a configured changeset when a template is also present", () => {
    const tree = repo({
      ".changeset/config.json": "{}\n",
      "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
      ".github/pull_request_template.md": "- [ ] No ETHOS.md edits\n- [ ] Update CHANGELOG.md\n",
      "CHANGELOG.md": "# Changes\n",
      "ETHOS.md": "Be kind\n",
    });
    const proposals = followUpProposals(tree, [{ path: "packages/api", name: "@acme/api", kind: "node" }]);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.anchors?.scope).toEqual(["packages/api/**"]);
    expect(proposals[0]?.anchors?.when?.[0]?.pattern).toBe(".changeset/*.md");
    expect(templateReviews(tree)[0]?.items).toEqual(["No ETHOS.md edits", "Update CHANGELOG.md"]);
  });

  it("strips terminal controls from review-only template text and still proposes nothing", () => {
    const body = "- [ ] Update CHANGELOG.md\x1b[31m\n- [ ] Safe\u0007 item\n";
    expect(review(body)[0]?.items).toEqual(["Update CHANGELOG.md[31m", "Safe item"]);
    expect(template(body)).toEqual([]);
  });

  it("keeps mixed and malformed templates for review without scanning the rest of the tree", () => {
    const tree = repo({
      ".github/pull_request_template.md": "- [ ] Update CHANGELOG.md\n- [ malformed\n- [] skip\n",
      "docs/pull_request_template.md": "not a checklist\n",
      "src/pull_request_template.md": "- [ ] Nested secret instruction\n",
      "packages/api/.github/pull_request_template.md": "- [ ] Package secret instruction\n",
      "README.md": "- [ ] Read me\n",
    });
    expect(followUpProposals(tree, [])).toEqual([]);
    expect(templateReviews(tree)).toEqual([
      { path: ".github/pull_request_template.md", items: ["Update CHANGELOG.md"] },
      { path: "docs/pull_request_template.md", items: [] },
    ]);
  });

  it.skipIf(process.platform === "win32")("does not follow a template symlink or read a file outside the checkout", () => {
    const outside = mkdtempSync(join(tmpdir(), "mex-follow-out-"));
    try {
      writeFileSync(join(outside, "secret.md"), "- [ ] Outside secret instruction\n");
      const tree = repo({ "README.md": "hi\n" });
      mkdirSync(join(tree, ".github"));
      symlinkSync(join(outside, "secret.md"), join(tree, ".github", "pull_request_template.md"));
      expect(templateReviews(tree)).toEqual([]);
      expect(followUpProposals(tree, [])).toEqual([]);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});

describe("the gate keeps a follow-up", () => {
  it("accepts the changeset entry and does not save a template obligation", async () => {
    const tree = repo({
      ".changeset/config.json": "{}\n",
      "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
      ".github/pull_request_template.md": "- [ ] Update CHANGELOG.md\n- [ ] I tested my change\n",
    });
    const proposals = followUpProposals(tree, [{ path: "packages/api", name: "@acme/api", kind: "node" }]);
    expect(proposals).toHaveLength(1);
    const saved: KnowledgeEntry[] = [];
    const context: GateContext = {
      projectPath: tree, home: join(tree, ".mex-home"), isNetwork: () => false, now: new Date("2026-12-09T00:00:00Z"),
      observeChecks: checks => checks.map(check => ({ check: { ...check, saw: check.kind === "quote" || check.kind === "source" ? { hash: FAKE } : { value: true }, files: {} } as EntryCheck })),
      onAccepted: (_writer, accepted) => { saved.push(...accepted.map(item => item.entry)); },
    };
    const results = await propose(proposals, context);
    expect(results.map(result => result.status)).toEqual(["accepted"]);
    expect(saved.map(entry => entry.mex.evidence)).toEqual(["mined"]);
    expect(saved[0]?.mex.source.type).toBe("config");
    expect(saved[0]?.mex.when?.[0]).toEqual({ type: "file", match: "literal", pattern: ".changeset/*.md" });
  });

  it("is proposed with the other code facts, and disappears when the changeset source is gone", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "mex-follow-job-")));
    root = base;
    const tree = join(base, "repo");
    mkdirSync(tree);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
      cwd: tree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    const write = (files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) {
        const file = join(tree, ...path.split("/"));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
    };
    write({
      ".changeset/config.json": "{}\n",
      "packages/api/package.json": JSON.stringify({ name: "@acme/api" }),
      ".github/pull_request_template.md": "- [ ] Update CHANGELOG.md\n- [ ] I tested my change\n",
    });
    git("add", "-A");
    git("commit", "-qm", "init");
    const writer = openRecord({ home: join(base, "home"), projectPath: tree, isNetwork: () => false });
    const projectId = writer.checkout(tree)!.project_id;
    const location = writer.location;
    writer.close();
    writeFactFile(location, projectId, "recipes.json", {
      version: 1, scanned_at: "2026-12-09T00:00:00Z", root: tree, manager: "npm", packages: [{ path: "packages/api", name: "@acme/api", kind: "node" }],
      build_order: [], recipes: [], review: [], partial: false, checks: "no evaluator",
    });
    const facts: CodeFactsFile = {
      version: 1, built_at: "2026-12-09T00:00:00Z", head: null, commits_read: 1, skipped: null,
      change_together: [], layer_rules: [], generated: [],
    };
    const observeChecks: GateContext["observeChecks"] = checks => checks.map(check => ({
      check: {
        ...check,
        saw: check.kind === "quote" || check.kind === "source" ? { hash: FAKE } : check.kind === "command" ? { exists: true } : check.kind === "key" ? { value: true } : { count: 0 },
        files: {},
      } as EntryCheck,
    }));
    const saved = async () => [...readNotes(location.home, projectId).files.values()].map(parseEntry)
      .filter(entry => entry.mex.status === "active" && entry.mex.when?.some(trigger => trigger.type === "file"))
      .map(entry => entry.mex.when?.[0]?.pattern).sort();
    await proposeCodeFacts({ checkout: tree, projectId, location, facts }, { observeChecks, now: new Date("2026-12-09T00:00:00Z") });
    expect(await saved()).toEqual([".changeset/*.md"]);
    write({ ".changeset/config.json": "", ".github/pull_request_template.md": "# no checklist\n" });
    git("add", "-A");
    git("commit", "-qm", "remove the sources");
    await proposeCodeFacts({ checkout: tree, projectId, location, facts }, { observeChecks, now: new Date("2026-12-09T00:00:01Z") });
    expect(await saved()).toEqual([]);
  });
});
