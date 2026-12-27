import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readSnapshot } from "../files.js";
import { installSettings, withoutSettings } from "../settings.js";
import { hookSettingsBackupPath, replaceHookSettings } from "../settings-write.js";

const command = { path: "/test/mex-hook", args: [] };
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function home() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "mex-hook-settings-")));
  homes.push(path);
  return path;
}

it("backs up each changed version and retains the BOM, CRLF, comments, and other hook bytes", () => {
  const root = home();
  const path = join(root, "settings.json");
  const personal = '\t\t\t{ "hooks" : [ { "command" : "user-hook", "type": "command" } ] }, // keep this comment';
  const original = Buffer.from(['\uFEFF{', '\t// 😺 user preferences', '\t"hooks": {', '\t\t"SessionStart": [', personal, '\t\t],', '\t},', '\t"permissions" : {"allow": []},', '}'].join("\r\n"));
  writeFileSync(path, original);
  chmodSync(path, 0o640);
  const snapshot = readSnapshot(path);
  const installed = installSettings(original, "claude-code", command, process.platform);
  expect(installed.toString()).toContain(personal);
  expect(installed.toString()).toContain('\t"permissions" : {"allow": []},\r\n');
  expect(installed.toString()).toContain("\uFEFF{\r\n\t// 😺 user preferences");
  expect(installed.toString().replaceAll("\r\n", "")).not.toContain("\n");
  replaceHookSettings(root, path, snapshot, { ...snapshot, data: installed.toString("base64") });
  const backup = hookSettingsBackupPath(root, path);
  expect(JSON.parse(readFileSync(backup, "utf8"))).toMatchObject(snapshot);
  const annotated = Buffer.from(installed.toString().replace('"type": "command",', '/* my note */ "type": "command",'));
  writeFileSync(path, annotated);
  const annotatedSnapshot = readSnapshot(path);
  const removed = withoutSettings(annotated, [command])!;
  expect(removed.toString()).toContain("/* my note */");
  expect(removed.toString()).toContain(personal);
  replaceHookSettings(root, path, annotatedSnapshot, { ...snapshot, data: removed.toString("base64") });
  expect(JSON.parse(readFileSync(backup, "utf8"))).toMatchObject(annotatedSnapshot);
});

it("does not overwrite a broken file and locates its syntax error", () => {
  const root = home();
  const path = join(root, "settings.json");
  const broken = '{\n // settings\n "hooks": { nonsense }\n}\n';
  writeFileSync(path, broken);
  const expected = readSnapshot(path);
  expect(() => replaceHookSettings(root, path, expected, { ...expected, data: Buffer.from("{}").toString("base64") }))
    .toThrow(expect.objectContaining({ line: 3 }));
  expect(readFileSync(path, "utf8")).toBe(broken);
  expect(() => readFileSync(hookSettingsBackupPath(root, path))).toThrow();
});
