import { AxeBuilder } from "@axe-core/playwright";
import {
  MachineSetupCandidatesSchema, MachineSetupFoldersRequestSchema, MachineSetupFoldersSchema,
  MachineSetupPathRequestSchema, MachineSetupPathSchema, MachineSetupStartRequestSchema, MachineSetupStartSchema,
  type MachinePickFolder, type MachineSetupFolder, type MachineSetupStartRequest,
} from "@mex/hub-contracts/machine";
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const webRoot = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step3/", import.meta.url));
const choose = "/setup/choose";
const title = "Choose repositories";
const pathBox = (page: Page) => page.getByRole("textbox", { name: "Folder path" });
const browser = (page: Page) => page.getByRole("region", { name: "Folder browser" });
const browse = (page: Page) => page.getByRole("button", { name: "Browse…" });
const primary = (page: Page) => page.getByRole("button", { name: /^(?:Continue|Starting…)$/u });
const work = "D:\\work";
const drive = "D:\\";
const noGit = "Needs a git repo for Deep analysis. You can still add this folder.";
const noHome = "Your home folder can't be set up. Pick a project folder inside it.";
const canary = "\\\\wsl$\\Ubuntu\\home\\you\\" + "long-folder\\".repeat(29) + "web";
const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

function folder(path: string, options: Partial<MachineSetupFolder> = {}): MachineSetupFolder {
  return { path, displayPath: path, name: path.split("\\").at(-1) || path, git: true, canOpen: true, canAdd: true, status: "new", ...options };
}

const api = folder(work + "\\acme-api", { name: "acme/api" });
const web = folder(work + "\\acme-web", { name: "acme/web" });
const notes = folder("D:\\notes", { git: false, reason: noGit });
const billing = folder(work + "\\billing-service");
const home = folder("C:\\Users\\you", { name: "C:\\Users\\you", canAdd: false, git: false, reason: noHome });
const old = folder(work + "\\old-site", { name: "acme/old-site", canAdd: false, status: "setUp" });
const root = folder(drive, { canAdd: false, git: false, reason: "A drive root can't be set up. Pick a project folder inside it." });
const parent = folder(work, { git: false, reason: noGit });
const scratch = folder(work + "\\scratch", { git: false, reason: noGit });
const denied = folder(work + "\\client-x", { canOpen: false, canAdd: false, git: false, reason: "Can't open: access is denied" });
const candidates = MachineSetupCandidatesSchema.parse({ candidates: [
  { ...api, agents: [{ agent: "claude-code", lastAt: ago(0) }] },
  { ...web, agents: [{ agent: "codex", lastAt: ago(2) }] },
  { ...notes, agents: [] }, { ...old, agents: [] }, { ...home, agents: [] },
] });
const empty = { current: null, crumbs: [], folders: [], next: null };
const csrf = "fixture-write-proof";

let dev: ViteDevServer;
let cache: string;
let origin: string;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step3-vite-"));
  dev = await createServer({ root: webRoot, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false } });
  await dev.listen();
  origin = `http://127.0.0.1:${(dev.httpServer!.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

async function fixtures(page: Page, options: {
  fresh?: boolean; slow?: boolean; reject?: boolean; mixed?: boolean; populated?: boolean; pick?: () => MachinePickFolder;
} = {}) {
  await page.addInitScript(() => {
    class FixtureEvents extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("heartbeat")));
      }
      close() {}
    }
    Object.defineProperty(window, "EventSource", { value: FixtureEvents });
  });
  const starts: MachineSetupStartRequest[] = [];
  const out: string[] = [];
  const rejected = new Map<string, number>();
  const project = {
    id: "g-" + "1".repeat(24), name: "Old site", kind: "git", shared: false, provisional: null,
    checkouts: [{ path: old.path, offUntil: null, state: "on", exists: true }],
  };
  page.on("request", request => { if (new URL(request.url()).origin !== origin) out.push(request.url()); });
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice("/api/v1/".length);
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === "setup/candidates" || path.startsWith("setup/") && request.method() === "POST") expect(request.headers()["x-mex-csrf"]).toBe(csrf);
    switch (path) {
      case "session/bootstrap": return route.fulfill({ status: 201, json: { csrfToken: csrf, expiresAt: ago(-14) } });
      case "session": return json({ csrfToken: csrf, expiresAt: ago(-14) });
      case "session/heartbeat": return route.fulfill({ status: 204 });
      case "projects": return json({ projects: options.populated ? [project] : [] });
      case "agents": return json({ agents: [] });
      case "setup/runs": return json({ runs: [] });
      case "review": return json({ total: 0, byRepo: {} });
      case "jobs": return json([]);
      case "home": return json({});
      case "setup": return json({ repos: [], repo: null });
      case "setup/candidates": return json({ candidates: options.fresh ? [] : candidates.candidates, nativePicker: !!options.pick });
      case "setup/pick-folder":
        expect(request.method()).toBe("POST");
        expect(request.postDataJSON()).toEqual({});
        return json(options.pick?.() ?? { status: "unavailable" });
      case "setup/check-path": {
        const { path } = MachineSetupPathRequestSchema.parse(request.postDataJSON());
        const picked = [api, web, home, old, billing, notes, folder(canary), scratch].find(row => row.path === path)
          ?? (path === api.path.toUpperCase() ? api : undefined);
        return json(MachineSetupPathSchema.parse(picked ? { folder: picked, problem: picked.reason } : { problem: "Can't open: the folder wasn't found." }));
      }
      case "setup/folders": {
        const { path, after } = MachineSetupFoldersRequestSchema.parse(request.postDataJSON());
        if (path === null) return json(MachineSetupFoldersSchema.parse({ ...empty, folders: [root, home] }));
        if (options.slow && path === drive && !rejected.has(path)) {
          rejected.set(path, 1);
          return json(MachineSetupFoldersSchema.parse({ ...empty, problem: { message: "This drive is slow to answer", retry: true } }));
        }
        const crumbs = [{ name: drive, path: drive }, ...(path === work ? [{ name: "work", path: work }] : [])];
        const listing = path === work
          ? { current: parent, crumbs, folders: after ? [folder(work + "\\z-next")] : [{ ...api, name: "acme-api" }, billing, scratch, denied], next: after ? null : "page-2" }
          : { current: root, crumbs, folders: [parent], next: null };
        return json(MachineSetupFoldersSchema.parse(listing));
      }
      case "setup/start": {
        const request = MachineSetupStartRequestSchema.parse(route.request().postDataJSON());
        starts.push(request);
        if (options.reject && starts.length === 1) return route.abort("failed");
        return json(MachineSetupStartSchema.parse({ repos: request.repos.map(({ path }, index) =>
          options.mixed && index === 1 ? { path, outcome: "refused", reason: "This folder moved. Find it again." } : { path, outcome: "queued", runId: "fixture-run" },
        ) }));
      }
      default: return route.fulfill({ status: 404 });
    }
  });
  return { starts, out };
}

async function open(page: Page, path = choose) {
  await page.goto(origin + path);
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
}

async function scan(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })) }))).toEqual([]);
}

async function screenshot(page: Page, name: string) {
  if (process.env.MEX_STEP3_SCREENSHOTS !== "1") return;
  await page.evaluate(() => document.fonts.load("600 16px \"IBM Plex Mono\"").then(() => document.fonts.ready).then(() => undefined));
  await page.screenshot({ path: join(screenshots, "choose-" + name + ".png"), fullPage: true, animations: "disabled", caret: "hide" });
}

async function checkRepo(page: Page, name: string) {
  await page.getByRole("checkbox", { name: new RegExp(name) }).check();
}

for (const width of [1440, 360]) {
  for (const color of ["light", "dark"] as const) {
    test(`K1 K3 D7 renders ${color} at ${width}px with accessible rows, focus and no horizontal scroll`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(value => localStorage.setItem("mex-hub-theme", value), color);
      await page.emulateMedia({ colorScheme: color, reducedMotion: "reduce" });
      const { out } = await fixtures(page);
      await open(page);
      await checkRepo(page, "acme/api");
      await checkRepo(page, "acme/web");
      await expect(page.getByText("Already set up")).toBeVisible();
      await expect(page.getByRole("checkbox", { name: /home folder can't be set up/ })).toBeDisabled();
      await expect(page.getByRole("heading", { name: "Recent repositories" })).toBeVisible();
      await expect(page.getByText(/used with Claude Code today/)).toBeVisible();
      await expect(page.getByText(/used with Codex 2 days ago/)).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-theme", color);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await scan(page);
      await screenshot(page, `${width}-${color}`);
      if (color === "light") await page.getByRole("button", { name: /Theme: Light/ }).click();
      if (color === "light") await page.getByRole("button", { name: /Theme: System/ }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await page.setViewportSize({ width: 720, height: 500 });
      await page.evaluate(() => { document.body.style.zoom = "2"; });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(720);
      expect(await browse(page).evaluate(button => parseFloat(getComputedStyle(button).transitionDuration))).toBeLessThan(0.001);
      expect(out).toEqual([]);
    });
  }
}

test("native Browse preserves the form on cancel and checks each pick before adding it once", async ({ page }) => {
  const replies: MachinePickFolder[] = [
    { status: "cancelled" }, { status: "picked", path: home.path }, { status: "picked", path: api.path.toUpperCase() },
    { status: "picked", path: api.path }, { status: "picked", path: billing.path },
  ];
  const { starts, out } = await fixtures(page, { pick: () => replies.shift()! });
  await open(page);
  await checkRepo(page, "acme/web");
  await pathBox(page).fill("unfinished");
  await browse(page).focus();
  await page.keyboard.press("Enter");
  await expect(browse(page)).toBeEnabled();
  await expect(browse(page)).toBeFocused();
  await expect(pathBox(page)).toHaveValue("unfinished");
  await expect(page.getByText("1 selected")).toBeVisible();
  await browse(page).click();
  await expect(page.getByRole("status").filter({ hasText: noHome })).toBeVisible();
  await expect(page.getByText("1 selected")).toBeVisible();
  for (let i = 0; i < 2; i++) {
    await browse(page).click();
    await expect(browse(page)).toBeEnabled();
    await expect(page.getByRole("checkbox", { name: /acme\/api/ })).toBeChecked();
    await expect(page.getByText("2 selected")).toBeVisible();
  }
  await browse(page).click();
  await expect(page.getByRole("checkbox", { name: /billing-service/ })).toBeChecked();
  await expect(page.getByText("3 selected")).toBeVisible();
  await expect(browser(page)).toHaveCount(0);
  await expect(primary(page)).toBeEnabled();
  expect(replies).toHaveLength(0);
  expect(starts).toEqual([]);
  expect(out).toEqual([]);
});

test("a hard-to-find native dialog never traps the user or adds a late selection", async ({ page }) => {
  const { starts } = await fixtures(page, { pick: () => ({ status: "picked", path: billing.path }) });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/setup/pick-folder", async route => {
    await held;
    await route.fulfill({ json: { status: "picked", path: api.path } });
  }, { times: 1 });
  await open(page);
  await checkRepo(page, "acme/web");
  await pathBox(page).fill("unfinished");
  await browse(page).click();
  const fallback = page.getByRole("button", { name: "Browse in this tab instead" });
  await expect(page.getByRole("button", { name: "Opening…" })).toBeVisible();
  await expect(fallback).toHaveCount(0);
  await expect(page.getByText(/Can’t see the folder window/)).toBeVisible({ timeout: 10_000 });
  await fallback.click();
  await expect(fallback).toHaveCount(0);
  await expect(browser(page)).toBeVisible();
  release();
  await expect(pathBox(page)).toBeEnabled();
  await expect(pathBox(page)).toHaveValue("unfinished");
  await expect(primary(page)).toBeEnabled();
  await expect(page.getByRole("checkbox", { name: /acme\/api/ })).not.toBeChecked();
  await expect(page.getByText("1 selected")).toBeVisible();
  await browse(page).click();
  await expect(page.getByRole("checkbox", { name: /billing-service/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /acme\/api/ })).not.toBeChecked();
  await expect(pathBox(page)).toHaveValue("unfinished");
  await expect(browser(page)).toHaveCount(0);
  expect(starts).toEqual([]);
});

test("Browse retries the system picker after a failed request, busy dialog or unavailable picker", async ({ page }) => {
  const replies: MachinePickFolder[] = [
    { status: "busy" }, { status: "unavailable" }, { status: "cancelled" }, { status: "picked", path: billing.path },
  ];
  const { starts } = await fixtures(page, { fresh: true, pick: () => replies.shift()! });
  await page.route("**/setup/pick-folder", route => route.abort(), { times: 1 });
  let checks = 0;
  page.on("request", req => { if (req.url().endsWith("/setup/check-path")) checks++; });
  await open(page);
  await pathBox(page).fill("unfinished");
  for (const message of [/open the folder window/, /already open/, /open the folder window/]) {
    await browse(page).click();
    await expect(page.getByRole("status").filter({ hasText: message })).toBeVisible();
    await expect(browser(page)).toBeVisible();
    await expect(browse(page)).not.toHaveAttribute("aria-expanded");
    await expect(primary(page)).toBeDisabled();
  }
  await browse(page).click();
  await expect(browse(page)).toBeEnabled();
  await expect(browser(page)).toHaveCount(0);
  await expect(pathBox(page)).toHaveValue("unfinished");
  await expect(page.getByText("0 selected")).toBeVisible();
  await browse(page).click();
  await expect(page.getByRole("checkbox", { name: /billing-service/ })).toBeChecked();
  expect(checks).toBe(1);
  expect(replies).toHaveLength(0);
  expect(starts).toEqual([]);
});

test("an unavailable system picker opens the in-page fallback and makes the drive row clickable", async ({ page }) => {
  await fixtures(page, { fresh: true, pick: () => ({ status: "unavailable" }) });
  await open(page);
  await expect(page.getByText(/No repos from recent sessions yet/)).toBeVisible();
  await expect(browser(page)).toHaveCount(0);
  await browse(page).click();
  const place = browser(page).getByRole("listitem").filter({ hasText: drive });
  await expect(place).not.toContainText(/can't be set up/);
  await place.click();
  await expect(browser(page).getByRole("button", { name: "Open work" })).toBeVisible();
  await expect(primary(page)).toBeDisabled();
});

test("D7 first install starts at the intro and opens a usable empty browser", async ({ page }) => {
  await fixtures(page, { fresh: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin);
  const start = page.getByRole("link", { name: "Choose repositories" });
  await start.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + choose);
  await expect(page.getByText(/No repos from recent sessions yet/)).toBeVisible();
  await expect(browser(page).getByRole("button", { name: "Open D:\\" })).toBeVisible();
  await expect(primary(page)).toBeDisabled();
  await expect(primary(page)).toHaveAccessibleDescription("Select a repository or add a local folder.");
  await scan(page);
  await screenshot(page, "first-install");
});

test("K1 R5 R6 R7 R9 R10 uses the keyboard to browse, retry, page, add and start", async ({ page }) => {
  const { starts } = await fixtures(page, { slow: true });
  await page.setViewportSize({ width: 1440, height: 940 });
  await open(page);
  const first = page.getByRole("checkbox", { name: /acme\/api/ });
  const second = page.getByRole("checkbox", { name: /acme\/web/ });
  await first.focus();
  await page.keyboard.press("Space");
  await keyboardTabTo(page, second);
  await page.keyboard.press("Space");
  await keyboardTabTo(page, browse(page));
  await page.keyboard.press("Enter");
  await expect(browse(page)).toHaveAttribute("aria-expanded", "true");
  const openDrive = browser(page).getByRole("button", { name: "Open D:\\" });
  await expect(openDrive).toBeVisible();
  await expect(browse(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(pathBox(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(openDrive).toBeFocused();
  await page.keyboard.press("Enter");
  const slow = browser(page).getByText("This drive is slow to answer");
  await expect(slow).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(browser(page).getByRole("button", { name: "Try again" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(browser(page).getByRole("heading", { name: drive, exact: true })).toBeFocused();
  await expect(browser(page).getByText(/A drive root can't be set up/).first()).toBeVisible();
  const openWork = browser(page).getByRole("button", { name: "Open work" });
  await keyboardTabTo(page, openWork);
  await page.keyboard.press("Enter");
  await expect(browser(page).getByRole("heading", { name: work, exact: true })).toBeFocused();
  await expect(browser(page).getByRole("navigation", { name: "Folder path" })).toContainText("work");
  await expect(browser(page).getByText("Can't open: access is denied")).toBeVisible();
  await expect(browser(page).getByRole("button", { name: "Open client-x" })).toHaveCount(0);
  await scan(page);
  await browser(page).getByRole("button", { name: "Add billing-service" }).hover();
  await screenshot(page, "browser-open");
  await keyboardTabTo(page, browser(page).getByRole("button", { name: "Add billing-service" }));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("checkbox", { name: /billing-service/ })).toBeChecked();
  await expect(browser(page).getByRole("heading", { name: work, exact: true })).toBeFocused();
  await keyboardTabTo(page, browser(page).getByRole("button", { name: "Show more" }));
  await page.keyboard.press("Enter");
  await expect(browser(page).getByRole("button", { name: "Open z-next" })).toBeFocused();
  await keyboardTabTo(page, primary(page));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(origin + "/setup/quick");
  expect(starts).toHaveLength(1);
  expect(starts[0]?.repos).toHaveLength(3);
});

async function keyboardTabTo(page: Page, button: ReturnType<Page["getByRole"]>) {
  for (let i = 0; i < 25; i++) {
    if (await button.evaluate(element => document.activeElement === element)) return;
    await page.keyboard.press("Tab");
  }
  await expect(button).toBeFocused();
}

test("rechecking a folder uses its current Git status without selecting it twice", async ({ page }) => {
  const { starts } = await fixtures(page, { fresh: true });
  await open(page);
  for (const git of [true, false]) {
    await page.route("**/setup/check-path", route => route.fulfill({ json: {
      folder: { ...billing, git, reason: git ? undefined : noGit },
    } }), { times: 1 });
    await pathBox(page).fill(billing.path);
    await page.keyboard.press("Enter");
    await expect(pathBox(page)).toHaveValue("");
  }
  await expect(page.getByText("1 selected")).toBeVisible();
  await expect(page.getByText(noGit, { exact: true })).toBeVisible();
  await primary(page).click();
  await expect(page).toHaveURL(origin + "/setup/quick");
  expect(starts[0]?.repos).toEqual([{ path: billing.path, withoutGit: true }]);
});

test("R8 C5 shows paste problems under the input and sends explicit non-Git selection", async ({ page }) => {
  const { starts } = await fixtures(page);
  await open(page);
  await pathBox(page).fill("D:\\gone");
  await page.keyboard.press("Enter");
  await expect(pathBox(page)).toBeFocused();
  await expect(pathBox(page)).toHaveAccessibleDescription("Can't open: the folder wasn't found.");
  await expect(pathBox(page)).toHaveAttribute("aria-invalid", "true");
  await pathBox(page).fill(notes.path);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("checkbox", { name: /notes.*Needs a git repo/ })).toBeChecked();
  await expect(page.getByText(noGit, { exact: true })).toBeVisible();
  await primary(page).click();
  await expect(page).toHaveURL(origin + "/setup/quick");
  expect(starts[0]?.repos).toEqual([{ path: notes.path, withoutGit: true }]);
});

test("C8 puts a long WSL UNC launch path first and ticked, and copies it in full", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await fixtures(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await open(page, choose + "?folder=" + encodeURIComponent(canary));
  await expect(page.getByRole("checkbox").first()).toBeChecked();
  await expect(page.getByRole("checkbox").first()).toHaveAccessibleName(/wsl\$/u);
  await page.getByRole("button", { name: "Copy path " + canary }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(canary);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("the folder banner carries the sign-in folder through without putting it in the query string", async ({ page }) => {
  await fixtures(page, { populated: true });
  await page.goto(origin + "/#token=fixture&folder=" + encodeURIComponent(web.path));
  await page.getByRole("link", { name: "Set it up" }).click();
  await expect(page).toHaveURL(origin + choose);
  await expect(page.getByRole("checkbox").first()).toHaveAccessibleName(/acme\/web/);
  await expect(page.getByRole("checkbox").first()).toBeChecked();
});

test("shows refused rows, keeps the same intent across a double click and lost reply, and lets successful repos continue", async ({ page }) => {
  const { starts } = await fixtures(page, { reject: true, mixed: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await checkRepo(page, "acme/api");
  await checkRepo(page, "acme/web");
  await primary(page).evaluate(button => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect(page.getByText("Couldn't confirm that setup started. Try again.")).toBeFocused();
  expect(starts).toHaveLength(1);
  await primary(page).click();
  await expect(page.getByText("This folder moved. Find it again.")).toBeVisible();
  await expect(page.getByText("Already in the queue")).toBeVisible();
  await expect(page.getByText("Some repos couldn't be set up. See their rows above.")).toBeFocused();
  expect(starts[0]).toEqual(starts[1]);
  await pathBox(page).fill("D:\\gone");
  await page.keyboard.press("Enter");
  await expect(pathBox(page)).toHaveAccessibleDescription(/folder wasn't found/);
  await scan(page);
  await screenshot(page, "error-rows");
  await page.getByRole("link", { name: "Continue to Local scan" }).click();
  await expect(page).toHaveURL(origin + "/setup/quick");
});
