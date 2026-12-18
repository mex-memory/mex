import type { MachinePickFolder } from "@mex/hub-contracts/machine";
import { execFileSync } from "node:child_process";
import { accessSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRecord, projectIdentity } from "../../../record/index.js";
import { enqueueJob } from "../../../record/jobs.js";
import { writeFactFile } from "../../../repo-start/facts.js";
import { REPO_SETUP } from "../../../repo-start/setup-job-state.js";
import "../../../repo-start/setup-job.js";
import { classifyPlace, type Place } from "../../../repo-start/place.js";
import { createMachineHubApp } from "../app.js";
import { SetupFolders } from "../folders.js";
import { localSessionSightings } from "../folders-sessions.js";
import { HubSessions } from "../security.js";

const now = Date.parse("2026-12-12T12:00:00Z");
const day = 86_400_000;

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-C", cwd, ...args], { windowsHide: true, stdio: "ignore", timeout: 5000 });
}

describe("Choose repos folder service", () => {
  let root: string;
  let home: string;
  let userHome: string;
  let work: string;
  let service: SetupFolders;
  function make(options: Partial<ConstructorParameters<typeof SetupFolders>[0]> = {}) {
    return new SetupFolders({
      home, recordDirectory: home, cache: root, now: () => now, userHome, env: {}, tempRoots: [join(root, "temp")],
      classify: async (paths, home) => paths.map(path => classifyPlace(path, { home, attempts: 1 })),
      ...options,
    });
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "mex-step3-folders-")));
    home = join(root, "mex-home");
    userHome = join(root, "user");
    work = join(userHome, "work");
    mkdirSync(home);
    mkdirSync(work, { recursive: true });
    service = make();
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  function repo(parent: string, name: string) {
    const path = join(parent, name);
    mkdirSync(path, { recursive: true });
    git(path, "init", "-q");
    return path;
  }

  function beat(agent: string, id: string, cwd: string, at: number) {
    const directory = join(home, "heartbeats", agent);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, id);
    writeFileSync(path, JSON.stringify({ agent, session_id: id, cwd, started: new Date(at - day).toISOString() }));
    utimesSync(path, at / 1000, at / 1000);
  }

  it("R1 combines read-only sessions and recent heartbeat-only repos, newest first, and merges linked worktrees", async () => {
    const primary = repo(work, "primary");
    git(primary, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Initial");
    const linked = join(work, "linked");
    git(primary, "worktree", "add", "-qb", "test-linked", linked);
    const nested = join(primary, "src");
    mkdirSync(nested);
    const recent = repo(work, "unregistered");
    const expired = repo(work, "expired");
    const notes = join(work, "notes");
    mkdirSync(notes);

    const store = new DatabaseSync(join(home, "hooks.db"));
    try {
      store.exec("CREATE TABLE sessions(session_id TEXT PRIMARY KEY, agent TEXT, checkout TEXT, last_seen_at TEXT); PRAGMA user_version=1");
      const session = store.prepare("INSERT INTO sessions VALUES(?,?,?,?)");
      session.run("recorded", "claude-code", nested, new Date(now - 2 * day).toISOString());
      session.run("missing", "codex", join(work, "deleted"), new Date(now).toISOString());
      session.run("tmp", "codex", repo(join(root, "temp"), "ignored"), new Date(now).toISOString());
      session.run("mex", "codex", repo(home, "internal"), new Date(now).toISOString());
      session.run("notes", "codex", notes, new Date(now).toISOString());
    } finally { store.close(); }
    beat("codex", "recent", recent, now);
    beat("codex", "linked", linked, now - day);
    beat("claude-code", "expired", expired, now - 8 * day);

    const suggestions = await service.candidates();
    expect(suggestions.map(({ name, path, agents }) => ({ name, path: relative(work, path), agents }))).toEqual([
      { name: "unregistered", path: "unregistered", agents: [{ agent: "codex", lastAt: new Date(now).toISOString() }] },
      { name: "linked", path: "linked", agents: [
        { agent: "codex", lastAt: new Date(now - day).toISOString() },
        { agent: "claude-code", lastAt: new Date(now - 2 * day).toISOString() },
      ] },
    ]);
    const readBack = new DatabaseSync(join(home, "hooks.db"), { readOnly: true });
    try { expect(readBack.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 }); }
    finally { readBack.close(); }
    expect(readdirSync(home).sort()).toEqual(["heartbeats", "hooks.db", "internal"]);
  });

  it("R1 discovers both agents on first install, reading only the bounded cwd prefix and merging worktrees", async () => {
    const main = repo(work, "main");
    git(main, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Initial");
    const linked = join(work, "linked");
    git(main, "worktree", "add", "-qb", "test-linked", linked);
    const nested = join(main, "src");
    mkdirSync(nested);
    const other = repo(work, "second");
    const ignored = repo(work, "skip-this");
    const env = { CODEX_HOME: join(root, "custom-codex"), CLAUDE_CONFIG_DIR: join(root, "custom-claude") };
    const claude = join(env.CLAUDE_CONFIG_DIR, "projects", "not-a-decodable-cwd");
    const codex = join(env.CODEX_HOME, "sessions", "2026", "12", "12");
    mkdirSync(claude, { recursive: true });
    mkdirSync(codex, { recursive: true });
    const canary = "PRIVATE_TRANSCRIPT_CANARY";
    const fixture = (folder: string, name: string, body: string, offset: number) => {
      const file = join(folder, name + ".jsonl");
      writeFileSync(file, body);
      utimesSync(file, (now - offset) / 1000, (now - offset) / 1000);
    };
    const claudeLine = (cwd: string, extra = {}) => JSON.stringify({
      type: "user", cwd, entrypoint: "cli", message: { content: canary }, ...extra,
    });
    const codexLine = (cwd: string, extra = {}) => JSON.stringify({
      type: "session_meta", payload: { cwd, source: "cli", instructions: canary, ...extra },
    });
    fixture(claude, "main", JSON.stringify({ type: "summary", summary: canary }) + "\n" + claudeLine(nested) + "\n" + "x".repeat(2 << 20) + "\n" + claudeLine(ignored), 2000);
    fixture(claude, "gone", claudeLine(join(work, "gone")), 0);
    fixture(claude, "broken", '{"cwd":' + canary, 0);
    fixture(claude, "sidechain", claudeLine(ignored, { isSidechain: true }), 0);
    fixture(claude, "headless", claudeLine(ignored, { entrypoint: "sdk" }), 0);
    fixture(codex, "linked", codexLine(linked), 1000);
    fixture(codex, "other", codexLine(other, { source: "appServer" }), 3000);
    fixture(codex, "exec", codexLine(ignored, { source: "exec" }), 0);
    fixture(codex, "child", codexLine(ignored, { parent_thread_id: "parent" }), 0);
    fixture(codex, "late-cwd", "x".repeat(64 << 10) + "\n" + codexLine(ignored), 0);
    const windowsPath = "\\\\server\\share\\a repo";
    fixture(codex, "windows", codexLine(windowsPath), 4000);
    const out = vi.spyOn(console, "log");
    const err = vi.spyOn(console, "error");
    const warn = vi.spyOn(console, "warn");
    try {
      const sightings = await localSessionSightings(userHome, env, fs, new AbortController().signal);
      expect(sightings).toContainEqual({ path: windowsPath, agent: "codex", at: new Date(now - 4000).toISOString() });
      expect(JSON.stringify(sightings)).not.toContain(canary);
      rmSync(join(codex, "windows.jsonl"));
      const result = await make({ env }).candidates();
      expect(result.map(({ name, agents }) => [name, agents])).toEqual([
        ["linked", [
          { agent: "codex", lastAt: new Date(now - 1000).toISOString() },
          { agent: "claude-code", lastAt: new Date(now - 2000).toISOString() },
        ]],
        ["second", [{ agent: "codex", lastAt: new Date(now - 3000).toISOString() }]],
      ]);
      expect(JSON.stringify(result)).not.toContain(canary);
      expect(JSON.stringify([out.mock.calls, err.mock.calls, warn.mock.calls])).not.toContain(canary);
      expect(readdirSync(home)).toEqual([]);
    } finally { out.mockRestore(); err.mockRestore(); warn.mockRestore(); }
  });

  it("R5 and R7 list folders and detect Git markers without running Git, with home and root excluded from setup", async () => {
    const classify = vi.fn();
    service = make({ classify });
    const project = repo(work, "repo");
    mkdirSync(join(work, "notes"));
    writeFileSync(join(work, "private.txt"), "do not send");
    await expect(service.list(work)).resolves.toMatchObject({
      folders: [{ name: "notes", git: false }, { name: "repo", path: project, git: true }],
      next: null,
    });
    const starts = await service.list(null);
    expect(starts.folders[0]).toMatchObject({ canOpen: true, canAdd: false, reason: /home folder|drive root/ });
    await expect(service.check(userHome)).resolves.toMatchObject({ folder: { canAdd: false }, problem: /home folder/ });
    const drive = process.platform === "win32" ? win32.parse(work).root : "/";
    await expect(service.check(drive)).resolves.toMatchObject({ folder: { canAdd: false }, problem: /drive root/ });
    expect(classify).not.toHaveBeenCalled();
    expect(readdirSync(home)).toEqual([]);
  });

  it("R6 includes an unreadable directory with the operating system reason", async () => {
    const denied = join(work, "client-x");
    mkdirSync(denied);
    const access = vi.fn(async (path, mode) => {
      if (path === denied) throw Object.assign(new Error("access"), { code: "EACCES" });
      return fs.access(path, mode);
    });
    service = make({ io: { ...fs, access } });
    expect((await service.list(work)).folders).toEqual([
      expect.objectContaining({ name: "client-x", canOpen: false, canAdd: false, reason: "Can't open: access is denied" }),
    ]);
    await expect(service.check(denied)).resolves.toEqual({ problem: "Can't open: access is denied." });
  });

  it("R8 accepts quoted paths, home shortcuts, trailing separators and file URLs, and explains files and non-Git", async () => {
    const project = repo(work, "my repo");
    const inside = join(project, "src");
    mkdirSync(inside);
    mkdirSync(join(work, "notes"));
    const file = join(work, "file.txt");
    writeFileSync(file, "text");
    for (const raw of [` "${inside}/" `, "~/work/my repo/src/", pathToFileURL(inside).href]) {
      await expect(service.check(raw)).resolves.toMatchObject({ folder: { path: project, git: true, canAdd: true } });
    }
    await expect(service.check(file)).resolves.toMatchObject({ problem: expect.stringMatching(/folder/) });
    await expect(service.check(join(work, "gone"))).resolves.toMatchObject({ problem: expect.stringMatching(/Can't open/) });
    await expect(service.check("sibling")).resolves.toEqual({ problem: "Enter a full folder path." });
    await expect(service.check(join(work, "notes"))).resolves.toMatchObject({
      folder: { canAdd: true, git: false }, problem: /Needs a git repo.*still add/,
    });
  });

  it("R9 pages thousands of siblings and skips real symlink or junction loops while opening explicit links canonically", async () => {
    const link = join(work, "loop");
    symlinkSync(work, link, process.platform === "win32" ? "junction" : "dir");
    const alias = join(userHome, "alias");
    symlinkSync(work, alias, process.platform === "win32" ? "junction" : "dir");
    for (let i = 0; i < 2100; i++) mkdirSync(join(work, `folder-${String(i).padStart(4, "0")}`));
    writeFileSync(join(work, "file.txt"), "");
    const first = await service.list(alias);
    expect(first.current?.path).toBe(work);
    expect(first.folders).toHaveLength(100);
    expect(first.folders[0]?.name).toBe("folder-0000");
    expect(first.next).toBe("folder-0099");
    const next = await service.list(work, first.next!);
    expect(next.folders[0]?.name).toBe("folder-0100");
    const last = await service.list(work, "folder-2098");
    expect(last.folders.map(folder => folder.name)).toEqual(["folder-2099"]);
    expect(last.next).toBeNull();
    accessSync(link); // The folder browser did not unlink it.
  });

  it("gives the start route's answer for queued, finished, failed and merely known repos", async () => {
    const [queued, done, failed, known] = ["queued", "done", "failed", "known"].map(name => repo(work, name)) as [string, string, string, string];
    const writer = openRecord({ home, cache: root, isNetwork: () => false });
    try {
      for (const [path, state] of [[queued, "queued"], [done, "done"], [failed, "failed"]]) {
        const { job } = enqueueJob(writer, { kind: REPO_SETUP, manual: true, params: { path } });
        writer.db.prepare("UPDATE jobs SET state=?,reason='test' WHERE id=?").run(state!, job.id);
      }
      writer.register(projectIdentity(known));
    } finally { writer.close(); }
    const folder = async (path: string) => (await service.check(path)).folder;
    expect(await folder(queued)).toMatchObject({ canAdd: false, status: "settingUp" });
    expect(await folder(done)).toMatchObject({ canAdd: false, status: "setUp" });
    expect(await folder(failed)).toMatchObject({ canAdd: false, status: "settingUp" });
    expect(await folder(known)).toMatchObject({ canAdd: true, status: "new" });
  });

  it("R10 returns a retryable timeout and keeps stuck work capped until the OS answers", async () => {
    let release!: (path: string) => void;
    const stuck = new Promise<string>(resolve => { release = resolve; });
    let blocked = true;
    const realpath = vi.fn((path: string) => blocked && path === work ? stuck : Promise.resolve(path));
    const io = { ...fs, realpath };
    vi.useFakeTimers();
    service = make({ io, deadlineMs: 20 });
    const requests = [service.list(work), service.list(work), service.list(work)];
    await vi.advanceTimersByTimeAsync(0);
    expect(realpath.mock.calls.filter(([path]) => path === work)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20);
    for (const request of requests) {
      await expect(request).resolves.toMatchObject({ problem: { message: "This drive is slow to answer", retry: true } });
    }
    const later = await service.list(work);
    expect(later.problem?.retry).toBe(true);
    expect(realpath.mock.calls.filter(([path]) => path === work)).toHaveLength(2);
    release(work);
    blocked = false;
    vi.useRealTimers();
    // Both abandoned operations resume, see the abort, then release their slot.
    await Promise.all([stuck, Promise.resolve()]);
    await vi.waitFor(async () => expect((await service.list(work)).problem).toBeUndefined());
  });

  it("C8 uses Windows drives, forward slashes, UNC shares, case-insensitive registration and junction targets", async () => {
    const drive = "D:\\";
    const unc = "\\\\server\\share\\";
    const windowsHome = "C:\\Users\\You";
    const target = "D:\\Work\\A Repo";
    const junction = "D:\\Work\\link";
    const io = {
      ...fs,
      realpath: vi.fn(async (path: string) => path === junction ? target : path),
      stat: vi.fn(async () => ({ isDirectory: () => true })),
      access: vi.fn(async () => {}),
      lstat: vi.fn(async (path: string) => {
        if (path === win32.join(target, ".git")) return { isDirectory: () => true };
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }),
    } as unknown as typeof fs;
    const classify = vi.fn(async (): Promise<Place[]> => [{ kind: "git", root: target, commonDir: target + "\\.git", shallow: false, excludeFile: "" }]);
    const writer = openRecord({ home, cache: root, isNetwork: () => false });
    const id = "g-" + "1".repeat(24);
    try {
      writer.db.prepare("INSERT INTO projects (id,root_path,kind,created_at) VALUES (?,?,'git','now')").run(id, target);
      writer.db.prepare("INSERT INTO checkouts (project_id,path) VALUES (?,?)").run(id, target.toLowerCase());
      writeFactFile(writer.location, id, "setup.json", { version: 1 });
    } finally { writer.close(); }
    service = make({ io, paths: win32, userHome: windowsHome, drives: async () => ["C:\\", drive, "Z:\\"], classify });
    await expect(service.list(null)).resolves.toMatchObject({ folders: [
      { path: "C:\\", canAdd: false }, { path: drive, canAdd: false }, { path: "Z:\\", canAdd: false },
    ] });
    expect(io.stat).not.toHaveBeenCalled();
    await expect(service.check("D:/Work/link/")).resolves.toMatchObject({
      folder: { displayPath: target, git: true, canAdd: false, status: "setUp", repoId: id },
    });
    await expect(service.check("file://server/share/")).resolves.toMatchObject({
      folder: { displayPath: unc, canOpen: true, canAdd: false, reason: /drive root/ },
    });
    await expect(service.check("\\\\.\\pipe\\danger")).resolves.toEqual({ problem: "Enter a full folder path." });
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("uses standard histories only on an explicit opt-in when agent settings are isolated", async () => {
    const main = repo(work, "first");
    const other = repo(work, "second");
    const codex = join(userHome, ".codex", "sessions");
    const claude = join(userHome, ".claude", "projects", "project");
    const env = { CODEX_HOME: join(root, "disposable-codex"), CLAUDE_CONFIG_DIR: join(root, "disposable-claude") };
    mkdirSync(codex, { recursive: true });
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(codex, "one.jsonl"), JSON.stringify({ type: "session_meta", payload: { cwd: main, source: "cli" } }) + "\n");
    writeFileSync(join(claude, "two.jsonl"), JSON.stringify({ cwd: other, message: "PRIVATE_CANARY" }) + "\n");
    expect(await make({ env }).candidates()).toEqual([]);
    const results = await make({ env: { ...env, MEX_SETUP_USE_DEFAULT_SESSIONS: "1" } }).candidates();
    expect(results.map(item => item.name).sort()).toEqual(["first", "second"]);
    expect(JSON.stringify(results)).not.toContain("PRIVATE_CANARY");
    expect(await make({ env }).candidates()).toEqual([]);
  });

  it("opens one dialog per Hub and cancels pending picks when the Hub closes", async () => {
    const sessions = new HubSessions(home, () => now);
    const { cookie, session } = sessions.create();
    const host = "127.0.0.1:41917";
    const origin = "http://" + host;
    let finish!: (path: string) => void;
    const pickFolder = vi.fn((signal: AbortSignal) => new Promise<MachinePickFolder>(resolve => {
      finish = path => resolve({ status: "picked", path });
      signal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true });
    }));
    const app = createMachineHubApp({
      sessions, home, cache: root, now: () => now, env: {}, version: "test-version",
      homeId: "test", mode: "terminal", agentUserHome: userHome, pickFolder,
    });
    const pick = (body = "{}", query = "") => app.request(origin + "/api/v1/setup/pick-folder" + query, {
      method: "POST", headers: { host, origin, cookie: sessions.cookieName + "=" + cookie,
        "content-type": "application/json", "x-mex-csrf": session.csrfToken }, body,
    });
    try {
      expect((await pick(JSON.stringify({ path: work }))).status).toBe(400);
      expect((await pick("{}", "?path=elsewhere")).status).toBe(400);
      expect(pickFolder).not.toHaveBeenCalled();
      const first = pick();
      await vi.waitFor(() => expect(pickFolder).toHaveBeenCalledOnce());
      expect(await (await pick()).json()).toEqual({ status: "busy" });
      finish(work);
      const response = await first;
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ status: "picked", path: work });
      const second = pick();
      await vi.waitFor(() => expect(pickFolder).toHaveBeenCalledTimes(2));
      app.close();
      expect(await (await second).json()).toEqual({ status: "unavailable" });
    } finally { app.close(); }
  });

  it("does not return a picked path to a session that expired while the dialog was open", async () => {
    let clock = now;
    const sessions = new HubSessions(home, () => clock);
    const { cookie, session } = sessions.create();
    const app = createMachineHubApp({
      sessions, home, cache: root, now: () => clock, env: {}, version: "test-version",
      homeId: "test", mode: "terminal", agentUserHome: userHome,
      pickFolder: async () => {
        clock = session.expiresAt;
        return { status: "picked", path: join(work, "PRIVATE_CANARY") };
      },
    });
    try {
      const host = "127.0.0.1:41917";
      const origin = "http://" + host;
      const response = await app.request(origin + "/api/v1/setup/pick-folder", {
        method: "POST", headers: { host, origin, cookie: sessions.cookieName + "=" + cookie,
          "content-type": "application/json", "x-mex-csrf": session.csrfToken }, body: "{}",
      });
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain("PRIVATE_CANARY");
    } finally { app.close(); }
  });

  it("protects folder routes with sign-in, Origin and CSRF and keeps paths out of their URLs", async () => {
    const sessions = new HubSessions(home, () => now);
    const app = createMachineHubApp({
      sessions, home, cache: root, now: () => now, env: { SSH_CONNECTION: "forwarded" }, version: "test-version",
      homeId: "test", mode: "terminal", agentUserHome: userHome,
    });
    const { cookie, session } = sessions.create();
    const host = "127.0.0.1:41917";
    const origin = "http://" + host;
    const signedIn = sessions.cookieName + "=" + cookie;
    try {
      const routes = [["candidates", undefined], ["folders", { path: work }], ["check-path", { path: work }], ["pick-folder", {}]] as const;
      for (const [name, body] of routes) {
        const request = (headers: Record<string, string>) => app.request(origin + "/api/v1/setup/" + name, {
          method: body ? "POST" : "GET", headers: { host, "content-type": "application/json", ...headers },
          body: body && JSON.stringify(body),
        });
        expect((await request({ origin, "x-mex-csrf": session.csrfToken })).status, name).toBe(401);
        expect((await request({ origin: "https://other.invalid", cookie: signedIn, "x-mex-csrf": session.csrfToken })).status, name).toBe(403);
        expect((await request({ origin, cookie: signedIn })).status, name).toBe(403);
        expect((await request({ cookie: signedIn, "x-mex-csrf": session.csrfToken })).status, name).toBe(403);
        const ok = await request({
          cookie: signedIn, "x-mex-csrf": session.csrfToken, ...(body ? { origin } : { "sec-fetch-site": "same-origin" }),
        });
        expect(ok.status, name).toBe(200);
        expect(ok.headers.get("cache-control")).toBe("no-store");
        if (name === "candidates") expect(await ok.json()).toMatchObject({ nativePicker: false });
        if (name === "pick-folder") expect(await ok.json()).toEqual({ status: "unavailable" });
      }
      expect(readdirSync(home)).not.toContain("record.db");
      expect(readdirSync(home)).not.toContain("hooks.db");
    } finally { app.close(); }
  });
});
