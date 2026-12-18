import { AxeBuilder } from "@axe-core/playwright";
import { MachineReviewCardSchema, type MachineReviewAnswer, type MachineReviewCard } from "@mex/hub-contracts/machine";
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";

const root = fileURLToPath(new URL("../../packages/hub-web/", import.meta.url));
const screenshots = fileURLToPath(new URL("../../test-results/step5/", import.meta.url));
const csrf = "review-browser-test";
const now = Date.parse("2026-12-12T14:16:00Z");
const at = (offset = 0) => new Date(now + offset * 86_400_000).toISOString();
const checkout = "/work/acme/api";
const repo = { id: "g-" + "a".repeat(24), name: "acme/api", kind: "git", provisional: null, shared: false,
  checkouts: [{ path: checkout, state: "on", exists: true, offUntil: null }] };
const review = "/repos/" + repo.id + "/knowledge/review";

function card(id: string, claim: string, reason: string, actions: MachineReviewCard["actions"], overrides: Partial<MachineReviewCard> = {}) {
  return MachineReviewCardSchema.parse({
    key: repo.id + ":" + id, cardId: id, repoId: repo.id, checkout, revision: "review-" + id,
    claim, text: claim, reason, actions, kind: "rule", scope: ["**"], createdAt: at(-2), expiresAt: at(28),
    sources: { count: 1, producer: "MEX", checkouts: [checkout] }, checkedByModel: false, ...overrides,
  });
}
const personal = card("personal", "Run `pnpm test:unit` in `packages/api`, not `pnpm test`.",
  "Your note. Given 23 times over 3 weeks, never marked wrong.", ["keep"], { category: "personal" });
const conflict = card("port", "The API listens on port 4000.", "The code says 4000 (`src/server.ts:18`). The 3000 note is already held back.",
  ["use", "keepCurrent"], { text: "The API listens on port 4000. The new listener defaults to 4000.",
    contradiction: { current: [{ key: repo.id + ":onlyYou:mx_oldport", claim: "The API listens on port 3000.", text: "The old listener used port 3000.", audience: "onlyYou" }] } });
const changed = card("limits", "Rate limits are set per route in `src/routes/limits.ts`.",
  "That file was split into `src/routes/limits/` on 8 Dec. Until you decide, agents get a pointer to the new folder instead of this rule.",
  ["edit", "keep", "retire"], { category: "changed", checkedByModel: true });
const doubtful = card("transaction", "Wrap database writes in `withTransaction()` in `packages/billing`.",
  "Asked for in 2 reviews, but one later pull request did the opposite.", ["keep", "retire"], {
    category: "doubtful", evidence: [{ label: "For this rule", text: "Two reviews asked for a transaction." },
      { label: "Against this rule", text: "A later pull request used a single write." }],
  });
const question = card("setup", "Should MEX warn about hand edits to generated files?",
  "You skipped this question during setup.", ["answer"], { category: "question",
    choices: [{ key: "1", label: "Warn about hand edits" }, { key: "2", label: "Hand edits are fine" }] });
const move = card("move", "This repo has two MEX data folders.", "Both copies are safe.", ["keepBoth", "mergeLater"], {
  category: "dataConflict",
});
const samples = [personal, conflict, changed, doubtful];

interface State {
  cards: MachineReviewCard[];
  answered: MachineReviewAnswer[];
  approval: boolean;
  missing: boolean;
  busy: number;
  stale: Set<string>;
  keys: string[];
}
const sample = (): State => ({ cards: [...samples], answered: [], approval: false, missing: false, busy: 0, stale: new Set(), keys: [] });

let dev: ViteDevServer, cache: string, origin: string;
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("mex-hub-theme", "system"));
});

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "mex-step5-review-"));
  dev = await createServer({ root, cacheDir: cache, server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false } });
  await dev.listen();
  origin = "http://127.0.0.1:" + (dev.httpServer!.address() as AddressInfo).port;
});
test.afterAll(async () => {
  try { await dev?.close(); }
  finally { if (cache) rmSync(cache, { recursive: true, force: true }); }
});

async function mount(page: Page, state: State, path = review) {
  await page.clock.setFixedTime(now);
  await page.addInitScript(() => {
    class Events extends EventTarget {
      static CLOSED = 2;
      static current: Events;
      readyState = 1;
      close() { this.readyState = Events.CLOSED; }
      constructor() {
        super();
        Events.current = this;
        setTimeout(() => this.dispatchEvent(new Event("heartbeat")), 25);
      }
    }
    window.EventSource = Events as unknown as typeof EventSource;
    window.addEventListener("test-review-refresh", () => Events.current?.dispatchEvent(new MessageEvent("change", {
      data: JSON.stringify({ topics: ["review", "home", "agents"] }),
    })));
  });
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const path = pathname.slice("/api/v1/".length);
    const json = (value: unknown, status = 200) => route.fulfill({ status, json: value });
    const failure = (status: number, code: string, extra = {}) => json({
      status, code, title: code, detail: "Try again in a moment.", requestId: "review-test", ...extra,
    }, status);
    if (path === "session") return json({ csrfToken: csrf, mode: "background", version: "0.9.0-beta.2.1", expiresAt: at(365) });
    if (path === "session/heartbeat") return route.fulfill({ status: 204 });
    if (path === "projects") return json({ projects: [{ ...repo, checkouts: [{ ...repo.checkouts[0], exists: !state.missing }] }] });
    if (path === "jobs") return json([]);
    if (path === "agents") return json({ agents: state.approval ? [{
      id: "codex", name: "Codex", state: "needsApproval", trust: "needsApproval", hooks: { canVerify: true, events: [] },
      lastFiredAt: null, errors: [], files: [], repair: "unavailable",
    }] : [] });
    if (path === "setup") return json({ repo: {
      repoId: repo.id, checkout, steps: [], questions: [], summary: { findings: [] },
    } });
    if (path === "home") return json({
      generatedAt: at(), launched: 0, needs: [], needsCount: {}, knowledge: {}, byRepo: {},
      activity: Array.from({ length: 7 }, (_, index) => ({ day: at(-index).slice(0, 10), sessions: 0, gave: 0, heldBack: 0 })), agents: [],
    });
    if (path === "review") {
      const offset = Number(searchParams.get("cursor")) || 0;
      const count = state.cards.length;
      const size = Number(searchParams.get("limit")) || 50;
      return json({ cards: state.cards.slice(offset, offset + size), total: count, byRepo: { [repo.id]: count },
        oldest: state.cards[0]?.createdAt ?? null, nextCursor: offset + size < count ? String(offset + size) : null,
        answered: { total: state.answered.length, items: state.answered } });
    }
    if (path.startsWith("review/cards/")) {
      const [, , key, action] = path.split("/");
      const id = decodeURIComponent(key);
      const found = state.cards.find(card => card.key === id);
      if (!action) return found ? json(found) : failure(404, "INVALID_REQUEST");
      expect(request.headers()["x-mex-csrf"]).toBe(csrf);
      const idempotency = request.headers()["idempotency-key"];
      expect(idempotency).toBeTruthy();
      state.keys.push(idempotency!);
      if (state.busy-- > 0) return failure(503, "MEX_BUSY");
      if (state.stale.has(id)) return failure(409, "ALREADY_HANDLED", { outcome: "Kept" });
      if (!found) return failure(404, "INVALID_REQUEST");
      expect(request.postDataJSON().expectedRevision).toBe(found.revision);
      expect(found.actions).toContain(action);
      const choice = action === "answer" ? found.choices?.find(choice => choice.key === request.postDataJSON().choice)?.label : "Kept";
      const knowledgeKey = repo.id + ":onlyYou:mx_fixture";
      state.cards = state.cards.filter(card => card !== found);
      state.answered.unshift({ id: found.cardId, repoId: repo.id, at: at(), choice: choice ?? "Kept", claim: found.claim, knowledgeKey });
      return json({ type: "applied", outcome: "kept", toast: "Saved this decision", knowledgeKey });
    }
    if (path === "sessions") return json({ sessions: [] });
    return failure(404, "INVALID_REQUEST");
  });
  await page.goto(origin + path);
}

const notify = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("test-review-refresh")));
const queue = (page: Page) => page.getByRole("region", { name: "Review queue" });
async function shot(page: Page, name: string) {
  if (process.env.MEX_STEP5_SCREENSHOTS !== "1") return;
  mkdirSync(screenshots, { recursive: true });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: join(screenshots, name + ".png"), fullPage: true, animations: "disabled", caret: "hide" });
}

test("V4 K1 K2 K3 K4 M7 keeps the count in the title and tab, with a keyboard path and plain actions", async ({ page }) => {
  const state = sample();
  state.cards.push({ ...question, disabled: { answer: "Open the repo folder before saving this answer." } });
  await mount(page, state);
  await expect(page).toHaveTitle("(5) mex");
  await expect(page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Knowledge", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Knowledge" }).getByRole("link", { name: "Review 5" })).toBeVisible();
  const old = queue(page).getByRole("article", { name: conflict.claim });
  await expect(old.getByRole("button", { name: "Use 4000" })).toBeVisible();
  await old.getByRole("link", { name: "See both" }).press("Enter");
  await expect(old.getByRole("heading", { name: conflict.claim })).toBeFocused();
  await expect(old.getByText(/old listener used port 3000/)).toBeVisible();
  await old.getByRole("button", { name: "Keep 3000" }).press("Enter");
  await expect(queue(page).getByRole("heading", { name: /Rate limits are set/ })).toBeFocused();
  await expect(page.getByRole("button", { name: "Hand edits are fine" })).toHaveAccessibleDescription("Open the repo folder before saving this answer.");
  await expect(page.getByText(/\b(?:verdict|receipt|daemon|lease|lane|tokens)\b/iu)).toHaveCount(0);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);
});

test("V1 V3 G3 G6 clears cards across tabs and explains a stale terminal decision", async ({ page, context }) => {
  const state = sample();
  state.cards = [personal, question];
  const other = await context.newPage();
  try {
    await mount(page, state);
    await mount(other, state);
    await expect(page).toHaveTitle("(2) mex");
    await expect(other).toHaveTitle("(2) mex");
    state.stale.add(personal.key);
    await page.getByRole("button", { name: "Keep for me" }).click();
    await expect(page.getByText("Already handled in the terminal (Kept)")).toBeVisible();
    state.cards = [question];
    await notify(other);
    await expect(other.getByRole("article", { name: /Run pnpm/ })).toHaveCount(0);
    await expect(other).toHaveTitle("(1) mex");
    await page.getByRole("button", { name: "Next" }).press("Enter");
    await expect(page.getByRole("heading", { name: question.claim })).toBeFocused();
    await expect(page).toHaveTitle("(1) mex");
  } finally { await other.close(); }
});

test("G2 C3 answers skipped setup and moved-folder cards, and shows only recorded choices", async ({ page }) => {
  const state = sample();
  state.cards = [question, move];
  state.busy = 2;
  await mount(page, state);
  const button = page.getByRole("button", { name: "Hand edits are fine" });
  await button.click();
  await expect(page.getByText("mex is busy, retrying…")).toBeVisible();
  await expect(button).toHaveAccessibleDescription("mex is busy, retrying…");
  await expect(page.getByRole("alert")).toHaveText(/Couldn't save/);
  expect(state.keys[0]).toBe(state.keys[1]);
  await button.click();
  await expect(page.getByRole("heading", { name: move.claim })).toBeFocused();
  await page.getByRole("button", { name: "Merge later" }).click();
  await expect(page.getByRole("heading", { name: "Nothing to review." })).toBeVisible();
  const history = page.getByText("Answered in the last 7 days (2)", { exact: true });
  await expect(page.getByRole("link", { name: "Open item" })).toHaveCount(0);
  await history.press("Enter");
  await expect(page.getByText("Hand edits are fine", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open item" })).toHaveCount(2);
  await expect(page).toHaveTitle("mex");
});

test("V1 clears a missing folder and Codex approval as their causes go away", async ({ page }) => {
  const state = sample();
  state.cards = [];
  state.missing = true;
  state.approval = true;
  await mount(page, state);
  await expect(page).toHaveTitle("(2) mex");
  await expect(page.getByText("Repo folder missing", { exact: true })).toBeVisible();
  await expect(page.getByText("Codex needs your approval", { exact: true })).toBeVisible();
  state.approval = false;
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByText("Codex needs your approval", { exact: true })).toHaveCount(0);
  state.missing = false;
  await notify(page);
  await expect(page.getByRole("heading", { name: "Nothing to review." })).toBeVisible();
  await expect(page).toHaveTitle("mex");
});

test("F1 V5 pages many cards without making Review a prerequisite for working", async ({ page }) => {
  const state = sample();
  state.cards = Array.from({ length: 151 }, (_, index) => card("many-" + index, "Review rule " + (index + 1), "Your note.", ["keep"]));
  await mount(page, state);
  await expect(queue(page).getByRole("article")).toHaveCount(50);
  await page.getByRole("button", { name: "Show more" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Review rule 51", exact: true })).toBeFocused();
  await expect(queue(page).getByRole("article")).toHaveCount(50);
  await page.getByRole("button", { name: "Previous cards" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Review rule 1", exact: true })).toBeFocused();
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Home" }).click();
  await expect(page.getByRole("region", { name: "Needs your attention" }).getByRole("article")).toHaveCount(3);
  expect(state.keys).toHaveLength(0);
  await expect(page.getByRole("link", { name: "See all 151 in Review" })).toBeVisible();
});

for (const width of [1440, 360]) for (const colorScheme of ["light", "dark"] as const) {
  test(`Review screenshots at ${width} ${colorScheme}`, async ({ page }) => {
    test.skip(process.env.MEX_STEP5_SCREENSHOTS !== "1", "Set MEX_STEP5_SCREENSHOTS=1 to capture Review.");
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 800 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const state = sample();
    state.approval = true;
    state.answered = Array.from({ length: 12 }, (_, index) => ({
      id: "past-" + index, repoId: repo.id, at: at(-1), choice: "Kept for me", claim: "Use `pnpm`, not `npm`, in `packages/web`.", knowledgeKey: repo.id + ":onlyYou:mx_past" + index,
    }));
    await mount(page, state);
    await expect(page.getByRole("navigation", { name: "Knowledge" }).getByRole("link", { name: "Review 5" })).toBeVisible();
    await expect(queue(page).getByRole("article")).toHaveCount(5);
    await expect(page.getByRole("button", { name: "Check again" })).toBeEnabled();
    await shot(page, `review-list-${width}-${colorScheme}`);
    await queue(page).getByRole("article", { name: conflict.claim }).getByRole("link", { name: "See both" }).click();
    await expect(page.getByText("The old listener used port 3000.")).toBeVisible();
    await shot(page, `review-evidence-${width}-${colorScheme}`);
    await page.getByText("Answered in the last 7 days (12)").click();
    await shot(page, `review-answered-${width}-${colorScheme}`);
    state.cards = [question, move];
    state.approval = false;
    await notify(page);
    await expect(page.getByRole("button", { name: "Hand edits are fine" })).toBeVisible();
    await shot(page, `review-setup-and-move-${width}-${colorScheme}`);
    state.cards = [];
    await page.goto(origin + review);
    await expect(page.getByRole("heading", { name: "Nothing to review." })).toBeVisible();
    await shot(page, `review-empty-${width}-${colorScheme}`);
  });
}
