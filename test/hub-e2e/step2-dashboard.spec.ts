import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const webRoot = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step2/", import.meta.url));
const intro = "Project memory for every agent.";
const primary = (page: Page) => page.getByRole("navigation", { name: "Primary", exact: true });
const switcher = (page: Page) => page.getByRole("button", { name: /^Repo switcher:/u });
const screens = [
  ["home", "/repos/storefront?fixture=home", "Storefront"],
  ["knowledge", "/repos/storefront/knowledge?fixture=home", "Knowledge"],
  ["activity", "/repos/storefront/activity/sessions?fixture=home", "Activity"],
  ["settings", "/repos/storefront/settings/repo?fixture=home", "Settings"],
  ["intro", "/?fixture=empty", intro],
] as const;

let dev: ViteDevServer;
let cache: string;
let origin: string;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step2-vite-"));
  dev = await createServer({ root: webRoot, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false } });
  await dev.listen();
  origin = `http://127.0.0.1:${(dev.httpServer!.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

async function open(page: Page, path: string, heading: string) {
  await page.goto(origin + path);
  await expect(page.getByRole("heading", { name: heading, level: 1, exact: true })).toBeVisible();
  await expect(page.getByText("Loading…", { exact: true })).toHaveCount(0);
}

async function scan(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })) }))).toEqual([]);
}

async function screenshot(page: Page, name: string) {
  if (!process.env.MEX_STEP2_SCREENSHOTS) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(screenshots, name + ".png"), animations: "disabled" });
}

test.describe("mex dashboard", () => {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`K1 and K4 scan every mounted page and check visible mex branding in ${colorScheme}`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.setViewportSize({ width: 1440, height: 1040 });
      await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const outbound: string[] = [];
      page.on("request", request => {
        const url = new URL(request.url());
        if (url.origin !== origin) outbound.push(url.origin);
      });
      for (const [slug, path, heading] of screens) {
        await open(page, path, heading);
        await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
        expect(await page.locator("body").innerText()).not.toMatch(/\b(?:Hub|lease|verdict|receipt|daemon)\b/u);
        const logo = page.locator('img[src*="mex-mascot"]:visible');
        await expect(logo).toHaveCount(1);
        await expect.poll(() => logo.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        await expect(page.locator('link[rel="icon"]')).toHaveJSProperty("href", await logo.evaluate(el => (el as HTMLImageElement).src));
        expect(await page.locator("body").innerText()).not.toMatch(/\b\d+\.\d+\.\d+-beta\b/u);
        await expect(page).toHaveTitle(/^(?:\(\d+%?\) )?mex$/u);
        await scan(page);
        await screenshot(page, `${slug}-1440-${colorScheme}`);
      }
      await open(page, screens[0][1], screens[0][2]);
      await switcher(page).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await scan(page);
      await screenshot(page, `repo-switcher-1440-${colorScheme}`);
      for (const [path, heading] of [
        ["/knowledge/items?fixture=home", "Knowledge"],
        ["/knowledge/review?fixture=home", "Knowledge"],
        ["/knowledge/rule-files?fixture=home", "Knowledge"],
        ["/knowledge/brief?fixture=home", "Knowledge"],
        ["/settings/general?fixture=home", "Settings"],
        ["/settings/agents?fixture=home", "Settings"],
        ["/settings/agents/codex?fixture=home", "Settings"],
        ["/repos/storefront/setup?fixture=setup", "Setup"],
        ["/setup/choose?fixture=empty", "Choose repositories"],
      ]) {
        await open(page, path, heading);
        await scan(page);
        expect(await page.locator("body").innerText()).not.toMatch(/\bHub\b|\b(?:tokens estimated|tokens used|Estimated tokens)\b/u);
      }
      expect(outbound).toEqual([]);
    });
  }

  test("D7 reflows the dashboard and opens the repo menu by touch", async ({ browser }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext({ hasTouch: true, viewport: { width: 360, height: 800 } });
    try {
      const page = await context.newPage();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        for (const width of [360, 768]) {
          await page.setViewportSize({ width, height: 800 });
          for (const [slug, path, heading] of screens) {
            await open(page, path, heading);
            expect(await page.evaluate(() => document.documentElement.scrollWidth), slug).toBe(width);
            await scan(page);
            if (slug === "intro") await expect(page.getByRole("link", { name: "Choose repositories" })).toBeInViewport({ ratio: 1 });
            if (width === 360 && colorScheme === "light") await screenshot(page, `${slug}-360-light`);
          }
        }
      }
      await page.setViewportSize({ width: 360, height: 800 });
      await open(page, screens[0][1], screens[0][2]);
      await page.getByRole("button", { name: "Open menu" }).tap();
      await switcher(page).tap();
      await page.getByRole("menuitem", { name: "Design Kit" }).tap();
      await expect(page).toHaveURL(/\/repos\/design-kit\?fixture=home$/u);
      await expect(page.getByRole("button", { name: "Open menu" })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test("K1 uses the keyboard for the menu, Setup, deep analysis and Review", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, "/repos/storefront?fixture=setup", "Storefront");
    const toggle = page.getByRole("button", { name: "Open menu" });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expect(switcher(page)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(switcher(page)).toBeFocused();
    await expect(primary(page)).toBeVisible();
    const setup = primary(page).getByRole("link", { name: "Setup" });
    await setup.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/repos\/storefront\/setup\?fixture=setup$/u);
    await page.getByRole("link", { name: "Run Deep analysis" }).press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Deep analysis" })).toBeVisible();
    await scan(page);
    await page.goBack();
    await expect(page).toHaveURL(/\/repos\/storefront\/setup\?fixture=setup$/u);

    await toggle.press("Enter");
    const knowledge = primary(page).getByRole("link", { name: "Knowledge" });
    await knowledge.press("Enter");
    const review = page.getByRole("navigation", { name: "Knowledge", exact: true }).getByRole("link", { name: /^Review( \d+)?$/ });
    await review.press("Enter");
    await expect(page).toHaveURL(/\/repos\/storefront\/knowledge\/review\?fixture=setup$/u);
    await expect(review).toHaveAttribute("aria-current", "page");
    const queue = page.getByRole("region", { name: "Review queue" });
    const card = queue.getByRole("link", { name: /^Run the type checker/u });
    await card.press("Enter");
    await expect(page.getByRole("heading", { name: "Run the type checker before opening a pull request" })).toBeFocused();
    await scan(page);
  });

  test("K2 shows readable status words with icons", async ({ page }) => {
    await open(page, "/repos/storefront/knowledge?fixture=home", "Knowledge");
    const summary = page.getByRole("region", { name: "Knowledge status totals" });
    const status = summary.getByRole("button", { name: /Up to date/u });
    await expect(status).toBeVisible();
    await expect(status.locator("svg")).toBeVisible();
  });

  test("K3 follows system theme, remembers an override and reflows at 200% equivalent width", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await open(page, screens[0][1], screens[0][2]);
    const root = page.locator("html");
    await expect(root).toHaveAttribute("data-theme", "dark");
    await page.getByRole("button", { name: "Theme: Dark. Switch to Light." }).click();
    await expect(root).toHaveAttribute("data-theme", "light");
    await page.reload();
    await expect(page.getByRole("button", { name: "Theme: Light. Switch to System." })).toBeVisible();
    await expect(root).toHaveAttribute("data-theme", "light");
    await page.getByRole("button", { name: "Theme: Light. Switch to System." }).click();
    await expect(root).toHaveAttribute("data-theme", "dark");
    await page.reload();
    await expect(page.getByRole("button", { name: "Theme: System. Switch to Dark." })).toBeVisible();
    await page.emulateMedia({ colorScheme: "light" });
    await expect(root).toHaveAttribute("data-theme", "light");
    expect(await page.getByRole("button", { name: /^Theme:/u }).evaluate(button => parseFloat(getComputedStyle(button).transitionDuration))).toBeLessThan(0.001);
    await page.setViewportSize({ width: 720, height: 500 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(720);
  });

  test("keeps the selected page on repo switches and sends Add repo to setup", async ({ page }) => {
    await open(page, "/repos/storefront/knowledge/review?fixture=home", "Knowledge");
    await switcher(page).click();
    await page.getByRole("menuitem", { name: "Design Kit" }).click();
    await expect(page).toHaveURL(/\/repos\/design-kit\/knowledge\/review\?fixture=home$/u);
    await primary(page).getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(/\/repos\/design-kit\/settings\/repo\?fixture=home$/u);
    const tabs = page.getByRole("navigation", { name: "Settings", exact: true });
    await tabs.getByRole("link", { name: "Agents" }).click();
    await expect(page).toHaveURL(/\/settings\/agents\?fixture=home$/u);
    await switcher(page).click();
    await page.getByRole("menuitem", { name: "Storefront" }).click();
    await expect(page).toHaveURL(/\/settings\/agents\?fixture=home$/u);
    await tabs.getByRole("link", { name: "This repo" }).click();
    await expect(page).toHaveURL(/\/repos\/storefront\/settings\/repo\?fixture=home$/u);
    await switcher(page).click();
    await page.getByRole("menuitem", { name: "Add repo" }).click();
    await expect(page.getByRole("heading", { name: "Choose repositories" })).toBeVisible();
    await expect(page).toHaveURL(/\/setup\/choose\?fixture=home$/u);
  });

  test("keeps the repo menu open when the next page finishes loading", async ({ page }) => {
    let finishLoading = () => {};
    const held = new Promise<void>(resolve => { finishLoading = resolve; });
    await page.route(/\/AgentsPage\.tsx/u, async route => { await held; await route.continue(); });
    await open(page, "/repos/storefront/settings/repo?fixture=home", "Settings");
    await page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "Agents" }).click();
    await expect(page).toHaveURL(/\/settings\/agents\?fixture=home$/u);
    await switcher(page).click();
    finishLoading();
    await expect(page.getByRole("heading", { name: "Claude Code" })).toBeVisible();
    await page.getByRole("menuitem", { name: "Design Kit" }).click();
    await expect(switcher(page)).toHaveAccessibleName("Repo switcher: Design kit");
  });
});
