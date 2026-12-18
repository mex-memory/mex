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
const storefront = "/repos/storefront/knowledge";
let dev: ViteDevServer, cache: string, origin: string;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
});

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step5-files-vite-"));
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

const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: true });
const open = (page: Page, route: string, fixture = "home") => page.goto(`${origin}${route}?fixture=${fixture}`);
const axe = async (page: Page) =>
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);

for (const [width, theme] of [[1440, "light"], [1440, "dark"], [360, "light"], [360, "dark"]] as const) {
  test(`K1–K4 Rule files and Brief preview at ${width}px in ${theme}`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const external: string[] = [];
    page.on("request", request => { if (new URL(request.url()).origin !== origin) external.push(request.url()); });
    await page.context().route(url => url.origin !== origin, route => route.abort("internetdisconnected"));
    const main = page.getByRole("main");
    const header = main.getByRole("heading", { name: "Knowledge", level: 1 });
    const nav = main.getByRole("navigation", { name: "Knowledge" });
    async function verify(name: string, checkAxe = true) {
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      if (checkAxe) await axe(page);
      if (capture) {
        mkdirSync(screenshots, { recursive: true });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(screenshots, `${name}-${width}-${theme}.png`), fullPage: true, animations: "disabled", caret: "hide" });
      }
    }

    await open(page, storefront + "/rule-files", "rules-stale");
    const table = page.getByRole("table", { name: "Rule files" });
    await expect(table.getByRole("row", { name: /AGENTS.md/u })).toContainText("Agrees with mex");
    await expect(table.getByRole("row", { name: /^CLAUDE.md/u })).toContainText("1 line is out of date");
    await expect(table.getByRole("row", { name: /^CLAUDE.md/u }).getByRole("cell", { name: "1 line is out of date" }).locator("svg")).toHaveCount(1);
    const top = { header: (await header.boundingBox())!.y, tabs: (await nav.boundingBox())!.y };
    await verify("files-rules");
    await table.getByRole("button", { name: "CLAUDE.md", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(table.getByText(/repo defines pnpm/u)).toBeVisible();
    await verify("files-rules-finding");
    await button(page, "Change answer").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("radio", { name: "pnpm test", exact: true })).toBeFocused();
    await expect(button(page, "Save answer")).toHaveAccessibleDescription("Choose an answer first.");
    await verify("files-rules-answer");
    await page.keyboard.press("Space");
    await button(page, "Save answer").focus();
    await page.keyboard.press("Enter");
    await expect(button(page, "Change answer")).toBeFocused();
    await expect(page.getByText("Answer saved.")).toBeVisible();

    await button(page, "Preview changes").click();
    await expect(main.getByText(/full suite needs Docker/u)).toBeVisible();
    await verify("files-rules-diff");
    await button(page, "Apply update").click();
    await expect(main.getByText(/wait for the Claude Code session/u)).toBeVisible();
    await verify("files-rules-waiting");
    await button(page, "Update now anyway").click();
    await expect(main.getByText("Rule files updated.")).toBeVisible();
    await verify("files-rules-updated", false);

    await nav.getByRole("link", { name: "Brief preview" }).click();
    const brief = main.getByRole("region", { name: "What the agent gets" });
    await expect(brief).toContainText("Not yet accepted:");
    expect({ header: (await header.boundingBox())!.y, tabs: (await nav.boundingBox())!.y }).toEqual(top);
    await expect(main.getByLabel("Where each item goes")).toContainText("At session start4 of 184 items");
    await verify("files-brief");
    await button(page, "Copy").click();
    const exact = await brief.locator("pre").textContent();
    // The Windows clipboard hands text back with CRLF line ends.
    expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")).toBe(exact);
    await main.getByRole("combobox", { name: "Agent" }).selectOption("codex");
    await expect(brief).toContainText("Codex · whole repo");
    await button(page, "Starting in Whole repo").focus();
    await page.keyboard.press("Enter");
    await button(page, "Open packages").click();
    await verify("files-brief-folders");
    await button(page, "Use api").click();
    await expect(button(page, "Starting in packages/api")).toBeFocused();
    await expect(brief).toContainText("Codex · packages/api");
    await verify("files-brief-scoped");
    expect(await main.innerText()).not.toMatch(/\b(?:tokens?|lease|verdict|receipt|daemon)\b/iu);

    await open(page, "/repos/design-kit/knowledge/rule-files");
    await expect(main.getByText("No rule files found.")).toBeVisible();
    await verify("files-rules-empty");
    await open(page, storefront + "/rule-files", "rules-unreadable");
    await expect(main.getByRole("table", { name: "Rule files" })).toContainText("Couldn’t read");
    await verify("files-rules-unreadable");
    await open(page, storefront + "/rule-files", "updating");
    await expect(main.getByText("Refreshing the file list…", { exact: true })).toBeVisible();
    await expect(main.getByRole("table", { name: "Rule files" })).toContainText("AGENTS.md");
    await verify("files-rules-updating");
    await open(page, storefront + "/rule-files", "rules-changed");
    await button(page, "Preview changes").click();
    await button(page, "Apply update").click();
    await expect(main.getByText("The files changed. Check the new changes before updating.")).toBeVisible();
    await verify("files-rules-changed");
    await button(page, "Apply update").click();
    await expect(main.getByText("Rule files updated.")).toBeVisible();
    await open(page, "/knowledge/rule-files");
    await expect(main.getByRole("link", { name: "Storefront" })).toBeVisible();
    await verify("files-rules-all-repos");
    await open(page, "/knowledge/brief");
    await expect(main.getByRole("link", { name: "Storefront" })).toBeVisible();
    await verify("files-brief-all-repos");
    await open(page, "/repos/design-kit/knowledge/brief");
    await expect(main.getByLabel("Where each item goes")).toContainText("At session startNo items yet");
    await verify("files-brief-empty");
    await open(page, storefront + "/brief", "brief-failed");
    await expect(main.getByRole("alert")).toContainText("The native check evaluator is missing.");
    await verify("files-brief-unavailable");
    expect(external).toEqual([]);
  });
}

test("K3 fits both tools at 200% zoom and lets the reader switch themes", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await open(page, storefront + "/rule-files");
  await expect(page.getByRole("table", { name: "Rule files" })).toBeVisible();
  await page.getByRole("button", { name: /Theme: System/u }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: /Theme: Dark/u }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.evaluate(() => { document.body.style.zoom = "2"; });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(720);
  await page.getByRole("link", { name: "Brief preview" }).click();
  await expect(page.getByRole("region", { name: "What the agent gets" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(720);
});
