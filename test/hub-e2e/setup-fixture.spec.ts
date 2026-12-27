import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const webRoot = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const storefront = "/repos/storefront/setup?fixture=setup";

test("Setup has a keyboard consent path and passes axe across its fixture states", async ({ page }) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "mex-setup-vite-"));
  let dev: ViteDevServer | undefined;

  try {
    dev = await createServer({ root: webRoot, cacheDir, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false } });
    await dev.listen();
    const origin = `http://127.0.0.1:${(dev.httpServer!.address() as AddressInfo).port}`;
    const requests: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/")) requests.push(request.url());
    });
    const scan = async () => expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    const open = async (path: string) => {
      await page.goto(origin + path);
      await expect(page.getByRole("heading", { level: 1, name: "Setup", exact: true })).toBeVisible();
    };

    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(storefront);
    await scan();
    const offer = page.getByRole("link", { name: "Run Deep analysis" });
    const start = page.getByRole("button", { name: "Start analysis" });
    await offer.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Deep analysis" })).toBeVisible();
    await expect(start).toBeEnabled();
    await expect(page.getByRole("main")).not.toContainText(/\b(?:estimate|estimated time|about \d+ min(?:utes?)?|\d+ min(?:utes?)? left)\b/iu);
    await scan();
    await start.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(origin + storefront);
    await expect(page.getByRole("link", { name: "View Deep analysis" })).toBeVisible();

    await page.emulateMedia({ colorScheme: "dark" });
    await open(storefront);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await scan();
    await page.emulateMedia({ colorScheme: "light" });

    for (const [path, text] of [
      ["/repos/design-kit/setup?fixture=setup", "Done with gaps"],
      ["/repos/docs-site/setup?fixture=setup", "Failed"],
      ["/repos/field-notes/setup?fixture=setup", "Add a GitHub or GitLab remote to run Deep analysis."],
    ]) {
      await open(path);
      await expect(page.getByText(text, { exact: true })).toBeVisible();
      await scan();
    }

    await page.setViewportSize({ width: 360, height: 780 });
    await open(storefront);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await expect(page.getByRole("heading", { name: "Setup questions" })).toBeVisible();
    await scan();
    await offer.click();
    await expect(start).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await scan();
    expect(requests).toEqual([]);
  } finally {
    try { await dev?.close(); }
    finally { rmSync(cacheDir, { recursive: true, force: true }); }
  }
});
