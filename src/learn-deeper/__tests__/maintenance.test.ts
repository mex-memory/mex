import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import type { EntryCheck } from "../../knowledge/entry.js";
import type { Proposal } from "../../knowledge/gate.js";
import { PinnedTree } from "../git.js";
import { maintenanceChecks, planMaintenance } from "../maintenance.js";

let home: string;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "mex-learn-maintenance-"));
  vi.stubEnv("MEX_HOOK_BINARY", await behaviorHookBinary(home));
}, 300_000);
afterAll(() => {
  vi.unstubAllEnvs();
  if (home) rmSync(home, { recursive: true, force: true });
});

// Stub just the blob read. Staging, indexing and observations use the
// production paths and never read the working checkout as a baseline.
function pinned(sources: Record<string, string | undefined>): PinnedTree {
  const tree = new PinnedTree(home, "a".repeat(40), new Map(Object.keys(sources).map(path => [path, "b".repeat(40)])));
  return Object.assign(tree, { readPatternBlob: async (path: string) => {
    const source = sources[path];
    return source === undefined ? undefined : Buffer.from(source);
  } });
}
const file = "src/router.ts";
const router = [
  "class Router {",
  "  constructor(method: string) { this.#register(method.toUpperCase()) }",
  "  copy(other: Router) { other.#register('GET') }",
  "  #register(method: string) { this.set(method) }",
  "  unrelated() { return 'this.#register()' }",
  "}",
].join("\n");
const rule = { id: "router", text: "Normalize at callers in `src/router.ts`, outside `#register()`.", scope: [file] };
const options = () => ({ home, jobId: randomUUID() });
function symbols(checks: EntryCheck[] = []) {
  return checks.flatMap(c => c.kind === "symbol" ? [c.target.symbol] : []).sort();
}

it("pins a private method and its actual callers independently of a pattern or trigger", async () => {
  async function record(source: string) {
    const result = await maintenanceChecks(pinned({ [file]: source }), [rule], options());
    const checks = result.get(rule.id)!;
    expect(symbols(checks)).toEqual(["Router.#register", "Router.constructor", "Router.copy"]);
    return new Map(checks.flatMap(c => {
      if (c.kind !== "symbol") return [];
      expect(c.role).toBe("supporting");
      expect(c.files[file]).toBeTruthy();
      return [[c.target.symbol, c.saw.fingerprint] as const];
    }));
  }
  const before = await record(router);
  const unrelated = await record(router.replace("'this.#register()'", "'other'"));
  expect(unrelated).toEqual(before);
  const moved = await record(router.replace("method.toUpperCase()", "method").replace("set(method)", "set(method.toUpperCase())"));
  expect(moved.get("Router.#register")).not.toBe(before.get("Router.#register"));
  expect(moved.get("Router.constructor")).not.toBe(before.get("Router.constructor"));
  expect(moved.get("Router.copy")).toBe(before.get("Router.copy"));
}, 60_000);

it("tracks the enclosing function of a named local and resolves qualified names in other languages", async () => {
  const checks = await maintenanceChecks(pinned({
    "src/headers.ts": [
      "export const headers = () => {",
      "  return function send() {",
      "    const methodList = getMethods()",
      "    if (methodList.length) setHeader(methodList)",
      "  }",
      "}",
      "function other() { return 'const methodList = none' }",
    ].join("\n"),
    "src/batch.py": "class Batch:\n    def commit(self):\n        self.flush()\nclass Unit:\n    def commit(self):\n        pass\n",
    "src/buffer.rs": "pub struct Buffer;\nimpl Buffer {\n    pub fn drain(&self) {}\n}\n",
  }), [
    { id: "local", text: "Skip the empty header when `methodList` is empty.", scope: ["src/**"] },
    { id: "method", text: "Use `Batch.commit()`.", scope: ["src/batch.py"] },
    { id: "rust", text: "Use `Buffer::drain`.", scope: ["src/buffer.rs"] },
    { id: "ambiguous", text: "Use `commit()`.", scope: ["src/batch.py"] },
  ], options());
  expect(symbols(checks.get("local"))).toEqual(["headers"]);
  expect(symbols(checks.get("method"))).toEqual(["Batch.commit"]);
  expect(symbols(checks.get("rust"))).toEqual(["Buffer.drain"]);
  expect(checks.has("ambiguous")).toBe(false);
}, 60_000);

it("refuses to use a sample, coincidental text, a missing file or a stale qualifier", async () => {
  const scope = ["src/**"];
  const subject = { id: "missing", text: "Use `saveEntry`.", scope };
  const sources = { [file]: "function saveEntry() { return 1 }" };
  for (const files of [
    { ...sources, "src/other.ts": undefined },
    { ...sources, "src/other.ts": "function saveEntry() { return 2 }" },
    { [file]: "// function saveEntry\nfunction different() { return 'saveEntry' }" },
    { [file]: "function saveEntry() { if }" },
  ]) {
    const result = await maintenanceChecks(pinned(files), [subject], options());
    expect(result.size).toBe(0);
  }
  const bad = await maintenanceChecks(pinned({ [file]: router }), [
    { ...rule, text: "Prefer `Another.#register`." },
    { ...rule, text: "Prefer `#register`.", scope: ["**"] },
  ], options());
  expect(bad.size).toBe(0);
}, 60_000);

/** Run one batch and collect the subjects it reported as left out. */
async function batchOf(sources: Record<string, string | undefined>, subjects: Array<{ id: string; text: string; scope: string[] }>) {
  const deferred: Array<[string, string]> = [];
  const checks = await maintenanceChecks(pinned(sources), subjects, { ...options(), defer: (id, why) => { deferred.push([id, why]); } });
  return { supported: [...checks.keys()].sort(), deferred };
}

it("defers only what a full batch left out, and charges nothing for unsupported scopes", async () => {
  const sources: Record<string, string> = {};
  for (let area = 0; area < 5; area++) {
    for (let i = 0; i < 24; i++) sources[`src/area${area}/file${i}.ts`] = i ? `export const item${i} = ${i}` : `export function openArea${area}() {}`;
  }
  const broad = (id: string) => ["**", "src/**", "src/area*/file?.ts", "absent/**"].map((scope, i) => ({ id: id + i, text: "Use `openArea0`.", scope: [scope] }));
  const areas = [0, 1, 2, 3, 4].map(area => ({ id: `area${area}`, text: `Use \`openArea${area}\`.`, scope: [`src/area${area}/**`] }));
  expect(await batchOf(sources, [...broad("before"), ...areas, ...broad("after")]))
    .toEqual({ supported: ["area0", "area1", "area2", "area3"], deferred: [["area4", "budget"]] });
  expect(await batchOf(sources, areas.slice(4))).toEqual({ supported: ["area4"], deferred: [] });
}, 60_000);

it("defers subjects past the scope search budget or with a file that was not staged", async () => {
  const parts = [0, 1, 2, 3].map(part => ({ id: `part${part}`, text: `Use \`openPart${part}\`.`,
    scope: [`src/part${part}/*`, ...Array.from({ length: 31 }, (_, i) => `absent${part}/area${i}/**`)] }));
  const sources = Object.fromEntries(parts.map((_, part) => [`src/part${part}/main.ts`, `export function openPart${part}() {}`]));
  // Three subjects use all 96 searches. A known scope is free, and "**" needs none to be refused.
  expect(await batchOf(sources, [...parts, { ...parts[0]!, id: "again" }, { id: "broad", text: "Use `openPart0`.", scope: ["other/**", "**"] }]))
    .toEqual({ supported: ["again", "part0", "part1", "part2"], deferred: [["part3", "budget"]] });

  expect(await batchOf({ ...sources, "src/unread.ts": undefined }, [
    { id: "unread", text: "Use `openUnread`.", scope: ["src/unread.ts"] },
    { id: "read", text: "Use `openPart0`.", scope: ["src/part0/main.ts"] },
    { id: "unsupported", text: "Use `openMissing`.", scope: ["src/part0/main.ts"] },
  ])).toEqual({ supported: ["read"], deferred: [["unread", "staging"]] });
}, 60_000);

it("does not replace existing proofs or infer triggers from process text, reasons or quotations", () => {
  const proposal: Proposal = { producer: "learn-deeper", source: { type: "review", ref: "PR", quote: rule.text },
    kind: "rule", oneLine: rule.text, text: rule.text, anchors: { scope: rule.scope }, model: "none",
    checks: [{ kind: "scope", role: "complete", target: { glob: file } }] };
  const tree = pinned({ [file]: router });
  expect(planMaintenance(tree, [proposal]).paths).toEqual([file]);
  expect(planMaintenance(tree, [
    { ...proposal, oneLine: "Keep method dispatch consistent." },
    { ...proposal, checks: [{ kind: "symbol", role: "complete", target: { file, symbol: "Router.#register" } }] },
    { ...proposal, source: { type: "mined", ref: "source" } },
    { ...proposal, checks: [{ kind: "pattern", role: "supporting", target: { scope: file, pattern: "register" } }] },
  ]).paths).toEqual([]);
});

it("uses exact executable operations and corroborated receiver aliases without guessing from comments", async () => {
  const file = "src/store.ts";
  const tree = pinned({ [file]: [
    "class Store {",
    "  /** @example client.store.raw.length */",
    "  raw: string",
    "  constructor(data: string) { this.raw = data }",
    "  /** @example client.store.read() */",
    "  read() { return this.raw }",
    "  reset() { return 'client.store.refresh()' }",
    "}",
    "function check(o: object) { return !('deprecated' in o) }",
    "function send(res: Response) { res.set('Format', ready ? 'csv' : 'txt') }",
    "function encode(bytes: number[]) { return [0xab, ...bytes] }",
    "function other() { return 'deprecated' } // 0xab",
  ].join("\n") });
  const claims = [
    "Use `client.store.read()`.", "Preserve `client.store.raw`.", "Reject `deprecated`.", "Set `Format: csv`.",
    "Keep the prefix 0xAB.", "Use `res.set()`.", "Call `client.store.refresh()`.", "Avoid `other.store.read()`.",
  ];
  const subjects = claims.map((text, i) => ({ id: String(i), text, scope: [file], quote: text }));
  const results = await maintenanceChecks(tree, subjects, options());
  expect(symbols(results.get("0"))).toEqual(["Store.read"]);
  expect(symbols(results.get("1"))).toEqual(["Store.constructor", "Store.raw"]);
  expect(symbols(results.get("2"))).toEqual(["check"]);
  expect(symbols(results.get("3"))).toEqual(["send"]);
  expect(symbols(results.get("4"))).toEqual(["encode"]);
  expect(symbols(results.get("5"))).toEqual(["send"]);
  expect(results.size).toBe(6);
  const unsupported = await maintenanceChecks(tree, subjects.slice(0, 5).map(s => ({ ...s, quote: "Something else" })), options());
  expect(unsupported.size).toBe(0);
}, 60_000);

// [claim, original review comment, symbols that actually perform the operation]
type Case = [claim: string, quote: string, expected: string[]];
async function expectCases(source: string, cases: Case[]) {
  const results = await maintenanceChecks(pinned({ "src/http.ts": source }),
    cases.map(([text, quote], i) => ({ id: String(i), text, quote, scope: ["src/http.ts"] })), options());
  expect(cases.map(([claim], i) => [claim, symbols(results.get(String(i)))])).toEqual(cases.map(([claim, , expected]) => [claim, expected]));
}

it("finds the one function performing an operation that the claim and its citation both describe", async () => {
  await expectCases([
    "const moduleName = 'cloudflare:workers'",
    "export async function loadRuntime() { return import(moduleName) }",
    "export function parseList(value: string) { return value.split(',').map(part => part.trim()) }",
    "export function splitPath(value: string) { return value.split('/') }",
    "export function render(content: string) { return html`<p>${content}</p>` }",
    "export function plain() { return 'html`${content}` Object.create(null) for (const a of b)' }",
    "class Registry {",
    "  constructor(routes: string[]) { for (const route of routes) this.add(route) }",
    "  replay(routes: string[]) { routes.forEach(route => this.add(route)) }",
    "  add(route: string) { return route }",
    "}",
    "export function matches(tag: string) { return tag === '*' }",
    "export function strict(kind: string) { return kind === 'strict-mode' }",
    "export function dictionary() { return Object.create(null) }",
    "export function ordinary() { return Object.create({}) }",
  ].join("\n"), [
    ["Import `cloudflare:workers` through a string variable.", "Bundlers resolve `cloudflare:workers` too early.", ["loadRuntime", "moduleName"]],
    ["Split the header list on a comma and trim each value.", "Try `value.split(',').map(part => part.trim())` here.", ["parseList"]],
    ["Interpolate with `` html`${content}` ``.", "This should be `` html`${content}` ``.", ["render"]],
    ["Use `for...of` instead of `forEach` to initialize routes.", "`for...of` is better than `forEach` here.", ["Registry.constructor"]],
    ["Avoid `for...of`; use `forEach` to replay routes.", "I prefer `forEach` to `for...of` here.", ["Registry.replay"]],
    ["Treat the wildcard as matching every tag.", "We should handle `*` as well.", ["matches"]],
    ["Handle \"strict-mode\" explicitly.", "What about 'strict-mode'?", ["strict"]],
    ["Use `Object.create(null)` for dictionaries.", "`Object.create(null)` has no inherited keys.", ["dictionary"]],
    // Neither the claim alone nor a rejected operation is evidence.
    ["Use `Object.create(null)` for lookup tables.", "Please avoid inherited keys.", []],
    ["Do not use `Object.create(null)`.", "Why `Object.create(null)`?", []],
    ["Prefer object literals over `Object.create(null)`.", "Why `Object.create(null)`?", []],
    ["`Object.create(null)` should not be used.", "Why `Object.create(null)`?", []],
    ["Handle each value separately.", "Try `value.split(',')` here.", []],
  ]);
}, 60_000);

it("refuses ambiguous, unowned, shadowed and still-rejected operations, but combines cited ones", async () => {
  const listing = "Try `value.split(',').map(part => part.trim())` here.";
  await expectCases([
    "export function names(list: string) { return list.split(',').map(item => item.trim()) }",
    "export function raw(list: string) { return list.split(',') }",
    "export function title(text: string) { return text.trim() }",
    "const target = 'node:fs'",
    "export function load(target: string) { return import(target) }",
    "export function direct() { return import('cloudflare:workers') }",
    "export function make() { return Object.create(null) }",
    "export default { make() { return Object.create(null) } }",
  ].join("\n"), [
    ["Split the list on commas and trim each name.", listing, ["names"]],
    ["Split the list on commas.", listing, []],
    ["Call `trim()` on the input.", "Missing `trim()`.", []],
    ["Import `node:fs` through a variable.", "Hide `node:fs` from bundlers.", []],
    ["Import `cloudflare:workers` through a variable, not `import('cloudflare:workers')`.", "Hide `cloudflare:workers` from bundlers.", []],
    ["Use `Object.create(null)`.", "Use `Object.create(null)`.", []],
    ["In `raw`, split the list on commas.", listing, ["raw"]],
  ]);
}, 60_000);

it("never records a declaration other than the one performing the operation", async () => {
  const claim = "Use `Object.create(null)` for the table.";
  const load = "function load() { return Object.create(null) }";
  // A symbol path is matched by its end, so load also names Store.load.
  await expectCases("class Store { load() { return 1 } }\n" + load, [[claim, claim, []]]);
  await expectCases(load + "\nclass Store { load() { return 1 } }", [[claim, claim, ["load"]]]);
}, 60_000);

it("keeps a unique requested call when its function only reads a member or tests a value named negatively", async () => {
  const immutable = "When this middleware changes response headers, do not mutate `ctx.res.headers` directly; use `ctx.header()` because a returned `fetch()` response can have immutable headers.";
  await expectCases([
    "export async function compress(ctx: Context) {",
    "  const length = ctx.res.headers.get('Content-Length')",
    "  ctx.header('Vary', 'Accept-Encoding')",
    "  const headers = new Headers(ctx.res.headers)",
    "  headers.set('Content-Encoding', length ? 'gzip' : 'br')",
    "  ctx.res = new Response(ctx.res.body, { headers })",
    "}",
    "export function complete(job: Job) { if (!isCached() && job.kind !== 'stream') job.finish(1) }",
    "export function first(log: Log) { log.write('a') }",
    "export function second(log: Log) { log.write('b') }",
  ].join("\n"), [
    [immutable, "`ctx.res.headers` can be immutable here, so use `ctx.header()`.", ["compress"]],
    ["When the kind is not 'stream', call `job.finish()`.", "Missing `job.finish()` unless it is a 'stream'.", ["complete"]],
    ["Call `job.finish()` when `isCached()` is not `true`.", "Missing `job.finish()` without `isCached()`.", ["complete"]],
    // The prohibited part alone, a prohibited call and a shared call are not evidence.
    ["Do not mutate `ctx.res.headers` directly.", "`ctx.res.headers` can be immutable here.", []],
    ["Do not call `isCached()`; use `job.finish()`.", "Use `job.finish()`, not `isCached()`.", []],
    ["Do not read `log.level`; use `log.write()`.", "Use `log.write()`, not `log.level`.", []],
  ]);
}, 60_000);

it("still refuses a requested call beside the exact prohibited operation", async () => {
  await expectCases([
    "export function relay(out: Out) { out.raw.send('x'); out.reply('x') }",
    "export function fail(app: App) { app.res.status = 500; app.status(500) }",
    "export function clear(page: Page) { delete page.meta.title; page.reset() }",
    "export function build(api: Api) { api.create(null); api.create() }",
  ].join("\n"), [
    ["Do not call `out.raw.send`; use `out.reply()`.", "Use `out.reply()`, not `out.raw.send`.", []],
    ["Do not assign `app.res.status`; use `app.status()`.", "Use `app.status()`, not `app.res.status`.", []],
    ["Do not delete `page.meta.title`; use `page.reset()`.", "Use `page.reset()`, not `page.meta.title`.", []],
    ["Use `api.create()`, not `api.create(null)`.", "Use `api.create()`, not `api.create(null)`.", []],
  ]);
}, 60_000);

it("needs the claim to name a function that has both the preferred and the rejected loop", async () => {
  const quote = "`for...of` is better than `forEach` here.";
  await expectCases("export function initialize(list: string[]) { for (const item of list) add(item); list.forEach(add) }", [
    ["Prefer `for...of` over `forEach`.", quote, []],
    ["In `initialize`, prefer `for...of` over `forEach`.", quote, ["initialize"]],
  ]);
}, 60_000);

it("observes absent and present cited markers on one exact file without asserting behavior", async () => {
  const claim = "Load `runtime:virtual` indirectly and avoid `@skip-transform`.";
  const quote = "Use a variable for `'runtime:virtual'`. Avoid `@skip-transform`.";
  const source = "export const enabled = true";
  const items = [
    { id: "exact", text: claim, scope: [file], quote },
    { id: "broad", text: claim, scope: ["src/**"], quote },
    { id: "no-citation", text: claim, scope: [file] },
    { id: "words", text: "Use `name`.", scope: [file], quote: "Use `name`." },
  ];
  for (const [count, body] of [source, "// @skip-transform\n" + source].entries()) {
    const result = await maintenanceChecks(pinned({ [file]: body }), items, options());
    expect([...result.keys()]).toEqual(["exact"]);
    expect(result.get("exact")).toMatchObject(["runtime:virtual", "@skip-transform"].map((pattern, i) => ({
      kind: "pattern", role: "supporting", target: { scope: file, pattern, expect: "exact", match: "literal" },
      saw: { count: i ? count : 0 }, files: { [file]: expect.stringMatching(/^sha256:/u) },
    })));
  }
}, 60_000);

it("links repeated comparisons only through a unique unshadowed shared caller", async () => {
  const text = "When matching records let `all/*` fall through.";
  const quote = "Matching `all/*` would hide default records.";
  const conditions = [
    "const matches = (value: string) => value === 'all/*'",
    "function priority(value: string) { return value === 'all/*' ? 1 : 2 }",
  ];
  const caller = "function lookup(value: string) { return matches(value) && priority(value) > 1 }";
  await expectCases([...conditions, caller].join("\n"), [[text, quote, ["lookup", "matches", "priority"]]]);
  await expectCases(conditions.join("\n"), [[text, quote, []]]);
  await expectCases([...conditions, caller, caller.replace("lookup", "lookupOther")].join("\n"), [[text, quote, []]]);
  await expectCases([...conditions, caller.replace("(value:", "(matches: Predicate, value:")].join("\n"), [[text, quote, []]]);
}, 60_000);

it("needs a matching fallback, named interpolation or typed parameter, not just related prose", async () => {
  const fallback: Case = ["Provide the default converter if users omit converters.", "We need a default when none are set.", ["setup"]];
  const escaped: Case = ["Escape input with the `format` helper.", "Escape the value first.", ["output"]];
  const options: Case = ["For notification options, prefer a single options object.", "Combine the options into one object.", ["NotifyOptions", "notify"]];
  await expectCases([
    "function setup(config: Config) { return config?.converters ?? [defaultConverter()] }",
    "const output = (value: string) => format`<p>${value}</p>`",
    "export interface NotifyOptions { retries: number }",
    "export const notify = (settings: NotifyOptions) => send(settings)",
  ].join("\n"), [fallback, escaped, options, ...[fallback, escaped, options].map(([text]): Case => [text, "Agreed.", []])]);
  await expectCases([
    "function setup(config: Config) { return config?.transports ?? [defaultConverter()] }",
    "const output = (value: string) => format`<p>static</p>`",
    "export interface NotifyOptions { retries: number }",
    "export const other = (settings: NotifyOptions) => send(settings)",
  ].join("\n"), [fallback, escaped, options].map(([text, quote]): Case => [text, quote, []]));
}, 60_000);

it("checks the exact action order in every cited module, leaving unrelated siblings out", async () => {
  const text = "When forwarding an event, replace `evt.body` after `await load()`.";
  const quote = "Follow `readNow` and `forwardLater`, which replace `evt.body` after `await load()`.";
  const subject = { text, quote, id: "modules", scope: ["src/**"] };
  const sources: Record<string, string> = {};
  for (let i = 0; i < 26; i++) sources["src/other-" + i + ".ts"] = "export const untouched = 1";
  sources["src/read-now/index.ts"] = "export async function readNow(evt) { await load(); if (ready) evt.body = read() }";
  async function observe(body: string) {
    const tree = pinned({ ...sources, "src/forward-later.ts": "export async function forwardLater(evt) { " + body + " }" });
    return symbols((await maintenanceChecks(tree, [subject], options())).get(subject.id));
  }
  expect(await observe("await load(); evt.body = forward()")).toEqual(["forwardLater", "readNow"]);
  expect(await observe("evt.body = forward(); await load()")).toEqual([]);
  expect(await observe("await load(); schedule(() => { evt.body = forward() })")).toEqual([]);
  expect(await observe("if (ready) await load(); evt.body = forward()")).toEqual([]);
}, 60_000);


it.runIf(process.platform === "win32")("can reopen the staged SQLite index under a long MEX home", async () => {
  const nested = join(home, "x".repeat(Math.max(1, 112 - home.length)));
  mkdirSync(nested, { recursive: true });
  const checks = await maintenanceChecks(pinned({ [file]: router }), [rule], { home: nested, jobId: randomUUID() });
  expect(checks.get(rule.id)?.some(c => c.kind === "symbol")).toBe(true);
}, 60_000);

it("records top-level structured review settings only where every exact file agrees", async () => {
  const scope = [".github/workflows/ci.yml", ".github/workflows/test.yaml"];
  const quote = "Declare `permissions: {}` here.";
  const claim = { id: "config", text: "Declare `permissions: {}` at the workflow level.", quote, scope };
  const subjects = [claim, { ...claim, id: "uncited", quote: "Use careful defaults." },
    { ...claim, id: "folder", scope: [".github/workflows/**"] },
    { ...claim, id: "job", text: "Use `permissions: {}` in the job." }];
  const file = "permissions: {}\njobs: {}\n";
  const run = (second: string) => maintenanceChecks(pinned({ [scope[0]!]: file, [scope[1]!]: second }), subjects, options());
  const checks = await run(file);
  expect([...checks.keys()]).toEqual(["config"]);
  expect(checks.get("config")).toMatchObject(scope.map(file => ({
    kind: "key", role: "supporting", target: { file, pointer: "/permissions" }, saw: { value: {} },
  })));
  expect((await run("jobs:\n  test:\n    permissions: {}\n")).size).toBe(0);
  expect((await run("permissions: { contents: write }\n")).size).toBe(0);
}, 60_000);

it("locates a Python parameter only in a real definition matching the cited signature", async () => {
  const file = "src/api.py";
  const items = [
    { id: "named", scope: [file], text: "Keep send_receipt=True as an opt-in.", quote: "Support the `send_receipt` keyword argument." },
    { id: "typed", scope: [file], text: "Pass Invoice as the first argument to charge methods.", quote: "Charge methods take `item: Invoice` as the first argument." },
  ];
  const source = [
    "class Store:", "    def store(self, send_receipt: bool = False):", "        log(send_receipt)",
    "    def charge_card(self, item: Invoice):", "        return 1",
    "    def charge_later(self, other, item: Invoice):", "        return 2",
    "    def charge_string(self, item: str):", "        return 3",
    "    def cancel_invoice(self, item: Invoice):", "        return 4",
    "    # def charge_old(self, item: Invoice):", "",
  ].join("\n");
  const checks = await maintenanceChecks(pinned({ [file]: source }), items, options());
  expect(checks.get("named")?.map(c => c.target)).toEqual([{ file, symbol: "Store.store" }]);
  expect(checks.get("typed")?.map(c => c.target)).toEqual([{ file, symbol: "Store.charge_card" }]);
  expect((await maintenanceChecks(pinned({ [file]: source + "\ndef extra(send_receipt): pass\n" }), items, options())).has("named")).toBe(false);
}, 60_000);

it("watches an explicit release reference for otherwise unanchored review guidance", async () => {
  const note = { id: "n", text: "Preserve the existing wrapping behavior.", scope: ["src/**"],
    review: "https://github.com/example/cli/pull/42#issuecomment-123" };
  const check = async (source: string) => (await maintenanceChecks(pinned({ "CHANGES.md": source }),
    [note, { ...note, id: "general", text: "Use short test names." }, { ...note, id: "missing", review: "https://github.com/example/cli/pull/4" }], options()));
  const found = await check("- Preserve terms. {pr}`42`\n");
  expect(found.get("n")).toMatchObject([{ kind: "pattern", role: "supporting", saw: { count: 1 },
    target: { scope: "CHANGES.md", pattern: "{pr}`42`", expect: "exact", match: "literal" } }]);
  expect(found.has("missing")).toBe(false);
  expect(found.has("general")).toBe(false);
  expect((await check("#42, {issue}`42` and [ref](https://github.com/another/cli/pull/42)")).size).toBe(0);
  expect((await check("[ref](https://github.com/example/cli/pull/42)")).get("n")).toHaveLength(1);
}, 60_000);
