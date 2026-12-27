import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import { setCheckoutEnabled } from "../../controls/index.js";
import { buildIndex } from "../../file-index/build.js";
import { openRecord, type RecordWriter } from "../../record/index.js";
import { AGENT_VARIABLES } from "../../repo-start/caller.js";
import { edit, forget } from "../mutations.js";
import { parseEntry, serializeEntry } from "../entry.js";
import { note } from "../store.js";

// A person's own note, dropped with `mex forget`. The note file stays; the record says it is dropped. Nothing may hand it to an agent.
let suite: string, binary: string, base: string, root: string, home: string, writer: RecordWriter, options: { home: string; projectPath: string };
beforeAll(async () => {
  suite = realpathSync(mkdtempSync(join(tmpdir(), "mex-forgotten-")));
  binary = await behaviorHookBinary(suite);
}, 300_000);
afterAll(() => rmSync(suite, { recursive: true, force: true }));
beforeEach(async () => {
  for (const key of AGENT_VARIABLES) vi.stubEnv(key, undefined);
  base = realpathSync(mkdtempSync(join(suite, "case-"))); root = join(base, "repo"); home = join(base, ".mex");
  mkdirSync(join(root, "api"), { recursive: true });
  writeFileSync(join(root, "api", "endpoint.ts"), "export const endpoint = 1;\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-qb", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  vi.stubEnv("MEX_HOOK_BINARY", binary); vi.stubEnv("MEX_HOME", base); vi.stubEnv("MEX_BACKGROUND", "0"); vi.stubEnv("MEX_OFFLINE", "1");
  writer = openRecord({ home, projectPath: root, isNetwork: () => false });
  const checkout = setCheckoutEnabled(writer, root, true);
  options = { home, projectPath: checkout.path };
  await buildIndex({ root, projectId: checkout.project_id, recordDirectory: writer.location.directory, workers: 0 });
}, 60_000);
afterEach(() => { writer.close(); vi.unstubAllEnvs(); });

const text = "Endpoint handlers must never block on the blue widget queue."; // the prompt below never says "must never block"
it("stores the release procedure verbatim with checks for both named scripts", () => {
  const text = "To release, run npm run release:prepare and then npm run release:publish; never run npm publish directly, because prepare signs the bundle.";
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "release:prepare": "node prepare.js", "release:publish": "node publish.js" } }));
  const saved = note({ text, kind: "procedure" }, options);
  const path = join(home, "projects", writer.checkout(root)!.project_id, "notes", `${saved.entry.mex.id}.md`);
  const entry = parseEntry(readFileSync(path, "utf8"));
  expect(entry.text).toBe(text);
  expect(entry.mex.checks.map(check => check.target)).toEqual([
    { file: "package.json", pointer: "/scripts/release:prepare" },
    { file: "package.json", pointer: "/scripts/release:publish" },
  ]);
});

it("records a new personal scope and replaces it with the corrected claim's evidence", () => {
  const saved = note({ text: "Use the stable endpoint handlers.", scope: ["api/**"] }, options).entry;
  expect(saved.mex.checks).toMatchObject([{ kind: "scope", role: "supporting", target: { glob: "api/**" }, saw: { count: 1 } }]);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { verify: "vitest" } }));
  const id = saved.mex.id;
  const changed = edit(id, { text: "This keeps failures reproducible.", oneLine: "Run `npm run verify`.", scope: ["**"] }, options).entry;
  expect(changed.mex.checks).toMatchObject([{ kind: "key", role: "supporting", target: { file: "package.json", pointer: "/scripts/verify" } }]);
  const cleared = edit(id, { text: "Prefer deterministic inputs." }, options).entry;
  expect(cleared.mex.checks).toEqual([]);
  const scoped = edit(id, { text: "Prefer deterministic inputs.", scope: ["api/endpoint.ts"] }, options).entry;
  expect(scoped.mex.checks).toMatchObject([{ kind: "scope", target: { glob: "api/endpoint.ts" } }]);
  expect(parseEntry(readFileSync(join(home, "projects", writer.checkout(root)!.project_id, "notes", id + ".md"), "utf8"))).toEqual(scoped);
});

it("never verifies an edited value against the old wording of the other field", async () => {
  writeFileSync(join(root, "api", "port.ts"), "export const PORT = 3000;\n");
  await buildIndex({ root, projectId: writer.checkout(root)!.project_id, recordDirectory: writer.location.directory, workers: 0 });
  const old = "Use PORT 3000 in api/port.ts.", next = "Use PORT 4000 in api/port.ts.";
  const saved = note({ text: old }, options).entry;
  expect(saved.mex.checks).toMatchObject([{ kind: "value", role: "complete", saw: { value: 3000 } }]);
  for (const [oneLine, text] of [[next, old], [old, next]]) {
    const changed = edit(saved.mex.id, { oneLine, text }, options).entry;
    expect(changed.mex.checks).toMatchObject([{ kind: "symbol", role: "supporting", target: { file: "api/port.ts", symbol: "PORT" } }]);
  }
});

it.each([true, false])("keeps a proposal's evidence only if its claim is unchanged (rewrite %s)", rewrite => {
  const id = "mx_deep" + "a".repeat(32), project = writer.checkout(root)!.project_id;
  const directory = join(home, "projects", project, "notes");
  mkdirSync(directory, { recursive: true });
  const original = "Run npm run obsolete before merging.";
  const raw = serializeEntry({ text: original, mex: {
    id, kind: "rule", status: "proposed", scope: ["**"], one_line: original, created: "2026-12-18", evidence: "review",
    source: { type: "review", producer: "learn-deeper", ref: "https://github.com/acme/api/pull/32", quote: original },
    checks: [{ kind: "source", role: "supporting", target: { file: "old.ts" }, saw: { hash: "sha256:" + "a".repeat(64) }, files: {} }],
  } });
  writeFileSync(join(directory, id + ".md"), raw);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { obsolete: "vitest" } }));
  const revision = createHash("sha256").update(raw).digest("hex");
  const input = rewrite ? { text: "Use the public handlers.", scope: ["api/**"] } : { text: original };
  const saved = edit(id, input, options, new Date(), revision, { approveProposal: true }).entry;
  expect(saved.mex.status).toBe("active");
  if (rewrite) {
    expect(saved.mex.source).toMatchObject({ type: "person", quote: input.text });
    expect(saved.mex.source.producer).toBeUndefined();
    expect(saved.mex.checks).toMatchObject([{ kind: "scope", role: "supporting", target: { glob: "api/**" } }]);
  } else {
    expect(saved.mex.source.producer).toBe("learn-deeper");
    expect(saved.mex.checks).toEqual(parseEntry(raw).mex.checks);
  }
  expect(parseEntry(readFileSync(join(directory, id + ".md"), "utf8"))).toEqual(saved);
});

let session = 0;
function delivered() {
  const id = `s${++session}`;
  const hook = (name: string, extra: Record<string, unknown>) => execFileSync(binary, ["claude-code", name], { env: process.env, cwd: root, encoding: "utf8", timeout: 20_000,
    input: JSON.stringify({ session_id: id, cwd: root, hook_event_name: name, ...extra }) });
  const brief = hook("SessionStart", { source: "startup" });
  const prompt = hook("UserPromptSubmit", { prompt: "Change the endpoint handler so it can block on the blue widget queue." });
  const file = join(root, "api", "endpoint.ts");
  const read = hook("PostToolBatch", { tool_calls: [{ tool_name: "Read", tool_use_id: "r" + id, tool_input: { file_path: file }, tool_response: "export const endpoint = 1;\n" }] });
  const edit = hook("PostToolBatch", { tool_calls: [{ tool_name: "Edit", tool_use_id: "e" + id, tool_input: { file_path: file, old_string: "= 1", new_string: "= 2" }, tool_response: "The file has been updated" }] });
  return Object.entries({ brief, prompt, read, edit }).filter(([, out]) => out.includes("must never block")).map(([moment]) => moment);
}

it.each([["rule"], ["pitfall"]] as const)("hands a forgotten %s to no agent, at any moment", kind => {
  const saved = note({ text, kind, scope: ["api/**"] }, options);
  const before = delivered();
  expect(before.length, "the note must be delivered while it is live, or this test proves nothing").toBeGreaterThan(0);
  forget(saved.entry.mex.id, "No longer true", options);
  const after = delivered();
  expect(after).toEqual([]);
}, 60_000);

it("never stops an edit for a forgotten rule", () => {
  const saved = note({ text: "Never call blueWidgetQueue directly.", kind: "rule", scope: ["api/**"] }, options);
  const id = saved.entry.mex.id, project = writer.checkout(root)!.project_id, path = join(home, "projects", project, "notes", `${id}.md`);
  const entry = parseEntry(readFileSync(path, "utf8"));
  writeFileSync(path, serializeEntry({ ...entry, mex: { ...entry.mex, when: [{ type: "anti", match: "literal", pattern: "blueWidgetQueue(" }] } }));
  const stopped = () => {
    const id = `edit${++session}`;
    const hook = (name: string, extra: Record<string, unknown>) => execFileSync(binary, ["claude-code", name], { env: process.env, cwd: root, encoding: "utf8", timeout: 20_000,
      input: JSON.stringify({ session_id: id, cwd: root, hook_event_name: name, ...extra }) });
    hook("SessionStart", { source: "startup" });
    return hook("PreToolUse", { tool_name: "Write", tool_use_id: id, tool_input: { file_path: join(root, "api", `${id}.ts`), content: "blueWidgetQueue(1);" } }).includes("deny");
  };
  expect(stopped(), "the rule must stop the edit while it is live, or this test proves nothing").toBe(true);
  forget(id, "No longer true", options);
  expect(stopped()).toBe(false);
}, 60_000);

it.each(["api/UserPage.ts", "api/Button/**", "CONTRIBUTING.md"])("reaches a rule scoped to %s, whose name has capitals", async scope => {
  const file = scope === "api/Button/**" ? "api/Button/View.ts" : scope;
  mkdirSync(join(root, "api", "Button"), { recursive: true });
  writeFileSync(join(root, file), "export const a = 1;\n");
  const saved = note({ text: "Never call blueWidgetQueue directly.", kind: "rule", scope: [scope] }, options);
  const id = saved.entry.mex.id, project = writer.checkout(root)!.project_id, path = join(home, "projects", project, "notes", `${id}.md`);
  const entry = parseEntry(readFileSync(path, "utf8"));
  writeFileSync(path, serializeEntry({ ...entry, mex: { ...entry.mex, when: [{ type: "anti", match: "literal", pattern: "blueWidgetQueue(" }] } }));
  const name = `case${++session}`;
  const hook = (event: string, extra: Record<string, unknown>) => execFileSync(binary, ["claude-code", event], { env: process.env, cwd: root, encoding: "utf8", timeout: 20_000,
    input: JSON.stringify({ session_id: name, cwd: root, hook_event_name: event, ...extra }) });
  hook("SessionStart", { source: "startup" });
  expect(hook("PreToolUse", { tool_name: "Write", tool_use_id: name, tool_input: { file_path: join(root, file), content: "blueWidgetQueue(1);" } })).toContain("deny");
}, 60_000);
