import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { setCheckoutEnabled } from "../../src/controls/index.js";
import { buildIndex } from "../../src/file-index/build.js";
import { parseEntry, serializeEntry, type KnowledgeEntry } from "../../src/knowledge/entry.js";
import { finishLearnedReview } from "../../src/knowledge/mutations.js";
import { openRecord, projectIdentity } from "../../src/record/index.js";
import { checkoutKey } from "../../src/record/project.js";
import { freePort, isolatedEnv, signIn, stop } from "./live-mex.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const web = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step5/", import.meta.url));
const schema = fileURLToPath(new URL("../../native/record/schema/hooks/", import.meta.url));
const claim = "Validate checkout inputs at the API boundary";
const summary = (page: Page) => page.getByRole("region", { name: "Knowledge status totals" });
const table = (page: Page) => page.getByRole("table", { name: "Items", exact: true });
const panel = (page: Page, title: string) => page.getByRole("region", { name: title, exact: true });

let vite: ViteDevServer | undefined;
let cache: string | undefined;
let origin: string;

test.describe("Items layout", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
  });

  test.beforeAll(async () => {
    cache = mkdtempSync(join(tmpdir(), "mex-items-vite-"));
    vite = await createServer({ root: web, cacheDir: cache, server: {
      host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false,
    } });
    await vite.listen();
    origin = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;
  });

  test.afterAll(async () => {
    try { await vite?.close(); }
    finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
  });

  test("old share links return to Items without calling the retired API", async ({ page }) => {
    const requests: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/api/v1/knowledge/share") requests.push(request.method());
    });
    await page.goto(origin + "/repos/storefront/knowledge/share?fixture=home&item=mx_checkout");
    await expect(page).toHaveURL(origin + "/repos/storefront/knowledge/items?fixture=home");
    await expect(summary(page)).toBeVisible();
    await expect(page.getByRole("link", { name: "Share", exact: true })).toHaveCount(0);
    expect(requests).toEqual([]);
  });

  test("K1–K4 and M7 keep Items keyboard-accessible and readable at phone width in both themes", async ({ page }) => {
    await page.goto(origin + "/knowledge?fixture=home");
    await expect(summary(page)).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Knowledge", exact: true }).getByRole("link", { name: /^Review/ })).toBeVisible();
    const seeRules = page.getByRole("region", { name: "Rules", exact: true }).getByRole("link", { name: /^See all/ });
    await seeRules.focus();
    await page.keyboard.press("Enter");
    const list = table(page);
    await expect(list.getByRole("columnheader")).toHaveText(["Item", "Status", "Who", "Given in 7 days"]);
    const first = list.getByRole("link", { name: claim, exact: true });
    await first.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: claim, exact: true })).toBeFocused();
    await expect(panel(page, claim).getByRole("link", { name: "Share with team" })).toHaveCount(0);
    const status = list.getByRole("row", { name: new RegExp(claim) }).getByText("Up to date", { exact: true });
    await expect(status.locator("svg")).toHaveCount(1);
    await expect(page.getByRole("main")).not.toContainText(/\b(?:lease|verdict|receipt|daemon)\b/i);
    const analyze = () => new AxeBuilder({ page }).include("main").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect((await analyze()).violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })) }))).toEqual([]);

    await page.setViewportSize({ width: 360, height: 800 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.reload();
    await expect(panel(page, claim).getByRole("heading", { name: "Where it came from" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    expect((await analyze()).violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })) }))).toEqual([]);
    await page.setViewportSize({ width: 720, height: 1000 });
    await page.evaluate(() => { document.body.style.zoom = "2"; });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(720);
  });

  test("captures each Items state in light and dark at 1440 and 360 px", async ({ page }) => {
    test.skip(process.env.MEX_STEP5_SCREENSHOTS !== "1", "Enable retained screenshots explicitly.");
    test.setTimeout(60_000);
    mkdirSync(screenshots, { recursive: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      for (const width of [1440, 360]) {
        await page.setViewportSize({ width, height: 1000 });
        const take = (state: string) => page.screenshot({ path: join(screenshots, `items-${state}-${colorScheme}-${width}.png`),
          fullPage: true, animations: "disabled", caret: "hide" });
        await page.goto(origin + "/knowledge?fixture=home");
        await expect(summary(page)).toBeVisible();
        await take("kinds");
        await page.getByText("By area", { exact: true }).click();
        await expect(page.getByRole("heading", { name: "Whole repo", exact: true })).toBeVisible();
        await take("areas");
        await page.getByRole("link", { name: /Forgotten or dropped/ }).click();
        await expect(page.getByRole("table", { name: "Forgotten or dropped items" })).toBeVisible();
        await take("forgotten");
        await page.getByRole("link", { name: "Items", exact: true }).click();
        await page.getByRole("region", { name: "Rules", exact: true }).getByRole("link", { name: /^See all/ }).click();
        await expect(table(page)).toBeVisible();
        await take("list");
        await table(page).getByRole("link", { name: claim, exact: true }).click();
        const detail = panel(page, claim);
        await expect(detail).toBeVisible();
        await take("detail");
        await detail.getByRole("button", { name: "Mark wrong", exact: true }).click();
        await expect(page.getByRole("alertdialog", { name: "Mark this item wrong?" })).toBeVisible();
        await take("mark-wrong");
        await page.keyboard.press("Escape");
        await detail.getByRole("button", { name: "Edit", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "Note text" })).toBeVisible();
        await take("edit");
        await page.goto(origin + "/knowledge?fixture=home");
        await page.getByRole("button", { name: "Add a note" }).click();
        await expect(page.getByRole("dialog", { name: "Add a note" })).toBeVisible();
        await take("add");
      }
    }
  });
});

type Repo = { id: string; path: string };
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-items-live-")));
  const env = isolatedEnv(root);
  const home = join(root, ".mex");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, timeout: 5_000, windowsHide: true });
  const repo = (name: string): Repo => {
    const path = join(root, name);
    mkdirSync(path);
    git(path, "init", "-q", "-b", "main");
    git(path, "config", "user.name", "MEX test");
    git(path, "config", "user.email", "mex@example.test");
    git(path, "commit", "--allow-empty", "-qm", "Start " + name);
    const writer = openRecord({ home });
    try { return { path, id: writer.register(projectIdentity(path)).id }; }
    finally { writer.close(); }
  };
  const command = (repo: Repo, ...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args, "--json"], {
      cwd: repo.path, env, timeout: 12_000, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("mex " + args[0] + " failed: " + (result.stdout || result.stderr).slice(-800));
    return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
  };

  const notes = (repo: Repo) => join(home, "projects", repo.id, "notes");
  const seed = (repo: Repo, id: string, text: string, options: { team?: boolean; mex?: Partial<KnowledgeEntry["mex"]> } = {}) => {
    const value: KnowledgeEntry = {
      text,
      mex: { id, one_line: text, kind: "rule", scope: ["**"], evidence: "person", status: "active",
        source: { type: "person", ref: "mex note 2026-12-11", quote: text }, checks: [], created: "2026-12-11", ...options.mex },
    };
    const path = join(options.team ? join(repo.path, ".mex", "learned", "rule") : notes(repo), id + ".md");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, serializeEntry(value));
    if (options.team) {
      git(repo.path, "add", "--", ".mex/learned");
      git(repo.path, "commit", "-qm", "Add a team rule");
    }
    return path;
  };
  const withRecord = <T,>(fn: (writer: ReturnType<typeof openRecord>) => T) => {
    const writer = openRecord({ home });
    try { return fn(writer); }
    finally { writer.close(); }
  };
  const openHooks = () => withRecord(writer => {
    const hooks = new DatabaseSync(writer.location.hooks);
    if (!hooks.prepare("SELECT 1 FROM sqlite_master WHERE name='deliveries'").get()) {
      for (const name of readdirSync(schema).filter(name => name.endsWith(".sql")).sort()) {
        hooks.exec(readFileSync(join(schema, name), "utf8"));
        hooks.exec(`PRAGMA user_version=${Number(name.slice(0, 4))}`);
      }
      hooks.exec("PRAGMA journal_mode=WAL");
    }
    return hooks;
  });
  let child: ChildProcess | undefined;
  return {
    repo, command, notes, seed, withRecord, openHooks, home,
    setup: (repo: Repo) => execFileSync(process.execPath, [cli, "setup", "--terminal"], {
      cwd: repo.path, env: { ...env, MEX_INSTALL_AUTO: "0" }, timeout: 45_000, stdio: "pipe", windowsHide: true,
    }),
    start: async (page: Page, repo: Repo) => {
      child = spawn(process.execPath, [cli, "hub", "--foreground", "--no-open", "--port", String(await freePort())], {
        cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
      const link = await signIn(child);
      await page.goto(link);
      await expect(page.getByRole("link", { name: "Knowledge", exact: true }).first()).toBeVisible();
      const base = new URL(link).origin + "/repos/" + repo.id + "/knowledge";
      await page.goto(base);
      await expect(page.getByRole("heading", { name: "Knowledge", exact: true })).toBeVisible();
      return base;
    },
    close: async () => {
      try { if (child) await stop(child); }
      finally { rmSync(root, { recursive: true, force: true }); }
    },
  };
}

function comparableEntry(path: string) {
  const { mex: { id: _id, source: { ref, ...source }, ...mex }, text } = parseEntry(readFileSync(path, "utf8"));
  // The two entry points execute at different instants. Compare their UTC day
  // and the entry content, leaving stable IDs to the callers that already know them.
  return { mex: { ...mex, source: { ...source, ref: ref.replace(/T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u, "") } }, text };
}

async function saveEdit(page: Page, text: string, oneLine: string) {
  await page.getByRole("textbox", { name: "Note text" }).fill(text);
  await page.getByRole("textbox", { name: "One-line summary" }).fill(oneLine);
  await page.getByRole("button", { name: "Save", exact: true }).click();
}

test("scrolling the Knowledge list keeps a stable page and a readable panel for suggestions and saved rules", async ({ page }) => {
  const f = fixture();
  try {
    const repo = f.repo("one-result");
    const suggestion = "Keep the component API consistent with the other adapters by returning an element directly and letting the renderer handle its children.";
    const saved = "Validate inputs before rendering.";
    const body = "Check the existing adapters and verify the renderer against the integration tests. ".repeat(8);
    f.seed(repo, "mx_deep" + "a".repeat(32), body, { mex: {
      one_line: suggestion, status: "proposed", evidence: "review",
      source: { type: "review", producer: "learn-deeper", ref: "https://github.com/example/repo/pull/42", quote: suggestion },
    } });
    f.seed(repo, "mx_saved" + "b".repeat(32), body, { mex: { one_line: saved } });
    await page.setViewportSize({ width: 1366, height: 680 });
    const base = await f.start(page, repo);
    for (const [title, query] of [[suggestion, "status=proposed"], [saved, "view=list"]] as const) {
      await page.goto(base + "/items?" + query);
      await table(page).getByRole("link", { name: title, exact: true }).click();
      const detail = panel(page, title);
      const reader = detail.getByRole("group", { name: "Read item" });
      const edit = detail.getByRole("button", { name: "Edit", exact: true });
      await expect(edit).toBeInViewport({ ratio: 1 });
      await page.evaluate(async () => { await document.fonts.ready; window.scrollTo(0, 0); });
      const bounds = () => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
      const extent = await bounds();
      expect(extent).toBeGreaterThan(120);
      await table(page).hover();
      await page.mouse.wheel(0, 120);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(119);
      await expect(edit).toBeInViewport({ ratio: 1 });
      expect(await bounds()).toBe(extent);
      expect(await reader.evaluate(el => el.scrollTop)).toBe(0);
      await reader.evaluate(el => { el.scrollTop = 80; });
      await page.mouse.wheel(0, -120);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      expect(await reader.evaluate(el => el.scrollTop)).toBe(80);
      expect(await bounds()).toBe(extent);
      await expect(edit).toBeInViewport({ ratio: 1 });
    }
  } finally { await f.close(); }
});

// Live saves finish after the worker writes and the hub refreshes the checkout.
// Give those assertions the same budget as the equivalent CLI command.
const afterWrite = { timeout: 12_000 };

test("G1, G3, G4 and G6 save and forget like the terminal and refresh two open tabs", async ({ page, context }) => {
  test.setTimeout(45_000);
  const f = fixture();
  try {
    const browserRepo = f.repo("browser-repo"), terminalRepo = f.repo("terminal-repo");
    const base = await f.start(page, browserRepo);
    const second = await context.newPage();
    await second.goto(base + "?view=list");

    const text = "Review decoder changes against the request fixtures.";
    await page.getByRole("button", { name: "Add a note" }).first().click();
    const add = page.getByRole("dialog", { name: "Add a note" });
    await add.getByRole("textbox", { name: "What should mex remember?" }).fill(text);
    await add.getByRole("button", { name: "Save note" }).click();
    await expect(panel(page, text)).toBeVisible(afterWrite);
    await expect(table(second).getByRole("link", { name: text })).toBeVisible(afterWrite);
    const saved = readdirSync(f.notes(browserRepo)).find(name => name.endsWith(".md"))!;
    const file = join(f.notes(browserRepo), saved);
    const id = saved.slice(0, -3);
    const terminalNote = f.command(terminalRepo, "note", text);
    const terminalFile = join(f.notes(terminalRepo), terminalNote.entry.mex.id + ".md");
    expect(comparableEntry(file)).toEqual(comparableEntry(terminalFile));

    await panel(page, text).getByRole("button", { name: "Edit" }).click();
    const changed = "The terminal revised the decoder claim.";
    f.command(browserRepo, "edit", id, changed, "--one-line", changed);
    await expect(page.getByText("This item changed while you were editing.", { exact: false })).toBeVisible();
    const edited = "Run the decoder fixtures before publishing changes.";
    await saveEdit(page, edited, edited);
    const conflict = page.getByRole("dialog", { name: "This item changed since you opened it" });
    await expect(conflict.getByRole("button", { name: "Reload" })).toBeVisible();
    await conflict.getByRole("button", { name: "Keep mine" }).click();
    await expect(panel(page, edited).getByText("Saved", { exact: true })).toBeVisible(afterWrite);
    f.command(terminalRepo, "edit", terminalNote.entry.mex.id, edited, "--one-line", edited);
    expect(comparableEntry(file)).toEqual(comparableEntry(terminalFile));
    await expect(table(second).getByRole("link", { name: edited })).toBeVisible(afterWrite);

    await panel(page, edited).getByRole("button", { name: "Forget" }).click();
    const forget = page.getByRole("alertdialog", { name: "Forget this note?" });
    const reason = "The decoder is being replaced.";
    await forget.getByRole("textbox", { name: /Reason/ }).fill(reason);
    await forget.getByRole("button", { name: "Forget" }).click();
    await expect(table(second).getByRole("link", { name: edited })).toHaveCount(0, afterWrite);
    const marker = f.command(terminalRepo, "forget", terminalNote.entry.mex.id, reason);
    const savedMarker = f.withRecord(writer => JSON.parse(writer.setting(browserRepo.id, "knowledge.retired." + id)!));
    expect(savedMarker).toEqual({ id, retired: marker.retired, claim_hash: marker.claim_hash });
    await page.goto(base);
    await page.getByRole("link", { name: /Forgotten or dropped/ }).click();
    await expect(page.getByRole("table", { name: "Forgotten or dropped items" })).toContainText(reason);
    await expect(page.getByRole("table", { name: "Forgotten or dropped items" })).toContainText(edited);
  } finally { await f.close(); }
});

test("G1 previews team edits and wrong reports, then saves the same bytes as the terminal", async ({ page }) => {
  test.setTimeout(40_000);
  const f = fixture();
  try {
    const browserRepo = f.repo("browser-team"), terminalRepo = f.repo("terminal-team");
    const id = "mx_teamitem";
    const text = "Move decoding into the shared request adapter.";
    const browserFile = f.seed(browserRepo, id, text, { team: true });
    const terminalFile = f.seed(terminalRepo, id, text, { team: true });
    const hooks = f.openHooks();
    try {
      for (const repo of [browserRepo, terminalRepo]) {
        const session = "wrong-" + repo.id;
        const at = new Date().toISOString();
        // Hooks record the checkout key MEX compares, lowercased on Windows.
        const checkout = checkoutKey(repo.path);
        hooks.prepare("INSERT INTO sessions VALUES(?,'codex',?,?,?,?,0)").run(session, repo.id, checkout, at, at);
        hooks.prepare("INSERT INTO epochs(session_id,agent_id,epoch,started_at) VALUES(?,'codex',0,?)").run(session, at);
        hooks.prepare(`INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action,project_id,checkout,detail)
          VALUES(?,?,'codex',0,?,'read',?,'full',10,'given',?,?,?)`)
          .run(session, session, at, id, repo.id, checkout, JSON.stringify({
            version: 1, branch: "refs/heads/main", head: "a".repeat(40), entry_hash: "the old rule", verdict: "unknown", inputs_hash: "",
          }));
      }
    } finally { hooks.close(); }
    const base = await f.start(page, browserRepo);
    await page.goto(base + "/items/" + encodeURIComponent(browserRepo.id + ":team:" + id));
    const old = readFileSync(browserFile);
    await panel(page, text).getByRole("button", { name: "Edit" }).click();
    const edited = "Decode requests in the public adapter.";
    await saveEdit(page, edited, edited);
    const editReview = page.getByRole("alertdialog", { name: "Review changes to team note" });
    await expect(editReview.getByRole("region", { name: "File diff" })).toContainText(edited);
    expect(readFileSync(browserFile)).toEqual(old);
    await editReview.getByRole("button", { name: "Confirm" }).click();
    await expect(panel(page, edited)).toBeVisible(afterWrite);
    const preview = f.command(terminalRepo, "edit", id, edited, "--one-line", edited);
    f.command(terminalRepo, "edit", id, edited, "--one-line", edited, "--apply", "--expect", preview.preview.revision);
    expect(comparableEntry(browserFile)).toEqual(comparableEntry(terminalFile));

    await panel(page, edited).getByRole("button", { name: "Mark wrong" }).click();
    const wrong = page.getByRole("alertdialog", { name: "Mark this item wrong?" });
    await expect(wrong.getByRole("button", { name: "Review changes" })).toHaveAccessibleDescription(/Choose one/);
    await wrong.getByRole("radio", { name: /Always wrong/ }).check();
    const reason = "The adapter accepts already-decoded requests.";
    await wrong.getByRole("textbox", { name: "Reason" }).fill(reason);
    await wrong.getByRole("button", { name: "Review changes" }).click();
    const retirement = page.getByRole("alertdialog", { name: "Review retirement" });
    await expect(retirement.getByRole("region", { name: "File diff" })).toContainText(reason);
    expect(parseEntry(readFileSync(browserFile, "utf8")).mex.status).toBe("active");
    await retirement.getByRole("button", { name: "Confirm" }).click();
    await expect(panel(page, edited)).toHaveCount(0, afterWrite);
    const retirePreview = f.command(terminalRepo, "wrong", id, reason, "--all-along");
    f.command(terminalRepo, "wrong", id, reason, "--all-along", "--apply", "--expect", retirePreview.preview.revision);
    expect(comparableEntry(browserFile)).toEqual(comparableEntry(terminalFile));
    for (const repo of [browserRepo, terminalRepo]) {
      expect(f.command(repo, "report").advisories).toEqual([
        expect.objectContaining({ entry: id, origin: { kind: "wrong-all-along", evidence: "person-confirmed" } }),
      ]);
    }
  } finally { await f.close(); }
});

test("G1 makes a trial permanent through the same mutation as the terminal review list", async ({ page }) => {
  const f = fixture();
  try {
    const browserRepo = f.repo("browser-trial"), terminalRepo = f.repo("terminal-trial");
    const id = "mx_trialitem";
    const text = "Prefer the stable request fixture in decoder tests.";
    const mex: Partial<KnowledgeEntry["mex"]> = { source: { type: "review", ref: "https://github.com/acme/api/pull/32",
      producer: "learn-deeper", label: "Learned, trial. From code review", quote: "Prefer the stable request fixture." }, evidence: "review" };
    const browserFile = f.seed(browserRepo, id, text, { mex });
    const terminalFile = f.seed(terminalRepo, id, text, { mex });
    const base = await f.start(page, browserRepo);
    await page.goto(base + "/items/" + encodeURIComponent(browserRepo.id + ":onlyYou:" + id));
    await expect(panel(page, text).getByRole("link", { name: "Open source" })).toHaveAttribute("href", mex.source!.ref);
    await expect(panel(page, text).getByRole("link", { name: "Share with team" })).toHaveCount(0);
    await panel(page, text).getByRole("button", { name: "Make permanent" }).click();
    await expect(panel(page, text).getByText("Made permanent")).toBeVisible(afterWrite);
    finishLearnedReview("test-run", terminalRepo.id, [{ id, raw: readFileSync(terminalFile, "utf8"), decision: "keep", support: 1 }],
      { home: f.home, projectPath: terminalRepo.path });
    expect(readFileSync(browserFile)).toEqual(readFileSync(terminalFile));
    const values = f.withRecord(writer => [browserRepo, terminalRepo].map(repo => writer.setting(repo.id, "learning.deep.trial." + id)));
    expect(values).toEqual(["permanent", "permanent"]);
    await expect(panel(page, text).getByRole("link", { name: "Share with team" })).toHaveCount(0);
  } finally { await f.close(); }
});

test("personal edits replace old checks and recover an older scoped note without changing its history", async ({ page }) => {
  test.skip(!process.env.MEX_HOOK_BINARY, "Set MEX_HOOK_BINARY to the local native evaluator.");
  test.setTimeout(100_000);
  const f = fixture();
  try {
    const repo = f.repo("edited-check");
    const id = "mx_deep" + "b".repeat(32);
    const text = "Keep JSX components returning elements directly.";
    mkdirSync(join(repo.path, "src/jsx"), { recursive: true });
    writeFileSync(join(repo.path, "src/jsx/index.ts"), "export const render = () => 'jsx';\n");
    writeFileSync(join(repo.path, "package.json"), '{"scripts":{"test":"node --test","lint":"eslint ."}}\n');
    const directory = f.withRecord(writer => {
      setCheckoutEnabled(writer, repo.path, true);
      return writer.location.directory;
    });
    await buildIndex({ root: repo.path, projectId: repo.id, recordDirectory: directory, workers: 0 });
    const file = f.seed(repo, id, text, { mex: {
      scope: ["src/jsx/**"], source: { type: "person", ref: "mex edit 2026-12-14T00:00:00.000Z", quote: text },
    } });
    const saved = () => parseEntry(readFileSync(file, "utf8"));
    const before = saved();
    const base = await f.start(page, repo);
    await page.goto(base + "/items/" + encodeURIComponent(repo.id + ":onlyYou:" + id));
    const original = panel(page, text);
    await expect(original.getByText("No code check", { exact: true })).toBeVisible();
    expect(saved()).toEqual(before);
    await original.getByRole("button", { name: "Find checks" }).click();
    await expect(original.getByText("Code check added")).toBeVisible(afterWrite);
    const recovered = saved();
    expect(recovered.mex.checks).toMatchObject([{ kind: "scope", role: "supporting", target: { glob: "src/jsx/**" } }]);
    expect({ ...recovered, mex: { ...recovered.mex, checks: [] } }).toEqual(before);
    await expect(original.getByText(/only checks whether files match this path/)).toBeVisible();
    await expect(original.getByText("Limited check", { exact: true }).first()).toBeVisible();
    await expect(original.getByText("Up to date", { exact: true })).toHaveCount(0);
    await page.reload();
    await expect(original.getByRole("button", { name: "Check now" })).toBeVisible();
    await original.getByRole("button", { name: "Edit", exact: true }).click();
    const revised = "Run npm test after changing components.";
    await saveEdit(page, revised, revised);
    const updated = panel(page, revised);
    await expect(updated.getByText("Saved", { exact: true })).toBeVisible(afterWrite);
    expect(saved().mex.checks).toMatchObject([{ kind: "key", role: "supporting", target: { file: "package.json", pointer: "/scripts/test" } }]);
    await expect(updated.getByText(/Last checked/).first()).toBeVisible();
    await expect(updated.getByText(/only checks whether/)).toHaveCount(0);
    await page.reload();
    await expect(updated.getByText("Limited check", { exact: true }).first()).toBeVisible();
    await expect(updated.getByText("The references still match. These checks can’t confirm the full claim.", { exact: true })).toBeVisible();
    await expect(updated.getByText("Up to date", { exact: true })).toHaveCount(0);
    const terminal = "Run npm run lint after changing components.";
    f.command(repo, "edit", id, terminal, "--one-line", terminal);
    expect(saved().mex.checks).toMatchObject([{ kind: "key", role: "supporting", target: { file: "package.json", pointer: "/scripts/lint" } }]);
    await page.reload();
    await expect(panel(page, terminal).getByText(/Last checked/).first()).toBeVisible();
    await expect(panel(page, terminal).getByRole("button", { name: "Check now" })).toBeVisible();
    await expect(panel(page, terminal).getByText("Limited check", { exact: true }).first()).toBeVisible();
    await expect(panel(page, terminal).getByText("The references still match. These checks can’t confirm the full claim.", { exact: true })).toBeVisible();
    await expect(panel(page, terminal).getByText("Up to date", { exact: true })).toHaveCount(0);
    await expect(panel(page, terminal).getByText(/only checks whether/)).toHaveCount(0);
  } finally { await f.close(); }
});

test("an open Knowledge page picks up setup checks without a click or an agent session", async ({ page }) => {
  test.skip(!process.env.MEX_HOOK_BINARY, "Set MEX_HOOK_BINARY to the local native evaluator.");
  test.setTimeout(100_000);
  const f = fixture();
  try {
    const repo = f.repo("first-check");
    const text = "The package declares strict request handling.";
    const id = "mx_checkitem";
    writeFileSync(join(repo.path, "package.json"), '{"mode":"soft","scripts":{"test":"node --test"}}\n');
    f.seed(repo, id, text, { mex: { checks: [
      { kind: "key", role: "complete", target: { file: "package.json", pointer: "/mode" }, saw: { value: "strict" }, files: {} },
    ] } });
    const base = await f.start(page, repo);
    await page.goto(base + "/items/" + encodeURIComponent(repo.id + ":onlyYou:" + id));
    const detail = panel(page, text);
    await expect(detail.getByText("Not checked", { exact: true }).first()).toBeVisible();
    expect(existsSync(join(f.home, "hooks.db"))).toBe(false);
    f.setup(repo);
    await expect(detail.getByText("Out of date", { exact: true }).first()).toBeVisible({ timeout: 35_000 });
    await expect(table(page).getByRole("row", { name: /Tests: npm run test/u })).toContainText("Up to date", { timeout: 10_000 });
    await expect(detail.getByRole("button", { name: "Check now" })).toBeVisible();
  } finally { await f.close(); }
});

test("G1 reruns recorded checks without AI and saves the same status as mex check", async ({ page }) => {
  test.skip(!process.env.MEX_HOOK_BINARY, "Set MEX_HOOK_BINARY to the local native evaluator.");
  const f = fixture();
  try {
    const browserRepo = f.repo("browser-check"), terminalRepo = f.repo("terminal-check");
    const id = "mx_checkitem", text = "The package declares strict request handling.";
    const mex: Partial<KnowledgeEntry["mex"]> = { checks: [
      { kind: "key", role: "complete", target: { file: "package.json", pointer: "/mode" }, saw: { value: "strict" }, files: {} },
    ] };
    for (const repo of [browserRepo, terminalRepo]) {
      writeFileSync(join(repo.path, "package.json"), '{"mode":"soft"}\n');
      f.seed(repo, id, text, { mex });
    }
    const base = await f.start(page, browserRepo);
    await page.goto(base + "/items/" + encodeURIComponent(browserRepo.id + ":onlyYou:" + id));
    await expect(panel(page, text).getByText("Not checked", { exact: true }).first()).toBeVisible();
    // Viewing the item is read-only, even before the first agent session.
    expect(existsSync(join(f.home, "hooks.db"))).toBe(false);
    await panel(page, text).getByRole("button", { name: "Check now" }).click();
    await expect(panel(page, text).getByText("Check finished")).toBeVisible(afterWrite);
    await expect(panel(page, text).getByText("Out of date", { exact: true }).first()).toBeVisible();
    await expect(panel(page, text).getByText(/couldn’t save it/)).toHaveCount(0);
    await page.reload();
    await expect(panel(page, text).getByText("Out of date", { exact: true }).first()).toBeVisible();
    await expect(table(page).getByText("Out of date", { exact: true })).toBeVisible();
    const result = f.command(terminalRepo, "check");
    expect(result.entries.find((item: { id: string }) => item.id === id)?.verdict).toBe("broken");
    const db = f.openHooks();
    try {
      expect(db.prepare("SELECT project_id,verdict FROM verdicts WHERE entry_id=? ORDER BY project_id").all(id))
        .toEqual([browserRepo.id, terminalRepo.id].sort().map(project_id => ({ project_id, verdict: "broken" })));
    } finally { db.close(); }
  } finally { await f.close(); }
});
