import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openRecord } from "../../record/index.js";
import { changeNativeFile } from "../../knowledge/native-journal.js";
import { previewRemovableDirectories, uninstallAgents } from "../index.js";
import { claimIdentity } from "../directories.js";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function scratch(): { base: string; root: string; home: string } {
  const base = mkdtempSync(join(tmpdir(), "mex-dirs-"));
  dirs.push(base);
  const root = join(base, "repo"), home = join(base, "home");
  mkdirSync(root);
  return { base, root, home };
}

const body = Buffer.from("<!-- mex:generated -->\nKeep the release branch.\n");
const snapshot = { data: body.toString("base64"), mode: 0o644 };
const slash = (path: string) => path.replace(/\\/gu, "/");

function rows(home: string, sql: string): Array<{ n?: number; key?: string; path?: string }> {
  const writer = openRecord({ home, isNetwork: () => false });
  try { return writer.db.prepare(sql).all() as Array<{ n?: number; key?: string; path?: string }>; }
  finally { writer.close(); }
}

describe("folders an install creates", () => {
  it("treats one recorded id as enough to tell this folder from a replacement", () => {
    const directory = { isDirectory: () => true, isSymbolicLink: () => false, dev: 1n, ino: 0n, birthtimeNs: 5n };
    expect(claimIdentity(directory)).toBe("1:0:5");
    expect(claimIdentity({ ...directory, ino: 7n, birthtimeNs: 0n })).toBe("1:7:0");
    expect(claimIdentity({ ...directory, birthtimeNs: 0n })).toBeUndefined();
    expect(claimIdentity({ ...directory, isSymbolicLink: () => true })).toBeUndefined();
  });

  it("removes every empty folder this write created and leaves one that was already there", async () => {
    const { root, home } = scratch();
    const rules = join(root, ".claude", "rules");
    const file = join(rules, "mex-local.md");
    const writer = openRecord({ home, isNetwork: () => false });
    try { changeNativeFile(writer, file, { data: null, mode: 0o600 }, snapshot); }
    finally { writer.close(); }

    const preview = previewRemovableDirectories({ home, isNetwork: () => false });
    expect(preview.directories.map(slash).sort()).toEqual([slash(join(root, ".claude")), slash(rules)].sort());
    expect(existsSync(file)).toBe(true);
    expect(Number(rows(home, "SELECT count(*) AS n FROM installs WHERE key LIKE 'restored:directory-v1:%'")[0]?.n)).toBe(0);

    const result = await uninstallAgents({ home, isNetwork: () => false });
    expect(result.conflicts).toEqual([]);
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(existsSync(root)).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  it("does not remove a folder the person made, or one that still holds their file", async () => {
    const { root, home } = scratch();
    const rules = join(root, ".claude", "rules");
    const own = Buffer.from("# Team style\r\nKeep this.\r\n");
    mkdirSync(rules, { recursive: true });
    writeFileSync(join(rules, "rules.md"), own);
    const writer = openRecord({ home, isNetwork: () => false });
    try { changeNativeFile(writer, join(rules, "mex-local.md"), { data: null, mode: 0o600 }, snapshot); }
    finally { writer.close(); }

    const preview = previewRemovableDirectories({ home, isNetwork: () => false });
    expect(preview.directories.map(slash).some(path => path.endsWith("/.claude") || path.endsWith("/rules"))).toBe(false);
    const result = await uninstallAgents({ home, isNetwork: () => false });
    expect(result.conflicts).toEqual([]);
    expect(existsSync(rules)).toBe(true);
    expect(readFileSync(join(rules, "rules.md"))).toEqual(own);
    expect(existsSync(join(rules, "mex-local.md"))).toBe(false);

    const birth = lstatSync(rules, { bigint: true }).birthtimeNs;
    const writer2 = openRecord({ home, isNetwork: () => false });
    try {
      writer2.db.prepare("UPDATE installs SET ts=? WHERE path LIKE '%mex-local.md'").run(new Date(Number(birth / 1_000_000n)).toISOString());
    } finally { writer2.close(); }
    expect((await uninstallAgents({ home, isNetwork: () => false })).conflicts).toEqual([]);
    expect(existsSync(rules)).toBe(true);
    expect(readFileSync(join(rules, "rules.md"))).toEqual(own);
  });

  it("removes a folder a previous install created when the record has no folder row", async () => {
    const { root, home } = scratch();
    const rules = join(root, ".claude", "rules");
    const file = join(rules, "mex-local.md");
    const kept = Buffer.from("keep\n");
    writeFileSync(join(root, "keep.txt"), kept);
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      changeNativeFile(writer, file, { data: null, mode: 0o600 }, snapshot);
      writer.db.prepare("DELETE FROM installs WHERE key LIKE 'directory-v1:%'").run();
    } finally { writer.close(); }

    const before = Number(rows(home, "SELECT count(*) AS n FROM installs WHERE key LIKE 'directory-v1:%'")[0]?.n);
    const preview = previewRemovableDirectories({ home, isNetwork: () => false });
    expect(before).toBe(0);
    expect(Number(rows(home, "SELECT count(*) AS n FROM installs WHERE key LIKE 'directory-v1:%'")[0]?.n)).toBe(0);
    expect(preview.directories.map(slash).sort()).toEqual([slash(join(root, ".claude")), slash(rules)].sort());
    expect(existsSync(file)).toBe(true);

    expect((await uninstallAgents({ home, isNetwork: () => false })).conflicts).toEqual([]);
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(readFileSync(join(root, "keep.txt"))).toEqual(kept);
    expect(existsSync(root)).toBe(true);
  });

  it("does not remove an empty folder that was already there, on a later uninstall either", async () => {
    const { root, home } = scratch();
    const rules = join(root, ".claude", "rules");
    mkdirSync(rules, { recursive: true });
    const writer = openRecord({ home, isNetwork: () => false });
    try { changeNativeFile(writer, join(rules, "mex-local.md"), { data: null, mode: 0o600 }, snapshot); }
    finally { writer.close(); }
    expect((await uninstallAgents({ home, isNetwork: () => false })).conflicts).toEqual([]);
    expect(existsSync(rules)).toBe(true);
    const birth = lstatSync(rules, { bigint: true }).birthtimeNs;
    const writer2 = openRecord({ home, isNetwork: () => false });
    try {
      writer2.db.prepare("UPDATE installs SET ts=? WHERE path LIKE '%mex-local.md'").run(new Date(Number(birth / 1_000_000n)).toISOString());
    } finally { writer2.close(); }
    expect((await uninstallAgents({ home, isNetwork: () => false })).conflicts).toEqual([]);
    expect(existsSync(rules)).toBe(true);
    expect(existsSync(dirname(rules))).toBe(true);
  });

  it("leaves a folder that was already there when an older install wrote into it", async () => {
    const { root, home } = scratch();
    const rules = join(root, ".claude", "rules");
    mkdirSync(rules, { recursive: true });
    const kept = Buffer.from("export const keep = 1;\n");
    writeFileSync(join(root, ".claude", "keep.ts"), kept);
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      changeNativeFile(writer, join(rules, "mex-local.md"), { data: null, mode: 0o600 }, snapshot);
      const birth = lstatSync(rules, { bigint: true }).birthtimeNs;
      writer.db.prepare("UPDATE installs SET ts=? WHERE key='native-v1:file'").run(new Date(Number(birth / 1_000_000n) + 60 * 60 * 1000).toISOString());
      writer.db.prepare("DELETE FROM installs WHERE key LIKE 'directory-v1:%'").run();
    } finally { writer.close(); }

    const preview = previewRemovableDirectories({ home, isNetwork: () => false });
    expect(preview.directories).toEqual([]);
    expect((await uninstallAgents({ home, isNetwork: () => false })).conflicts).toEqual([]);
    expect(existsSync(rules)).toBe(true);
    expect(existsSync(join(rules, "mex-local.md"))).toBe(false);
    expect(readFileSync(join(root, ".claude", "keep.ts"))).toEqual(kept);
    expect(existsSync(join(root, ".claude"))).toBe(true);
  });

  it("leaves a folder whose id and creation time are both missing, and says so", async () => {
    const { root, home } = scratch();
    const rules = join(root, ".claude", "rules");
    mkdirSync(rules, { recursive: true });
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      writer.db.prepare("INSERT INTO installs(agent,path,key,old_value,new_value,ts) VALUES(?,?,?,?,?,?)")
        .run("mex", rules, "directory-v1:unidentified", "null", "unidentified", new Date().toISOString());
    } finally { writer.close(); }

    const preview = previewRemovableDirectories({ home, isNetwork: () => false });
    expect(preview.directories).toEqual([]);
    expect(preview.notes).toContain(`Left ${rules}. This filesystem didn't record a folder id or creation time, so MEX kept it.`);
    const result = await uninstallAgents({ home, isNetwork: () => false });
    expect(existsSync(rules)).toBe(true);
    expect(result.notes).toContain(`Left ${rules}. This filesystem didn't record a folder id or creation time, so MEX kept it.`);
    expect(existsSync(dirname(rules))).toBe(true);
  });
});
