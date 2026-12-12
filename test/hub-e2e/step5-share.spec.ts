import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const root = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step5/", import.meta.url));
const capture = process.env.MEX_STEP5_SCREENSHOTS === "1";
let dev: ViteDevServer, cache: string, origin: string;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step5-share-vite-"));
  dev = await createServer({
    root, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false },
  });
  await dev.listen();
  origin = `http://127.0.0.1:${(dev.httpServer!.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

async function open(page: Page, variant: string, scoped = true) {
  await page.goto(origin + (scoped ? "/repos/storefront" : "") + "/knowledge/share?fixture=" + variant);
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function verify(page: Page, stage: string, width: number, theme: "light" | "dark") {
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);
  if (capture) {
    mkdirSync(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, `share-${stage}-${width}-${theme}.png`), fullPage: true, animations: "disabled", caret: "hide" });
  }
}

for (const [width, theme] of [[1440, "light"], [1440, "dark"], [360, "light"], [360, "dark"]] as const) {
  test(`K1–K4 Share states pass axe and fit in ${theme} at ${width}px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    const external: string[] = [];
    page.on("request", request => { if (new URL(request.url()).origin !== origin) external.push(request.url()); });
    await page.context().route(url => url.origin !== origin, route => route.abort("internetdisconnected"));
    await open(page, "share-public");
    await expect(page.getByRole("navigation", { name: "Knowledge" }).getByRole("link", { name: "Share" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByText("Storefront is public.")).toBeVisible();
    await verify(page, "choose", width, theme);
    await button(page, "Check 2 notes").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Share with your team" })).toBeFocused();
    await expect(page.getByText("1 note names a private server")).toBeVisible();
    await expect(page.getByText("No passwords or keys")).toBeVisible();
    await expect(page.getByText("[Masked]", { exact: false })).toBeVisible();
    await expect(button(page, "Create share branch")).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByText("Confirm that anyone could read the notes first.")).toBeVisible();
    await verify(page, "check", width, theme);
    const understood = page.getByRole("checkbox", { name: /I understand anyone/ });
    await understood.focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("Tab");
    await expect(button(page, "Create share branch")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Share with your team", exact: true })).toBeFocused();
    await expect(page.getByText(/created with 1 commit/)).toBeVisible();
    await verify(page, "branch", width, theme);
    await open(page, "share-stopped");
    await expect(page.getByText("A share stopped partway on 10 Dec")).toBeVisible();
    await verify(page, "stopped", width, theme);
    await open(page, "share-empty");
    await expect(page.getByText(/Nothing to share yet/)).toBeVisible();
    await verify(page, "empty", width, theme);
    await open(page, "populated", false);
    await expect(page.getByText("Which repo do you want to share from?")).toBeVisible();
    await verify(page, "all-repos", width, theme);
    await open(page, "share-no-remote");
    await button(page, "Check 2 notes").click();
    await page.getByRole("checkbox", { name: /I understand anyone/ }).check();
    await button(page, "Create share branch").click();
    await expect(page.getByText("This repo has no remote")).toBeVisible();
    await verify(page, "no-remote", width, theme);
    expect(await page.getByRole("main").innerText()).not.toMatch(/\b(?:tokens?|price|savings?|Hub|lease|verdict|receipt|daemon|lane)\b/u);
    expect(external).toEqual([]);
  });
}

test("U3 and M7 explain the disabled pull request when a repo has no remote", async ({ page }) => {
  await open(page, "share-no-remote");
  await button(page, "Check 2 notes").click();
  await page.getByRole("checkbox", { name: /I understand anyone/ }).check();
  await button(page, "Create share branch").click();
  await expect(button(page, "Open pull request")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByText("This repo has no remote")).toBeVisible();
});


test("K3 Share reflows at 200% zoom and supports the manual theme control", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await open(page, "populated");
  await button(page, "Check 2 notes").click();
  await expect(page.getByText("Nothing is pushed yet.")).toBeVisible();
  await page.evaluate(() => { document.body.style.zoom = "2"; });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(720);
  await button(page, "Open menu").click();
  const theme = page.getByRole("button", { name: /Theme: System/u });
  await theme.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});
