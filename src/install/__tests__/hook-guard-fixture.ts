import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach } from "vitest";
import { binaryFileName } from "../../hooks/shim/binary.js";
import { launcherFile } from "../../hooks/shim/launcher.js";
import { openRecord } from "../../record/index.js";
import { configuredHookPath, type HookDiagnosisOptions } from "../hook-diagnosis.js";
import type { GuardAgent } from "../hook-policy.js";
import { installSettings } from "../settings.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean(); });

export function file(path: string, value: string | Buffer, mode = 0o600): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value, { mode });
  return path;
}

export function guardFixture(agent: GuardAgent = "claude-code", platform = process.platform, fallback = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-guard-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, ".mex");
  const managedDir = join(root, "managed");
  const env: NodeJS.ProcessEnv = { PATH: join(root, "path") };
  const options: HookDiagnosisOptions = { home, userHome: root, env, managedDir, platform, isNetwork: () => false };
  const path = configuredHookPath(agent, options);
  const runner = file(join(home, "bin", binaryFileName(platform)), "fixture", 0o700);
  const entry = file(join(root, "mex.js"), "");
  file(launcherFile(home), JSON.stringify({ version: 1, node: process.execPath, entry }));
  const command = fallback
    ? { path: "node", args: [file(join(home, "bin", "mex-hook.cjs"), "")] }
    : { path: runner, args: [] };
  if (fallback) file(join(env.PATH!, platform === "win32" ? "node.exe" : "node"), "", 0o700);
  const original = '{"preferences" : {"keep": true}}\n';
  const installed = installSettings(Buffer.from(original), agent, command, platform);
  file(path, installed);
  const writer = openRecord(options);
  cleanups.push(() => writer.close());
  writer.db.prepare(`INSERT INTO installs (agent,path,key,old_value,new_value,ts) VALUES (?,?,'file-v1:settings',?,?,?)`)
    .run(agent, path, ...[Buffer.from(original), installed].map(data => JSON.stringify({ data: data.toString("base64"), mode: 0o600 })),
      new Date(Date.now() - 3 * 86_400_000).toISOString());
  return { agent, path, options, runner, entry, root, managedDir, env, original, installed, home, writer };
}
