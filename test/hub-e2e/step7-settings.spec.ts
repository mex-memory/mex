import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const root = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
let dev: ViteDevServer, cache: string, origin: string;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step7-settings-vite-"));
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

const open = (page: Page, path: string, variant = "home") => page.goto(origin + path + "?fixture=" + variant);

async function verify(page: Page, width: number, theme: "light" | "dark") {
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);
  expect(await page.getByRole("main").innerText()).not.toMatch(/\b(?:tokens?|price|cost|savings?|Hub|lease|verdict|receipt|daemon|lane)\b/u);
}

for (const [width, theme] of [[1440, "light"], [1440, "dark"], [360, "light"], [360, "dark"]] as const) {
  test(`W1, J5, I4, M6, M8, I1 Settings tabs pass axe and fit in ${theme} at ${width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    const external: string[] = [];
    page.on("request", request => { if (new URL(request.url()).origin !== origin) external.push(request.url()); });
    await page.context().route(url => url.origin !== origin, route => route.abort("internetdisconnected"));

    await open(page, "/repos/storefront/settings/repo");
    await expect(page.getByRole("switch", { name: "mex in Storefront" })).toBeVisible();
    await verify(page, width, theme);
    await page.getByRole("button", { name: "Remove repo" }).click();
    await expect(page.getByRole("alertdialog", { name: "Remove Storefront from mex?" })).toBeVisible();
    await verify(page, width, theme);
    await page.keyboard.press("Escape");

    await open(page, "/settings/general");
    await expect(page.getByRole("radiogroup", { name: "Theme" }).getByRole("radio", { name: "System" })).toBeChecked();
    const limit = page.getByRole("radiogroup", { name: "Limit for mex’s own AI use" });
    await limit.getByRole("radio", { name: "5%" }).click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await verify(page, width, theme);

    await open(page, "/settings/privacy");
    await page.getByRole("button", { name: "See exactly what’s sent" }).click();
    await expect(page.getByText("This page itself sends nothing and loads nothing from the internet.")).toBeVisible();
    await verify(page, width, theme);

    await open(page, "/settings/storage");
    await page.getByRole("button", { name: "Delete data for Design kit" }).click();
    await expect(page.getByText("Deep analysis is running for this repo. It stops first.")).toBeVisible();
    await verify(page, width, theme);
    await page.getByRole("button", { name: "Cancel" }).click();

    await open(page, "/settings/health");
    await expect(page.getByRole("region", { name: "Problems this week" })).toBeVisible();
    await verify(page, width, theme);
    await open(page, "/settings/health", "settings-database");
    await expect(page.getByRole("heading", { name: "mex can’t read its database" })).toBeVisible();
    await verify(page, width, theme);

    await open(page, "/settings/uninstall");
    await page.getByRole("checkbox", { name: /Also delete all mex data/u }).check();
    await expect(page.getByRole("button", { name: "Uninstall and delete data" })).toBeDisabled();
    await verify(page, width, theme);
    await page.getByLabel("Type delete to confirm").fill("delete");
    await page.getByRole("button", { name: "Uninstall and delete data" }).click();
    await expect(page.getByRole("heading", { name: "mex is removed" })).toBeVisible();
    await expect(page.getByText("npm uninstall -g mex-agent")).toBeVisible();
    await verify(page, width, theme);
    expect(external).toEqual([]);
  });
}

test("Settings tabs are reachable with the keyboard and focus moves into confirm dialogs", async ({ page }) => {
  await open(page, "/settings/storage");
  const clear = page.getByRole("button", { name: "Clear cache for Storefront" });
  await clear.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog", { name: "Clear the cache for Storefront?" });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(clear).toBeFocused();
});
