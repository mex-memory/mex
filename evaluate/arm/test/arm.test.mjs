import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { refreshMexCheckout, runChain } from "../index.mjs";
import { adapters } from "../lib/agents.mjs";
import { clearCredentials, useOAuthToken } from "../lib/arms.mjs";
import { buildReport, renderReport } from "../lib/report.mjs";
import { loadSuite } from "../lib/suite.mjs";
import { records, sessionUsage } from "../lib/usage.mjs";
import { linkDependencies, unlinkDependencies } from "../lib/workspace.mjs";
import { built, fixtureOptions, fixtureRoot, learnedFixture } from "./demo.mjs";

const fixture = name => fileURLToPath(new URL("./fixtures/" + name, import.meta.url));

function checkCredentialCleanup(options) {
  const homes = join(options.output, "homes");
  const profiles = readdirSync(homes);
  expect(profiles).toHaveLength(2);
  for (const root of profiles) {
    expect(existsSync(join(homes, root, "claude", ".credentials.json"))).toBe(false);
    expect(existsSync(join(homes, root, "codex", "auth.json"))).toBe(false);
  }
  expect(existsSync(options.tokenFile ?? options.credentialFile)).toBe(true);
}

function filesIn(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesIn(path) : entry.isFile() ? [path] : [];
  });
}

describe("release harness Claude Code token", () => {
  it("puts the token only in the arm environment and clears it", () => {
    const dir = mkdtempSync(join(tmpdir(), "mex-arm-token-"));
    const token = "sk-ant-oat01-" + "a".repeat(40);
    const file = join(dir, "token");
    writeFileSync(file, token + "\n", { mode: 0o600 });
    const profile = { env: { CLAUDE_CONFIG_DIR: join(dir, "claude"), CODEX_HOME: join(dir, "codex") } };
    useOAuthToken(profile, file);
    expect(profile.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    expect(readdirSync(dir)).toEqual(["token"]);
    clearCredentials(profile);
    expect(profile.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    writeFileSync(file, token.slice(0, 30) + "  \n" + token.slice(30) + "\n");
    useOAuthToken(profile, file);
    expect(profile.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    clearCredentials(profile);
    for (const bad of [" \n", token + "\u00e9"]) {
      writeFileSync(file, bad);
      let error;
      try { useOAuthToken(profile, file); } catch (caught) { error = caught; }
      expect(error.message).toBe("The Claude Code token file does not hold one token");
      expect(error.message).not.toContain(token);
    }
    const link = join(dir, "link");
    symlinkSync(file, link);
    expect(() => useOAuthToken(profile, link)).toThrow("Could not read the Claude Code token file");
    expect(profile.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    unlinkSync(link);
    unlinkSync(file);
    rmdirSync(dir);
  });

  it("refuses a token file for Codex or beside a credential file", async () => {
    const options = { agent: "codex", tokenFile: "/missing/token", pin: {}, command: ["x"] };
    await expect(runChain({ ...options, pin: { model: "m", effort: "e", version: "v", mexVersion: "1", mexCommit: "a".repeat(40) } }))
      .rejects.toThrow("A token file is for Claude Code");
  });
});

describe("release harness native token accounting", () => {
  it("uses final Claude counts per message and request", () => {
    const usage = sessionUsage(records(fixture("claude.jsonl")), "claude-code");
    expect(usage).toMatchObject({ input: 20, cacheWrite: 10, cacheRead: 60, output: 10, unpricedModels: [] });
    expect(usage.dollars).toBeCloseTo(0.000171, 10);
  });

  it("splits Codex cached input and includes reasoning once", () => {
    const usage = sessionUsage(records(fixture("codex.jsonl")), "codex");
    expect(usage).toMatchObject({ input: 20, cacheWrite: 0, cacheRead: 55, output: 14, reasoning: 8, unpricedModels: [] });
    expect(usage.dollars).toBeCloseTo(0.0001855, 10);
  });

  it("withholds all affected weighted totals when any rate is missing", () => {
    const events = records(fixture("codex.jsonl"));
    events[1].payload.model = "gpt-0-unpriced";
    const agentUsage = sessionUsage(events, "codex");
    const mexCalls = [{ agent: "claude", model: "claude-sonnet-5-5", input: 3, cacheWrite: 1, cacheRead: 4, output: 2 }];
    const row = { task: "fixture", arm: "mex", accepted: true, turns: 2, wallMs: 0, agentUsage, mexCalls };
    const report = buildReport([row], []);
    expect(report.tasks[0].combined.dollars).toBeNull();
    expect(report.chains[1]).toMatchObject({ usage: { dollars: null }, costPerAccepted: null });
    const rendered = renderReport(report, { agent: "codex", suite: "fixture", prices: { profile: "fixture", date: "2026-11-16" } });
    expect(rendered).toContain("| mex | 1 / 1 | 23 | 1 | 59 | 16 | to confirm | 2 | 0 | to confirm |");
    expect(rendered).toContain("List prices to confirm for gpt-0-unpriced.");
  });
});

describe("release harness MEX workspace refresh", () => {
  function refreshCli(dir, { fail, status = "fresh" } = {}) {
    const cli = join(dir, "cli.mjs");
    const log = join(dir, "refresh.jsonl");
    writeFileSync(cli, [
      "import { appendFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "appendFileSync(process.env.REFRESH_LOG, JSON.stringify({ args, cwd: process.cwd(), mexHome: process.env.MEX_HOME }) + '\\n');",
      fail ? "if (args[0] === " + JSON.stringify(fail) + ") process.exit(2);" : "",
      "console.log(JSON.stringify({pointer: {head: 'base'}, status: {status: " + JSON.stringify(status) + "}}));",
    ].join("\n"));
    return { cli, log };
  }

  function refreshProfile(dir, log) {
    const mexHome = join(dir, "mex");
    const workspace = join(dir, "checkout");
    mkdirSync(workspace);
    writeFileSync(log, "");
    const env = { PATH: process.env.PATH, MEX_HOME: mexHome, REFRESH_LOG: log };
    for (const key of ["PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    return { workspace, env, mexHome };
  }

  it("reindexes with two workers, then rebuilds the graph in the arm workspace", async () => {
    const dir = fixtureRoot();
    const { cli, log } = refreshCli(dir);
    const profile = refreshProfile(dir, log);
    const prepareMs = await refreshMexCheckout(profile, cli, "base", 5000);
    expect(Number.isInteger(prepareMs) && prepareMs >= 0).toBe(true);
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.map(call => call.args)).toEqual([["index", "--json", "--workers", "2"], ["graph", "refresh", "--json"]]);
    expect(calls.every(call => call.cwd === profile.workspace && call.mexHome === profile.mexHome)).toBe(true);
  });

  it("stops before the graph when the index refresh fails", async () => {
    const dir = fixtureRoot();
    const { cli, log } = refreshCli(dir, { fail: "index" });
    await expect(refreshMexCheckout(refreshProfile(dir, log), cli, "base", 5000)).rejects.toThrow("MEX index refresh failed (exit 2)");
    expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).args[0])).toEqual(["index"]);
  });

  it("fails cleanly when the graph refresh fails", async () => {
    const dir = fixtureRoot();
    const { cli, log } = refreshCli(dir, { fail: "graph" });
    await expect(refreshMexCheckout(refreshProfile(dir, log), cli, "base", 5000)).rejects.toThrow("MEX graph refresh failed (exit 2)");
    expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).args[0])).toEqual(["index", "graph"]);
  });

  it("rejects a previous commit or stale graph even if the commands succeeded", async () => {
    const dir = fixtureRoot();
    const { cli, log } = refreshCli(dir, { status: "stale" });
    const profile = refreshProfile(dir, log);
    await expect(refreshMexCheckout(profile, cli, "other", 5000)).rejects.toThrow("File index does not match");
    await expect(refreshMexCheckout(profile, cli, "base", 5000)).rejects.toThrow("Graph is stale");
  });
});

describe("release harness suites", () => {
  it("accepts a task with no reviewer notes as one turn, and rejects blank notes", () => {
    const dir = mkdtempSync(join(tmpdir(), "mex-arm-suite-"));
    const suite = JSON.parse(readFileSync(fixture("dry.json"), "utf8"));
    delete suite.tasks[1].reviewerNotes;
    const file = join(dir, "suite.json");
    writeFileSync(file, JSON.stringify(suite));
    const loaded = loadSuite(file);
    expect(loaded.tasks.map(task => task.reviewerNotes === undefined)).toEqual([false, true]);
    suite.tasks[1].reviewerNotes = " ";
    writeFileSync(file, JSON.stringify(suite));
    expect(() => loadSuite(file)).toThrow("Invalid or duplicate task");
    unlinkSync(file);
    rmdirSync(dir);
  });
});

describe("shared dependency cache isolation", () => {
  it.each(["bun.lock", "bun.lockb", "pnpm-workspace.yaml"])("keeps %s tool caches private to each checkout", lock => {
    const root = fixtureRoot();
    const { subjectRoot } = fixtureOptions(root, "codex");
    const deps = join(root, "node_modules");
    const local = join(subjectRoot, "node_modules");
    const caches = [".vite", ".vite-temp", ".vitest", ".cache", ".tmp"];
    writeFileSync(join(root, lock), "");
    for (const dir of [...caches, "vite"]) {
      mkdirSync(join(deps, dir), { recursive: true });
      writeFileSync(join(deps, dir, "original"), "shared");
    }
    for (let pass = 0; pass < 2; pass++) {
      linkDependencies(subjectRoot, deps);
      expect(readFileSync(join(local, "vite", "original"), "utf8")).toBe("shared");
      for (const cache of caches) {
        expect(existsSync(join(local, cache))).toBe(false);
        mkdirSync(join(local, cache));
        writeFileSync(join(local, cache, "compiled"), "private");
      }
      unlinkDependencies(subjectRoot);
      expect(existsSync(local)).toBe(false);
      for (const cache of caches) expect(readdirSync(join(deps, cache))).toEqual(["original"]);
    }
  });
});

describe.skipIf(process.env.MEX_ARM_RUN_DRY !== "1")("release harness dry chain", () => {
  it.each(["claude", "codex"])("runs two %s tasks across isolated arms", async agent => {
    expect(built).toBe(true);
    const options = fixtureOptions(fixtureRoot(), agent);
    const { manifest, report, replay, reportText } = await runChain(options);
    expect(manifest).toMatchObject({ agent, model: options.pin.model, effort: "medium", agentVersion: options.pin.version,
      mexVersion: options.pin.mexVersion, mexCommit: options.pin.mexCommit, node: process.version, os: process.platform,
      timeoutMs: options.timeoutMs ?? 300000 });
    expect(manifest.order).toEqual([
      { task: "first", arms: ["baseline", "mex"] }, { task: "second", arms: ["mex", "baseline"] },
    ]);
    expect(manifest.sessions.map(({ task, arm }) => [task, arm])).toEqual([
      ["first", "baseline"], ["first", "mex"], ["second", "mex"], ["second", "baseline"],
    ]);
    for (const { arm, prepareMs } of manifest.sessions) {
      if (arm === "baseline") expect(prepareMs).toBe(0);
      else expect(prepareMs).toBeGreaterThan(0);
    }
    expect(report.tasks.map(task => [task.turns, task.accepted])).toEqual([[2, true], [2, true], [2, true], [2, false]]);
    expect(report.tasks.filter(task => task.arm === "mex").map(task => task.mexUsage)).toMatchObject([
      { input: 3, cacheWrite: 1, cacheRead: 4, output: 2 }, { input: 3, cacheWrite: 1, cacheRead: 4, output: 2 },
    ]);
    expect(report.chains.map(chain => chain.accepted)).toEqual([1, 2]);
    expect(reportText).toContain("| Uncached input | Cache write | Cache read | Output |");

    const observations = [];
    for (const row of replay.sessions) {
      const file = join(options.output, "replay", row.file);
      expect(readFileSync(file)).toEqual(readFileSync(join(options.output, "recordings", basename(file))));
      expect(row).toMatchObject({ agent: agent === "claude" ? "claude-code" : agent, repo: "fixture/subject", entries: [],
        commit: expect.stringMatching(/^[a-f0-9]{40}$/) });
      expect(replay.files[row.file]).toMatch(/^[a-f0-9]{64}$/);
      const events = records(file).filter(event => event.type === "fixture_observation");
      expect(events.map(event => event.resumed)).toEqual([false, true]);
      expect(events[0].session).toBe(events[1].session);
      expect(events[1].prompt).toMatch(/^Reviewer notes\n/);
      for (const event of events) {
        expect(event.credentialHash).toBe(options.credentialHash);
        expect(event.installed).toBe(row.arm === "mex");
        expect(Object.keys(event.canaries)).toEqual(expect.arrayContaining([
          event.homes.CLAUDE_CONFIG_DIR, event.homes.CODEX_HOME, event.homes.HOME, event.homes.LOCALAPPDATA,
        ]));
        expect(Object.values(event.canaries).filter(Boolean)).toEqual(expect.arrayContaining(event.resumed ? [event.token] : []));
        expect(Object.values(event.canaries).every(value => value === null || value === event.token)).toBe(true);
      }
      const homes = events[0].homes;
      const native = adapters[agent].transcript({ env: homes }, events[0].session);
      expect(readFileSync(file)).toEqual(readFileSync(native));
      if (row.arm === "baseline") expect(existsSync(homes.MEX_HOME)).toBe(false);
      observations.push({ ...row, events });
    }
    for (const task of ["first", "second"]) {
      const [one, two] = observations.filter(row => row.task === task).map(row => row.events);
      expect(one.map(event => event.prompt)).toEqual(two.map(event => event.prompt));
      expect(one[0].token).not.toBe(two[0].token);
      expect(Object.values(one[0].homes).some(home => Object.values(two[0].homes).includes(home))).toBe(false);
      expect(Object.keys(one[0].canaries).some(home => Object.values(two[0].homes).includes(home))).toBe(false);
      expect(Object.keys(two[0].canaries).some(home => Object.values(one[0].homes).includes(home))).toBe(false);
    }
    for (const arm of ["baseline", "mex"]) {
      const [first, second] = observations.filter(row => row.arm === arm).map(row => row.events[0]);
      expect(first.homes).toEqual(second.homes);
      expect(first.cwd).toBe(second.cwd);
      expect(Object.values(second.canaries).every(value => value === first.token)).toBe(true);
    }
    checkCredentialCleanup(options);
  }, 45_000);

  it("runs a Claude Code chain on a subscription token without writing it anywhere", async () => {
    const options = fixtureOptions(fixtureRoot(), "claude", "ok", 0, { token: true });
    const token = readFileSync(options.tokenFile, "utf8").trim();
    const { manifest, replay } = await runChain(options);
    expect(manifest.credential).toBe("oauth-token");
    for (const row of replay.sessions) {
      for (const event of records(join(options.output, "replay", row.file)).filter(e => e.type === "fixture_observation")) {
        expect(event.credentialHash).toBe(options.credentialHash);
      }
    }
    checkCredentialCleanup(options);
    for (const file of filesIn(options.output)) {
      if (statSync(file).size < 64 << 20) expect(readFileSync(file, "latin1").includes(token), file).toBe(false);
    }
  }, 45_000);

  // Four checkouts now run two additional CLI processes each. Allow the
  // offline fixture time for that setup without changing any agent deadline.
  it.each(["claude", "codex"])("runs MEX in both %s arms and seeds the learned entries into one", async agent => {
    const root = fixtureRoot();
    const options = fixtureOptions(root, agent);
    const learnedDir = learnedFixture(root, options.subjectRoot);
    const [entry] = readdirSync(learnedDir);
    const { manifest, report, reportText, replay } = await runChain({ ...options, learnedDir });
    expect(manifest).toMatchObject({ contrast: "learned-rules", learned: [{ name: entry, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
    expect(reportText).toContain("Both arms run MEX. Only mex holds the 1 learned entries listed in the manifest.");
    expect(report.tasks).toHaveLength(4);
    expect(manifest.sessions.every(session => Number.isInteger(session.prepareMs) && session.prepareMs > 0)).toBe(true);
    const notes = home => {
      const projects = join(home, ".mex", "projects");
      return readdirSync(projects).flatMap(project => existsSync(join(projects, project, "notes")) ? readdirSync(join(projects, project, "notes")) : []);
    };
    for (const row of replay.sessions) {
      const [event] = records(join(options.output, "replay", row.file)).filter(e => e.type === "fixture_observation");
      expect(event.installed).toBe(true);
      expect(notes(event.homes.MEX_HOME).includes(entry)).toBe(row.arm === "mex");
    }
    checkCredentialCleanup(options);
  }, 90_000);

  it.each(["claude", "codex"])("unlinks the %s copies in both homes when a resumed turn fails", async agent => {
    const options = fixtureOptions(fixtureRoot(), agent, "fail");
    await expect(runChain(options)).rejects.toThrow(adapters[agent].label + " turn failed (exit 37)");
    checkCredentialCleanup(options);
    expect(existsSync(join(options.output, "run-manifest.json"))).toBe(false);
  }, 45_000);
});
