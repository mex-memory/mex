import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { entry } from "../../knowledge/__tests__/fixtures.js";
import { parseEntry, serializeEntry } from "../../knowledge/entry.js";
import { parseDocs, parseNorms, docsPrompt, normPrompt } from "../norm-writer.js";
import { rescorePracticeNotes } from "../practice-refresh.js";
import {
  parsePracticeCheck, practiceAfterSample, practiceDelivery, practiceFollows, practiceLine, scorePractice,
  shareFollows, uncheckedPractice, versionPinned, type MergedPull, type PracticeCheck, type PracticeRecord,
} from "../practice.js";
import { candidate, fixtureNorm, fixturePath, observation } from "./fixtures/observations.js";

const versionPins = JSON.parse(readFileSync(new URL("../../../native/delivery/entries/testdata/version-pins.json", import.meta.url), "utf8")) as
  Array<{ name: string; line: string; scope: string[]; pinned: boolean }>;

const until = "2026-06-01T00:00:00.000Z";
const at = "2026-06-02T00:00:00.000Z";

function pull(number: number, over: Partial<MergedPull> = {}): MergedPull {
  return {
    number, mergedAt: new Date(Date.UTC(2026, 0, 1) + number * 86_400_000).toISOString(),
    title: "fix: thing", body: "Notes.\n", base: "main", head: `feat/${number}`,
    files: ["src/a.ts"], filesTruncated: false, commits: ["fix: thing"], commitsTruncated: false, bot: false, ...over,
  };
}

function pulls(count: number, over: (number: number) => Partial<MergedPull> = () => ({})): MergedPull[] {
  return Array.from({ length: count }, (_, index) => pull(index + 1, over(index + 1)));
}

function check(value: PracticeCheck): PracticeCheck {
  const parsed = parsePracticeCheck(value);
  if (!parsed) throw new Error("fixture check was rejected");
  return parsed;
}

const base = (pattern: string) => check({ form: "base-branch", base: { pattern } });
const development = check({ form: "base-branch", base: { anyOf: ["development"] } });

describe("practice checks", () => {
  it("accepts each form and drops an invalid or unknown one", () => {
    expect(parsePracticeCheck({ form: "base-branch", base: { anyOf: ["main", "development"] } })?.form).toBe("base-branch");
    expect(parsePracticeCheck({ form: "base-branch", base: { noneOf: ["main"] } })?.form).toBe("base-branch");
    expect(parsePracticeCheck({ form: "head-branch", prefixes: ["feat/"] })?.form).toBe("head-branch");
    expect(parsePracticeCheck({ form: "head-branch", pattern: "^\\d+-" })?.form).toBe("head-branch");
    expect(parsePracticeCheck({ form: "pr-title", pattern: "^feat(?:\\(.+\\))?!?: " })?.form).toBe("pr-title");
    expect(parsePracticeCheck({ form: "pr-body-section", heading: "Affected Packages", filled: true })?.form).toBe("pr-body-section");
    expect(parsePracticeCheck({ form: "commit-message", types: ["feat", "fix"] })?.form).toBe("commit-message");
    expect(parsePracticeCheck({ form: "co-change", when: "migrations/**", also: ["**/*test*"] })?.form).toBe("co-change");
    expect(parsePracticeCheck({
      form: "co-change", when: "tox.ini", also: ["pyproject.toml"], appliesWhen: { title: "Python 3\\.\\d+", paths: ["**/*.py"] },
    })?.form).toBe("co-change");
    expect(parsePracticeCheck({ form: "label" })).toBeUndefined();
    expect(parsePracticeCheck({ form: "base-branch" })).toBeUndefined();
    expect(parsePracticeCheck({ form: "base-branch", base: { anyOf: ["main"] }, extra: true })).toBeUndefined();
    expect(parsePracticeCheck({ form: "base-branch", base: {} })).toBeUndefined();
    expect(parsePracticeCheck({ form: "commit-message" })).toBeUndefined();
    expect(parsePracticeCheck({ form: "co-change", when: "../secret", also: ["pyproject.toml"] })).toBeUndefined();
    expect(parsePracticeCheck({ form: "pr-title", pattern: "(a+)+" })).toBeUndefined();
    expect(parsePracticeCheck({ form: "pr-body-section", heading: "Affected Packages", appliesWhen: {} })).toBeUndefined();
    expect(parsePracticeCheck(null)).toBeUndefined();
  });

  it("uses an integer 70% share and never rounds a short slice up", () => {
    expect(shareFollows(7, 10)).toBe(true);
    expect(shareFollows(6, 10)).toBe(false);
    expect(shareFollows(4, 5)).toBe(true);
    expect(shareFollows(3, 5)).toBe(false);
    expect(shareFollows(2, 3)).toBe(false);
    expect(shareFollows(3, 4)).toBe(true);
  });
});

describe("practice predicates", () => {
  const one = pull(1);

  it("matches a base, a head, a title, and a filled section", () => {
    expect(practiceFollows(development, { ...one, base: "development" })).toBe(true);
    expect(practiceFollows(development, { ...one, base: "master" })).toBe(false);
    expect(practiceFollows(check({ form: "base-branch", base: { noneOf: ["main"] } }), one)).toBe(false);
    expect(practiceFollows(check({ form: "base-branch", base: { noneOf: ["main"] } }), { ...one, base: "develop" })).toBe(true);
    expect(practiceFollows(check({ form: "head-branch", prefixes: ["feat/"] }), one)).toBe(true);
    expect(practiceFollows(check({ form: "head-branch", prefixes: ["release/"] }), one)).toBe(false);
    expect(practiceFollows(check({ form: "pr-title", pattern: "^fix: " }), one)).toBe(true);
    expect(practiceFollows(check({ form: "pr-body-section", heading: "Test plan" }), { ...one, body: "Notes\n## Test plan\n" })).toBe(true);
    expect(practiceFollows(check({ form: "pr-body-section", heading: "Test plan", filled: true }), { ...one, body: "## Test plan\n<!-- empty -->\n" })).toBe(false);
    expect(practiceFollows(check({ form: "pr-body-section", heading: "Test plan", filled: true }), { ...one, body: "## Test plan\n\nRun the suite.\n" })).toBe(true);
    expect(practiceFollows(check({ form: "pr-body-section", heading: "Affected Packages" }), { ...one, body: "## Affected areas\n" })).toBe(false);
  });

  it("requires every commit subject to match and treats a cut-off commit list as unknown", () => {
    const types = check({ form: "commit-message", types: ["feat", "fix"] });
    expect(practiceFollows(types, one)).toBe(true);
    expect(practiceFollows(types, { ...one, commits: ["Merge pull request #4", "fix: thing"] })).toBe(true);
    expect(practiceFollows(types, { ...one, commits: ["fix: thing", "wip"] })).toBe(false);
    expect(practiceFollows(types, { ...one, commits: ["fix: thing"], commitsTruncated: true })).toBe("unknown");
    expect(practiceFollows(types, { ...one, commits: ["wip"], commitsTruncated: true })).toBe(false);
    expect(practiceFollows(types, { ...one, commits: [], commitsTruncated: false })).toBe(false);
    expect(practiceFollows(types, { ...one, commits: [], commitsTruncated: true })).toBe("unknown");
  });

  it("requires the other path when the triggering path changes, and does not pass a cut-off file list", () => {
    const both = check({ form: "co-change", when: "migrations/**", also: ["**/*test*"] });
    expect(practiceFollows(both, { ...one, files: ["README.md"] })).toBe(null);
    expect(practiceFollows(both, { ...one, files: ["migrations/001.sql"] })).toBe(false);
    expect(practiceFollows(both, { ...one, files: ["migrations/001.sql", "src/a.test.ts"] })).toBe(true);
    expect(practiceFollows(both, { ...one, files: ["migrations/001.sql", "src/a.test.ts"], filesTruncated: true })).toBe(true);
    expect(practiceFollows(both, { ...one, files: ["migrations/001.sql"], filesTruncated: true })).toBe("unknown");
    expect(practiceFollows(both, { ...one, files: ["README.md"], filesTruncated: true })).toBe("unknown");
  });

  it("skips a pull request the condition does not cover", () => {
    const titled = check({ form: "base-branch", base: { anyOf: ["main"] }, appliesWhen: { title: "Python 3\\.\\d+" } });
    expect(practiceFollows(titled, one)).toBe(null);
    expect(practiceFollows(titled, { ...one, title: "Add Python 3.12" })).toBe(true);
  });
});

describe("scoring the newest merges", () => {
  it("does not call a model", () => {
    const scored = scorePractice(development, pulls(10, () => ({ base: "development" })), until);
    expect(scored).not.toBeInstanceOf(Promise);
    expect(scored.verdict).toBe("followed");
  });

  it("is too-few below 5 applicable pull requests, even when every one follows", () => {
    const scored = scorePractice(development, pulls(4, () => ({ base: "development" })), until);
    expect(scored.verdict).toBe("too-few");
    expect(scored).toMatchObject({ n: 4, follows: 4, newest: 4 });
    expect(practiceDelivery(scored)).toBe("other");
  });

  it("withholds unchecked version pins and keeps general branch guidance as context", () => {
    expect(practiceDelivery(uncheckedPractice(), "Use the oldest maintained branch.")).toBe("hand-in-context");
    for (const line of ["Target `4.2` for bug fixes.", "Use the 4.x branch.", "Merge into release/4.", "Use version 4."]) {
      expect(practiceDelivery(uncheckedPractice(), line)).toBe("nowhere");
      expect(practiceDelivery(scorePractice(development, pulls(10, () => ({ base: "development" })), until), line)).toBe("hand-in");
    }
  });

  it.each(versionPins)("classifies a version the way the hook does: $name", ({ line, scope, pinned }) => {
    expect(versionPinned(line, scope)).toBe(pinned);
    expect(practiceDelivery(uncheckedPractice(), line, scope)).toBe(pinned ? "nowhere" : "hand-in-context");
  });

  it("keeps the pin when the caller gives no scope", () => {
    expect(versionPinned("Keep `api/v1/list.ts` read-only.")).toBe(true);
  });

  it("follows when only the newest 10 match, and does not when only the older ones match", () => {
    const rising = pulls(100, number => ({ base: number > 90 ? "development" : "master" }));
    const rose = scorePractice(development, rising, until);
    expect(rose).toMatchObject({ verdict: "followed", n: 100, follows: 10, newest: 10 });
    expect(rose.verdict === "followed" && rose.prs).toEqual([100, 99, 98, 97, 96, 95, 94, 93, 92, 91]);
    const falling = pulls(100, number => ({ base: number > 90 ? "master" : "development" }));
    const fell = scorePractice(development, falling, until);
    expect(fell).toMatchObject({ verdict: "not-followed", n: 100, follows: 0, newest: 10 });
    expect(practiceDelivery(rose)).toBe("hand-in");
    expect(practiceDelivery(fell)).toBe("nowhere");
  });

  it("passes 7 of the newest 10 and fails 6, and uses the same cut on a slice of 5", () => {
    const newest = (follow: number) => pulls(100, number => ({ base: number > 100 - follow ? "development" : "master" }));
    expect(scorePractice(development, newest(7), until)).toMatchObject({ verdict: "followed", follows: 7, newest: 10, n: 100 });
    expect(scorePractice(development, newest(6), until)).toMatchObject({ verdict: "not-followed", follows: 6, newest: 10 });
    expect(scorePractice(development, pulls(5, number => ({ base: number === 1 ? "master" : "development" })), until))
      .toMatchObject({ verdict: "followed", n: 5, follows: 4, newest: 5 });
    expect(scorePractice(development, pulls(5, number => ({ base: number > 2 ? "development" : "master" })), until))
      .toMatchObject({ verdict: "not-followed", n: 5, follows: 3, newest: 5 });
  });

  it("keeps bots in the sample", () => {
    const sample = [
      ...pulls(4, () => ({ base: "development" })),
      pull(5, { base: "development", bot: true }),
    ];
    const scored = scorePractice(development, sample, until);
    expect(scored).toMatchObject({ verdict: "followed", n: 5, follows: 5 });
    expect(scored.verdict === "followed" && scored.prs).toContain(5);
  });

  it("ignores a pull request merged at or after the window end", () => {
    const before = pulls(5, number => ({ base: number === 1 ? "master" : "development" }));
    const late = pull(6, { base: "master", mergedAt: until });
    const scored = scorePractice(development, [...before, late], until);
    expect(scored).toMatchObject({ verdict: "followed", n: 5, follows: 4, newest: 5 });
    expect(scored.verdict === "followed" && scored.prs).not.toContain(6);
    const after = scorePractice(development, [...before, pull(7, { base: "master", mergedAt: "2026-06-02T00:00:00.000Z" })], until);
    expect(after.verdict === "followed" && after.prs).not.toContain(7);
  });

  it("does not count a cut-off commit list as a pass", () => {
    const types = check({ form: "commit-message", types: ["feat", "fix"] });
    const sample = [
      ...pulls(4, () => ({ commits: ["wip"], commitsTruncated: false })),
      ...pulls(7, number => ({ number: number + 10, commits: ["fix: thing"], commitsTruncated: true })),
    ];
    const scored = scorePractice(types, sample, until);
    expect(scored).toMatchObject({ verdict: "too-few", n: 4 });
    expect(scored.verdict === "too-few" && scored.prs !== undefined && scored.prs.every(number => number <= 4)).toBe(true);
  });

  it("withholds a date-stamped base no merged pull request uses", () => {
    const dated = base("^dev(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\d{1,2}(?:st|nd|rd|th)?$");
    expect(practiceFollows(dated, pull(1, { base: "devAug17th" }))).toBe(true);
    const scored = scorePractice(dated, pulls(100, () => ({ base: "main" })), until);
    expect(scored).toMatchObject({ verdict: "not-followed", n: 100, follows: 0, newest: 10 });
    expect(practiceDelivery(scored)).toBe("nowhere");
  });

  it("withholds an Affected Packages heading the bodies do not have", () => {
    const heading = check({ form: "pr-body-section", heading: "Affected Packages", appliesWhen: { paths: ["**/*"] } });
    const sample = pulls(100, number => number > 96 ? { files: [], filesTruncated: false, body: "" } : { body: "## Affected areas\n\nAPI only.\n" });
    const scored = scorePractice(heading, sample, until);
    expect(scored).toMatchObject({ verdict: "not-followed", n: 96, follows: 0, newest: 10 });
    expect(practiceDelivery(scored)).toBe("nowhere");
  });

  it("withholds a Python release rule no pull request title applies to", () => {
    const python = check({
      form: "co-change", when: "tox.ini", also: ["pyproject.toml", ".pre-commit-config.yaml"],
      appliesWhen: { title: "add(?:ing|ed)? Python 3\\.\\d+" },
    });
    const scored = scorePractice(python, pulls(100), until);
    expect(scored).toMatchObject({ verdict: "too-few", n: 0, follows: 0, newest: 0, prs: [] });
    expect(practiceDelivery(scored)).toBe("other");
  });

  it("follows a development base once the newest merges target it", () => {
    const scored = scorePractice(development, pulls(100, number => ({ base: number > 90 ? "development" : "master" })), until);
    expect(scored).toMatchObject({ verdict: "followed", n: 100, follows: 10, newest: 10 });
    expect(practiceLine(scored)).toBe("Followed in 10 of the team's last 10 matching pull requests.");
  });
});

describe("weekly rescore", () => {
  const followed = scorePractice(development, pulls(10, () => ({ base: "development" })), until) as PracticeRecord;
  const missed = pulls(10, () => ({ base: "master" }));
  const hit = pulls(10, () => ({ base: "development" }));

  it("flips both ways and leaves the verdict when the sample is missing", () => {
    const down = practiceAfterSample(followed, missed, until, at);
    expect(down.verdict).toBe("not-followed");
    expect(down.changed).toEqual({ from: "followed", to: "not-followed", at });
    expect(practiceLine(down)).toBe("Followed in 0 of the team's last 10 matching pull requests. It was followed on the previous check.");
    const up = practiceAfterSample(down, hit, "2026-06-08T00:00:00.000Z", "2026-06-08T00:00:00.000Z");
    expect(up.verdict).toBe("followed");
    expect(up.changed).toEqual({ from: "not-followed", to: "followed", at: "2026-06-08T00:00:00.000Z" });
    expect(practiceDelivery(down)).toBe("nowhere");
    expect(practiceDelivery(up)).toBe("hand-in");
    expect(practiceAfterSample(followed, undefined, until, at)).toBe(followed);
    expect(practiceAfterSample(uncheckedPractice(), hit, until, at).verdict).toBe("unchecked");
  });

  it("does not call the first score a flip", () => {
    const first = practiceAfterSample(uncheckedPractice(development), hit, until, at);
    expect(first.verdict).toBe("followed");
    expect(first.changed).toBeUndefined();
  });

  it("rewrites a saved note when the verdict flips and leaves it when the sample is the same", () => {
    const raw = serializeEntry(entry("mx_practice01", {
      source: { type: "review", ref: "https://github.com/acme/app/pull/1", producer: "learn-deeper", quote: "Target the development branch." },
      evidence: "review", practice: followed,
    }, "Target the development branch."));
    const down = rescorePracticeNotes(new Map([["mx_practice01", raw]]), missed, until, at);
    expect(down.changes).toEqual([{ id: "mx_practice01", from: "followed", to: "not-followed" }]);
    expect(parseEntry(down.files.get("mx_practice01")!).mex.practice?.verdict).toBe("not-followed");
    const up = rescorePracticeNotes(down.files, hit, "2026-06-08T00:00:00.000Z", "2026-06-08T00:00:00.000Z");
    expect(up.changes).toEqual([{ id: "mx_practice01", from: "not-followed", to: "followed" }]);
    const again = rescorePracticeNotes(up.files, hit, "2026-06-08T00:00:00.000Z", "2026-06-08T00:00:00.000Z");
    expect(again.changes).toEqual([]);
    expect(again.files.get("mx_practice01")).toBe(up.files.get("mx_practice01"));
    expect(() => serializeEntry(entry("mx_practice02", { practice: { verdict: "followed" } as never }))).toThrow(/Invalid entry/u);
  });
});

describe("what is delivered", () => {
  it("hands in unchecked practice as context", () => {
    expect(practiceDelivery(undefined)).toBe("hand-in-context");
    expect(practiceDelivery(uncheckedPractice())).toBe("hand-in-context");
    expect(practiceDelivery(uncheckedPractice(development))).toBe("hand-in-context");
    expect(practiceLine(uncheckedPractice())).toBe("Merged pull requests cannot show whether the team follows this.");
  });
});

describe("the writer emits a check", () => {
  const text = "Target the stable branch for transport fixes.";
  const items = [observation(1, { quote: text, norm: text })];
  const reply = (extra: Record<string, unknown> = {}) => parseNorms(JSON.stringify({ norms: [{
    text, kind: "api-design", scope: [fixturePath], patternable: false, support: [items[0]!.id], ...extra,
  }] }), items, [], new Map(), [fixturePath]);

  it("keeps a valid check and drops an invalid one without dropping the rule", () => {
    const good = { form: "base-branch", base: { anyOf: ["stable"] } };
    const kept = reply({ check: good });
    expect(kept.drops).toEqual({});
    expect(kept.drafts[0]?.entry.route).toBe("process-rule");
    expect(kept.drafts[0]?.entry.check).toEqual(good);
    const invalid = reply({ check: { form: "label" } });
    expect(invalid.drops).toEqual({});
    expect(invalid.drafts).toHaveLength(1);
    expect(invalid.drafts[0]?.entry.check).toBeUndefined();
    const extra = reply({ check: { form: "base-branch", base: { anyOf: ["stable"] }, guess: true } });
    expect(extra.drafts[0]?.entry.check).toBeUndefined();
    expect(extra.drafts[0]?.entry.route).toBe("process-rule");
  });

  it("does not keep a check on a rule a pull request body cannot show as a process rule", () => {
    const code = parseNorms(JSON.stringify({ norms: [{
      text: fixtureNorm, kind: "api-design", scope: [fixturePath], patternable: false, support: ["o1"],
      check: { form: "pr-title", pattern: "^feat: " },
    }] }), [observation(1)], [], new Map(), [fixturePath]);
    expect(code.drops).toEqual({});
    expect(code.drafts[0]?.entry.route).toBe("code-rule");
    expect(code.drafts[0]?.entry.check).toBeUndefined();
  });

  it("asks both writers for a check and does not add a model call of its own", () => {
    for (const prompt of [normPrompt([], []), docsPrompt([])]) {
      expect(prompt).toContain("base-branch");
      expect(prompt).toContain("co-change");
      expect(prompt).toContain("Omit check when the rule is a command");
    }
    const source = "Target the stable branch.\n";
    const doc = candidate(4, source);
    doc.path = "CONTRIBUTING.md";
    doc.text = source;
    const parsed = parseDocs(JSON.stringify({ rules: [{
      text, kind: "process", scope: "repo", source: "CONTRIBUTING.md", quote: "Target the stable branch.",
      check: { form: "not-a-form" },
    }] }), [doc], ["CONTRIBUTING.md"]);
    expect(parsed.drops).toEqual({});
    expect(parsed.drafts[0]?.entry.route).toBe("process-rule");
    expect(parsed.drafts[0]?.entry.check).toBeUndefined();
  });
});
