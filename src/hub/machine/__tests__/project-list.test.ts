import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRecord } from "../../../record/index.js";
import { CHECKOUTS_PER_PROJECT, FolderPresence, LegacyFiles, listProjects, PROJECT_LIMIT } from "../project-list.js";

let base: string;
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), "mex-project-list-"))); });
afterEach(() => rmSync(base, { recursive: true, force: true }));

const missing = () => Object.assign(new Error("gone"), { code: "ENOENT" });

describe("FolderPresence", () => {
  it("answers a hung folder check as present in time and never starts a second check for it", async () => {
    let calls = 0;
    let settle!: (error: Error) => void;
    const presence = new FolderPresence(() => {
      calls++;
      return new Promise((_, reject) => { settle = reject; });
    }, 20);
    const started = performance.now();
    expect(await presence.exists("Z:/repo")).toBe(true);
    expect(await presence.exists("Z:/repo")).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(calls).toBe(1);
    settle(missing());
    await new Promise(resolve => setImmediate(resolve));
    // The late answer is kept for the next slow check, and a fresh check starts once it settled.
    expect(await presence.exists("Z:/repo")).toBe(false);
    expect(calls).toBe(2);
  });

  it("reports a missing folder and a folder it may not read as they are", async () => {
    const presence = new FolderPresence(async path => {
      if (path === "gone") throw missing();
      if (path === "locked") throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    expect(await presence.exists("gone")).toBe(false);
    expect(await presence.exists("locked")).toBe(true);
    expect(await presence.exists("here")).toBe(true);
  });
});

describe("listProjects", () => {
  it("caps the projects and each project's checkouts, and marks a deleted folder at once", async () => {
    const home = join(base, "home");
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      const insertProject = writer.db.prepare("INSERT INTO projects(id,root_path,kind,created_at) VALUES(?,?,'folder','2026-12-01T00:00:00.000Z')");
      const insertCheckout = writer.db.prepare("INSERT INTO checkouts(project_id,path) VALUES(?,?)");
      writer.db.exec("BEGIN");
      for (let index = 0; index < PROJECT_LIMIT + 5; index++) insertProject.run(`p-${String(index).padStart(4, "0")}`, join(base, `repo-${index}`));
      for (let index = 0; index < CHECKOUTS_PER_PROJECT + 6; index++) insertCheckout.run("p-0000", join(base, `wt-${String(index).padStart(3, "0")}`));
      writer.db.exec("COMMIT");
    } finally { writer.close(); }
    const kept = join(base, "wt-000");
    mkdirSync(kept);

    const presence = new FolderPresence();
    const projects = await listProjects({ home, isNetwork: () => false }, presence);
    expect(projects).toHaveLength(PROJECT_LIMIT);
    const first = projects.find(project => project.id === "p-0000")!;
    expect(first.checkouts).toHaveLength(CHECKOUTS_PER_PROJECT);
    expect(first.checkouts[0]).toMatchObject({ path: kept, exists: true });
    expect(first.checkouts[1]!.exists).toBe(false);

    rmSync(kept, { recursive: true });
    const again = await listProjects({ home, isNetwork: () => false }, presence);
    expect(again.find(project => project.id === "p-0000")!.checkouts[0]).toMatchObject({ path: kept, exists: false });
  });
});

describe("C9 MEX 0.8 files", () => {
  it("marks a checkout with 0.8 files until its config records the upgrade", async () => {
    const root = join(base, "old");
    mkdirSync(join(root, ".mex"), { recursive: true });
    const legacy = () => new LegacyFiles().pending(root);
    expect(await legacy()).toBe(false);
    writeFileSync(join(root, ".mex", "ROUTER.md"), "# Router\n");
    expect(await legacy()).toBe(true);
    writeFileSync(join(root, ".mex", "config.json"), "\uFEFF" + JSON.stringify({ upgrade: { from: "0.8" } }));
    expect(await legacy()).toBe(false);
    writeFileSync(join(root, ".mex", "config.json"), "{broken");
    expect(await legacy()).toBe(true);
  });

  it("returns the mark in the repo list only for a checkout that exists", async () => {
    const home = join(base, "home");
    const root = join(base, "old-repo");
    mkdirSync(join(root, ".mex", "context"), { recursive: true });
    const writer = openRecord({ home, isNetwork: () => false });
    try {
      writer.db.prepare("INSERT INTO projects(id,root_path,kind,created_at) VALUES('p-old',?,'folder','2026-12-01T00:00:00.000Z')").run(root);
      writer.db.prepare("INSERT INTO checkouts(project_id,path) VALUES('p-old',?),('p-old',?)").run(root, join(base, "gone"));
    } finally { writer.close(); }
    const [project] = await listProjects({ home, isNetwork: () => false });
    expect(project!.checkouts).toEqual([
      expect.objectContaining({ path: join(base, "gone"), exists: false }),
      expect.objectContaining({ path: root, exists: true, legacy: true }),
    ]);
    expect(project!.checkouts[0]).not.toHaveProperty("legacy");
  });
});
