import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as project from "../../record/project.js";
import * as audit from "../audit-record.js";
import { openGraphDatabase } from "../db/database.js";
import { assertWarmGraphPublication, pinWarmGraphArtifact, rebuildGraph, refreshGraph } from "../maintenance.js";
import * as nativeEngine from "../native-engine.js";
import { NativeGraphServer } from "../native-serve.js";
import { writeGraphState } from "../jobs.js";
import { NativeWarmCheckout } from "../native-warm.js";
import { currentGraphPath, graphLocation, graphTemporary, publishGraph, readGraphPointer } from "../storage.js";
import { openWarmCheckout, type WarmGraphCheckout } from "../warm.js";
import { WarmRegistry } from "../warm-registry.js";
import { verifyGraph } from "../verify.js";

const engine = nativeEngine.graphEngineBinary();
const engineExits: Promise<void>[] = [];
let scratch: string | undefined;
let checkout: WarmGraphCheckout | undefined;
let registry: WarmRegistry | undefined;

afterEach(async () => {
  try {
    registry?.closeAll();
    checkout?.close();
    // close() requests shutdown. Let the pipes drain and the server's
    // shutdown timer run before removing files Windows still has open.
    await Promise.all(engineExits.splice(0));
    if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  } finally {
    registry = undefined;
    checkout = undefined;
    scratch = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});

async function fixture(): Promise<string> {
  // The registry can replace a crashed engine. Observe each real child
  // at launch, including those no longer reachable through checkout.
  const spawn = nativeEngine.spawnGraphEngine;
  vi.spyOn(nativeEngine, "spawnGraphEngine").mockImplementation((...args) => {
    const child = spawn(...args);
    if (args[1] === "serve") engineExits.push(new Promise<void>(resolve => child.once("close", () => resolve())));
    return child;
  });
  scratch = mkdtempSync(join(tmpdir(), "mex-native-warm-"));
  const root = mkdtempSync(join(scratch, "repo-"));
  const home = join(scratch, "MixedCaseHome");
  mkdirSync(home);
  vi.stubEnv("MEX_HOME", home);
  vi.stubEnv("MEX_GRAPH_ENGINE", engine);
  vi.stubEnv("MEX_GRAPH_ENGINE_LANGUAGES", "typescript");
  vi.stubEnv("MEX_GRAPH_STORAGE", "v5");
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(join(root, "leaf.ts"), "export function leaf() { return 1; }\n");
  writeFileSync(join(root, "caller.ts"), 'import { leaf } from "./leaf"; export function caller() { return leaf(); }\n');
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["-c", "user.name=MEX Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture"], { cwd: root });
  expect((await rebuildGraph(root)).status.schemaVersion).toBe(5);
  return root;
}

function callTargets(root: string): unknown[] {
  const db = openGraphDatabase(currentGraphPath(root), { readOnly: true, immutable: true });
  try {
    return db.prepare(`SELECT target.name FROM edges e JOIN nodes target ON target.id = e.target
      JOIN nodes source ON source.id = e.source WHERE e.kind = 'calls' AND source.name = 'caller'`).all();
  } finally { db.close(); }
}

it("checks the pointer using its own spelling even when the native realpath differs", () => {
  scratch = mkdtempSync(join(tmpdir(), "mex-warm-pointer-"));
  const location = {
    root: scratch, directory: join(scratch, "index"), recordDirectory: scratch,
    projectId: "fixture", key: "fixture",
  };
  const data = { head: null, files: 0, nodes: 0, edges: 0, build: {} };
  const temporary = graphTemporary(location);
  writeFileSync(temporary, "audited fixture bytes");
  const base = publishGraph(location, temporary, data);
  const canonical = join(scratch, "INDEX", basename(base));
  const nativeRealpath = realpathSync.native;
  vi.spyOn(realpathSync, "native").mockImplementation(path => path === base ? canonical : nativeRealpath(path));
  vi.spyOn(audit, "holdsAuditedBytes").mockReturnValue(true);
  const pin = pinWarmGraphArtifact(base);
  expect(() => assertWarmGraphPublication(location, pin, pin)).not.toThrow();

  const foreign = graphTemporary(location);
  copyFileSync(base, foreign);
  appendFileSync(base, "replacement bytes");
  expect(() => assertWarmGraphPublication(location, pin, pin)).toThrow("The published graph changed");
  publishGraph(location, foreign, data);
  expect(() => assertWarmGraphPublication(location, pin, pin)).toThrow("The graph was published by another writer.");
});

describe.skipIf(!engine)("native warm checkout", () => {
  it("publishes consecutive edits in a mixed-case home and goes cold after a foreign publication", async () => {
    const root = await fixture();
    const location = graphLocation(root);
    const pointer = readGraphPointer(location)!;
    const base = join(location.directory, pointer.base);
    if (process.platform === "win32") {
      expect(realpathSync.native(base)).not.toBe(base);
      expect(realpathSync.native(base).toLowerCase()).toBe(base.toLowerCase());
    }
    const file = join(root, "leaf.ts");
    appendFileSync(file, "// standalone edit\n");
    expect((await refreshGraph(root)).refresh).toMatchObject({ publication: "delta" });
    const overlay = realpathSync.native(currentGraphPath(root));
    expect(audit.holdsAuditedBytes(overlay, statSync(overlay), realpathSync.native(base))).toBe(true);

    checkout = await openWarmCheckout(root);
    expect(checkout).toBeInstanceOf(NativeWarmCheckout);
    const pid = (checkout as NativeWarmCheckout).pid;
    for (const suffix of ["first", "second"]) {
      appendFileSync(file, `// ${suffix} warm edit\n`);
      expect(await checkout.edit(["leaf.ts"])).toMatchObject({ status: "published" });
      expect((checkout as NativeWarmCheckout).pid).toBe(pid);
    }

    await rebuildGraph(root);
    const foreignLocation = graphLocation(root);
    const foreign = readGraphPointer(foreignLocation);
    expect(foreign).toMatchObject({ base: expect.any(String), overlay: null });
    expect(foreign?.base).not.toBe(pointer.base);
    appendFileSync(file, "// after foreign publication\n");
    expect(await checkout.edit(["leaf.ts"])).toMatchObject({
      status: "cold", reason: "The graph was published by another writer.",
    });
    expect(readGraphPointer(foreignLocation)).toEqual(foreign);
  });

  it("publishes a rename and its dependent call, then continues on the same resident process", async () => {
    const root = await fixture();
    const location = graphLocation(root);
    const base = readGraphPointer(location)!.base;
    checkout = await openWarmCheckout(root);
    expect(checkout).toBeInstanceOf(NativeWarmCheckout);
    const pid = (checkout as NativeWarmCheckout).pid;
    renameSync(join(root, "leaf.ts"), join(root, "moved.ts"));
    writeFileSync(join(root, "moved.ts"), "export function moved() { return 2; }\n");
    writeFileSync(join(root, "caller.ts"), 'import { moved } from "./moved"; export function caller() { return moved(); }\n');
    // Discovery treats these as hints and also picks up the unreported importer.
    expect(await checkout.edit(["leaf.ts", "moved.ts"])).toMatchObject({ status: "published" });
    expect(callTargets(root)).toEqual([{ name: "moved" }]);
    const firstOverlay = readGraphPointer(location);
    expect(firstOverlay).toMatchObject({ base, overlay: expect.any(String) });
    appendFileSync(join(root, "moved.ts"), "// subsequent edit\n");
    expect(await checkout.edit(["moved.ts"])).toMatchObject({ status: "published" });
    expect((checkout as NativeWarmCheckout).pid).toBe(pid);
    expect(readGraphPointer(location)?.overlay).not.toBe(firstOverlay?.overlay);
    expect(callTargets(root)).toEqual([{ name: "moved" }]);

    checkout.close();
    checkout = await openWarmCheckout(root);
    appendFileSync(join(root, "moved.ts"), "// state reopened from the overlay\n");
    expect(await checkout.edit(["moved.ts"])).toMatchObject({ status: "published" });
    expect(callTargets(root)).toEqual([{ name: "moved" }]);
  });

  it("does not publish stale facts when another existing source was changed in place", async () => {
    const root = await fixture();
    checkout = await openWarmCheckout(root);
    appendFileSync(join(root, "leaf.ts"), "// reported\n");
    writeFileSync(join(root, "caller.ts"), 'export function caller() { return missing(); }\n');
    expect(await checkout.edit(["leaf.ts"])).toMatchObject({ status: "published", files: expect.arrayContaining(["caller.ts", "leaf.ts"]) });
    expect(callTargets(root)).toEqual([]);
  });

  it("keeps signature aliases when a function moves from an already shadowed file", async () => {
    const root = await fixture();
    checkout = await openWarmCheckout(root);
    const leaf = join(root, "leaf.ts");
    appendFileSync(leaf, "// first overlay\n");
    expect(await checkout.edit(["leaf.ts"])).toMatchObject({ status: "published" });
    const before = openGraphDatabase(currentGraphPath(root), { readOnly: true, immutable: true });
    let oldId: string;
    try {
      oldId = (before.prepare("SELECT id FROM nodes WHERE file_path = 'leaf.ts' AND name = 'leaf'").get() as { id: string }).id;
    } finally { before.close(); }

    writeFileSync(leaf, "export function unrelated() { return 2; }\n");
    writeFileSync(join(root, "moved.ts"), "export function leaf() { return 1; }\n");
    expect(await checkout.edit(["leaf.ts", "moved.ts"])).toMatchObject({ status: "published" });
    const after = openGraphDatabase(currentGraphPath(root), { readOnly: true, immutable: true });
    try {
      expect(after.prepare(`SELECT n.file_path, a.match_method FROM node_aliases a JOIN nodes n
        ON n.id = a.canonical_node_id WHERE a.alias_id = ?`).get(oldId))
        .toEqual({ file_path: "moved.ts", match_method: "signature" });
    } finally { after.close(); }
  });

  it("warms a v5 checkout after a v4 verification failure and records a matching v5 check", async () => {
    const root = await fixture();
    vi.stubEnv("MEX_GRAPH_MACHINE", "cores=4,totalMb=8192");
    const open = vi.spyOn(NativeGraphServer, "open");
    const location = graphLocation(root);
    writeGraphState(location.directory, { version: 1, warm: "off", checkedAt: new Date().toISOString() });
    registry = new WarmRegistry({ queueRefresh: vi.fn() });
    appendFileSync(join(root, "leaf.ts"), "// native edit\n");
    registry.note(location.projectId, root, ["leaf.ts"]);
    await registry.run();
    expect(open).toHaveBeenCalledWith(engine, location.directory, expect.objectContaining({
      limits: expect.objectContaining({ memoryMb: 512 }),
    }), undefined);
    expect(registry.warmCheckouts).toBe(1);
    expect(readGraphPointer(location)?.overlay).toBeTruthy();
    expect(await verifyGraph(root)).toEqual({ status: "match", files: 2 });
  });

  it.each(["crash", "stale base", "relocated base"] as const)("queues a normal refresh after a %s and opens warm again", async (failure) => {
    const projectIdentity = project.projectIdentity;
    const identify = failure === "relocated base" ? vi.spyOn(project, "projectIdentity") : undefined;
    identify?.mockImplementationOnce(directory => ({
      id: `g-${"a".repeat(24)}`, kind: "git", rootPath: project.realPath(directory),
    }));
    const root = await fixture();
    const location = graphLocation(root);
    const queued: string[] = [];
    const reasons: string[] = [];
    registry = new WarmRegistry({
      open: async path => { checkout = await openWarmCheckout(path); return checkout; },
      log: message => reasons.push(message),
      queueRefresh: (_id, path) => queued.push(path),
    }, { capMb: 4096, coolMs: 60_000, quietMs: 0, probeMs: 60_000 });
    const file = join(root, "leaf.ts");
    appendFileSync(file, "// warm up\n");
    registry.note(location.projectId, root, ["leaf.ts"]);
    await registry.run();
    expect(registry.warmCheckouts).toBe(1);
    const warmPointer = readGraphPointer(location);
    if (failure === "crash") {
      process.kill((checkout as NativeWarmCheckout).pid!, "SIGKILL");
    } else {
      identify?.mockImplementationOnce(directory => ({
        id: `g-${"b".repeat(24)}`, kind: "git", rootPath: project.realPath(directory),
      }));
      await rebuildGraph(root);
      const rebuilt = graphLocation(root);
      expect(readGraphPointer(rebuilt)).toMatchObject({ base: expect.any(String), overlay: null });
      expect(readGraphPointer(rebuilt)?.base).not.toBe(warmPointer?.base);
      if (failure === "relocated base") {
        expect(rebuilt.directory).not.toBe(location.directory);
        expect(readGraphPointer(location)).toEqual(warmPointer);
      }
    }
    const before = currentGraphPath(root);

    appendFileSync(file, "// use normal refresh\n");
    registry.note(location.projectId, root, ["leaf.ts"]);
    await registry.run();
    expect(reasons.some(message => message.includes("went cold"))).toBe(true);
    if (failure !== "crash") {
      expect(reasons.some(message => message.endsWith("went cold: The graph was published by another writer."))).toBe(true);
    }
    if (failure === "relocated base") expect(readGraphPointer(location)).toEqual(warmPointer);
    expect(queued).toEqual([root]);
    expect(registry.warmCheckouts).toBe(0);
    expect(currentGraphPath(root)).toBe(before);
    expect(readdirSync(location.directory).filter(name => name.startsWith("graph-tmp-"))).toEqual([]);

    expect((await refreshGraph(root)).status.status).toBe("fresh");
    appendFileSync(file, "// warm again\n");
    registry.note(location.projectId, root, ["leaf.ts"]);
    await registry.run();
    expect(registry.warmCheckouts).toBe(1);
    expect(engineExits.length).toBeGreaterThanOrEqual(2);
    expect(queued).toEqual([root]);
  });
});
