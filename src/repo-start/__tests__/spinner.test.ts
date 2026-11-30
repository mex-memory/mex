import { expect, it } from "vitest";
import { startSpinner } from "../spinner.js";

it("keeps drawing while the main thread is busy", async () => {
  const spinner = startSpinner({ capture: true });
  try {
    spinner.update("\r\x1b[2Kworking \0");
    const start = Date.now();
    while (Date.now() - start < 350) { /* the main thread is blocked, as git and the checker block it */ }
    await new Promise(resolve => setTimeout(resolve, 30));
    const frames = spinner.output().match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu) ?? [];
    expect(new Set(frames).size).toBeGreaterThan(1);
  } finally { await spinner.stop(); }
});
