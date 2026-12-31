import { DatabaseSync } from "node:sqlite";
import { openRecord, openRecordReadOnly, type RecordReader } from "../src/record/index.js";
import { AGENT_VARIABLES } from "../src/repo-start/caller.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { serializeEntry, parseEntry, type KnowledgeEntry } from "../src/knowledge/entry.js";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
let root: string, repo: string, mexBase: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mex-knowledge-cli-")); repo = join(root, "repo"); mexBase = join(root, "user"); mkdirSync(repo);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function run(args: string[], cwd = repo, interactive = false, agentEnv: NodeJS.ProcessEnv = {}) {
  const preload = "data:text/javascript,import https from 'node:https';import http from 'node:http';import{syncBuiltinESMExports}from 'node:module';const deny=()=>{throw new Error('Unexpected network')};https.request=deny;http.request=deny;globalThis.fetch=deny;syncBuiltinESMExports();Object.defineProperty(process.stderr,'isTTY',{value:true});";
  const result = spawnSync(process.execPath, [...(interactive ? ["--import", preload] : []), cli, ...args], {
    cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024,
    env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, "claude-host"), CLAUDE_CODE_PROJECT_DIR_NAME: "fixture-project", CODEX_HOME: join(root, "codex-host"), MEX_HOME: mexBase, MEX_TELEMETRY: interactive ? "1" : "0", ...(interactive ? {
      DO_NOT_TRACK: "0", MEX_OFFLINE: "0", MEX_DEV: "", CI: "", CONTINUOUS_INTEGRATION: "", GITHUB_ACTIONS: "", GITLAB_CI: "", TF_BUILD: "", BUILDKITE: "", CIRCLECI: "", JENKINS_URL: "",
    } : {}), MEX_BACKGROUND: "0", NO_COLOR: "1",
    // Run from inside an agent, these would label every note as the agent's; tests set them on purpose.
    CLAUDECODE: "", CODEX_THREAD_ID: "", ...agentEnv },
  });
  expect(result.error, result.stderr).toBeUndefined();
  return { ...result, json: () => JSON.parse(result.stdout) };
}
describe("shipped knowledge commands", () => {
  it("rejects invalid notes before telemetry can initialize storage", () => {
    for (const name of ["note", "log"]) {
      const result = run(["--no-open", name, "A fact.", "--scope", "../escape", "--json"], repo, true);
      expect(result.status).toBe(1); expect(result.stderr).toBe("");
      expect(result.json()).toMatchObject({ ok: false, error: { code: "INVALID_ENTRY" } });
      expect(existsSync(mexBase)).toBe(false);
    }
  });
  it("keeps reads noninitializing with global options and interactive telemetry enabled", () => {
    for (const leading of [["--no-open"], ["--port", "4321"]]) {
      const result = run([...leading, "recall", "fixtures", "--json"], repo, true);
      expect(result.status, result.stderr).toBe(0); expect(result.stderr).toBe("");
      expect(result.json()).toEqual({ ok: true, entries: [], truncated: false, ranking: { engine: "legacy", reason: "native-binary-unavailable" } });
      expect(existsSync(mexBase)).toBe(false);
    }
    const explained=run(["--no-open","what","--json"],repo,true);expect(explained.status,explained.stderr).toBe(0);expect(explained.json()).toMatchObject({ok:true,gave:0,items:[]});expect(existsSync(mexBase)).toBe(false);
    const missing = run(["--no-open", "expand", "mx_absent1", "--json"], repo, true);
    expect(missing.status).toBe(1); expect(missing.stderr).toBe("");
    expect(missing.json()).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(existsSync(mexBase)).toBe(false);
  });
  it("still shows the notice for an eligible interactive command after global options", () => {
    const result = run(["--no-open", "completion", "bash"], repo, true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/MEX (collects|sends)/u);
    expect(JSON.parse(readFileSync(join(mexBase, ".mex", "config.json"), "utf8")).firstRunNoticeShown).toBe(true);
  });
  it("saves a complete entry, recalls its short form and expands its source", () => {
    const text = "Fixtures make tests reproducible because they use fixed data.";
    const saved = run(["note", text, "--kind", "recipe", "--scope", "test/**", "--scope", "src/**", "--json"]);
    expect(saved.status, saved.stderr).toBe(0); expect(saved.stderr).toBe("");
    const id = saved.json().entry.mex.id;
    expect(saved.json()).toMatchObject({ ok: true, level: "personal", entry: { mex: { scope: ["test/**", "src/**"], checks: [], source: { type: "person", quote: text }, evidence: "person" }, text } });
    const recalled = run(["recall", "TESTS fixed", "--json"]);
    expect(recalled.status, recalled.stderr).toBe(0); expect(recalled.stderr).toBe("");
    expect(recalled.json()).toMatchObject({ ok: true, entries: [{ id, one_line: text }], truncated: false });
    expect(recalled.json().entries[0]).not.toHaveProperty("entry");
    const expanded = run(["expand", id, "--json"]);
    expect(expanded.status, expanded.stderr).toBe(0);
    expect(expanded.json().entry).toEqual(saved.json().entry);
    expect(readdirSync(repo)).toEqual([]);
    expect(existsSync(join(mexBase, ".mex", "config.json"))).toBe(false);
  });
  it("works from a second real worktree with one shared MEX home", () => {
    // A Windows runner scanning new files can take well over 5 s to check out a worktree, and background
    // maintenance can still hold the repo when cleanup removes it.
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args],
      { stdio: "pipe", timeout: 30_000 });
    git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
    writeFileSync(join(repo, "README.md"), "# Fixture\n"); git("add", "README.md"); git("commit", "-m", "Fixture");
    const second = join(root, "second"); git("worktree", "add", "-b", "feature", second);
    const saved = run(["note", "Fixtures make tests reproducible.", "--json"]); expect(saved.status, saved.stderr).toBe(0);
    const recalled = run(["recall", "fixtures", "--json"], second); expect(recalled.status, recalled.stderr).toBe(0);
    expect(recalled.json().entries[0].id).toBe(saved.json().entry.mex.id);
    expect(git("status", "--porcelain").toString()).toBe("");
  });
  it("keeps log as the same note command, with human output and no scaffold", () => {
    const saved = run(["log", "Fixtures keep tests reproducible."]);
    expect(saved.status, saved.stderr).toBe(0); expect(saved.stdout).toContain("Saved personal note mx_");
    expect(saved.stdout).toContain("[you said,");
    const recalled = run(["recall", "fixtures"]);
    expect(recalled.status, recalled.stderr).toBe(0); expect(recalled.stdout).toContain("more: mex expand mx_");
    const id = /mx_[a-z0-9]+/u.exec(recalled.stdout)![0];
    expect(run(["expand", id]).stdout).toContain("  source:");
    expect(readdirSync(repo)).toEqual([]);
  });
  it("edits and permanently retires personal notes through the shipped commands", () => {
    const saved = run(["note", "Fixtures use random input.", "--json"]);
    const id = saved.json().entry.mex.id;
    const changed = run(["edit", id, "Fixtures use seeded input because failures must reproduce.", "--json"], repo, true);
    expect(changed.status, changed.stderr).toBe(0);
    expect(changed.json()).toMatchObject({ ok: true, entry: { mex: { id, checks: [] }, text: "Fixtures use seeded input because failures must reproduce." } });
    expect(run(["recall", "seeded", "--json"]).json().entries[0].id).toBe(id);
    const retired = run(["wrong", id, "The test suite now uses recorded input.", "--json"], repo, true);
    expect(retired.status, retired.stderr).toBe(0);
    expect(retired.json()).toMatchObject({ ok: true, status: "retired", retired: { by: "mex wrong" } });
    expect(run(["recall", "fixtures", "--json"]).json().entries).toEqual([]);
    expect(run(["expand", id, "--json"]).json()).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    const second = run(["note", "A disposable note.", "--json"]).json().entry.mex.id;
    expect(run(["forget", second, "No longer useful.", "--json"]).json()).toMatchObject({ ok: true, status: "retired" });
    // The command MEX prints after an agent saves a note has no reason.
    const third = run(["note", "Another disposable note.", "--json"]).json().entry.mex.id;
    expect(run(["forget", third, "--json"]).json()).toMatchObject({ ok: true, status: "retired", retired: { reason: "Removed with mex forget" } });
    expect(run(["wrong", third]).status).not.toBe(0);
    expect(readdirSync(repo)).toEqual([]);
    expect(existsSync(join(mexBase, ".mex", "config.json"))).toBe(false);
  });
  it.each(["edit", "wrong", "forget"])("rejects a missing %s target before interactive telemetry initializes storage", command => {
    const result = run(["--no-open", command, "mx_absent1", "A corrected fact or reason.", "--json"], repo, true);
    expect(result.status).toBe(1); expect(result.stderr).toBe("");
    expect(result.json()).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(existsSync(mexBase)).toBe(false);
  });
  it("previews team changes, binds apply to the exact proposal and retires the original file", () => {
    const id = "mx_teamcli1", text = "Fixtures use fixed data because failures must reproduce.";
    const file = join(repo, ".mex/learned", `${id}.md`);
    mkdirSync(join(repo, ".mex/learned"), { recursive: true });
    const original = serializeEntry({ mex: { id, kind: "rule", scope: ["**"], source: { type: "person", ref: "person typed this fact", quote: text }, evidence: "person", one_line: text, checks: [], status: "active", created: "2026-11-14" }, text });
    writeFileSync(file, original);
    const correction = "Fixtures use recorded data because seeds alone are insufficient.";
    mkdirSync(join(repo, ".claude"));
    // Explicit shared edits keep generated rules in the same working-tree
    // change even when a live heartbeat defers background rebuilds.
    const beats = join(mexBase, ".mex/heartbeats/claude-code");
    mkdirSync(beats, { recursive: true });
    writeFileSync(join(beats, "live-session"), JSON.stringify({ agent: "claude-code", cwd: repo }));
    const preview = run(["edit", id, correction, "--json"], repo, true);
    expect(preview.status, preview.stderr).toBe(0); expect(preview.json().applied).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(original);
    const changed = run(["edit", id, correction, "--apply", "--expect", preview.json().preview.revision, "--json"]);
    expect(changed.status, changed.stderr).toBe(0); expect(changed.json().entry.text).toBe(correction);
    const native = join(repo, ".claude/rules/mex.md");
    expect(readFileSync(native, "utf8")).toContain(correction);
    expect(changed.json().native).toContain(".claude/rules/mex.md");
    const retirement = run(["forget", id, "No longer current.", "--json"]);
    expect(retirement.json().preview.diff).toContain("retired");
    expect(run(["forget", id, "No longer current.", "--apply", "--expect", retirement.json().preview.revision, "--json"]).status).toBe(0);
    expect(parseEntry(readFileSync(file, "utf8")).mex).toMatchObject({ status: "retired", retired: { reason: "No longer current." } });
    expect(existsSync(native)).toBe(false);
    expect(run(["recall", "fixtures", "--json"]).json().entries).toEqual([]);
  });
  it("imports read-only hints, excludes their host, and supports explicit confirmation and forgetting", () => {
    const directory = join(root, "claude-host/projects/fixture-project/memory"); mkdirSync(directory, { recursive: true });
    const file = join(directory, "fixtures.md"), original = "Fixtures use fixed input because failures must reproduce.\n";
    writeFileSync(file, original);
    const refreshed = run(["hints", "refresh", "--json"], repo, true);
    expect(refreshed.status, refreshed.stderr).toBe(0); expect(refreshed.json()).toMatchObject({ ok: true, imported: 1, expired: 0 });
    expect(run(["recall", "fixtures", "--json"]).json().entries).toEqual([]);
    expect(run(["recall", "fixtures", "--agent", "claude-code", "--json"]).json().entries).toEqual([]);
    const entries = run(["recall", "fixtures", "--agent", "codex", "--json"]).json().entries;
    expect(entries[0]).toMatchObject({ level: "hint", label: "[hint, seen once]" });
    const id = entries[0].id;
    expect(run(["expand", id, "--agent", "codex", "--json"]).json().entry.mex).toMatchObject({ kind: "hint", evidence: "observed", checks: [] });
    const confirmed = run(["edit", id, "Fixtures use recorded input because seeds are insufficient.", "--json"]);
    expect(confirmed.status, confirmed.stderr).toBe(0); expect(confirmed.json()).toMatchObject({ level: "personal", entry: { mex: { source: { type: "person" } } } });
    expect(run(["recall", "fixtures", "--json"]).json().entries[0].level).toBe("personal");
    writeFileSync(join(directory, "another.md"), "Compiler tests use recorded failures because diagnostics must remain stable.\n");
    run(["hints", "refresh", "--json"]);
    const second = run(["recall", "compiler", "--agent", "codex", "--json"]).json().entries[0].id;
    expect(run(["wrong", second, "The compiler setup changed.", "--json"]).json()).toMatchObject({ level: "hint", status: "retired" });
    run(["hints", "refresh", "--json"]);
    expect(run(["recall", "compiler", "--agent", "codex", "--json"]).json().entries).toEqual([]);
    expect(run(["hints", "status", "--json"]).json()).toMatchObject({ active: 0, confirmed: 1, expiryMonths: 6 });
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(existsSync(join(repo, ".mex"))).toBe(false);
  }, 40_000);
  it("keeps empty hint status and invalid expiry configuration noninitializing", () => {
    expect(run(["hints", "status", "--json"], repo, true).json()).toMatchObject({ active: 0, expiryMonths: 6, lastRefresh: null });
    expect(run(["hints", "refresh", "--json"], repo, true).json()).toMatchObject({ imported: 0 });
    expect(existsSync(mexBase)).toBe(false);
    for (const months of ["0", "1.5", "nope"]) {
      const result = run(["hints", "refresh", "--expiry-months", months, "--json"], repo, true);
      expect(result.status).toBe(1); expect(result.json()).toMatchObject({ error: { code: "INVALID_SETTING" } });
    }
    expect(existsSync(mexBase)).toBe(false);
  });
  it("returns empty reads and controlled JSON errors without initializing storage", () => {
    const empty = run(["recall", "fixtures", "--json"]);
    expect(empty.status, empty.stderr).toBe(0); expect(empty.json()).toEqual({ ok: true, entries: [], truncated: false, ranking: { engine: "legacy", reason: "native-binary-unavailable" } });
    for (const [args, code] of [
      [["expand", "mx_absent1", "--json"], "NOT_FOUND"],
      [["expand", "../escape", "--json"], "INVALID_ID"],
      [["recall", "fixtures", "--limit", "1.5", "--json"], "INVALID_LIMIT"],
      [["note", "A fact.", "--scope", "../escape", "--json"], "INVALID_ENTRY"],
    ] as const) {
      const result = run([...args]); expect(result.status).toBe(1); expect(result.stderr).toBe("");
      expect(result.json()).toMatchObject({ ok: false, error: { code } });
    }
    expect(existsSync(mexBase)).toBe(false); expect(readdirSync(repo)).toEqual([]);
  });
});


it("labels a note an agent saved as the agent's, and the person's edit makes it theirs", () => {
  execFileSync("git",["-C",repo,"init","-q","-b","work"],{stdio:"pipe"});
  const byAgent = run(["note", "Deploys go through npm run deploy:prod."], repo, false, { CLAUDECODE: "1" });
  expect(byAgent.status, byAgent.stderr).toBe(0);
  expect(byAgent.stdout).toMatch(/\[Claude Code noted, \d+ [A-Z][a-z]{2}\]/u);
  expect(byAgent.stdout).toContain("Tell the person it is saved");
  const id = /mx_[a-f0-9]{24}/u.exec(byAgent.stdout)![0];
  expect(run(["recall", "deploys"]).stdout).toContain("[Claude Code noted,");
  expect(run(["edit", id, "Deploys go through npm run deploy:prod only."]).status).toBe(0);
  expect(run(["recall", "deploys"]).stdout).toContain("[you said,");
  expect(run(["note", "Release notes live in CHANGES.md."], repo, false, { CODEX_THREAD_ID: "thread-1" }).stdout).toMatch(/\[Codex noted, /u);
  const person = run(["note", "Use pnpm, not npm."]);
  expect(person.stdout).toContain("[you said,"); expect(person.stdout).not.toContain("Tell the person");
});

it.each(["temporary path", "path with dot"])("honors wrong --all-along for a delivered hint after retiring it (%s)",spelling=>{
  if(spelling==="path with dot") repo+=`${sep}.`;
  execFileSync("git",["-C",repo,"init","-q","-b","work"],{stdio:"pipe"});
  execFileSync("git",["-C",repo,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false","commit","--allow-empty","-qm","baseline"],{stdio:"pipe"});
  const memory=join(root,"claude-host/projects/fixture-project/memory"); mkdirSync(memory,{recursive:true}); writeFileSync(join(memory,"fixtures.md"),"Fixtures use fixed input because failures must reproduce.\n");
  expect(run(["hints","refresh","--json"]).status).toBe(0);
  const id=run(["recall","fixtures","--agent","codex","--json"]).json().entries[0].id;
  const writer=openRecord({home:join(mexBase,".mex"),projectPath:repo,isNetwork:()=>false}), checkout=writer.checkout(repo)!, projectId=checkout.project_id;
  const hooks=new DatabaseSync(writer.location.hooks);
  try {
    // Fixture construction only; product Node code never writes hooks.db.
    if(!hooks.prepare("SELECT 1 FROM sqlite_master WHERE name='deliveries'").get()) {
      const schemas=join(dirname(cli),"../native/record/schema/hooks");
      for(const file of ["0001_init.sql","0002_delivery.sql","0003_followups.sql","0004_rendering.sql","0005_probes.sql","0006_intent.sql"]) hooks.exec(readFileSync(join(schemas,file),"utf8"));
      hooks.exec("PRAGMA user_version=6");
    }
    // Receipts use the registry's real path, including Windows case folding.
    hooks.prepare("INSERT INTO sessions VALUES('hint-session','codex',?,?,'now','now',0)").run(projectId,checkout.path);
    hooks.prepare("INSERT INTO epochs(session_id,epoch,started_at) VALUES('hint-session',0,'now')").run();
    hooks.prepare("INSERT INTO deliveries(id,session_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,detail) VALUES('hint-receipt','hint-session',0,'now','read',?,'full',10,'given',?,?,?)")
      .run(id,projectId,checkout.path,JSON.stringify({version:1,branch:"refs/heads/work",head:"a".repeat(40),entry_hash:"old hint",verdict:"unknown",inputs_hash:""}));
  } finally { hooks.close();writer.close(); }
  const retired=run(["wrong",id,"The assertion was always wrong.","--all-along","--json"]);
  expect(retired.status,retired.stdout+retired.stderr).toBe(0);expect(retired.json()).toMatchObject({level:"hint",status:"retired"});
  expect(run(["report","--json"]).json().advisories).toEqual([expect.objectContaining({entry:id,origin:{kind:"wrong-all-along",evidence:"person-confirmed"}})]);
});

describe("team-only --apply and --expect", () => {
  const person: NodeJS.ProcessEnv = Object.fromEntries(AGENT_VARIABLES.map(key => [key, ""]));
  const shared = "Fixtures use fixed data because failures must reproduce.";
  const mine = "My local fixtures live beside each test because that is quicker.";
  const correction = "Fixtures use recorded data because seeds alone are insufficient.";
  const stale = `2026-11-14T00:00:00.000Z~${"a".repeat(64)}`;
  const flagSets = (revision: string) => [["--apply", "--expect", revision], ["--apply"], ["--expect", revision]];
  const command = (args: string[], env: NodeJS.ProcessEnv = {}) => run([...args, "--json"], repo, false, { ...person, ...env });
  const ok = (args: string[]) => {
    const result = command(args);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.json();
  };
  const refused = (args: string[], code = "STALE_PREVIEW", env: NodeJS.ProcessEnv = {}) => {
    const result = command(args, env);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.json()).toMatchObject({ ok: false, error: { code } });
    return result;
  };
  const fact = (id: string, text: string, over: Partial<KnowledgeEntry["mex"]> = {}) => serializeEntry({
    mex: { id, kind: "rule", scope: ["**"], source: { type: "person", ref: "person typed this fact", quote: text }, evidence: "person", one_line: text, checks: [], status: "active", created: "2026-11-14", ...over }, text,
  });
  const put = (directory: string, id: string, content: string) => {
    mkdirSync(directory, { recursive: true });
    const file = join(directory, `${id}.md`);
    writeFileSync(file, content);
    return file;
  };
  const team = (id: string, content = fact(id, shared)) => put(join(repo, ".mex/learned"), id, content);
  function record<T>(read: (reader: RecordReader, projectId: string) => T): T {
    const reader = openRecordReadOnly({ home: join(mexBase, ".mex"), isNetwork: () => false })!;
    try { return read(reader, reader.checkout(repo)!.project_id); } finally { reader.close(); }
  }
  const store = (kind: "notes" | "hints" = "notes") => join(mexBase, ".mex", "projects", record((_, projectId) => projectId), kind);
  const personal = (id: string, content = fact(id, mine)) => put(store(), id, content);
  const tombstone = (id: string) => record((reader, projectId) => reader.setting(projectId, `knowledge.retired.${id}`));
  /** Registers the project so hand-written personal notes have a store. */
  const register = () => ok(["note", "Release notes live in the changes file."]).entry.mex.id as string;
  const change = (name: string, id: string) => [name, id, name === "edit" ? correction : "No longer current."];

  it.each(["edit", "forget", "wrong"])("refuses a previewed team %s once a personal note shadows its id", name => {
    register();
    const id = "mx_shadow1", teamFile = team(id), args = change(name, id);
    const preview = ok(args);
    expect(preview.applied).toBe(false);
    const revision: string = preview.preview.revision;
    const file = personal(id);
    const before = { personal: readFileSync(file), team: readFileSync(teamFile) };
    for (const flags of [...flagSets(revision), ["--expect", ""]]) {
      refused([...args, ...flags]);
      expect(readFileSync(file)).toEqual(before.personal);
      expect(readFileSync(teamFile)).toEqual(before.team);
      expect(tombstone(id)).toBeUndefined();
    }
    expect(ok(["expand", id])).toMatchObject({ level: "personal", entry: { text: mine } });
    // Controls: the same preview applies to the team entry, and the plain command changes the personal note.
    rmSync(file);
    expect(ok([...args, "--apply", "--expect", revision]).ok).toBe(true);
    const applied = parseEntry(readFileSync(teamFile, "utf8"));
    if (name === "edit") expect(applied.text).toBe(correction);
    else expect(applied.mex.status).toBe("retired");
    writeFileSync(file, before.personal);
    if (name === "edit") {
      expect(ok(args)).toMatchObject({ ok: true, level: "personal", entry: { text: correction } });
      expect(parseEntry(readFileSync(file, "utf8")).text).toBe(correction);
    } else {
      expect(ok(args)).toMatchObject({ ok: true, level: "personal", status: "retired" });
      expect(tombstone(id)).toContain("No longer current.");
    }
  }, 40_000);

  it("refuses team flags on a saved note, a note an agent saved and a waiting suggestion", () => {
    const id = register();
    const file = join(store(), `${id}.md`), before = readFileSync(file);
    refused(["edit", id, correction, "--apply", "--expect", "stale"]);
    refused(["forget", id, "--apply", "--expect", "stale"]);
    refused(["wrong", id, "No longer current.", "--all-along", "--apply", "--expect", stale]);
    const human = run(["forget", id, "--apply", "--expect", "stale"], repo, false, person);
    expect(human.status).toBe(1); expect(human.stderr).toContain("--apply and --expect");
    expect(readFileSync(file)).toEqual(before); expect(tombstone(id)).toBeUndefined();

    const noted = command(["note", "Deploys wait for the nightly build."], { CLAUDECODE: "1" }).json().entry.mex.id as string;
    const notedFile = join(store(), `${noted}.md`), notedBefore = readFileSync(notedFile);
    refused(["edit", noted, correction, "--apply", "--expect", stale]);
    refused(["forget", noted, "--expect", stale]);
    expect(readFileSync(notedFile)).toEqual(notedBefore); expect(tombstone(noted)).toBeUndefined();

    const suggestion = "mx_suggest1";
    const waiting = personal(suggestion, fact(suggestion, "Keep request IDs in log records.", {
      source: { type: "review", producer: "learn-deeper", ref: "https://github.com/example/repo/pull/4" }, evidence: "review", status: "proposed",
    }));
    const waitingBefore = readFileSync(waiting);
    for (const name of ["edit", "forget", "wrong"]) refused([...change(name, suggestion), "--apply", "--expect", stale]);
    expect(readFileSync(waiting)).toEqual(waitingBefore); expect(tombstone(suggestion)).toBeUndefined();

    expect(ok(["forget", suggestion])).toMatchObject({ level: "personal", status: "retired" });
    expect(parseEntry(readFileSync(waiting, "utf8")).mex.status).toBe("retired");
    expect(ok(["forget", id])).toMatchObject({ level: "personal", status: "retired" });
  }, 40_000);

  it("refuses team flags before confirming or retiring a hint", () => {
    const directory = join(root, "claude-host/projects/fixture-project/memory"); mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "fixtures.md"), "Fixtures use fixed input because failures must reproduce.\n");
    writeFileSync(join(directory, "another.md"), "Compiler tests use recorded failures because diagnostics must remain stable.\n");
    expect(ok(["hints", "refresh"])).toMatchObject({ imported: 2 });
    const first: string = ok(["recall", "fixtures", "--agent", "codex"]).entries[0].id;
    const second: string = ok(["recall", "compiler", "--agent", "codex"]).entries[0].id;
    const file = join(store("hints"), `${first}.md`), before = readFileSync(file);
    for (const name of ["edit", "forget", "wrong"]) refused([...change(name, first), "--apply", "--expect", stale]);
    refused([...change("edit", first), "--expect", stale]);
    refused([...change("forget", first), "--apply"]);
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(join(store(), `${first}.md`))).toBe(false);
    expect(tombstone(first)).toBeUndefined();
    expect(ok(["hints", "status"])).toMatchObject({ active: 2, confirmed: 0 });
    expect(ok(change("edit", first))).toMatchObject({ level: "personal", entry: { text: correction } });
    expect(ok(change("forget", second))).toMatchObject({ level: "hint", status: "retired" });
  }, 40_000);

  it("refuses team flags for a missing target without creating storage", () => {
    for (const name of ["edit", "forget", "wrong"]) refused([...change(name, "mx_absent1"), "--apply", "--expect", stale]);
    expect(existsSync(mexBase)).toBe(false);
  });

  it.each(["forget", "wrong"])("refuses team flags on %s of a note withheld for a secret", name => {
    register();
    const id = "mx_secret1", file = personal(id, fact(id, "A synthetic credential ghp_" + "x".repeat(36)));
    const before = readFileSync(file);
    refused(["expand", id], "SECRET_FOUND");
    for (const flags of flagSets(stale)) refused([...change(name, id), ...flags]);
    expect(readFileSync(file)).toEqual(before); expect(tombstone(id)).toBeUndefined();
    expect(ok(change(name, id))).toMatchObject({ level: "personal", status: "retired" });
    expect(tombstone(id)).toContain("No longer current.");
  }, 40_000);

  it("refuses team flags before an agent's wrong report is recorded", () => {
    const id = register(), teamFile = team("mx_report1");
    const file = join(store(), `${id}.md`), before = { personal: readFileSync(file), team: readFileSync(teamFile) };
    const agent = { CODEX_THREAD_ID: "fixture-thread" };
    const reports = () => record(reader => ({
      review: reader.all("SELECT id FROM review"),
      jobs: reader.all("SELECT id FROM jobs WHERE kind='judge'"),
      holds: reader.all("SELECT key FROM settings WHERE key LIKE 'learning.report.%'"),
    }));
    const untouched = reports();
    for (const flags of flagSets(stale)) refused(["wrong", id, "not-applicable", ...flags], "STALE_PREVIEW", agent);
    refused(["wrong", "mx_report1", "not-applicable", "--apply", "--expect", stale], "STALE_PREVIEW", agent);
    expect(reports()).toEqual(untouched);
    expect(readFileSync(file)).toEqual(before.personal); expect(readFileSync(teamFile)).toEqual(before.team);
    expect(tombstone(id)).toBeUndefined();
    // Control: without the flags the report reaches the native probe, absent here.
    const plain = refused(["wrong", id, "not-applicable"], "STORE_UNAVAILABLE", { ...agent, MEX_HOOK_BINARY: join(root, "missing-hook") });
    expect(plain.json().error.message).toContain("agent report");
  }, 40_000);

  it.each([["alias", "aliases", "fixture pack"], ["ask", "asks", "where do fixed test inputs live?"]] as const)("refuses a previewed team %s change once a personal note shadows its id", (kind, field, aid) => {
    register();
    const id = "mx_shadow2", teamFile = team(id, fact(id, shared, { [field]: [aid] }));
    const args = [kind, id, "remove", aid];
    const revision: string = ok(args).preview.revision;
    const file = personal(id, fact(id, mine, { [field]: [aid] }));
    const before = { personal: readFileSync(file), team: readFileSync(teamFile) };
    const verdicts = () => record(reader => reader.all("SELECT text FROM aid_verdicts"));
    // An over-long aid gets its verdict without the native ranker.
    const add = [kind, id, "add", "x".repeat(121)];
    for (const target of [args, add]) {
      refused([...target, "--apply", "--expect", revision]);
      refused([...target, "--expect", revision]);
      refused([...target, "--apply"], "PREVIEW_REQUIRED");
    }
    expect(verdicts()).toEqual([]);
    expect(readFileSync(file)).toEqual(before.personal); expect(readFileSync(teamFile)).toEqual(before.team);
    expect(ok(add)).toMatchObject({ ok: true, kept: false });
    expect(verdicts()).toHaveLength(1);
    expect(ok(args)).toMatchObject({ ok: true, kept: true, level: "personal", [field]: [] });
    expect(parseEntry(readFileSync(file, "utf8")).mex[field]).toBeUndefined();
    rmSync(file);
    expect(ok([...args, "--expect", revision])).toMatchObject({ applied: false, preview: { revision } });
    expect(readFileSync(teamFile)).toEqual(before.team);
    expect(ok([...args, "--apply", "--expect", revision])).toMatchObject({ ok: true, level: "team", [field]: [] });
    expect(parseEntry(readFileSync(teamFile, "utf8")).mex[field]).toBeUndefined();
  }, 40_000);
});
