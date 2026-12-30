import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openRecord } from "../../record/index.js";
import { blockText, ensureExcludeBlock, readExcludeJournal, REPO_START_BLOCK, REPO_START_LINES, restoreExcludeBlocks } from "../../repo-start/exclude.js";
import { assertCompatibleInstallData, installAgents, uninstallAgents, type InstallOptions } from "../index.js";

const temps: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

function write(path: string, value: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

const PERSON = Buffer.from("# person's local ignores\n*.secret\ncaf\xe9", "latin1");
const MAX_EXCLUDE_BYTES = 1 << 20;
const KEY = "exclude-v1:repo-start";

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-exclude-journal-"))); temps.push(base);
  const user = join(base, "user");
  const home = join(user, ".mex");
  const repo = join(base, "repo");
  mkdirSync(repo);
  const entry = join(base, "cli.js"); write(entry, "// fixture cli\n");
  const fallback = join(base, "hook-fallback.cjs"); write(fallback, "// fixture fallback\n");
  const binary = join(base, "native"); write(binary, "fixture native");
  const claude = join(user, ".claude", "settings.json");
  const original = Buffer.from('{\r\n  "env": {"FIXTURE": "preserved"}, "hooks": {"Notification": [{"hooks": [{"type": "command", "command": "user-hook"}]}]}\r\n}\r\n');
  write(claude, original);
  const exclude = join(repo, ".git", "info", "exclude");
  write(exclude, PERSON);
  const options: InstallOptions = {
    home, userHome: user, cwd: repo, entry, fallbackFile: fallback, nativeBinary: binary,
    selfTest: () => ({ ok: true }), available: agent => agent === "claude-code" || agent === "codex", env: {},
  };
  return { base, user, home, repo, claude, original, exclude, options };
}

function guidance(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  expect(message).toContain("Current agent hooks were left intact.");
  expect(message).toContain("same or a newer compatible mex version that wrote this data");
  expect(message).toContain("mex uninstall --dry-run");
  expect(message).toContain("mex uninstall");
  expect(message).toContain("before removing the package");
  expect(message).not.toMatch(/--purge|curl |wget |https?:\/\//u);
  return message;
}

function encode(bytes: Buffer | null): string {
  return JSON.stringify({ data: bytes === null ? null : bytes.toString("base64") });
}

function generatedBlock(lines: readonly string[] = REPO_START_LINES): string {
  return blockText(REPO_START_BLOCK, lines);
}

function appendGenerated(before: Buffer, lines: readonly string[] = REPO_START_LINES): Buffer {
  const text = before.toString("latin1");
  const block = generatedBlock(lines);
  return Buffer.from(text + (text === "" || text.endsWith("\n") ? "" : "\n") + block, "latin1");
}

function journalCount(home: string, path: string): number {
  const writer = openRecord({ home, isNetwork: () => false });
  try {
    return Number((writer.db.prepare("SELECT count(*) AS n FROM installs WHERE path=? AND key=?").get(path, KEY) as { n: number }).n);
  } finally { writer.close(); }
}

async function refuseUnsafeMarkers(excludeBytes: Buffer) {
  const f = fixture();
  write(f.exclude, excludeBytes);
  await installAgents(f.options);
  const installedClaude = readFileSync(f.claude);
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    expect(() => ensureExcludeBlock(writer, f.exclude, REPO_START_BLOCK, REPO_START_LINES)).toThrow(/incomplete or duplicate/u);
    expect(readFileSync(f.exclude)).toEqual(excludeBytes);
    expect(journalCount(f.home, f.exclude)).toBe(0);
  } finally { writer.close(); }
  expect(() => assertCompatibleInstallData({ home: f.home })).not.toThrow();
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.exclude)).toEqual(excludeBytes);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(installedClaude.equals(f.original)).toBe(false);
}

const DAMAGED = [
  ["JSON object data", JSON.stringify({ data: { keep: "person" } })],
  ["extra journal keys", JSON.stringify({ data: PERSON.toString("base64"), keep: "person" })],
  ["invalid base64", JSON.stringify({ data: "!!!!not-canonical-base64!!!!" })],
  ["noncanonical padding", JSON.stringify({ data: "YQ" })],
  ["unrelated canonical base64", encode(Buffer.from("unrelated exclude bytes\n", "latin1"))],
  ["null data", encode(null)],
  ["oversized data", encode(Buffer.alloc(MAX_EXCLUDE_BYTES + 1, 0x61))],
] as const;

async function installed() {
  const f = fixture();
  await installAgents(f.options);
  const installedClaude = readFileSync(f.claude);
  expect(installedClaude.equals(f.original)).toBe(false);
  expect(JSON.parse(installedClaude.toString("utf8")).env).toEqual({ FIXTURE: "preserved" });
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    expect(ensureExcludeBlock(writer, f.exclude, REPO_START_BLOCK, REPO_START_LINES).changed).toBe(true);
  } finally { writer.close(); }
  const during = readFileSync(f.exclude);
  expect(during.equals(PERSON)).toBe(false);
  expect(during.subarray(0, PERSON.length).equals(PERSON)).toBe(true);
  expect(during.includes(Buffer.from("# mex: repo-start begin\n"))).toBe(true);
  return { ...f, installedClaude, during };
}

function journalRow(home: string, path: string) {
  const writer = openRecord({ home, isNetwork: () => false });
  try {
    return writer.db.prepare("SELECT key,old_value,new_value FROM installs WHERE path=? AND key=?").get(path, KEY) as
      { key: string; old_value: string; new_value: string } | undefined;
  } finally { writer.close(); }
}

function damage(home: string, path: string, field: "old_value" | "new_value", value: string) {
  const writer = openRecord({ home, isNetwork: () => false });
  try {
    writer.db.prepare(`UPDATE installs SET ${field}=? WHERE path=? AND key=?`).run(value, path, KEY);
  } finally { writer.close(); }
}

async function refuseDamaged(home: string, exclude: string, claude: string, during: Buffer, installedClaude: Buffer, damaged: string) {
  expect(() => assertCompatibleInstallData({ home })).toThrow(/Unrecognized installation journal record/);
  await expect(uninstallAgents({ home, purge: true })).rejects.toSatisfy(error => { guidance(error); return true; });
  expect(readFileSync(exclude)).toEqual(during);
  expect(readFileSync(exclude).subarray(0, PERSON.length)).toEqual(PERSON);
  expect(readFileSync(claude)).toEqual(installedClaude);
  expect(JSON.parse(readFileSync(claude, "utf8")).hooks.Notification[0].hooks[0].command).toBe("user-hook");
  expect(existsSync(home)).toBe(true);
  expect(existsSync(join(home, "record.db"))).toBe(true);
  const row = journalRow(home, exclude);
  expect(row?.key).toBe(KEY);
  expect(row?.old_value === damaged || row?.new_value === damaged).toBe(true);
}

it("restores original latin1 exclude bytes, including a missing final newline", async () => {
  const f = await installed();
  expect(PERSON.at(-1)).not.toBe(0x0a);
  expect(PERSON.includes(0xe9)).toBe(true);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.exclude)).toEqual(PERSON);
  expect(readFileSync(f.exclude).at(-1)).not.toBe(0x0a);
  expect(readFileSync(f.claude)).toEqual(f.original);
  expect(journalRow(f.home, f.exclude)).toBeUndefined();
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    expect(writer.db.prepare("SELECT key FROM installs WHERE path=?").get(f.exclude)).toMatchObject({ key: `restored:${KEY}` });
  } finally { writer.close(); }
});

it("replaces an existing MEX block with different generated lines and still restores the person's bytes", async () => {
  const f = await installed();
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    expect(ensureExcludeBlock(writer, f.exclude, REPO_START_BLOCK, ["/generated-replacement"]).changed).toBe(true);
  } finally { writer.close(); }
  const replaced = readFileSync(f.exclude);
  expect(replaced.includes(Buffer.from("/generated-replacement\n"))).toBe(true);
  expect(replaced.includes(Buffer.from("/.mex/*\n"))).toBe(false);
  expect(replaced.subarray(0, PERSON.length)).toEqual(PERSON);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.exclude)).toEqual(PERSON);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("restores a valid snapshot through restoreExcludeBlocks", async () => {
  const f = await installed();
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    expect(restoreExcludeBlocks(writer)).toEqual({ restored: [f.exclude], conflicts: [] });
    expect(readFileSync(f.exclude)).toEqual(PERSON);
    expect(writer.db.prepare("SELECT key FROM installs WHERE path=?").get(f.exclude)).toMatchObject({ key: `restored:${KEY}` });
  } finally { writer.close(); }
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it.each(DAMAGED)("fails closed when old_value is %s", async (_label, damaged) => {
  const f = await installed();
  damage(f.home, f.exclude, "old_value", damaged);
  await refuseDamaged(f.home, f.exclude, f.claude, f.during, f.installedClaude, damaged);
});

it.each(DAMAGED)("fails closed when new_value is %s", async (_label, damaged) => {
  const f = await installed();
  damage(f.home, f.exclude, "new_value", damaged);
  await refuseDamaged(f.home, f.exclude, f.claude, f.during, f.installedClaude, damaged);
});

it.each(DAMAGED)("restoreExcludeBlocks conflicts when old_value is %s", async (_label, damaged) => {
  const f = await installed();
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    writer.db.prepare("UPDATE installs SET old_value=? WHERE path=? AND key=?").run(damaged, f.exclude, KEY);
    expect(restoreExcludeBlocks(writer, path => path === f.exclude)).toEqual({ restored: [], conflicts: [f.exclude] });
    expect(readFileSync(f.exclude)).toEqual(f.during);
    expect(readFileSync(f.exclude).subarray(0, PERSON.length)).toEqual(PERSON);
    expect(writer.db.prepare("SELECT key,old_value FROM installs WHERE path=? AND key=?").get(f.exclude, KEY))
      .toMatchObject({ key: KEY, old_value: damaged });
  } finally { writer.close(); }
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it.each(DAMAGED)("restoreExcludeBlocks conflicts when new_value is %s", async (_label, damaged) => {
  const f = await installed();
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    writer.db.prepare("UPDATE installs SET new_value=? WHERE path=? AND key=?").run(damaged, f.exclude, KEY);
    expect(restoreExcludeBlocks(writer, path => path === f.exclude)).toEqual({ restored: [], conflicts: [f.exclude] });
    expect(readFileSync(f.exclude)).toEqual(f.during);
    expect(readFileSync(f.exclude).subarray(0, PERSON.length)).toEqual(PERSON);
    expect(writer.db.prepare("SELECT key,new_value FROM installs WHERE path=? AND key=?").get(f.exclude, KEY))
      .toMatchObject({ key: KEY, new_value: damaged });
  } finally { writer.close(); }
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it("refuses to journal an exclude change that would exceed the size bound", async () => {
  const f = fixture();
  const huge = Buffer.alloc(MAX_EXCLUDE_BYTES, 0x61);
  write(f.exclude, huge);
  await installAgents(f.options);
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    expect(() => ensureExcludeBlock(writer, f.exclude, REPO_START_BLOCK, REPO_START_LINES)).toThrow(/larger than/u);
    expect(readFileSync(f.exclude)).toEqual(huge);
    expect(journalRow(f.home, f.exclude)).toBeUndefined();
  } finally { writer.close(); }
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.exclude)).toEqual(huge);
});

it("refuses a CRLF unmatched begin before writing or journaling", async () => {
  const unmatched = Buffer.from("# mex: repo-start begin\r\n*.secret\r\ncaf\xe9", "latin1");
  expect(unmatched.includes(0x0d)).toBe(true);
  expect(unmatched.at(-1)).not.toBe(0x0a);
  await refuseUnsafeMarkers(unmatched);
});

it("refuses duplicate named markers before writing or journaling", async () => {
  const duplicate = Buffer.from(`${PERSON.toString("latin1")}\n${generatedBlock(["/one"])}${generatedBlock(["/two"])}`, "latin1");
  await refuseUnsafeMarkers(duplicate);
});

it("does not poison the journal when unmatched markers refuse a write", async () => {
  const unmatched = Buffer.from("# person's local ignores\n# mex: repo-start begin\n*.secret\ncaf\xe9", "latin1");
  await refuseUnsafeMarkers(unmatched);
});

it("keeps later edits outside the named block and restores the person's bytes", async () => {
  const f = await installed();
  write(f.exclude, Buffer.concat([f.during, Buffer.from("/my-own-file\n")]));
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.exclude)).toEqual(Buffer.concat([PERSON, Buffer.from("\n/my-own-file\n")]));
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("reports a conflict and keeps interior edits inside the named block", async () => {
  const f = await installed();
  const edited = Buffer.from(f.during.toString("latin1").replace("/.mex/*\n", "/.mex/*\n/person-kept\n"), "latin1");
  expect(edited.equals(f.during)).toBe(false);
  write(f.exclude, edited);
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    expect(restoreExcludeBlocks(writer, path => path === f.exclude)).toEqual({ restored: [], conflicts: [f.exclude] });
    expect(readFileSync(f.exclude)).toEqual(edited);
    expect(readFileSync(f.exclude).includes(Buffer.from("/person-kept\n"))).toBe(true);
    expect(readFileSync(f.exclude).subarray(0, PERSON.length)).toEqual(PERSON);
    expect(journalRow(f.home, f.exclude)?.key).toBe(KEY);
  } finally { writer.close(); }
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it("reports a conflict and keeps every byte when current markers are ambiguous", async () => {
  const f = await installed();
  const edited = Buffer.concat([
    Buffer.from("# mex: repo-start begin\n*.secret\n", "latin1"),
    f.during,
  ]);
  write(f.exclude, edited);
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    expect(restoreExcludeBlocks(writer, path => path === f.exclude)).toEqual({ restored: [], conflicts: [f.exclude] });
    expect(readFileSync(f.exclude)).toEqual(edited);
    expect(readFileSync(f.exclude).includes(Buffer.from("*.secret\n"))).toBe(true);
    expect(readFileSync(f.exclude).subarray(edited.length - f.during.length)).toEqual(f.during);
    expect(journalRow(f.home, f.exclude)?.key).toBe(KEY);
  } finally { writer.close(); }
  expect(readFileSync(f.claude)).toEqual(f.installedClaude);
});

it("recovers a legacy unmatched-begin append and restores the exact before bytes", async () => {
  const f = fixture();
  const before = Buffer.from("# mex: repo-start begin\r\n*.secret\r\ncaf\xe9", "latin1");
  const after = appendGenerated(before);
  write(f.exclude, before);
  await installAgents(f.options);
  write(f.exclude, after);
  const oldValue = encode(before);
  const newValue = encode(after);
  expect(readExcludeJournal(REPO_START_BLOCK, oldValue, newValue)).toEqual({
    before: before.toString("latin1"),
    after: after.toString("latin1"),
  });
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
      .run("mex", f.exclude, KEY, oldValue, newValue, new Date().toISOString());
  } finally { writer.close(); }
  expect(() => assertCompatibleInstallData({ home: f.home })).not.toThrow();
  expect(after.subarray(0, before.length).equals(before)).toBe(true);
  expect(after.includes(Buffer.from("*.secret\r\n"))).toBe(true);
  expect((await uninstallAgents({ home: f.home })).conflicts).toEqual([]);
  expect(readFileSync(f.exclude)).toEqual(before);
  expect(readFileSync(f.exclude).includes(Buffer.from("*.secret\r\n"))).toBe(true);
  expect(readFileSync(f.claude)).toEqual(f.original);
});

it("keeps a legacy unmatched-begin file unchanged when the current markers stay ambiguous after an edit", async () => {
  const f = fixture();
  const before = Buffer.from("# mex: repo-start begin\n*.secret\ncaf\xe9", "latin1");
  const after = appendGenerated(before);
  write(f.exclude, before);
  await installAgents(f.options);
  const edited = Buffer.concat([after, Buffer.from("/my-own-file\n")]);
  write(f.exclude, edited);
  const writer = openRecord({ home: f.home, isNetwork: () => false });
  try {
    writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
      .run("mex", f.exclude, KEY, encode(before), encode(after), new Date().toISOString());
    expect(restoreExcludeBlocks(writer, path => path === f.exclude)).toEqual({ restored: [], conflicts: [f.exclude] });
    expect(readFileSync(f.exclude)).toEqual(edited);
    expect(readFileSync(f.exclude).includes(Buffer.from("*.secret\n"))).toBe(true);
    expect(readFileSync(f.exclude).includes(Buffer.from("/.mex/*\n"))).toBe(true);
    expect(journalRow(f.home, f.exclude)?.key).toBe(KEY);
  } finally { writer.close(); }
});
