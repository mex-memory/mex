import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

test("B2 opens MEX, keeps bookmarks signed in across restarts, and rejects a used link", async ({ page, browser }) => {
  const root = mkdtempSync(join(tmpdir(), "mex-machine-hub-e2e-"));
  const env = {
    ...process.env,
    ...isolatedHome(root),
    MEX_BACKGROUND: "",
    MEX_TELEMETRY: "0",
    MEX_OFF: "0",
    DO_NOT_TRACK: "1",
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_GLOBAL: join(root, "empty-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    MEX_HOOK_BINARY: join(root, "missing-evaluator"),
  };
  let hub: Awaited<ReturnType<typeof startHub>> | undefined;

  try {
    writeFileSync(env.GIT_CONFIG_GLOBAL, "");
    registerRepo(root, "alder", env);
    registerRepo(root, "birch", env);
    const port = await freePort();
    hub = await startHub(root, env, port);
    const usedLink = hub.link;
    const origin = new URL(usedLink).origin;
    expect(origin).toBe(`http://127.0.0.1:${port}`);

    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(usedLink);
    const switcher = page.getByRole("button", { name: /^Repo switcher:/u });
    await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
    await expect(page.getByText("· All repos", { exact: true })).toBeVisible();
    await expect(page.getByText("Nothing learned yet.")).toBeVisible();
    await expect(page).toHaveURL(`${origin}/`);
    await switcher.click();
    const repos = page.getByRole("menu");
    await expect(repos.getByRole("menuitem")).toHaveText([/All repos/, "alder", "birch", /Add repo/]);
    await page.keyboard.press("Escape");
    await expect(page.getByText("Running from this terminal. Closing it stops MEX’s page.")).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    await page.setViewportSize({ width: 360, height: 780 });
    await expect(page.getByRole("link", { name: "Home" })).toBeHidden();
    const menu = page.getByRole("button", { name: "Open menu" });
    await menu.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(switcher).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);

    await menu.click();
    await switcher.click();
    await repos.getByRole("menuitem", { name: "birch" }).click();
    await expect(page).toHaveURL(/\/repos\/g-[a-f0-9]{24}$/);
    await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();
    await expect(page.getByText("· birch", { exact: true })).toBeVisible();
    await page.getByText("1 checkout", { exact: true }).click();
    await expect(page.getByText("MEX is on")).toBeVisible();
    const pathFont = await page.getByRole("list", { name: "Checkouts" }).locator("code")
      .evaluate((code) => getComputedStyle(code).fontFamily);
    expect(pathFont).toContain("IBM Plex Mono");
    await page.reload();
    await expect(page.getByText("· birch", { exact: true })).toBeVisible();

    writeFileSync(join(root, "birch", "AGENTS.md"), "# Testing\n\nKeep fixtures local to the feature.\n");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("link", { name: "Knowledge", exact: true }).click();
    const rulesResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/knowledge/rules");
    await page.getByRole("link", { name: "Rule files" }).click();
    expect((await rulesResponse).status()).toBe(200);
    await expect(page.getByText("Rule files haven’t been scanned.")).toBeVisible();
    const refresh = page.getByRole("button", { name: "Refresh" });
    await expect(refresh).toHaveCSS("font-size", "13px");
    await refresh.click();
    await expect(page.getByText("Rule files refreshed.")).toBeVisible();
    await expect(page.getByRole("list", { name: "Rule files" })).toContainText("AGENTS.md");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    await page.getByRole("main").getByRole("link", { name: "Knowledge", exact: true }).click();
    await page.getByRole("button", { name: "Preview brief" }).click();
    const brief = page.getByRole("dialog", { name: "Preview brief" });
    const briefResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/knowledge/brief");
    await brief.getByRole("button", { name: "Preview", exact: true }).click();
    expect((await briefResponse).status()).toBe(424);
    await expect(brief.getByRole("alert")).toHaveText("A brief needs MEX's native check evaluator; reinstall MEX or set MEX_HOOK_BINARY.");
    await expect(brief).toHaveCSS("opacity", "1");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.keyboard.press("Escape");

    await stopHub(hub.child);
    hub = await startHub(root, env, port);
    expect(new URL(hub.link).origin).toBe(origin);
    await page.goto(`${origin}/`);
    await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
    await expect(page.getByText("· All repos", { exact: true })).toBeVisible();
    await expect(page.getByText("Nothing learned yet.")).toBeVisible();
    await expect(switcher).toHaveAccessibleName("Repo switcher: All repos");
    expect(pageErrors).toEqual([]);

    const freshContext = await browser.newContext();
    try {
      const freshPage = await freshContext.newPage();
      await freshPage.goto(usedLink);
      await expect(freshPage.getByRole("heading", { name: "Open MEX from the terminal" })).toBeVisible();
      await expect(freshPage.getByText("That sign-in link was already used or has expired.")).toBeVisible();
      await expect(freshPage).toHaveURL(`${origin}/`);
      expect((await new AxeBuilder({ page: freshPage }).analyze()).violations).toEqual([]);
    } finally {
      await freshContext.close();
    }
  } finally {
    try { if (hub) await stopHub(hub.child); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("reads every main page from a real empty MEX home with no accessibility violations", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "mex-empty-hub-e2e-"));
  const env = {
    ...process.env, ...isolatedHome(root), MEX_BACKGROUND: "", MEX_TELEMETRY: "0", MEX_OFF: "0", DO_NOT_TRACK: "1",
    PATH: join(root, "empty-bin"),
    COPILOT_HOME: join(root, "copilot"), XDG_CONFIG_HOME: join(root, "config"),
  };
  let hub: Awaited<ReturnType<typeof startHub>> | undefined;
  try {
    hub = await startHub(root, env, await freePort());
    const outbound: string[] = [];
    const fonts: string[] = [];
    const origin = new URL(hub.link).origin;
    await page.route("**/*", (route) => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin) {
        outbound.push(request.url());
        return route.abort("internetdisconnected");
      }
      if (request.resourceType() === "font") fonts.push(request.url());
      return route.continue();
    });
    await page.goto(hub.link);
    await expect(page.getByRole("heading", { name: "Teach your coding agents how your team works." })).toBeVisible();
    await expect(page.getByText("Found on this computer:")).toHaveCount(0);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.getByRole("link", { name: "Start setup" }).click();
    await expect(page).toHaveURL(`${origin}/setup/choose`);
    await expect(page.getByRole("heading", { name: "Choose your repos" })).toBeVisible();
    await expect(page.getByText(/No repos from recent sessions yet/)).toBeVisible();
    await expect(page.getByRole("region", { name: "Folder browser" })).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    await page.goto(`${origin}/activity/jobs`);
    await expect(page.getByRole("heading", { name: "Jobs", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByText("No jobs to show.")).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.getByRole("link", { name: "Knowledge", exact: true }).click();
    await page.getByRole("link", { name: "Review", exact: true }).click();
    await expect(page).toHaveURL(`${origin}/knowledge/review`);
    await expect(page.getByRole("heading", { name: "Nothing to review.", exact: true })).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.getByRole("link", { name: "Knowledge", exact: true }).click();
    await expect(page).toHaveURL(`${origin}/knowledge`);
    await expect(page.getByRole("heading", { name: "Knowledge", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByText("Nothing learned yet. Add a note, or let MEX learn from your sessions.")).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    await page.getByRole("link", { name: "Rule files" }).click();
    await expect(page.getByRole("heading", { name: "Rule files", exact: true, level: 1 })).toBeFocused();
    await expect(page.getByText("Register a repo to see its rule files.")).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.getByRole("main").getByRole("link", { name: "Knowledge", exact: true }).click();
    const briefTrigger = page.getByRole("button", { name: "Preview brief" });
    await briefTrigger.click();
    const brief = page.getByRole("dialog", { name: "Preview brief" });
    await expect(brief.getByRole("combobox", { name: "Agent" })).toBeFocused();
    await expect(brief.getByRole("button", { name: "Preview", exact: true })).toHaveAccessibleDescription("Register a repo to preview a brief.");
    await expect(brief).toHaveCSS("opacity", "1");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(briefTrigger).toBeFocused();

    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("link", { name: "Agents", exact: true }).click();
    await expect(page).toHaveURL(`${origin}/settings/agents`);
    const claude = page.getByRole("article", { name: "Claude Code" });
    await expect(claude.getByText("Not found", { exact: true })).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(4);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await claude.getByRole("link", { name: "Details for Claude Code" }).click();
    await expect(page.getByRole("heading", { name: "Claude Code", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByText("No hook error history is recorded.")).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(`${origin}/settings/general`);
    await expect(page.getByText("No registered checkouts.")).toBeVisible();
    await expect(page.getByRole("switch", { name: "Telemetry" })).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByRole("region", { name: "Storage" }).getByText(/record\.db$/)).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    const capture = page.getByRole("switch", { name: "Capture everywhere" });
    await expect(capture).toBeChecked();
    await capture.click();
    await expect(page.getByText("Setting saved", { exact: true })).toBeVisible();
    await expect(capture).not.toBeChecked();
    await page.getByRole("button", { name: "Dismiss settings message" }).click();

    await page.getByRole("button", { name: "Preview uninstall" }).click();
    const uninstall = page.getByRole("dialog", { name: "Uninstall preview" });
    await expect(uninstall.getByText("No recorded installation changes.")).toBeVisible();
    await expect(uninstall.getByText("mex uninstall", { exact: true })).toBeVisible();
    await expect(uninstall).toHaveCSS("opacity", "1");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    expect(outbound).toEqual([]);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    expect(fonts.some(url => /\/assets\/[^/]+-[A-Za-z0-9_-]+\.woff2$/u.test(url))).toBe(true);
  } finally {
    try { if (hub) await stopHub(hub.child); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("R1 R5 R9 finds first-install session repos through the production routes and opens a real junction or link", async ({ page }) => {
  // Keep the disposable repo outside the OS temp directories, which the
  // suggestions intentionally omit. Windows uses a real directory junction.
  const results = fileURLToPath(new URL("../../test-results/", import.meta.url));
  mkdirSync(results, { recursive: true });
  const root = realpathSync(mkdtempSync(join(results, "mex-first-session-")));
  const env = {
    ...streamEnvironment(root), GIT_CEILING_DIRECTORIES: root,
    TMPDIR: join(root, "os-temp"), TEMP: join(root, "os-temp"), TMP: join(root, "os-temp"),
  };
  const repo = join(root, "session-repo");
  const nested = join(repo, "src");
  const alias = join(root, "link-to-repo");
  const transcripts = join(root, "claude", "projects", "opaque-folder");
  const canary = "MEX_FIXTURE_TRANSCRIPT_CONTENT_MUST_STAY_PRIVATE";
  let hub: Awaited<ReturnType<typeof startHub>> | undefined;
  const logs: string[] = [];
  page.on("console", message => logs.push(message.text()));
  try {
    mkdirSync(nested, { recursive: true });
    mkdirSync(env.TMPDIR);
    execFileSync("git", ["-C", repo, "init", "-q"], { env, timeout: 5000, windowsHide: true });
    symlinkSync(repo, alias, process.platform === "win32" ? "junction" : "dir");
    mkdirSync(transcripts, { recursive: true });
    writeFileSync(join(transcripts, "made-up.jsonl"), JSON.stringify({
      type: "user", cwd: nested, entrypoint: "cli", message: { content: canary },
    }) + "\n");
    hub = await startHub(root, env, await freePort());
    for (const stream of [hub.child.stdout, hub.child.stderr]) stream?.on("data", chunk => logs.push(String(chunk)));
    await page.goto(hub.link);
    const suggestions = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/setup/candidates");
    await page.getByRole("link", { name: "Start setup" }).click();
    const response = await suggestions;
    expect(response.status()).toBe(200);
    expect(await response.text()).not.toContain(canary);
    expect(await response.json()).toMatchObject({ candidates: [{ path: repo, agents: [{ agent: "claude-code" }] }] });
    const row = page.getByRole("checkbox", { name: /session-repo.*Claude Code/ });
    await expect(row).toBeVisible();
    await expect(row).not.toBeChecked();
    await page.getByRole("textbox", { name: "Folder path" }).fill(alias);
    await page.getByRole("button", { name: "Add path" }).click();
    await expect(row).toBeChecked();
    expect(logs.join("\n")).not.toContain(canary);
  } finally {
    try { if (hub) await stopHub(hub.child); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("recovers after an interrupted stream and recognizes when the listener stops", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "mex-stream-reconnect-"));
  const env = streamEnvironment(root);
  let hub: Awaited<ReturnType<typeof startHub>> | undefined;
  try {
    hub = await startHub(root, env, await freePort());
    let restored = false;
    let refreshed = 0;
    page.on("request", (request) => {
      if (restored && new URL(request.url()).pathname === "/api/v1/home") refreshed++;
    });
    await page.route("**/api/v1/events", route => restored ? route.continue() : route.fulfill({
      status: 200, contentType: "text/event-stream", body: "retry: 200\n\n",
    }));
    await page.goto(hub.link);
    await expect(page.getByText(/^Reconnecting to MEX…/u)).toBeVisible();

    restored = true;
    await expect.poll(() => refreshed).toBeGreaterThan(0);
    await expect(page.getByText(/^Reconnecting to MEX…/u)).toBeHidden();
    await stopHub(hub.child);
    await expect(page.getByText(/MEX stopped running/u)).toBeVisible({ timeout: 10_000 });
  } finally {
    try { if (hub) await stopHub(hub.child); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("polls a reachable dashboard when only the event stream is blocked", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "mex-stream-blocked-"));
  let hub: Awaited<ReturnType<typeof startHub>> | undefined;
  try {
    hub = await startHub(root, streamEnvironment(root), await freePort());
    await page.route("**/api/v1/events", route => route.abort("blockedbyclient"));
    await page.goto(hub.link);
    await expect(page.getByRole("heading", { name: "Teach your coding agents how your team works." })).toBeVisible();
    await expect(page.getByText(/Live updates are off/iu)).toBeVisible({ timeout: 15_000 });
    const poll = await page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/home" && response.ok());
    expect(poll.status()).toBe(200);
    await expect(page.getByText(/MEX stopped running/u)).toBeHidden();
  } finally {
    try { if (hub) await stopHub(hub.child); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});

function streamEnvironment(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env, ...isolatedHome(root), MEX_BACKGROUND: "", MEX_TELEMETRY: "0", MEX_OFF: "0", MEX_OFFLINE: "1", DO_NOT_TRACK: "1",
  };
}


function isolatedHome(root: string): NodeJS.ProcessEnv {
  return {
    HOME: root, USERPROFILE: root, MEX_HOME: join(root, "home"),
    CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"),
  };
}

function registerRepo(root: string, name: string, env: NodeJS.ProcessEnv) {
  const cwd = join(root, name);
  mkdirSync(cwd);
  const git = (args: string[]) => execFileSync("git", args, { cwd, env, timeout: 5_000, windowsHide: true });
  git(["init", "--quiet"]);
  git(["-c", "user.name=MEX Test", "-c", "user.email=mex@example.test", "-c", "commit.gpgsign=false",
    "commit", "--quiet", "--allow-empty", "-m", `Create ${name}`]);
  execFileSync(process.execPath, [cli, "index", "status", "--json"], { cwd, env, timeout: 10_000, windowsHide: true });
}

async function freePort(): Promise<number> {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const closed = once(listener, "close");
  listener.close();
  await closed;
  return port;
}

async function startHub(root: string, env: NodeJS.ProcessEnv, port: number) {
  const child = spawn(process.execPath, [cli, "hub", "--foreground", "--no-open", "--port", String(port)], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  try {
    return { child, link: await readSignInLink(child) };
  } catch (error) {
    await stopHub(child);
    throw error;
  }
}

function readSignInLink(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "";
    let stderr = "";
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for mex hub.\n${stderr}`)), 10_000);

    function finish(result: string | Error) {
      clearTimeout(timer);
      child.stdout?.off("data", onOutput);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", finish);
      if (result instanceof Error) reject(result);
      else resolve(result);
    }

    function onOutput(chunk: Buffer) {
      output = (output + chunk.toString()).slice(-16_384);
      const link = /http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+(?=\r?\n)/u.exec(output)?.[0];
      if (link) finish(link);
    }

    function onStderr(chunk: Buffer) {
      stderr = (stderr + chunk.toString()).slice(-16_384);
    }

    function onExit(code: number | null, signal: string | null) {
      finish(new Error(`mex hub exited before signing in (${code ?? signal}).\n${stderr}`));
    }

    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", finish);
  });
}

async function stopHub(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit", { signal: AbortSignal.timeout(8_000) });
  const forceStop = setTimeout(() => child.kill("SIGKILL"), 5_000);
  child.kill("SIGTERM");
  try { await exited; }
  finally { clearTimeout(forceStop); }
}
