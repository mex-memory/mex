import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MachineShareReplySchema, MachineShareSnapshotSchema, type MachineShareRequest } from "@mex/hub-contracts/machine";
import { parseEntry, serializeEntry } from "../../../knowledge/entry.js";
import { prepareShare } from "../../../knowledge/share-plan.js";
import { pendingShare, runShare } from "../../../knowledge/share.js";
import { note } from "../../../knowledge/store.js";
import { openRecord } from "../../../record/index.js";
import { checkoutKey } from "../../../record/project.js";
import { createMachineHubApp } from "../app.js";
import { HubSessions } from "../security.js";

// A share runs about a hundred Git commands in a child process; Windows needs far longer than the default.
if (process.platform === "win32") vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const origin = "http://127.0.0.1:41917";
const resource = "/api/v1/knowledge/share";
const at = new Date(2026, 11, 10, 12);
let base: string, home: string, checkout: string, repoId: string, cookie: string, csrf: string;
let app: ReturnType<typeof createMachineHubApp>;
const gitAt = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args],
  { encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
const git = (...args: string[]) => gitAt(checkout, ...args).trim();
const opts = () => ({ home, projectPath: checkout });
const store = (text: string) => note({ text }, opts()).entry.mex.id;
const query = () => "?" + new URLSearchParams({ repoId, checkout: checkoutKey(checkout) });
type Action = MachineShareRequest extends infer Request ? Request extends MachineShareRequest ? Omit<Request, "checkout" | "repoId"> : never : never;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mex-dashboard-share-")));
  home = join(base, "home");
  checkout = join(base, "repo");
  gitAt(base, "init", "-q", "-b", "main", checkout);
  git("config", "user.name", "Share Test");
  git("config", "user.email", "share@example.invalid");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(checkout, ".mex"));
  writeFileSync(join(checkout, ".mex/config.json"), '{"project":"sample"}\n');
  writeFileSync(join(checkout, "CLAUDE.md"), "# Project instructions\n");
  writeFileSync(join(checkout, "staged.txt"), "recorded\n");
  git("add", ".");
  git("commit", "-qm", "Base");
  const record = openRecord({ ...opts(), isNetwork: () => false });
  repoId = record.checkout(checkout)!.project_id;
  record.close();
  const sessions = new HubSessions(home, () => at.getTime());
  const signed = sessions.create();
  cookie = `${sessions.cookieName}=${signed.cookie}`;
  csrf = signed.session.csrfToken;
  app = createMachineHubApp({ home, sessions, homeId: "share-test", version: "test", mode: "background", now: () => at.getTime() });
});

afterEach(() => {
  app.close();
  vi.unstubAllEnvs();
  rmSync(base, { force: true, recursive: true });
});

function http(path: string, init?: RequestInit, signed = true) {
  const headers = new Headers(init?.headers);
  headers.set("host", "127.0.0.1:41917");
  if (signed) headers.set("cookie", cookie);
  return app.request(origin + path, { ...init, headers });
}

function post(action: Action, key: string = randomUUID(), headers?: Record<string, string>) {
  return http(resource, {
    method: "POST",
    headers: { origin, "x-mex-csrf": csrf, "idempotency-key": key, "content-type": "application/json", ...headers },
    body: JSON.stringify({ repoId, checkout: checkoutKey(checkout), ...action }),
  });
}

async function snapshot() {
  const response = await http(resource + query());
  expect(response.status, await response.clone().text()).toBe(200);
  return MachineShareSnapshotSchema.parse(await response.json());
}

async function reply(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return MachineShareReplySchema.parse(await response.json());
}

async function check(...selected: string[]) {
  const response = await reply(await post({ action: "check", selected }));
  if (response.type !== "preview") throw new Error("Missing preview");
  return response;
}

async function create(revision: string) {
  return reply(await post({ action: "create", revision, confirmed: true }));
}

function localOrigin() {
  const bare = join(base, "origin.git");
  gitAt(base, "init", "--bare", "-q", "-b", "main", bare);
  git("remote", "add", "origin", bare);
  return bare;
}

describe("Knowledge share endpoints", () => {
  it("U1 reviews all changed files and preserves staged and uncommitted bytes and the current branch", async () => {
    git("checkout", "-qb", "feature");
    writeFileSync(join(checkout, "staged.txt"), "staged content\n");
    git("add", "staged.txt");
    writeFileSync(join(checkout, "staged.txt"), "uncommitted content\n");
    writeFileSync(join(checkout, "untracked.txt"), "unsaved\n");
    const before = [gitAt(checkout, "status", "--porcelain=v1", "-z"), gitAt(checkout, "diff", "--binary"),
      gitAt(checkout, "diff", "--cached", "--binary"), git("symbolic-ref", "HEAD"), readFileSync(join(checkout, ".git", "index"))];
    const id = store("Keep the billing rules together.");
    const preview = await check(id);
    expect(preview.files.map(({ path }) => path)).toEqual([
      ".claude/rules/mex.md", ".mex/config.json", `.mex/learned/${id}.md`, ".mex/native.json", ".mex/sources.json",
    ]);
    expect(preview.files.every(({ patch }) => patch.includes("diff --git"))).toBe(true);
    expect(git("branch", "--list", "mex/*")).toBe("");
    const done = await create(preview.revision);
    expect(done).toMatchObject({ type: "branch", branch: "mex/share-2026-12-10", pullRequestBlocked: "This repo has no remote" });
    expect(git("rev-list", "--count", "main..mex/share-2026-12-10")).toBe("1");
    expect(git("diff", "--name-only", "main..mex/share-2026-12-10").split("\n")).toEqual(preview.files.map(({ path }) => path));
    expect([gitAt(checkout, "status", "--porcelain=v1", "-z"), gitAt(checkout, "diff", "--binary"),
      gitAt(checkout, "diff", "--cached", "--binary"), git("symbolic-ref", "HEAD"), readFileSync(join(checkout, ".git", "index"))]).toEqual(before);
  });

  it("requires an authenticated same-origin write and a request key", async () => {
    expect((await http(resource + query(), undefined, false)).status).toBe(401);
    expect((await post({ action: "check", selected: [] }, randomUUID(), { origin: "http://127.0.0.1:45123" })).status).toBe(403);
    expect((await post({ action: "check", selected: [] }, randomUUID(), { "x-mex-csrf": "wrong" })).status).toBe(403);
    expect((await post({ action: "check", selected: [] }, "")).status).toBe(400);
  });

  it("U2 uses suffixes 2 and 3, deduplicates a double click, and rejects a second tab’s old preview", async () => {
    const id = store("Keep the test fixtures small.");
    git("branch", "mex/share-2026-12-10");
    const preview = await check(id);
    const secondTab = await check(id);
    const key = randomUUID();
    const action = { action: "create", revision: preview.revision, confirmed: true } as const;
    const outcomes = await Promise.all([post(action, key), post(action, key)]);
    const bodies = await Promise.all(outcomes.map(reply));
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[0]).toMatchObject({ type: "branch", branch: "mex/share-2026-12-10-2" });
    const changed = await create(secondTab.revision);
    expect(changed).toMatchObject({ type: "preview", changed: true });
    if (changed.type !== "preview") throw new Error("Missing replacement preview");
    expect(await create(changed.revision)).toMatchObject({ type: "branch", branch: "mex/share-2026-12-10-3" });
  });

  it("does not push while checking notes or creating a local branch", async () => {
    const bare = localOrigin();
    const id = store("Use stable names in the API.");
    const { revision } = await check(id);
    const branch = await create(revision);
    if (branch.type !== "branch") throw new Error("Missing branch");
    expect(gitAt(bare, "for-each-ref", "refs/heads").trim()).toBe("");
  });

  it("U4 returns the plain rejection, preserves the branch, and offers a manual PR after a good push", async () => {
    const bare = localOrigin();
    const id = store("Check import boundaries before merging.");
    const branch = await create((await check(id)).revision);
    if (branch.type !== "branch") throw new Error("Missing branch");
    // A non-fast-forward update is rejected by Git on every operating system.
    git("checkout", "-qb", "remote-only");
    writeFileSync(join(checkout, "other.txt"), "remote edits\n");
    git("add", "other.txt"); git("commit", "-qm", "Diverge");
    git("push", "-q", "origin", `HEAD:refs/heads/${branch.branch}`);
    expect(await reply(await post({ action: "open", revision: branch.revision }))).toMatchObject({
      status: "pushRejected", detail: "The remote branch already has different changes.",
    });
    expect(branch.pushCommand).toBe(`git push -u origin ${branch.branch}`);
    expect(git("rev-parse", branch.branch)).toBe(branch.commit);
    gitAt(bare, "update-ref", "-d", `refs/heads/${branch.branch}`);
    expect(await reply(await post({ action: "open", revision: branch.revision }))).toMatchObject({
      type: "pullRequest", status: "pushed", command: `gh pr create --head ${branch.branch}`,
    });
    expect(gitAt(bare, "rev-parse", branch.branch).trim()).toBe(branch.commit);
    git("branch", "-f", branch.branch, "main");
    expect((await post({ action: "open", revision: branch.revision })).status).toBe(409);
  });

  it.skipIf(process.platform === "win32").each([
    ["Protected branch", "The remote protects that branch or refused the update."],
    ["Permission denied", "Git couldn’t push with your current permissions."],
  ])("explains %s without copying the remote's error", async (cause, detail) => {
    const bare = localOrigin();
    const id = store("Keep the example small.");
    const branch = await create((await check(id)).revision);
    if (branch.type !== "branch") throw new Error("Missing branch");
    writeFileSync(join(bare, "hooks", "pre-receive"), `#!/bin/sh
printf '%s\\n' '${cause}. PASSWORD=credential1234' >&2
exit 1
`, { mode: 0o700 });
    const response = await post({ action: "open", revision: branch.revision });
    expect(await response.clone().text()).not.toContain("credential1234");
    expect(await reply(response)).toMatchObject({ status: "pushRejected", detail });
    expect(git("rev-parse", branch.branch)).toBe(branch.commit);
  });

  it("marks a trial, and names a left-out note unless it may hold a secret", async () => {
    const change = (id: string, apply: (entry: ReturnType<typeof parseEntry>) => void) => {
      const path = join(home, "projects", repoId, "notes", `${id}.md`);
      const entry = parseEntry(readFileSync(path, "utf8"));
      apply(entry);
      writeFileSync(path, serializeEntry(entry));
    };
    const trial = store("Prefer named exports.");
    const server = store("Staging data is on the staging server.");
    change(trial, ({ mex }) => {
      mex.source = { type: "review", producer: "learn-deeper", label: "Learned, trial. From code review",
        ref: "https://github.com/acme/api/pull/32", quote: "Prefer named exports." };
      mex.evidence = "review";
    });
    const internal = "Staging data is on db.staging.acme.internal.";
    change(server, entry => { entry.mex.one_line = entry.text = internal; });
    const read = await snapshot();
    expect(read.offered).toEqual([expect.objectContaining({ id: trial, trial: true })]);
    expect(read.blocked).toEqual([expect.objectContaining({ id: server, title: internal, reasons: ["server"] })]);
  });

  it("U5 masks a stored secret in raw responses and still commits the other selected note", async () => {
    const id = store("Use deterministic fixtures.");
    const privateId = store("Keep private values local.");
    const path = join(home, "projects", repoId, "notes", `${privateId}.md`);
    const entry = parseEntry(readFileSync(path, "utf8"));
    const secret = "ghp_" + "A".repeat(30);
    entry.mex.one_line = entry.text = `Credential ${secret}`;
    writeFileSync(path, serializeEntry(entry));
    const read = await (await http(resource + query())).text();
    expect(read).not.toContain(secret);
    expect(JSON.parse(read).blocked).toEqual([{ id: privateId, reasons: ["secret"], revision: expect.stringMatching(/^[a-f0-9]{64}$/u) }]);
    const response = await post({ action: "check", selected: [id, privateId] });
    expect(await response.clone().text()).not.toContain(secret);
    const preview = await reply(response);
    if (preview.type !== "preview") throw new Error("Missing preview");
    expect(preview.selected).toEqual([id]);
    const done = await create(preview.revision);
    if (done.type !== "branch") throw new Error("Missing branch");
    expect(git("show", done.commit)).not.toContain(secret);
    expect(pendingShare(opts())).toBeUndefined();
    const blocked = preview.snapshot.blocked[0];
    const edit = await post({ action: "edit", id: privateId, revision: blocked.revision!, text: "Use the sample credential in tests." });
    expect(await edit.clone().text()).not.toContain(secret);
    expect(await reply(edit)).toEqual({ type: "edited" });
    expect((await snapshot()).blocked).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("U6 warns about a public repo before it makes any share", async () => {
    const bin = join(base, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' '{"isPrivate":false,"viewerPermission":"WRITE"}'
`, { mode: 0o700 });
    vi.stubEnv("PATH", [bin, process.env.PATH].join(delimiter));
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
    git("remote", "add", "origin", "https://github.com/acme/api.git");
    const id = store("Keep the public API examples short.");
    expect((await snapshot()).visibility).toBe("public");
    const preview = await check(id);
    expect(preview.snapshot.visibility).toBe("public");
    const rejected = await post({ action: "create", revision: preview.revision, confirmed: false });
    expect(rejected.status).toBe(409);
    expect((await rejected.json()).code).toBe("PUBLIC_CONFIRMATION");
    expect(git("branch", "--list", "mex/*")).toBe("");
  });

  it("requires confirmation for unknown visibility and checks Git identity before making a branch", async () => {
    const id = store("Check the shared routes.");
    const preview = await check(id);
    expect(preview.snapshot.visibility).toBe("unknown");
    const unconfirmed = await post({ action: "create", revision: preview.revision, confirmed: false });
    expect(unconfirmed.status).toBe(409);
    expect((await unconfirmed.json()).code).toBe("PUBLIC_CONFIRMATION");
    git("config", "--unset", "user.name");
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(base, "no-git-config"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    for (const key of ["EMAIL", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"]) vi.stubEnv(key, undefined);
    git("config", "--unset", "user.email");
    git("config", "user.useConfigOnly", "true");
    expect((await snapshot()).identityMissing).toBe(true);
    const missing = await post({ action: "create", revision: preview.revision, confirmed: true });
    expect(missing.status).toBe(409);
    expect((await missing.json()).code).toBe("GIT_IDENTITY");
    expect(git("branch", "--list", "mex/*")).toBe("");
  });

  it.skipIf(process.platform === "win32")("U7 leaves a recoverable share when the server stops during Git work", async () => {
    const id = store("Use short names in public examples.");
    const preview = await check(id);
    const actualGit = execFileSync("which", ["git"], { encoding: "utf8", windowsHide: true }).trim();
    const bin = join(base, "git-delay");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in
  *" worktree add "*) /bin/sleep 30;;
esac
exec "${actualGit}" "$@"
`, { mode: 0o700 });
    vi.stubEnv("PATH", [bin, process.env.PATH].join(delimiter));
    const writing = post({ action: "create", revision: preview.revision, confirmed: true });
    try {
      await vi.waitFor(() => expect(pendingShare(opts())).toMatchObject({ step: "started", pid: expect.any(Number) }), { timeout: 5000 });
    } finally {
      app.close();
      await writing;
      vi.unstubAllEnvs();
    }
    app = createMachineHubApp({ home, sessions: new HubSessions(home, () => at.getTime()), homeId: "share-test",
      version: "test", mode: "background", now: () => at.getTime() });
    const stopped = (await snapshot()).pending;
    expect(stopped).toMatchObject({ branchExists: false, running: false });
    expect(await reply(await post({ action: "finish", revision: stopped!.revision, confirmed: true }))).toMatchObject({ type: "branch" });
  });

  it.each(["started", "worktree", "written", "committed"] as const)("U7 finishes an interrupted terminal share at %s", async stopAfter => {
    store("Keep dates in UTC.");
    const plan = prepareShare(opts(), { now: at });
    expect(() => runShare(opts(), plan.revision, { now: at, stopAfter })).toThrow("Stopped after");
    const current = (await snapshot()).pending!;
    expect(current.running).toBe(false);
    expect(await reply(await post({ action: "finish", revision: current.revision, confirmed: true }))).toMatchObject({
      type: "branch", branch: plan.branch,
    });
    expect(pendingShare(opts())).toBeUndefined();
    expect(git("rev-list", "--count", `main..${plan.branch}`)).toBe("1");
  });

  it.each(["started", "worktree", "written", "committed"] as const)("U7 discards an interrupted terminal share at %s", async stopAfter => {
    store("Keep dates in UTC.");
    const plan = prepareShare(opts(), { now: at });
    expect(() => runShare(opts(), plan.revision, { now: at, stopAfter })).toThrow("Stopped after");
    const state = pendingShare(opts())!;
    const current = (await snapshot()).pending!;
    expect(current.branchKept).toBe(stopAfter === "committed");
    expect(await reply(await post({ action: "discard", revision: current.revision, confirmed: false }))).toMatchObject({
      type: "discarded", branch: plan.branch, branchKept: stopAfter === "committed",
    });
    expect(pendingShare(opts())).toBeUndefined();
    expect(existsSync(state.worktree)).toBe(false);
    expect(Boolean(git("branch", "--list", "mex/*"))).toBe(stopAfter === "committed");
  });

  it("refreshes a preview after a share starts in the terminal and shows an empty repo", async () => {
    expect((await snapshot()).offered).toEqual([]);
    const id = store("Keep dates in UTC.");
    const preview = await check(id);
    const plan = prepareShare(opts(), { now: at });
    expect(() => runShare(opts(), plan.revision, { now: at, stopAfter: "worktree" })).toThrow("Stopped after");
    expect(await create(preview.revision)).toMatchObject({ type: "preview", changed: true, snapshot: { pending: { branch: plan.branch } } });
  });
});
