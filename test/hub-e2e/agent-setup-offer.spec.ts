import { expect, test } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, isolatedEnv, signIn, stop } from "./live-mex.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

// An agent runs the first, free setup without a person at the keyboard. Deep analysis needs
// the person's consent, so MEX must leave the offer on Setup and Home for them to find.
for (const ui of ["terminal", "browser"] as const) {
  test(`M2 and Q6 offer Deep analysis on Setup and Home after an agent runs the first setup (${ui} setting)`, async ({ page }) => {
    test.setTimeout(60_000);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-agent-offer-")));
    const env = isolatedEnv(root);
    let child: ChildProcess | undefined;
    try {
      const repo = join(root, "shop");
      mkdirSync(repo);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, timeout: 5_000, windowsHide: true });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "MEX test");
      git("config", "user.email", "mex@example.test");
      git("commit", "--allow-empty", "-qm", "Start shop");
      git("remote", "add", "origin", "https://github.com/acme/shop.git");
      const agent = { ...env, CODEX_THREAD_ID: "e2e-agent" };
      const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], {
        cwd: repo, env: agent, timeout: 30_000, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      run("config", "set", "ui", ui);
      if (ui === "terminal") {
        expect(run("--no-wait")).not.toMatch(/Deep analysis: (?:started|queued)/u);
        child = spawn(process.execPath, [cli, "hub", "--foreground", "--no-open", "--port", String(await freePort())], {
          cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        });
      } else {
        // The dashboard door: free setup for the agent, then MEX serves the link from this process.
        child = spawn(process.execPath, [cli, "--no-wait", "--no-open", "--port", String(await freePort())], {
          cwd: repo, env: agent, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        });
      }
      const link = await signIn(child, 30_000);
      await page.goto(link);
      const origin = new URL(link).origin;
      await page.goto(origin + "/setup");
      await page.getByRole("link", { name: /^shop/ }).click();
      await expect(page).toHaveURL(/\/repos\/[^/]+\/setup/u);
      const repoPath = new URL(page.url()).pathname.replace(/\/setup$/u, "");
      const steps = page.getByRole("region", { name: "Setup steps" });
      await expect(steps.getByRole("heading", { name: "Deep analysis" })).toBeVisible();
      await expect(steps.getByRole("link", { name: "Run Deep analysis" })).toBeVisible();

      await page.goto(origin + repoPath);
      const card = page.getByRole("region", { name: "Quick setup findings" });
      await expect(card.getByRole("link", { name: "Run Deep analysis" })).toBeVisible();
      await card.getByRole("link", { name: "Run Deep analysis" }).click();
      await expect(page).toHaveURL(/deep/u);
      // The offer only explains and asks; nothing starts and no money figures show.
      await expect(page.locator("body")).not.toContainText(/\$\s?\d|tokens?\b|USD/iu);
    } finally {
      try { if (child) await stop(child); }
      finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
}
