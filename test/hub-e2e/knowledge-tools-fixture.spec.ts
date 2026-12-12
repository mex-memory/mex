import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const webRoot = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const storefront = "/repos/storefront/knowledge";
const designKit = "/repos/design-kit/knowledge";
let cacheDir: string;
let dev: ViteDevServer;
let origin: string;

test.beforeAll(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), "mex-knowledge-tools-vite-"));
  dev = await createServer({ root: webRoot, cacheDir, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false } });
  await dev.listen();
  origin = `http://127.0.0.1:${(dev.httpServer!.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cacheDir) rmSync(cacheDir, { recursive: true, force: true }); }
});

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

function apiRequests(page: Page) {
  const requests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/")) requests.push(pathname);
  });
  return requests;
}

async function scan(page: Page) {
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
}

test("fixture tool routes handle missing and empty checkout results without API calls", async ({ page }) => {
  const requests = apiRequests(page);
  await page.goto(`${origin}${designKit}/rule-files?fixture=home`);
  await expect(page.getByText("No rule files found.")).toBeVisible();
  await scan(page);
  await page.getByRole("link", { name: "Brief preview" }).click();
  await expect(page.getByRole("region", { name: "What the agent gets" })).toContainText("0 items");
  await expect(page.getByRole("region", { name: "What the agent gets" })).toContainText("[mex start-preview]");
  await scan(page);
  await page.goto(`${origin}${storefront}/brief?fixture=brief-failed`);
  await expect(page.getByRole("alert")).toContainText("A brief needs MEX's native check evaluator");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await scan(page);
  expect(requests).toEqual([]);
});
