import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { setCheckoutEnabled } from "../../controls/index.js";
import { behaviorHookBinary } from "../../hooks/__tests__/fixtures/behavior-hook.js";
import * as native from "../../judge/native.js";
import { openRecord } from "../../record/index.js";
import { parseEntry, serializeEntry, type EntryCheck, type KnowledgeEntry } from "../entry.js";
import { producerEntryId } from "../producers.js";
import { maintainKnowledge } from "../refresh-checks.js";
import { upgradeSetupChecks } from "../upgrade-setup.js";
import { entry } from "./fixtures.js";

const hash = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");
let built: string, binary: string, scratch: string, checkout: string, project: string, dir: string, writer: ReturnType<typeof openRecord>;
beforeAll(async () => {
  built = realpathSync(mkdtempSync(join(tmpdir(), "mex-setup-hook-")));
  binary = await behaviorHookBinary(built);
}, 300_000);
afterAll(() => rmSync(built, { recursive: true, force: true }));
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "mex-upgrade-setup-")));
  checkout = join(scratch, "repo");
  mkdirSync(checkout);
  vi.stubEnv("MEX_HOOK_BINARY", binary);
  vi.stubEnv("MEX_HOME", join(scratch, "profile"));
  vi.stubEnv("MEX_BACKGROUND", "1");
  writer = openRecord({ projectPath: checkout, create: true });
  const enabled = setCheckoutEnabled(writer, checkout, true);
  project = enabled.project_id;
  checkout = enabled.path;
  dir = join(writer.location.home, "projects", project, "notes");
  mkdirSync(dir, { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  writer.close();
  rmSync(scratch, { recursive: true, force: true });
});
const read = (id: string) => readFileSync(join(dir, id + ".md"), "utf8");
function config(file: string, raw: string) {
  const path = join(checkout, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, raw);
  return { [file]: hash(raw) };
}
function save(note: KnowledgeEntry, owned = true) {
  const { id } = note.mex, raw = serializeEntry(note);
  writeFileSync(join(dir, id + ".md"), raw);
  if (owned) writer.db.prepare("INSERT OR REPLACE INTO settings(scope,key,value) VALUES(?,?,?)")
    .run(project, "knowledge.gate." + id, JSON.stringify({ hash: hash(raw), evidence: ["original"] }));
  return id;
}
function command(name: string, folder = "", pkg = "@demo/" + folder): Extract<EntryCheck, { kind: "command" }> {
  const file = folder ? folder + "/package.json" : "package.json";
  const run = folder ? "pnpm --filter " + pkg + " run " + name : "pnpm run " + name;
  return { kind: "command", role: "complete", target: { file, pointer: "/scripts/" + name, run },
    saw: { exists: true }, files: { [file]: hash(readFileSync(join(checkout, file), "utf8")) } };
}
const recipe = (c: Extract<EntryCheck, { kind: "command" }>) => entry(producerEntryId("setup-recipe", c.target.run),
  { kind: "recipe", evidence: "docs", source: { type: "config", producer: "setup-recipe", ref: c.target.file }, checks: [c] }, "Run " + c.target.run);
function procedure(file: string, commands: ReturnType<typeof command>[], lines = commands.map(c => c.target.run)) {
  const workflow = "on: push\njobs:\n  main:\n    runs-on: ubuntu-latest\n    steps:\n" + lines.map(s => "      - run: " + s + "\n").join("");
  return entry(producerEntryId("code-facts", "ci\n" + file), {
    kind: "procedure", evidence: "mined", source: { type: "ci", producer: "code-facts", ref: file },
    checks: [{ kind: "key", role: "complete", target: { file, pointer: "/on" }, files: config(file, workflow), saw: { value: "push" } },
      ...commands.map(c => ({ ...c, role: "supporting" as const }))],
  }, "CI runs " + commands.map(c => c.target.run).join(" and "));
}

it("pins 21 existing recipes and two workflows on background refresh, then detects body and invocation edits", async () => {
  const manifest = JSON.stringify({ scripts: { test: "test-runner --quiet", build: "build-tool", lint: "lint-tool" } });
  config("package.json", manifest);
  const commands = ["test", "build", "lint"].map(name => command(name));
  for (let i = 0; i < 9; i++) {
    const pkg = "adapter" + i;
    config(pkg + "/package.json", JSON.stringify({ name: "@demo/" + pkg, scripts: JSON.parse(manifest).scripts }));
    commands.push(command("test", pkg), command("build", pkg));
  }
  const recipes = commands.map(c => save(recipe(c)));
  const file = ".github/workflows/ci.yml", adapter = ".github/workflows/adapters.yml";
  const main = save(procedure(file, commands.slice(0, 2)));
  const workspace = save(procedure(adapter, commands.slice(1, 5)));
  await maintainKnowledge(writer, project, checkout);
  for (const id of [...recipes, main, workspace]) {
    const raw = read(id), { checks } = parseEntry(raw).mex;
    const pinned = checks.filter(c => c.kind === "command" && c.target.checkScript && c.saw.hash);
    expect(pinned, id).toHaveLength(id === main ? 4 : id === workspace ? 8 : 1);
    expect(raw).not.toContain("test-runner");
    expect(JSON.parse(writer.setting(project, "knowledge.gate." + id)!)).toEqual({ hash: hash(raw), evidence: ["original"] });
  }
  expect(parseEntry(read(recipes[3])).mex.checks[1]).toMatchObject({ target: { pointer: "/name" }, saw: { value: "@demo/adapter0" } });
  expect(parseEntry(read(main)).mex.checks.at(-1)).toMatchObject({ target: { pointer: "/jobs/main/steps/1/run" }, saw: { hash: hash("pnpm run build") } });
  expect(await upgradeSetupChecks(writer, project, checkout)).toBe(0);
  config("package.json", manifest.replace("test-runner", "changed"));
  config(adapter, readFileSync(join(checkout, adapter), "utf8").replace("pnpm run lint", "echo disabled"));
  const report = await native.evaluate({ checkout, project_id: project, mex_home: writer.location.home, record_directory: writer.location.directory });
  for (const id of [recipes[0], main, workspace]) expect(report.items?.find(i => i.id === id)?.verdict).toMatch(/changed|broken/i);
  expect(report.items?.find(i => i.id === recipes[1])?.verdict).toBe("held");
}, 20_000);

it("never adopts a changed manifest, renamed selector, changed workflow, ambiguous step, or manager mismatch", async () => {
  const body = JSON.stringify({ scripts: { test: "runner" } });
  config("package.json", body);
  const c = command("test");
  const changed = ".github/workflows/changed.yml";
  const ids = [
    save(procedure(changed, [c])),
    save(procedure(".github/workflows/duplicate.yml", [c], [c.target.run, c.target.run])),
    save(procedure(".github/workflows/manager.yml", [c], ["npm run test"])),
  ];
  config(changed, readFileSync(join(checkout, changed), "utf8") + "# newer workflow\n");
  for (const folder of ["renamed", "changed", "selector"]) {
    const file = folder + "/package.json", original = JSON.stringify({ name: "@demo/" + folder, scripts: { test: "runner" } });
    config(file, original);
    ids.push(save(recipe(command("test", folder, folder === "selector" ? "@demo/wrong" : undefined))));
    if (folder === "renamed") config(file, original.replace("renamed", "other"));
    if (folder === "changed") config(file, original.replace("runner", "echo disabled"));
  }
  const before = ids.map(read);
  expect(await upgradeSetupChecks(writer, project, checkout)).toBe(0);
  expect(ids.map(read)).toEqual(before);
});

it("requires exact ownership and refuses personal changes before or during recording", async () => {
  config("package.json", JSON.stringify({ scripts: { race: "a", edited: "b", unowned: "c", author: "d", held: "e" } }));
  const race = save(recipe(command("race"))), edited = save(recipe(command("edited")));
  const unowned = save(recipe(command("unowned")), false), person = recipe(command("author"));
  person.mex.source = { type: "person", ref: "mex edit", quote: person.text };
  const author = save(person), held = save(recipe(command("held")));
  writer.db.prepare("INSERT INTO settings(scope,key,value) VALUES(?,?,?)").run(project, "learning.report." + held + ".test", "{}");
  writeFileSync(join(dir, edited + ".md"), read(edited) + "\nPersonal addition.\n");
  const other = [edited, unowned, author, held];
  const saved = other.map(read);
  const original = native.nativeRequest;
  const record = vi.spyOn(native, "nativeRequest").mockImplementation(async (...args) => {
    const reply = await original(...args);
    writeFileSync(join(dir, race + ".md"), read(race) + "\nPersonal concurrent addition.\n");
    return reply;
  });
  expect(await upgradeSetupChecks(writer, project, checkout, AbortSignal.abort())).toBe(0);
  expect(record).not.toHaveBeenCalled();
  expect(await upgradeSetupChecks(writer, project, checkout)).toBe(0);
  expect(record).toHaveBeenCalledOnce();
  expect(other.map(read)).toEqual(saved);
  expect(read(race)).toContain("Personal concurrent addition.");
  expect(read(race)).not.toContain("checkScript");
});

it("keeps the old receipt if the original input or ownership changes during observation", async () => {
  const file = "package.json";
  config(file, JSON.stringify({ scripts: { test: "runner" } }));
  config("lib/package.json", JSON.stringify({ name: "@demo/lib", scripts: { test: "runner" } }));
  const edit = save(recipe(command("test"))), revoked = save(recipe(command("test", "lib")));
  const key = "knowledge.gate." + revoked;
  const original = native.nativeRequest, before = [edit, revoked].map(read);
  vi.spyOn(native, "nativeRequest").mockImplementation(async (...args) => {
    const answer = await original(...args);
    config(file, JSON.stringify({ scripts: { test: "changed" } }));
    writer.db.prepare("DELETE FROM settings WHERE scope=? AND key=?").run(project, key);
    return answer;
  });
  expect(await upgradeSetupChecks(writer, project, checkout)).toBe(0);
  expect([edit, revoked].map(read)).toEqual(before);
  expect(writer.setting(project, key)).toBeUndefined();
});

it("records tox commands from exactly the original INI bytes and only with an enabled checkout", async () => {
  const file = "tox.ini";
  const id = save(recipe({
    kind: "command", role: "complete", target: { file, run: "tox -e lint", pointer: "/testenv:lint/commands" },
    files: config(file, "[tox]\nenvlist = lint\n[testenv:lint]\ncommands = ruff check .\n"), saw: { exists: true },
  }));
  setCheckoutEnabled(writer, checkout, false);
  expect(await upgradeSetupChecks(writer, project, checkout)).toBe(0);
  setCheckoutEnabled(writer, checkout, true);
  expect(await upgradeSetupChecks(writer, project, checkout)).toBe(1);
  expect(parseEntry(read(id)).mex.checks[0]).toMatchObject({ target: { checkScript: true }, saw: { hash: hash("ruff check .") } });
  expect(read(id)).not.toContain("ruff check");
});
