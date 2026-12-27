import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PinnedTree } from "../git.js";
import type { RecentFinding, RecentSource } from "../recent-decisions.js";
import { resolveRecentPaths } from "../recent-paths.js";
import { sourceDigest } from "../source.js";

const old = "src/billing/ledger.ts", moved = "src/payment/history.ts";
const review = "src/wire/draft.ts", landed = "src/wire/decode.ts";
const lines = [
  "export function decodeBillingResponse(payload: Uint8Array, encoding: string): string {",
  "  const decoder = new TextDecoder(encoding, { fatal: true });",
  "  return decoder.decode(payload);",
  "}",
];
const code = lines.map(line => "+" + line).join("\n");
const ledger = Array.from({ length: 18 }, (_, i) => "export const paymentCode" + i + " = " + i + ";").join("\n") + "\n";
let root: string, base: string, merge: string, pinned: PinnedTree, ambiguous: PinnedTree;

function git(...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd: root, windowsHide: true, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, ".none"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).trim();
}
function write(file: string, body: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), body);
}
function commit() {
  git("add", "-A");
  git("commit", "-qm", "Test revision");
  return git("rev-parse", "HEAD");
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "mex-recent-paths-"));
  git("init", "-q");
  write("src/base.ts", lines.map(s => s.replace("Billing", "Invoice").replace("decoder", "converter")).join("\n"));
  base = commit();
  write(old, ledger);
  write("src/empty.ts", "");
  write(landed, lines.join("\n"));
  merge = commit();
  unlinkSync(join(root, old));
  unlinkSync(join(root, "src/empty.ts"));
  write("src/different.ts", "");
  write(moved, ledger + "export const anotherCode = 20;\n");
  write(landed, "// Revised comment\n" + lines.join("\n"));
  pinned = (await PinnedTree.open(root, commit()))!;
  // Worktree and HEAD now both differ from the pin.
  write("src/another/copied.ts", ledger);
  write("src/another/decoder.ts", lines.join("\n"));
  ambiguous = (await PinnedTree.open(root, commit()))!;
}, 20_000);
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });

function finding(path: string, overrides: Partial<RecentSource> = {}): RecentFinding {
  const quote = "Keep the billing value intact for reconciliation.";
  const source: RecentSource = {
    id: "s1", kind: "merged", where: "thread", pull: 3, at: "2026-01-01T00:00:00Z",
    link: "https://github.com/example/payments/pull/3#discussion_r42",
    cite: true, path, paths: [path, "src/base.ts"], text: quote, hash: sourceDigest(quote), node: "R42", merge,
    ...overrides,
  };
  return { kind: "decided", scope: "files", headline: "Preserve billing information", for_agent: quote,
    why: "Reconciliation needs the original value.", support: 1, date: source.at,
    evidence: [{ source: source.id, quote }], citations: [{ source, quote }] };
}

it("uses a later unique rename or two exact lines from a newly landed file, preserving provenance", async () => {
  const items = [finding(old), finding(review, { code }), finding(landed)];
  const before = structuredClone(items);
  const out = await resolveRecentPaths(items, pinned);
  expect(items).toEqual(before);
  for (const [i, path] of [moved, landed].entries()) {
    const item = before[i]!;
    item.citations[0]!.source.path = path;
    expect(out[i]).toEqual(item);
  }
  expect(out[2]).toBe(items[2]);
});

it("does not pick one of several copies or repeated code sites", async () => {
  const items = [finding(old), finding(review, { code })];
  expect(await resolveRecentPaths(items, ambiguous)).toEqual(items);
});

it("requires original merged review evidence and never expands current, mixed or repo scopes", async () => {
  const mixed = finding(old);
  mixed.citations.push(...finding(landed).citations);
  const items = [mixed, finding(old, { merge: undefined }), finding(old, { merge: "HEAD" }), finding(old, { merge: "0".repeat(40) }),
    finding(old, { merge: base }), finding(old, { reverted: true }), finding(old, { kind: "closed" }),
    finding(old, { paths: [] }), finding(old, { hash: undefined }), finding(old, { node: undefined }), finding(old, { cite: false }),
    finding(old, { where: "comment" }), finding("../outside.ts", { code }), finding("src/*.ts", { code }),
    finding("test/widget.test.ts", { code }), { ...finding(old), scope: "repo" as const },
    { ...finding(old), kind: "process" as const }];
  expect(await resolveRecentPaths(items, pinned)).toEqual(items);
});

it("does not use an empty rename or code that predates the reviewed change", async () => {
  const existing = code.replace("Billing", "Invoice").replace("decoder", "converter");
  const items = [finding("src/empty.ts"), finding(review, { code: existing })];
  expect(await resolveRecentPaths(items, pinned)).toEqual(items);
});

it("declines stale instructions and explanations without editing their wording", async () => {
  const items = [{ ...finding(old), for_agent: "Use src/billing/ledger.ts for every payment adjustment." },
    { ...finding(old), headline: "Write payment data in ledger.ts" },
    { ...finding(old), why: "The src/billing module already handles refunds." },
    { ...finding(old), why: "The module lives in ./src/billing." }];
  expect(await resolveRecentPaths(items, pinned)).toEqual(items);
});

it("does not relocate from a symbol, a single line, a removed hunk or reordered context", async () => {
  const items = [finding(review), finding(review, { code: "+" + lines[0] }),
    finding(review, { code: code.replace(/^\+/gmu, "-") }),
    finding(review, { code: code.split("\n").reverse().join("\n") })];
  expect(await resolveRecentPaths(items, pinned)).toEqual(items);
});
