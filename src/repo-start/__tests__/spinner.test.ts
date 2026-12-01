import { expect, it } from "vitest";
import { startSpinner } from "../spinner.js";

it("keeps drawing while the main thread is busy", async () => {
  const spinner = startSpinner({ capture: true });
  try {
    spinner.update("\r\x1b[2Kworking \0");
    const framesOf = () => spinner.output().match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu) ?? [];
    // The child has to be up and drawing before the block. Under load its start
    // lands inside a fixed wait, so the block then sees only the first frame.
    const readyBy = Date.now() + 5_000;
    while (Date.now() < readyBy && framesOf().length === 0) await new Promise(resolve => setTimeout(resolve, 20));
    const before = framesOf();
    expect(before.length).toBeGreaterThan(0);
    const started = Date.now();
    while (Date.now() - started < 1_200) { /* the main thread is blocked, as git and the checker block it */ }
    await new Promise(resolve => setTimeout(resolve, 100));
    const after = framesOf();
    expect(after.length).toBeGreaterThan(before.length);
    expect(new Set(after).size).toBeGreaterThan(1);
  } finally { await spinner.stop(); }
});
