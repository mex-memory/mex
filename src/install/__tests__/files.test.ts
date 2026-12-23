import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openRecord } from "../../record/index.js";
import { enqueueJob, registerJobKind, requestJob, runOneBatch } from "../../record/jobs.js";
import { readSnapshot, replaceFile } from "../files.js";

const blocked = vi.hoisted(() => ({ operation: "", paths: new Set<string>() }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  function check(operation: string, path: unknown) {
    if (operation !== blocked.operation || typeof path !== "string" || !path.includes(".mex-install-")) return;
    blocked.paths.add(path);
    throw Object.assign(new Error(`EPERM: operation not permitted, ${operation} '${path}'`), { code: "EPERM", path });
  }
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => { check("open", args[0]); return fs.openSync(...args); },
    chmodSync: (...args: Parameters<typeof fs.chmodSync>) => { check("chmod", args[0]); return fs.chmodSync(...args); },
  };
});

afterEach(() => { blocked.operation = ""; blocked.paths.clear(); });

registerJobKind<{ path: string }, number>({
  name: "test-replace", label: "Replace file", scope: "machine", sideEffects: "idempotent",
  runBatch({ params: { path } }) {
    const before = readSnapshot(path);
    replaceFile(path, before, { ...before, data: Buffer.from("new").toString("base64") });
    return { checkpoint: 1, done: true };
  },
});

it.each(["open", "chmod"])("stops retrying a denied %s after three attempts and can resume", async operation => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "mex-write-")));
  const writer = openRecord({ home: join(directory, "record"), isNetwork: () => false });
  try {
    const path = join(directory, "exclude");
    writeFileSync(path, "original");
    const { job } = enqueueJob(writer, { kind: "test-replace", params: { path } });
    const state = () => writer.db.prepare("SELECT state, failures, reason FROM jobs WHERE id=?").get(job.id);
    blocked.operation = operation;
    for (let i = 0; i < 3; i++) await runOneBatch(writer, "background:1:x");
    expect(state()).toMatchObject({ state: "failed", failures: 3, reason: expect.stringContaining("EPERM") });
    expect(blocked.paths.size).toBe(3);
    expect(state()?.reason).not.toContain(".mex-install-");
    expect(readFileSync(path, "utf8")).toBe("original");
    expect(readdirSync(directory).some(file => file.startsWith(".mex-install-"))).toBe(false);
    blocked.operation = "";
    requestJob(writer, job.id, "resume");
    await runOneBatch(writer, "background:1:x");
    expect(state()).toMatchObject({ state: "done", failures: 0 });
    expect(readFileSync(path, "utf8")).toBe("new");
  } finally {
    writer.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
