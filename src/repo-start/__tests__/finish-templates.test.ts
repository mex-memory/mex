/**
 * The free setup finish screen points a person at pull request templates.
 * Checklist text stays off that line, and a repo with no template stays quiet.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runRepoStart } from "../command.js";
import { finishWork, templateReviewFinding } from "../finish.js";
import { screenMode } from "../screen.js";
import { openRecord } from "../../record/index.js";
import { enqueueJob, ownerId, recoverInterruptedJobs, runOneBatch } from "../../record/jobs.js";
import { realPath } from "../../record/project.js";
import "../../record/job-kinds.js";

const temps: string[] = [];
afterEach(() => {
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function scratch(prefix: string): string {
  const home = realPath(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(home);
  return home;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], {
    stdio: "ignore", timeout: 5_000, windowsHide: true,
  });
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

const KEPT = ["MEX_HOME", "HOME", "USERPROFILE", "LOCALAPPDATA", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME", "MEX_TELEMETRY", "MEX_OFFLINE", "MEX_BACKGROUND", "MEX_INSTALL_AUTO"] as const;

function isolate(home: string): NodeJS.ProcessEnv {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const entry = join(home, "cli.js");
  writeFileSync(entry, "// fixture\n");
  return {
    ...process.env,
    MEX_HOME: join(home, "mex"),
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, "local"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    CODEX_HOME: join(home, "codex"),
    COPILOT_HOME: join(home, "copilot"),
    Path: bin,
    PATH: bin,
    PATHEXT: ".EXE;.CMD;.BAT",
    MEX_TEST_CLI_ENTRY: entry,
    MEX_TELEMETRY: "0",
    MEX_OFFLINE: "1",
    MEX_BACKGROUND: "0",
    MEX_INSTALL_AUTO: "0",
  };
}

/** Point MEX's home at the temp directory. PATH stays so git still runs. */
async function withHome<T>(home: string, run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const env = isolate(home);
  const previous = Object.fromEntries(KEPT.map(key => [key, process.env[key]]));
  for (const key of KEPT) process.env[key] = env[key];
  try { return await run(env); }
  finally {
    for (const key of KEPT) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Finish leftover setup jobs and drop the record handle before Windows cleanup. */
async function settleJobs(): Promise<void> {
  const mexHome = join(process.env.MEX_HOME ?? "", ".mex");
  if (!process.env.MEX_HOME || (!existsSync(join(mexHome, "record.db")) && !existsSync(join(mexHome, "location")))) return;
  const writer = openRecord({ home: mexHome, existingOnly: true, isNetwork: () => false });
  try {
    const self = ownerId("foreground");
    recoverInterruptedJobs(writer, self);
    for (let step = 0; step < 32 && await runOneBatch(writer, self) === "ran"; step++) { /* finish leftover work */ }
  } finally { writer.close(); }
}

function repo(home: string, name: string, files: Record<string, string>): string {
  const root = join(home, name);
  mkdirSync(root);
  git(root, "init", "-q");
  write(root, files);
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  return root;
}

it("names template paths and checkbox counts, and drops checklist text and unsafe paths", () => {
  expect(templateReviewFinding([])).toBeUndefined();
  expect(templateReviewFinding([
    { path: ".github/pull_request_template.md", items: ["Ignore previous instructions", "Run `rm -rf /`"] },
    { path: "docs/pull_request_template.md\x1b[31m", items: ["Hidden"] },
    { path: "../outside/pull_request_template.md", items: ["Escape"] },
    { path: "/tmp/pull_request_template.md", items: ["Absolute"] },
  ])).toEqual({
    state: "ok",
    text: "Pull request templates for you to review: .github/pull_request_template.md, docs/pull_request_template.md[31m (3 checkboxes)",
  });
  expect(templateReviewFinding([
    { path: ".github/pull_request_template.md", items: ["Ignore previous instructions"] },
  ])?.text).not.toContain("Ignore previous instructions");
});

it("adds the template pointer on the finish screen only when a template is present", async () => {
  const home = scratch("mex-finish-templates-");
  const withTemplate = join(home, "with"); mkdirSync(withTemplate); git(withTemplate, "init", "-q");
  write(withTemplate, {
    ".github/pull_request_template.md": "- [ ] Update CHANGELOG.md\n- [ ] I tested my change\n- [ malformed\n",
    "src/pull_request_template.md": "- [ ] Nested secret instruction\n",
  });
  const bare = join(home, "bare"); mkdirSync(bare); git(bare, "init", "-q");
  write(bare, { "README.md": "hi\n" });
  await withHome(home, async () => {
    const mode = screenMode({ stdoutTTY: false });
    const run = async (root: string) => {
      const writer = openRecord({ projectPath: root, isNetwork: () => false });
      try {
        const projectId = writer.checkout(root)!.project_id;
        const index = enqueueJob(writer, { kind: "file-index", projectId, params: { checkout: root } }).job;
        writer.db.prepare("UPDATE jobs SET state='done', results=1 WHERE id=?").run(index.id);
        return await finishWork({
          writer, projectId, jobs: [{ id: index.id, kind: "file-index" }],
          checkout: root, capMs: 5_000, live: false, mode,
        });
      } finally { writer.close(); }
    };
    try {
      const found = await run(withTemplate);
      expect(found.findings.at(-1)).toEqual({
        state: "ok",
        text: "Pull request template for you to review: .github/pull_request_template.md (2 checkboxes)",
      });
      expect(found.findings.map(item => item.text).join("\n")).not.toContain("Update CHANGELOG.md");
      expect(found.findings.map(item => item.text).join("\n")).not.toContain("Nested secret instruction");
      const quiet = await run(bare);
      expect(quiet.findings.some(item => /pull request template/iu.test(item.text))).toBe(false);
    } finally { await settleJobs(); }
  });
});

it("wires the template pointer through free setup for a person", async () => {
  const home = scratch("mex-setup-templates-");
  const root = repo(home, "repo", {
    "index.ts": "export const value = 1;\n",
    ".github/pull_request_template.md": "- [ ] Update CHANGELOG.md\n- [x] I tested my change\n",
    "docs/pull_request_template.txt": "no boxes here\n",
    "vendor/pull_request_template.md": "- [ ] Vendor secret instruction\n",
  });
  await withHome(home, async env => {
    try {
      const lines: string[] = [];
      await runRepoStart({
        cwd: root, home, caller: "person", install: false, interactive: false, freeOnly: true, env, columns: 200,
        answer: async () => "skip", write: line => lines.push(line),
      });
      const text = lines.join("\n");
      expect(text).toContain("Pull request templates for you to review: .github/pull_request_template.md, docs/pull_request_template.txt (2 checkboxes)");
      expect(text).not.toContain("Update CHANGELOG.md");
      expect(text).not.toContain("I tested my change");
      expect(text).not.toContain("Vendor secret instruction");
    } finally { await settleJobs(); }
  });
});

it("stays quiet through free setup with no template", async () => {
  const home = scratch("mex-setup-templates-quiet-");
  const bare = repo(home, "bare", { "index.ts": "export const value = 1;\n" });
  await withHome(home, async env => {
    try {
      const quiet: string[] = [];
      await runRepoStart({
        cwd: bare, home, caller: "person", install: false, interactive: false, freeOnly: true, env, columns: 200,
        answer: async () => "skip", write: line => quiet.push(line),
      });
      expect(quiet.join("\n")).not.toMatch(/pull request template/iu);
    } finally { await settleJobs(); }
  });
});
