import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PinnedTree } from "../git.js";
import { collectGateEvidence, gatePrompt, type GateRule } from "../norm-gate.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "mex-document-checks-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  const put = (path: string, text: string) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) put(path, text);
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const tree = await PinnedTree.open(root, git("rev-parse", "HEAD"));
  if (!tree) throw new Error("Fixture has no pinned tree");
  return { tree, put };
}

const docs = (id: string, text: string, extra: Partial<GateRule> = {}): GateRule => ({
  id, text, source: "docs", kind: "conventions", route: "code-rule", scope: ["**"], ...extra,
});

const makefile = [
  ...Array.from({ length: 86 }, (_, i) => `# layout note ${i + 1}`),
  "unit-test: doc-test",
  "\tcargo test --lib --bins --tests",
  "",
  "doc-test:",
  "\tcargo test --doc",
  "",
].join("\n");

const vitest = [
  "import { defineConfig } from 'vitest/config';",
  "export default defineConfig({",
  "  test: {",
  "    include: [",
  "      '**/*.server.test.ts',",
  "    ],",
  "    environment: 'node',",
  "  },",
  "});",
  "",
].join("\n");

const namedText = (evidence: Awaited<ReturnType<typeof collectGateEvidence>>, id: string) =>
  JSON.stringify(evidence.named.get(id) ?? []);

const extraNamed = (current: Awaited<ReturnType<typeof collectGateEvidence>>,
  historical: Awaited<ReturnType<typeof collectGateEvidence>>, id: string) => {
  const before = new Set((historical.named.get(id) ?? []).map(item => item.name));
  return (current.named.get(id) ?? []).filter(item => !before.has(item.name));
};

it("adds pinned Makefile target and direct prerequisite recipes for a document make rule", async () => {
  const { tree, put } = await fixture({
    Makefile: makefile,
    "docs/testing.md": "Run `make unit-test`; it excludes documentation tests.\n",
  });
  put("Makefile", "unit-test:\n\techo dirty\n");
  const quote = "Run `make unit-test`; it excludes documentation tests.";
  const rule = docs("make-docs", quote, {
    support: [quote],
    documentPaths: ["docs/testing.md"],
  });
  const historical = await collectGateEvidence(tree, [rule]);
  const disabled = await collectGateEvidence(tree, [rule], [], false, false, false);
  const current = await collectGateEvidence(tree, [rule], [], false, false, true);
  expect(disabled.named).toEqual(historical.named);
  expect(namedText(historical, rule.id)).not.toMatch(/unit-test: doc-test|cargo test --doc/u);
  expect(historical.manifests.find(file => file.path === "Makefile")?.lines.some(line => line.line >= 87)).toBe(false);
  const named = namedText(current, rule.id);
  expect(named).toContain("unit-test: doc-test");
  expect(named).toContain("cargo test --doc");
  expect(named).toContain("Makefile");
  expect(named).not.toMatch(/dirty|echo dirty/u);
  expect(gatePrompt([rule], current)).toContain("cargo test --doc");
  expect(Buffer.byteLength(JSON.stringify(extraNamed(current, historical, rule.id)), "utf8")).toBeLessThanOrEqual(1_600);
  expect(await collectGateEvidence(tree, [rule], [], false, false, true)).toEqual(current);
});

it("adds scoped Vitest include and environment lines for a document test filename", async () => {
  const { tree } = await fixture({
    "vitest.config.ts": "export default { test: { include: ['**/*.test.ts'], environment: 'jsdom' } };\n",
    "packages/app/vitest.config.ts": vitest,
    "packages/app/docs/testing.md": "Name server tests `foo.test.server.ts`.\n",
  });
  const quote = "Name server tests `foo.test.server.ts`.";
  const rule = docs("vitest-docs", quote, {
    support: [quote],
    documentPaths: ["packages/app/docs/testing.md"],
  });
  const historical = await collectGateEvidence(tree, [rule]);
  const disabled = await collectGateEvidence(tree, [rule], [], false, false, false);
  const current = await collectGateEvidence(tree, [rule], [], false, false, true);
  expect(disabled.named).toEqual(historical.named);
  expect(namedText(historical, rule.id)).not.toMatch(/\*\*\/\*\.server\.test\.ts|environment: 'node'/u);
  const named = namedText(current, rule.id);
  expect(named).toContain("packages/app/vitest.config.ts");
  expect(named).toContain("**/*.server.test.ts");
  expect(named).toContain("environment: 'node'");
  expect(gatePrompt([rule], current)).toContain("**/*.server.test.ts");
  expect(Buffer.byteLength(JSON.stringify(extraNamed(current, historical, rule.id)), "utf8")).toBeLessThanOrEqual(1_600);
});

it("leaves unrelated rules, missing targets, secrets, and review drafts unchanged", async () => {
  const secret = "ghp_" + "a".repeat(24);
  const { tree } = await fixture({
    Makefile: "unit-test:\n\tcargo test --lib\n",
    "secret/Makefile": `unit-test:\n\tcargo test --doc --token ${secret}\n`,
    "vitest.config.ts": "export default { test: { include: ['**/*.test.ts'] } };\n",
    "docs/guide.md": "Keep the adapter registry.\n",
  });
  const unrelated = docs("plain", "Keep the adapter registry.", {
    document: { path: "docs/guide.md", quote: "Keep the adapter registry." },
  });
  const missing = docs("missing", "Run `make lint-docs` before merging.");
  const secretRule = docs("secret", "Run `make unit-test` in secret.");
  const review = { ...docs("review", "Run `make unit-test`; it excludes documentation tests."), source: "review" as const };
  const current = await collectGateEvidence(tree, [unrelated, missing, secretRule, review], [], false, false, true);
  expect(namedText(current, unrelated.id)).not.toMatch(/Makefile|vitest\.config|cargo test/u);
  expect(namedText(current, missing.id)).not.toMatch(/lint-docs:|cargo test --doc/u);
  expect(gatePrompt([unrelated, missing, secretRule, review], current)).not.toContain(secret);
  expect(namedText(current, review.id)).not.toMatch(/unit-test:\n|cargo test --lib/u);
  const historical = await collectGateEvidence(tree, [unrelated, missing, secretRule, review]);
  expect(historical.named).toEqual((await collectGateEvidence(tree, [unrelated, missing, secretRule, review])).named);
  expect(namedText(historical, secretRule.id)).toEqual(namedText(
    await collectGateEvidence(tree, [secretRule]), secretRule.id));
});

it("shows the Makefile a project actually declares and does not invent a documentation-test prerequisite", async () => {
  const { tree } = await fixture({
    Makefile: "unit-test:\n\tcargo test --lib --bins --tests\n",
    "docs/testing.md": "Run `make unit-test`.\n",
  });
  const rule = docs("other-make", "Run `make unit-test`.");
  const current = await collectGateEvidence(tree, [rule], [], false, false, true);
  const named = namedText(current, rule.id);
  expect(named).toContain("unit-test:");
  expect(named).toContain("cargo test --lib --bins --tests");
  expect(named).not.toMatch(/doc-test|cargo test --doc/u);
});

const namedItem = (evidence: Awaited<ReturnType<typeof collectGateEvidence>>, id: string, name: string) =>
  evidence.named.get(id)?.find(item => item.name === name);

it("keeps a missing document test filename NOT FOUND and cites the real Vitest config path", async () => {
  const { tree } = await fixture({
    "vitest.config.ts": "export default { test: { include: ['**/*.test.ts'], environment: 'jsdom' } };\n",
    "packages/app/vitest.config.ts": vitest,
    "packages/app/docs/testing.md": "Name server tests `foo.test.server.ts`.\n",
  });
  const rule = docs("missing-test", "Name server tests `foo.test.server.ts`.", {
    document: { path: "packages/app/docs/testing.md", quote: "Name server tests `foo.test.server.ts`." },
    documentPaths: ["packages/app/docs/testing.md"],
  });
  const historical = await collectGateEvidence(tree, [rule]);
  const current = await collectGateEvidence(tree, [rule], [], false, false, true);
  expect(namedItem(historical, rule.id, "foo.test.server.ts")).toEqual({
    name: "foo.test.server.ts", status: "NOT FOUND", sites: [],
  });
  expect(namedItem(current, rule.id, "foo.test.server.ts")).toEqual(namedItem(historical, rule.id, "foo.test.server.ts"));
  const config = namedItem(current, rule.id, "packages/app/vitest.config.ts");
  expect(config).toMatchObject({ name: "packages/app/vitest.config.ts", status: "found" });
  expect(config?.sites).toEqual([expect.objectContaining({ path: "packages/app/vitest.config.ts" })]);
  expect(namedText(current, rule.id)).toContain("**/*.server.test.ts");
  expect(namedText(current, rule.id)).not.toContain("environment: 'jsdom'");
  expect(current.named.get(rule.id)?.some(item => item.name === "foo.test.server.ts" && item.status === "found")).toBe(false);
});

it("discovers Vitest evidence from a .server marker without claiming a test filename", async () => {
  const quote = "SolidStart uses Vitest for testing. Add `.server` to the filename for server tests.";
  expect(quote).not.toMatch(/\.test|\.spec/u);
  const { tree } = await fixture({
    "vitest.config.ts": "export default { test: { include: ['**/*.{test,spec}.ts', '**/*.server.ts'], environment: 'node' } };\n",
    "docs/testing.md": quote + "\n",
  });
  const rule = docs("solid-server", quote, {
    document: { path: "docs/testing.md", quote },
    documentPaths: ["docs/testing.md"],
  });
  const historical = await collectGateEvidence(tree, [rule]);
  const current = await collectGateEvidence(tree, [rule], [], false, false, true);
  expect(namedItem(historical, rule.id, "vitest.config.ts")).toBeUndefined();
  const config = namedItem(current, rule.id, "vitest.config.ts");
  expect(config).toMatchObject({ name: "vitest.config.ts", status: "found" });
  expect(config?.sites[0]?.path).toBe("vitest.config.ts");
  expect(namedText(current, rule.id)).toContain("**/*.server.ts");
  expect(current.named.get(rule.id)?.some(item => /\.(?:test|spec)\./u.test(item.name))).toBe(false);

  const { tree: negativeTree } = await fixture({
    "vitest.config.ts": "export default { test: { include: ['**/*.test.ts'], environment: 'node' } };\n",
    "docs/entry.md": "Vitest runs unit tests. The server entry is `entry.server.tsx`.\n",
  });
  const negatives = [
    docs("entry-server", "Vitest runs unit tests. The server entry is `entry.server.tsx`.", {
      document: { path: "docs/entry.md", quote: "Vitest runs unit tests. The server entry is `entry.server.tsx`." },
    }),
    docs("suffix-only", "Add `.server` to the filename for server-only modules.", {
      document: { path: "docs/modules.md", quote: "Add `.server` to the filename for server-only modules." },
    }),
    docs("runner-only", "SolidStart uses Vitest for testing.", {
      document: { path: "docs/runner.md", quote: "SolidStart uses Vitest for testing." },
    }),
    docs("word-server", "Server tests run on the server with Vitest.", {
      document: { path: "docs/words.md", quote: "Server tests run on the server with Vitest." },
    }),
  ];
  const checked = await collectGateEvidence(negativeTree, negatives, [], false, false, true);
  for (const item of negatives) {
    expect(namedItem(checked, item.id, "vitest.config.ts")).toBeUndefined();
    expect(namedText(checked, item.id)).not.toMatch(/vitest\.config|\*\*\/\*\.test\.ts/u);
  }
});

it("does not attach a sibling subproject Makefile or Vitest config to a local document", async () => {
  const { tree } = await fixture({
    Makefile: "unit-test:\n\tcargo test --workspace\n",
    "packages/app/Makefile": "unit-test:\n\tcargo test -p app\n",
    "packages/other/Makefile": "unit-test:\n\tcargo test -p other --doc\n",
    "vitest.config.ts": "export default { test: { include: ['**/*.test.ts'], environment: 'jsdom' } };\n",
    "packages/app/vitest.config.ts": vitest,
    "packages/other/vitest.config.ts": "export default { test: { include: ['**/*.other.test.ts'], environment: 'happy-dom' } };\n",
    "packages/app/docs/testing.md": "Run `make unit-test`. Name server tests `foo.test.server.ts`.\n",
  });
  const rule = docs("local-app", "Run `make unit-test`. Name server tests `foo.test.server.ts`.", {
    document: { path: "packages/app/docs/testing.md", quote: "Run `make unit-test`. Name server tests `foo.test.server.ts`." },
    documentPaths: ["packages/app/docs/testing.md"],
    scope: ["packages/app/**"],
  });
  const current = await collectGateEvidence(tree, [rule], [], false, false, true);
  const named = namedText(current, rule.id);
  expect(named).toContain("packages/app/Makefile");
  expect(named).toContain("cargo test -p app");
  expect(named).toContain("packages/app/vitest.config.ts");
  expect(named).not.toMatch(/packages\/other|cargo test -p other|happy-dom|\*\*\/\*\.other\.test\.ts|cargo test --workspace|environment: 'jsdom'/u);
  expect(namedItem(current, rule.id, "foo.test.server.ts")?.status).toBe("NOT FOUND");
});

it("keeps original named evidence within budget and does not repeat discovery sites", async () => {
  const { tree } = await fixture({
    Makefile: makefile,
    "vitest.config.ts": vitest,
    "docs/testing.md": "Run `make unit-test`. Name server tests `foo.test.server.ts` and `bar.test.server.ts`.\n",
  });
  const names = ["foo.test.server.ts", "bar.test.server.ts", "AlphaName", "BetaName", "GammaName", "DeltaName", "EpsilonName", "ZetaName"];
  const full = docs("full-budget", "Run `make unit-test`. Name server tests `foo.test.server.ts` and `bar.test.server.ts`.", {
    names, document: { path: "docs/testing.md", quote: "Run `make unit-test`." }, documentPaths: ["docs/testing.md"],
  });
  const partial = docs("partial-budget", "Run `make unit-test`. Name server tests `foo.test.server.ts` and `bar.test.server.ts`.", {
    names: names.slice(0, 7),
    document: { path: "docs/testing.md", quote: "Run `make unit-test`." },
    documentPaths: ["docs/testing.md"],
  });
  const historical = await collectGateEvidence(tree, [full, partial]);
  const current = await collectGateEvidence(tree, [full, partial], [], false, false, true);
  expect(historical.named.get(full.id)).toHaveLength(8);
  expect(current.named.get(full.id)).toEqual(historical.named.get(full.id));
  expect(current.named.get(full.id)?.length).toBeLessThanOrEqual(8);
  for (const item of historical.named.get(partial.id) ?? []) {
    expect(current.named.get(partial.id)?.find(entry => entry.name === item.name)).toEqual(item);
  }
  expect(current.named.get(partial.id)?.length).toBeLessThanOrEqual(8);
  const extras = (current.named.get(partial.id) ?? []).filter(item =>
    !(historical.named.get(partial.id) ?? []).some(entry => entry.name === item.name));
  expect(extras.length).toBeGreaterThan(0);
  expect(extras.every(item => item.sites.length <= 3 && item.sites.every(site => site.path === item.name))).toBe(true);
  const extraPaths = extras.flatMap(item => item.sites.map(site => site.path));
  expect(new Set(extraPaths).size).toBe(extraPaths.length);
  expect(namedItem(current, partial.id, "foo.test.server.ts")?.status).toBe("NOT FOUND");
  expect(namedItem(current, partial.id, "bar.test.server.ts")?.status).toBe("NOT FOUND");
  expect(Buffer.byteLength(JSON.stringify(extras), "utf8")).toBeLessThanOrEqual(1_600);
});

it("keeps the requested Makefile target when an earlier prerequisite recipe is long", async () => {
  const longPrereq = [
    "doc-test:",
    ...Array.from({ length: 12 }, (_, i) => `\techo prereq-${i + 1}`),
    "unit-test: doc-test",
    "\tcargo test --lib --bins --tests",
    "",
  ].join("\n");
  const { tree } = await fixture({
    Makefile: longPrereq,
    "docs/testing.md": "Run `make unit-test`.\n",
  });
  const quote = "Run `make unit-test`.";
  const rule = docs("long-prereq", quote, { support: [quote], documentPaths: ["docs/testing.md"] });
  const current = await collectGateEvidence(tree, [rule], [], false, false, true);
  const named = namedText(current, rule.id);
  expect(named).toContain("unit-test: doc-test");
  expect(named).toContain("cargo test --lib --bins --tests");
});

it("ignores English make phrases, -C directories, and commented Vitest include lines", async () => {
  const { tree } = await fixture({
    Makefile: "sure:\n\techo sure-target\nfoo:\n\techo foo-target\nunit-test:\n\tcargo test --lib\n",
    "vitest.config.ts": [
      "export default {",
      "  test: {",
      "    // include: ['**/*.commented.test.ts'],",
      "    include: ['**/*.test.ts'],",
      "    environment: 'node',",
      "  },",
      "};",
      "",
    ].join("\n"),
    "docs/testing.md": "Please make sure the suite is green. Run `make -C foo`. Name tests `foo.test.ts`.\n",
  });
  const english = docs("make-sure", "Please make sure the suite is green.", {
    support: ["Please make sure the suite is green."], documentPaths: ["docs/testing.md"],
  });
  const directory = docs("make-dir", "Run `make -C foo`.", {
    support: ["Run `make -C foo`."], documentPaths: ["docs/testing.md"],
  });
  const tests = docs("commented-vitest", "Name tests `foo.test.ts`.", {
    support: ["Name tests `foo.test.ts`."], documentPaths: ["docs/testing.md"],
  });
  const current = await collectGateEvidence(tree, [english, directory, tests], [], false, false, true);
  expect(namedText(current, english.id)).not.toMatch(/sure-target|Makefile/u);
  expect(namedText(current, directory.id)).not.toMatch(/foo-target|Makefile/u);
  expect(namedText(current, tests.id)).toContain("**/*.test.ts");
  expect(namedText(current, tests.id)).not.toContain("commented.test.ts");
});

it("ignores make directory and makefile overrides even when a real target follows", async () => {
  const { tree } = await fixture({
    Makefile: "test:\n\techo test-target\n",
    "docs/testing.md": "Run make with overrides.\n",
  });
  const invocations = [
    "make -C foo test",
    "make -f alt.mk test",
    "make --directory foo test",
    "make --file alt.mk test",
    "make --makefile alt.mk test",
    "make --directory=foo test",
    "make --file=alt.mk test",
    "make --makefile=alt.mk test",
    "make -C=foo test",
    "make -f=alt.mk test",
    "make -kC foo test",
    "make -nf alt.mk test",
  ];
  for (const [index, invocation] of invocations.entries()) {
    const quote = `Run \`${invocation}\`.`;
    const rule = docs(`make-override-${index}`, quote, {
      support: [quote], documentPaths: ["docs/testing.md"],
    });
    const current = await collectGateEvidence(tree, [rule], [], false, false, true);
    expect(namedText(current, rule.id)).not.toMatch(/test-target|Makefile/u);
  }
});

it("reads quoted Vitest globs and keeps environment without attaching later raw lines", async () => {
  const quote = "Name tests `foo.test.ts`.";
  const rule = docs("quoted-globs", quote, {
    support: [quote], documentPaths: ["docs/testing.md"],
  });
  const { tree: singleTree } = await fixture({
    "vitest.config.ts": [
      "export default {",
      "  test: {",
      "    include: ['**/*.test.ts'],",
      "    environment: 'node',",
      "    reporters: ['dot'],",
      "  },",
      "};",
      "",
    ].join("\n"),
    "docs/testing.md": quote + "\n",
  });
  const single = namedText(await collectGateEvidence(singleTree, [rule], [], false, false, true), rule.id);
  expect(single).toContain("**/*.test.ts");
  expect(single).toContain("environment: 'node'");
  expect(single).not.toMatch(/reporters/u);

  const { tree: mixedTree } = await fixture({
    "vitest.config.ts": [
      "export default {",
      "  test: {",
      "    include: [",
      "      '**/*.test.ts',",
      "      \"**/*.spec.ts\",",
      "      `**/*.unit.ts`,",
      "      'src/it\\'s/*.escaped.test.ts',",
      "    ],",
      "    environment: 'jsdom',",
      "    reporters: ['verbose'],",
      "    poolOptions: { threads: { singleThread: true } },",
      "  },",
      "};",
      "",
    ].join("\n"),
    "docs/testing.md": quote + "\n",
  });
  const mixed = namedText(await collectGateEvidence(mixedTree, [rule], [], false, false, true), rule.id);
  expect(mixed).toContain("**/*.test.ts");
  expect(mixed).toContain("**/*.spec.ts");
  expect(mixed).toContain("**/*.unit.ts");
  expect(mixed).toContain("escaped.test.ts");
  expect(mixed).toContain("environment: 'jsdom'");
  expect(mixed).not.toMatch(/reporters|poolOptions|singleThread/u);

  const { tree: commentedTree } = await fixture({
    "vitest.config.ts": [
      "export default {",
      "  test: {",
      "    // include: ['**/*.commented.test.ts'],",
      "    /* include: ['src/*.blocked.test.ts'], */",
      "    include: [",
      "      `**/*.test.ts`,",
      "    ],",
      "    environment: 'node',",
      "    reporters: ['dot'],",
      "  },",
      "};",
      "",
    ].join("\n"),
    "docs/testing.md": quote + "\n",
  });
  const commented = namedText(await collectGateEvidence(commentedTree, [rule], [], false, false, true), rule.id);
  expect(commented).toContain("**/*.test.ts");
  expect(commented).toContain("environment: 'node'");
  expect(commented).not.toMatch(/commented\.test\.ts|blocked\.test\.ts|reporters/u);

  const { tree: complexTree } = await fixture({
    "vitest.config.ts": "export default { test: { include: [`**/*.${kind}.ts`], environment: 'node' } };\n",
    "docs/testing.md": quote + "\n",
  });
  const complex = await collectGateEvidence(complexTree, [rule], [], false, false, true);
  expect(namedItem(complex, rule.id, "vitest.config.ts")).toBeUndefined();
  expect(namedText(complex, rule.id)).not.toMatch(/vitest\.config|environment: 'node'/u);
});

it("does not cite nested Vitest configs for a root guide scoped to ** when none exist at root", async () => {
  const quote = "Name tests `foo.test.ts`.";
  const { tree } = await fixture({
    "CONTRIBUTING.md": quote + "\n",
    "packages/app/vitest.config.ts": vitest,
    "packages/other/vitest.config.ts": "export default { test: { include: ['**/*.other.test.ts'], environment: 'happy-dom' } };\n",
  });
  const rule = docs("root-guide", quote, {
    document: { path: "CONTRIBUTING.md", quote },
    documentPaths: ["CONTRIBUTING.md"],
    scope: ["**"],
  });
  const current = await collectGateEvidence(tree, [rule], [], false, false, true);
  expect(namedItem(current, rule.id, "packages/app/vitest.config.ts")).toBeUndefined();
  expect(namedItem(current, rule.id, "packages/other/vitest.config.ts")).toBeUndefined();
  expect(namedText(current, rule.id)).not.toMatch(/vitest\.config|\*\*\/\*\.server\.test\.ts|\*\*\/\*\.other\.test\.ts|happy-dom|environment: 'node'/u);
});
