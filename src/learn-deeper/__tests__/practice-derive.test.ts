import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { entry } from "../../knowledge/__tests__/fixtures.js";
import { parseEntry, serializeEntry } from "../../knowledge/entry.js";
import { publishNotes, snapshotNotes } from "../../knowledge/personal-store.js";
import { openRecord, projectIdentity } from "../../record/index.js";
import { candidate, observation } from "./fixtures/observations.js";
import { recentInput, parseRecent, type RecentPull } from "../recent-decisions.js";
import { recentProposal } from "../recent-publication.js";
import { parseDocs, parseNorms, type Draft } from "../norm-writer.js";
import { approvedCoverage, learningProof, makeNoteProof, noteKey } from "../coverage.js";
import { sourceDigest } from "../source.js";
import { derivePracticeCheck, towncrierDirectory } from "../practice-derive.js";
import { refreshLearnedPractice, rescorePracticeNotes, storedLearningUntil } from "../practice-refresh.js";
import { handInProcessRule, practiceFollows, uncheckedPractice, type MergedPull, type PracticeCheck } from "../practice.js";
import { routeEntry } from "../route.js";
import type { LearningPlan } from "../plan.js";
import type { ProofResult } from "../prove.js";

const development = "Open pull requests against the upstream `development` branch.";
const body = "In the pull request body, explain the problem, what the code solves, and how the fix works.";
const branchName = "Name the contribution branch `<your name>/<feature|bug>/<short descriptor>`.";
const towncrierRule = "Add a towncrier fragment for every behavior change, including small bug fixes; documentation-only changes do not require one.";

function pull(over: Partial<MergedPull> = {}): MergedPull {
  return {
    number: 1, mergedAt: "2026-05-01T00:00:00.000Z", title: "fix: thing", body: "Notes.\n",
    base: "main", head: "feat/1", files: ["src/a.ts"], filesTruncated: false,
    commits: ["fix: thing"], commitsTruncated: false, bot: false, ...over,
  };
}

function derived(text: string): PracticeCheck {
  const check = derivePracticeCheck(text);
  if (!check) throw new Error(`expected a check for: ${text}`);
  return check;
}

describe("deriving a merge check from the rule text", () => {
  it("reads the three contribution lines that a writer left unchecked", () => {
    expect(derived(development)).toEqual({ form: "base-branch", base: { anyOf: ["development"] } });
    expect(derivePracticeCheck(body)).toBeUndefined();
    const head = derived(branchName);
    expect(head.form).toBe("head-branch");
    expect(practiceFollows(head, pull({ head: "ada/feature/search" }))).toBe(true);
    expect(practiceFollows(head, pull({ head: "ada/bug/search" }))).toBe(true);
    expect(practiceFollows(head, pull({ head: "ada/chore/search" }))).toBe(false);
    expect(practiceFollows(head, pull({ head: "feature/search" }))).toBe(false);
  });

  it("reads a base branch from a target and from a ban, and skips a qualified or unrelated branch", () => {
    expect(derived("Target `develop`, not `master`.")).toEqual({ form: "base-branch", base: { anyOf: ["develop"] } });
    expect(derived("Target the stable branch for transport fixes.")).toEqual({ form: "base-branch", base: { anyOf: ["stable"] } });
    expect(derived("Open PRs to `main`.")).toEqual({ form: "base-branch", base: { anyOf: ["main"] } });
    const banned = derived("Do not target `main`.");
    expect(banned).toEqual({ form: "base-branch", base: { noneOf: ["main"] } });
    expect(practiceFollows(banned, pull({ base: "main" }))).toBe(false);
    expect(practiceFollows(banned, pull({ base: "develop" }))).toBe(true);
    expect(derived("Do not target `3.x` or `4.x` branches.")).toEqual({ form: "base-branch", base: { noneOf: ["3.x", "4.x"] } });
    expect(derivePracticeCheck("Target `4.0` only for security fixes.")).toBeUndefined();
    expect(derivePracticeCheck("Target bug fixes to the maintained branch rather than `main`.")).toBeUndefined();
    expect(derivePracticeCheck("Use the `master` branch of `BlueBubblesApp/flutter` as the Flutter SDK.")).toBeUndefined();
    expect(derivePracticeCheck("Put the helper into `src/foo.ts`.")).toBeUndefined();
    expect(derivePracticeCheck("Send transport fixes to the release/0.9 branch.")).toBeUndefined();
  });

  it("reads a head-branch pattern or a prefix list, and skips a ban or a second constraint", () => {
    const prefixes = derived("Use a `feat/`, `fix/`, `docs/`, `refactor/`, `test/`, or `chore/` branch.");
    expect(prefixes).toEqual({ form: "head-branch", prefixes: ["feat/", "fix/", "docs/", "refactor/", "test/", "chore/"] });
    expect(practiceFollows(prefixes, pull({ head: "docs/readme" }))).toBe(true);
    expect(practiceFollows(prefixes, pull({ head: "release/1" }))).toBe(false);
    expect(derived("Name the branch `release/`.")).toEqual({ form: "head-branch", prefixes: ["release/"] });
    expect(derivePracticeCheck("Don't name branches `feat/` or `fix/`.")).toBeUndefined();
    expect(derivePracticeCheck("Branch from `main` and use a `feat/` or `fix/` branch.")).toBeUndefined();
    expect(derivePracticeCheck("Update files under `src/` on a branch.")).toBeUndefined();
    const words = derived("Name the contribution branch `<your name>/<feature or bug>/<short descriptor>`.");
    expect(practiceFollows(words, pull({ head: "ada/feature/search" }))).toBe(true);
    expect(practiceFollows(words, pull({ head: "ada/chore/search" }))).toBe(false);
  });

  it("reads Conventional Commits with the named types, or the usual types when none are named", () => {
    const named = derived("Use Conventional Commits with `feat`, `fix`, and `docs`.");
    expect(named).toEqual({ form: "commit-message", types: ["feat", "fix", "docs"] });
    expect(practiceFollows(named, pull({ commits: ["docs: note"] }))).toBe(true);
    expect(practiceFollows(named, pull({ commits: ["build: ci"] }))).toBe(false);
    const open = derived("Commit messages start with a conventional prefix.");
    expect(open.form).toBe("commit-message");
    expect(practiceFollows(open, pull({ commits: ["revert: oops"] }))).toBe(true);
    expect(practiceFollows(open, pull({ commits: ["wip"] }))).toBe(false);
    expect(derivePracticeCheck("Don't require Conventional Commits.")).toBeUndefined();
    expect(derivePracticeCheck("Target `main` and use Conventional Commits.")).toBeUndefined();
    expect(derivePracticeCheck("Target `main`. Use Conventional Commits.")).toBeUndefined();
  });

  it("reads a pull-request title pattern and skips a title rule with no pattern", () => {
    const bracket = derived("Use `[type]: Brief description` for PR titles.");
    expect(practiceFollows(bracket, pull({ title: "[fix]: Add a button" }))).toBe(true);
    expect(practiceFollows(bracket, pull({ title: "Add a button" }))).toBe(false);
    const icon = derived("Title a new icon `new icon: <name> (<versions>)`.");
    expect(practiceFollows(icon, pull({ title: "new icon: app (1.0)" }))).toBe(true);
    expect(practiceFollows(icon, pull({ title: "new icon: app" }))).toBe(false);
    expect(derivePracticeCheck("Prefix the PR title with the affected package or domain.")).toBeUndefined();
  });

  it("reads a changelog co-change only when both paths are named", () => {
    const fragment = derived("When `src/**` changes, add a changelog fragment under `.changelog/`.");
    expect(fragment).toMatchObject({ form: "co-change", when: "src/**", also: [".changelog/**"], addedOnly: true });
    expect(practiceFollows(fragment, pull({ files: ["src/a.ts"], addedFiles: [] }))).toBe(false);
    expect(practiceFollows(fragment, pull({ files: ["src/a.ts", ".changelog/123.fix.md"], addedFiles: [".changelog/123.fix.md"] }))).toBe(true);
    expect(practiceFollows(fragment, pull({ files: ["README.md"] }))).toBeNull();
    const file = derived("When `migrations/**` changes, add a changelog entry to `CHANGELOG.md`.");
    expect(practiceFollows(file, pull({ files: ["migrations/001.sql", "CHANGELOG.md"] }))).toBe(true);
    expect(practiceFollows(file, pull({ files: ["migrations/001.sql"] }))).toBe(false);
    const kept = derived("When `src/**` changes, add a fragment under `.changelog/` and do not edit `CHANGELOG.md`.");
    expect(kept).toMatchObject({ form: "co-change", also: [".changelog/**"], without: "CHANGELOG.md" });
    expect(derivePracticeCheck("Add a changelog entry for transport changes.")).toBeUndefined();
    expect(derivePracticeCheck("Do not edit `CHANGELOG.md`.")).toBeUndefined();
    expect(derivePracticeCheck("Put fragments for coordinated packages in the root `.changelog/`.")).toBeUndefined();
  });

  it("requires a new fragment on production code changes and checks the direct-edit ban", () => {
    const fragment = derived("Add a Towncrier fragment in `.changelog/` instead of editing `CHANGELOG.md` directly.");
    const file = ".changelog/12.fixed";
    const code = pull({ files: ["src/a.py", file], addedFiles: [file] });
    expect(practiceFollows(fragment, code)).toBe(true);
    expect(practiceFollows(fragment, { ...code, addedFiles: [] })).toBe(false);
    expect(practiceFollows(fragment, { ...code, addedFiles: undefined })).toBe("unknown");
    expect(practiceFollows(fragment, { ...code, filesTruncated: true })).toBe("unknown");
    expect(practiceFollows(fragment, { ...code, files: [...code.files, "CHANGELOG.md"] })).toBe(false);
    expect(practiceFollows(fragment, { ...code, files: ["docs/a.md", "tests/test_a.py", file] })).toBeNull();
    const localFile = "packages/a/" + file;
    expect(practiceFollows(fragment, pull({ files: ["packages/a/src/a.py", localFile], addedFiles: [localFile] }))).toBe(true);
    const release = pull({ title: "[stable] Prepare patch release 2.1", files: ["src/version.py", "CHANGELOG.md"], addedFiles: [] });
    expect(practiceFollows(fragment, release)).toBeNull();
    expect(practiceFollows(fragment, { ...release, files: [...release.files, "src/a.py"] })).toBe(false);
    expect(practiceFollows(fragment, { ...release, title: "Fix malformed versions" })).toBe(false);
    expect(derivePracticeCheck("Add a Towncrier fragment in `.changelog/` for security changes.")).toBeUndefined();
  });

  it("reads a named body heading and skips a body rule that names none", () => {
    const heading = derived("List modified packages in the Affected Packages section.");
    expect(heading).toEqual({ form: "pr-body-section", heading: "Affected Packages" });
    expect(practiceFollows(heading, pull({ body: "## Affected Packages\n\nAPI\n" }))).toBe(true);
    expect(practiceFollows(heading, pull({ body: "## Affected areas\n\nAPI\n" }))).toBe(false);
    const filled = derived("Fill in the `Test plan` section.");
    expect(filled).toEqual({ form: "pr-body-section", heading: "Test plan", filled: true });
    expect(practiceFollows(filled, pull({ body: "## Test plan\n<!-- empty -->\n" }))).toBe(false);
    expect(practiceFollows(filled, pull({ body: "## Test plan\n\nRun the suite.\n" }))).toBe(true);
    expect(derivePracticeCheck(body)).toBeUndefined();
    expect(derivePracticeCheck("Don't add an Affected Packages section.")).toBeUndefined();
  });

  it("does not call a model", () => {
    const source = readFileSync(new URL("../practice-derive.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/model-runner|from ["'].*\/(?:network|reply|stage-calls)\.js/u);
    expect(derivePracticeCheck(development)).not.toBeInstanceOf(Promise);
    expect(derivePracticeCheck(development)).toEqual(derivePracticeCheck(development));
  });
});

function routed(draft: Draft) {
  const proof: ProofResult = {
    cluster: draft.support, draft: draft.entry, pairs: [], claim: draft.entry.claim, reasons: [],
    quotes: draft.entry.clauses[0]!.quotes, scope: draft.entry.scope, when: [],
    notAlwaysFollowed: false, alternatives: [], failures: [],
  };
  const result = routeEntry(proof, { host: "github.com", slug: "acme/app" }, { id: "fixture", version: "fixture" });
  if ("dropped" in result) throw new Error(result.dropped);
  return result;
}

describe("checks on every route hand-in would show", () => {
  const paths = ["src/queue.ts"];
  const written = (text: string, check?: unknown) => parseNorms(JSON.stringify({ norms: [{
    text, kind: "api-design", scope: "repo", patternable: false, support: ["o1"], ...(check === undefined ? {} : { check }),
  }] }), [observation(1, { norm: text, quote: text, stated_as_rule: true })], [], new Map(), paths);

  it("keeps a valid writer check and does not replace an invalid one", () => {
    expect(written(development).drafts[0]?.entry.check).toEqual({ form: "base-branch", base: { anyOf: ["development"] } });
    expect(written(development, { form: "base-branch", base: { anyOf: ["main"] } }).drafts[0]?.entry.check)
      .toEqual({ form: "base-branch", base: { anyOf: ["main"] } });
    const invalid = written(development, { form: "label" });
    expect(invalid.drafts).toHaveLength(1);
    expect(invalid.drafts[0]?.entry.check).toBeUndefined();
    expect(routed(written(development).drafts[0]!).proposal.practice).toMatchObject({ verdict: "unchecked", form: "base-branch" });
  });

  it("scores a document rule that was not saved on the process route", () => {
    const doc = (text: string) => {
      const source = candidate(1, text, { kind: "doc", path: "CONTRIBUTING.md" });
      const parsed = parseDocs(JSON.stringify({ rules: [{ source: "CONTRIBUTING.md", text, quote: text, kind: "api-design", scope: "repo" }] }), [source], paths);
      expect(parsed.drops).toEqual({});
      return parsed.drafts[0]!;
    };
    const named = doc(branchName);
    expect(named.entry.route).toBe("code-rule");
    expect(named.entry.check?.form).toBe("head-branch");
    const proposal = routed(named).proposal;
    expect(proposal.anchors?.when ?? []).not.toContainEqual({ type: "hand-in", match: "structural", pattern: "hand-in" });
    expect(proposal.practice).toMatchObject({ verdict: "unchecked", form: "head-branch" });
    const base = doc(development);
    expect(base.entry.route).toBe("process-rule");
    expect(routed(base).proposal.practice).toEqual({
      verdict: "unchecked", form: "base-branch", check: { form: "base-branch", base: { anyOf: ["development"] } },
    });
  });

  it("scores a recent decision whose line names a branch, and leaves a code decision alone", () => {
    const until = "2026-05-10T00:00:00.000Z";
    const old = "2026-05-03T00:00:00.000Z";
    const source = { host: "github.com" as const, slug: "example/renderer" };
    const pull = (text: string): RecentPull => ({
      source: "closed", point: { id: "3", at: old }, paths: ["src/filter.ts"], title: "Discussion",
      texts: [{ at: old, cite: true, text, link: "https://github.com/example/renderer/pull/3", node: "team3" }],
    });
    const propose = (text: string) => {
      const input = recentInput([pull(text)], [], until);
      const id = [...input.sources.values()].find(item => item.cite)!.id;
      const item = parseRecent(JSON.stringify({ findings: [{ headline: "Branch names", why: "The team chose this shape.", kind: "ruled_out", evidence: [{ source: id, quote: text }], for_agent: text }] }), input.sources, () => false)?.decisions[0];
      expect(item?.kind).not.toBe("process");
      return recentProposal(item!, { source } as LearningPlan, { id: "fixture", version: "fixture" }, () => true)!.proposal;
    };
    expect(propose("Use a `feat/` or `fix/` branch.").practice).toEqual({
      verdict: "unchecked", form: "head-branch", check: { form: "head-branch", prefixes: ["feat/", "fix/"] },
    });
    expect(propose("Do not patch display filters here.").practice).toBeUndefined();
  });
});

function saved(id: string, oneLine: string, over: Parameters<typeof entry>[1] = {}) {
  return serializeEntry(entry(id, {
    kind: "rule", scope: ["**"], status: "active", evidence: "review", one_line: oneLine,
    source: { type: "review", ref: "https://github.com/acme/app/pull/1", producer: "learn-deeper" },
    ...over,
  }, oneLine));
}

function merged(number: number, base: string, mergedAt: string): MergedPull {
  return {
    number, mergedAt, title: "fix: thing", body: "Notes.\n", base, head: `feat/${number}`,
    files: ["src/a.ts"], filesTruncated: false, commits: ["fix: thing"], commitsTruncated: false, bot: false,
  };
}

describe("rescore saved notes", () => {
  const until = "2026-05-22T23:59:59.736Z";
  const at = "2026-05-23T00:01:54.080Z";
  const early = "2026-05-01T00:00:00.000Z";
  const window = [
    ...[1, 2, 3, 4].map(number => merged(number, "development", early)),
    ...[5, 6, 7, 8, 9, 10].map(number => merged(number, "master", until)),
  ];

  it("scores a Towncrier rule without a saved field using the pinned configuration", () => {
    const id = "mx_deepfragment1";
    const notes = new Map([[id, saved(id, towncrierRule)]]);
    const directory = towncrierDirectory('[tool.towncrier]\ndirectory = "changes"');
    const sample = Array.from({ length: 10 }, (_, i) => ({
      ...merged(i + 1, "main", early), files: ["src/a.ts", "changes/7.fixed"], addedFiles: ["changes/7.fixed"],
    }));
    expect(towncrierDirectory('[tool.towncrier]\ndirectory = "../changes"')).toBeUndefined();
    const unchecked = rescorePracticeNotes(notes, sample, until, at);
    expect(parseEntry(unchecked.files.get(id)!).mex.practice).toEqual({ verdict: "unchecked" });
    const scored = rescorePracticeNotes(notes, sample, until, at, directory);
    expect(parseEntry(scored.files.get(id)!).mex.practice).toMatchObject({ verdict: "followed", follows: 10, newest: 10 });
  });

  it("derives a missing check, ignores merges at the cutoff, and does not rewrite a note twice", () => {
    const id = "mx_deepdevrule1";
    const first = rescorePracticeNotes(new Map([[id, saved(id, development)]]), window, until, at);
    expect(first.changes).toEqual([{ id, from: "absent", to: "too-few" }]);
    expect(parseEntry(first.files.get(id)!).mex.practice).toMatchObject({
      verdict: "too-few", form: "base-branch", n: 4, follows: 4, until,
    });
    const again = rescorePracticeNotes(first.files, window, until, at);
    expect(again.changes).toEqual([]);
    expect(again.files.get(id)).toBe(first.files.get(id));
  });

  it("keeps a stored check, leaves a code rule untouched, and only marks a branch that is not a pull-request base", () => {
    const kept = "mx_deepstored01";
    const code = "mx_deepgifrule1";
    const sdk = "mx_deepflutter1";
    const banned = "mx_deepbanned01";
    const files = new Map([
      [kept, saved(kept, development, { practice: uncheckedPractice({ form: "base-branch", base: { anyOf: ["main"] } }) })],
      [code, saved(code, "Pass `--local-engine` to select the engine variant.")],
      [sdk, saved(sdk, "Use the `master` branch of `BlueBubblesApp/flutter` as the Flutter SDK.")],
      [banned, saved(banned, branchName, { when: [{ type: "anti", match: "literal", pattern: "queueTransport" }] })],
    ]);
    const scored = rescorePracticeNotes(files, [merged(1, "development", early)], until, at);
    expect(parseEntry(scored.files.get(kept)!).mex.practice?.check).toEqual({ form: "base-branch", base: { anyOf: ["main"] } });
    expect(scored.files.get(code)).toBe(files.get(code));
    expect(scored.files.get(banned)).toBe(files.get(banned));
    expect(parseEntry(scored.files.get(sdk)!).mex.practice).toEqual({ verdict: "unchecked" });
    const again = rescorePracticeNotes(scored.files, [merged(1, "development", early)], until, at);
    expect(again.files.get(sdk)).toBe(scored.files.get(sdk));
  });

  it("carries only the exact proof and producer receipt through a practice-only change", async () => {
    const root = mkdtempSync(join(tmpdir(), "mex-practice-proof-"));
    const writer = openRecord({ home: join(root, "mex"), isNetwork: () => false });
    try {
      const project = writer.register(projectIdentity(root)).id;
      const origin = { host: "github.com" as const, slug: "acme/app" };
      const plan = { origin, source: origin, visibility: "public" } as LearningPlan;
      const link = "https://github.com/acme/app/pull/1";
      const refs = [{ id: "gh:pr:1", link, hash: sourceDigest("open against development") }];
      const id = "mx_deepowned01", stale = "mx_deepedited1", missing = "mx_deepabsent1";
      const raw = (key: string) => saved(key, development, { practice: { verdict: "unchecked" } });
      const gate = (key: string) => "knowledge.gate." + key;
      const put = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
      const files = new Map([id, stale, missing].map(key => [key, raw(key)]));
      publishNotes(writer, project, snapshotNotes(writer, project), files, () => {
        for (const key of [id, stale]) {
          const original = key === stale ? saved(key, branchName) : raw(key);
          put.run(project, noteKey(key), makeNoteProof(plan, original, refs));
          put.run(project, gate(key), JSON.stringify({ hash: sourceDigest(original), evidence: ["source"] }));
        }
      });
      const staleProof = writer.setting(project, noteKey(stale)), staleGate = writer.setting(project, gate(stale));
      await refreshLearnedPractice({ writer, project, until, at, gaps: new Set() });
      const after = snapshotNotes(writer, project).files;
      for (const [key, original] of files) expect(after.get(key)).not.toBe(original);
      const updated = after.get(id)!;
      const receipt = writer.setting(project, noteKey(id));
      expect(learningProof(plan, updated, receipt)?.sources).toEqual(refs);
      expect(approvedCoverage(parseEntry(updated), updated, receipt, origin).sources).toEqual(refs);
      expect(JSON.parse(writer.setting(project, gate(id))!)).toEqual({ hash: sourceDigest(updated), evidence: ["source"] });
      expect(writer.setting(project, noteKey(stale))).toBe(staleProof);
      expect(writer.setting(project, gate(stale))).toBe(staleGate);
      expect(writer.setting(project, noteKey(missing))).toBeUndefined();
      expect(writer.setting(project, gate(missing))).toBeUndefined();
    } finally {
      writer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the learn job's stored window and asks for merges without calling a model", async () => {
    const source = readFileSync(new URL("../practice-refresh.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/model-runner|Date\.now/u);
    const root = mkdtempSync(join(tmpdir(), "mex-practice-record-"));
    const writer = openRecord({ home: join(root, "mex"), isNetwork: () => false });
    try {
      const project = writer.register(projectIdentity(root)).id;
      const insert = writer.db.prepare("INSERT INTO jobs(id,project_id,kind,state,created_at,updated_at,params) VALUES(?,?,?,?,?,?,?)");
      insert.run("job-old", project, "learn-deeper", "done", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", JSON.stringify({ until: "2020-01-01T00:00:00.000Z" }));
      insert.run("job-new", project, "learn-deeper", "done with gaps", "2026-05-23T00:00:00.000Z", "2026-05-23T00:01:54.080Z", JSON.stringify({ until }));
      expect(storedLearningUntil(writer, project)).toBe(until);
      const id = "mx_deepdevrule1";
      const fragmentId = "mx_deepfragment1";
      publishNotes(writer, project, snapshotNotes(writer, project), new Map([
        [id, saved(id, development)], [fragmentId, saved(fragmentId, towncrierRule)],
      ]), () => {});
      let calls = 0;
      const gaps = new Set<string>();
      const input = {
        writer, project, until, at, gaps,
        tree: { read: async (path: string) => path === "pyproject.toml" ? '[tool.towncrier]\ndirectory = "changes"' : undefined },
        client: { anonymous: false, repo: { host: "github.com" as const, slug: "acme/app" }, graphql: async () => { calls += 1; throw new Error("stop"); } },
      };
      const stop = new AbortController();
      await expect(refreshLearnedPractice({ ...input, signal: stop.signal, client: async () => {
        stop.abort();
        return input.client;
      } })).rejects.toThrow();
      expect(gaps.size).toBe(0);
      expect(calls).toBe(0);
      await refreshLearnedPractice(input);
      expect(calls).toBeGreaterThan(0);
      expect(gaps.size).toBeGreaterThan(0);
      expect(parseEntry(snapshotNotes(writer, project).files.get(id)!).mex.practice).toEqual(
        uncheckedPractice({ form: "base-branch", base: { anyOf: ["development"] } }),
      );
      expect(parseEntry(snapshotNotes(writer, project).files.get(fragmentId)!).mex.practice).toMatchObject({
        verdict: "unchecked", check: { form: "co-change", also: ["**/changes/**"], addedOnly: true },
      });
      const seen = calls;
      let reopened = false;
      await refreshLearnedPractice({ ...input, client: async () => { reopened = true; return input.client; } });
      expect(reopened).toBe(false);
      expect(calls).toBe(seen);
    } finally {
      writer.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("who hand-in would show", () => {
  it("uses the hand-in decision, so a code pattern stays off and a prose branch rule stays on", () => {
    expect(handInProcessRule({ learned: true, kind: "rule", oneLine: branchName, when: [] })).toBe(true);
    expect(handInProcessRule({ learned: true, kind: "rule", oneLine: development, when: [] })).toBe(true);
    expect(handInProcessRule({ learned: true, kind: "rule", oneLine: body, when: [] })).toBe(true);
    expect(handInProcessRule({ learned: true, kind: "rule", oneLine: branchName, when: [{ type: "anti" }] })).toBe(false);
    expect(handInProcessRule({ learned: true, kind: "rule", oneLine: branchName, when: [{ type: "anti" }, { type: "hand-in" }] })).toBe(true);
    expect(handInProcessRule({ learned: true, kind: "pitfall", oneLine: "Never commit the generated cache.", when: [] })).toBe(false);
    expect(handInProcessRule({ learned: true, kind: "rule", oneLine: "Pass `--local-engine` to select the engine variant.", when: [] })).toBe(false);
    expect(handInProcessRule({ learned: false, kind: "rule", oneLine: development, when: [{ type: "hand-in" }] })).toBe(false);
  });
});
