import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { installAgents } from "../../../install/index.js";
import { openRecord, type RecordWriter } from "../../../record/index.js";
import { runBrowserUninstall } from "../uninstall-run.js";

let base: string | undefined;
let writer: RecordWriter | undefined;
afterEach(() => {
  try { writer?.close(); } catch { /* closed */ }
  vi.unstubAllEnvs();
  if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  base = writer = undefined;
});

function write(path: string, value: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

it("refuses Hub uninstall before cancelling deep analysis when install data is incompatible", async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-uninstall-preflight-")));
  const user = join(base, "user");
  const home = join(user, ".mex");
  const repo = join(base, "repo");
  mkdirSync(repo);
  const entry = join(base, "cli.js"); write(entry, "// fixture cli\n");
  const fallback = join(base, "hook-fallback.cjs"); write(fallback, "// fixture fallback\n");
  const binary = join(base, "native"); write(binary, "fixture native");
  const claude = join(user, ".claude", "settings.json");
  const original = Buffer.from('{"env":{"KEEP":"yes"}}\n');
  write(claude, original);
  await installAgents({
    home, userHome: user, cwd: repo, entry, fallbackFile: fallback, nativeBinary: binary,
    selfTest: () => ({ ok: true }), available: agent => agent === "claude-code", env: {},
  });
  const installedClaude = readFileSync(claude);
  writer = openRecord({ home, isNetwork: () => false });
  writer.db.prepare("INSERT INTO jobs(id,kind,state,created_at,updated_at) VALUES('job-deep','learn-deeper','running',datetime('now'),datetime('now'))").run();
  writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
    .run("future-plugin", join(home, "future-plugin.js"), "file-v1:runtime",
      JSON.stringify({ data: null, mode: 0o600 }),
      JSON.stringify({ data: Buffer.from("future\n").toString("base64"), mode: 0o600 }),
      new Date().toISOString());
  const recovery = join(home, "install-recovery.json");
  const kept = [claude, recovery];
  const before = kept.map(path => readFileSync(path));
  await expect(runBrowserUninstall({ home, isNetwork: () => false }, { purge: true, typed: "delete", deepStopMs: 0 }))
    .rejects.toThrow(/Current agent hooks were left intact/);
  expect(kept.map(path => readFileSync(path))).toEqual(before);
  expect(readFileSync(claude)).toEqual(installedClaude);
  expect(writer.db.prepare("SELECT state, request FROM jobs WHERE id='job-deep'").get()).toMatchObject({ state: "running", request: null });
  expect(existsSync(home)).toBe(true);
});
