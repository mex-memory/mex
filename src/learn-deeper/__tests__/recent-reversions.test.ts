import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PinnedTree } from "../git.js";
import type { RecentFinding, RecentSource } from "../recent-decisions.js";
import { resolveRecentPaths } from "../recent-paths.js";
import { sourceDigest } from "../source.js";

const file = "decoder.ts";
const original = "export const parseBody = (raw: string) => JSON.parse(raw);\n";
const changed = "export const parseBody = (raw: string) => new JsonDecoder().parse(raw);\n";
const title = "feat(parser): handle nested data (#12)";
const undo = 'revert: "' + title + '" (#14)';
let root: string, reviewed: string, reverted: string, pinned: PinnedTree;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd: root, windowsHide: true, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, ".none"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).trim();
}

function commit(body: string, subject: string, ...parents: string[]): string {
  writeFileSync(join(root, file), body);
  git("add", file);
  return git("commit-tree", git("write-tree"), "-m", subject, ...parents.flatMap(p => ["-p", p]));
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "mex-recent-revert-"));
  git("init", "-q");
  const base = commit(original, "Base");
  reviewed = commit(changed, title, base);
  reverted = commit(original, undo, reviewed);
  // First-parent history includes neither the reviewed change nor its undo.
  const batch = commit(original, "Merge a release branch", base, reverted);
  pinned = (await PinnedTree.open(root, commit(original + "// unrelated edit\n", "Revise comments", batch)))!;
}, 20_000);

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });

function finding(fields: Partial<RecentSource> = {}, quote = "Call `parseBody()` with `JsonDecoder` to parse nested data."): RecentFinding {
  const source: RecentSource = { id: "s1", kind: "merged", where: "thread", pull: 12, merge: reviewed, at: "2026-01-01T00:00:00Z",
    link: "https://github.com/example/client/pull/12#discussion_r11", cite: true, path: file, paths: [file],
    text: quote, hash: sourceDigest(quote), node: "R11", ...fields };
  return { kind: "decided", scope: "files", headline: "Decode nested data", for_agent: "Don't skip child nodes. Use parseBody with JsonDecoder to process nested data.",
    why: "Nested data needs validation.", support: 1, date: source.at,
    evidence: [{ source: source.id, quote }], citations: [{ source, quote }] };
}

it("withholds a vanished recommendation backed only by an explicitly undone squash on a merged branch", async () => {
  const item = finding();
  expect(await resolveRecentPaths([item], pinned, false)).toEqual([item]);
  expect(await resolveRecentPaths([item], pinned, true)).toEqual([]);
  const standard = commit(original, 'Revert "' + title + '"', reviewed);
  expect(await resolveRecentPaths([item], (await PinnedTree.open(root, standard))!, true)).toEqual([]);
});

it("leaves missing, ambiguous, independent and negative evidence alone", async () => {
  const mixed = finding();
  mixed.citations.push(...finding({ node: "R12", pull: 15 }).citations);
  const items = [mixed, finding({ merge: undefined }), finding({ merge: "HEAD" }), finding({ pull: 10 }),
    finding({ merge: "f".repeat(40) }), finding({ kind: "closed" }), finding({ where: "description" }),
    finding({}, "Do not use `JsonDecoder` to parse nested data."), finding({}, "Check the shape of child nodes."),
    { ...finding(), scope: "repo" as const }, { ...finding(), for_agent: "Avoid JsonDecoder when handling child nodes." },
    { ...finding(), for_agent: "Use JsonDecoderV2 to process child nodes." }];
  expect(await resolveRecentPaths(items, pinned, true)).toEqual(items);
});

it("requires both the exact inverse file change and the matching subject, and preserves a re-land", async () => {
  const item = finding();
  for (const head of [commit(original, 'Revert "Another feature (#12)"', reviewed), commit(original, "Simplify parsing", reviewed),
    commit(original + "// different change\n", undo, reviewed), commit(changed, "Bring back the decoder", reverted)]) {
    expect(await resolveRecentPaths([item], (await PinnedTree.open(root, head))!, true)).toEqual([item]);
  }
  writeFileSync(join(root, "moved.ts"), changed);
  git("add", "moved.ts");
  const moved = commit(original, "Implement under a different path", reverted);
  expect(await resolveRecentPaths([item], (await PinnedTree.open(root, moved))!, true)).toEqual([item]);
}, 20_000);
