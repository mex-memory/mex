import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTerminalSetup } from "../terminal.js";

const state = vi.hoisted(() => ({ committed: false }));
vi.mock("../terminal-ui.js", () => ({ createTerminalSetupUI: (_view: unknown, action: (value: unknown) => void) => {
  setTimeout(() => action({ type: "start" }), 0);
  return { update() {}, suspend: async () => {}, resume() {}, close: async () => {} };
} }));
vi.mock("../headless.js", () => ({ runHeadlessSetup: async () => ({ ready: true, mode: "code-repo", anchorNotes: [],
  message: "Review and commit the canonical MEX setup." }) }));
vi.mock("../../hub/setup/readiness.js", () => ({ projectSetupStatus: async () => ({ mode: "code-repo", ready: state.committed }) }));

const roots: string[] = [];
const inputTTY = Object.getOwnPropertyDescriptor(stdin, "isTTY");
const outputTTY = Object.getOwnPropertyDescriptor(stdout, "isTTY");
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (inputTTY) Object.defineProperty(stdin, "isTTY", inputTTY); else delete (stdin as { isTTY?: boolean }).isTTY;
  if (outputTTY) Object.defineProperty(stdout, "isTTY", outputTTY); else delete (stdout as { isTTY?: boolean }).isTTY;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("terminal completion", () => {
  it.each([true, false])("reports the commit state and points to the dashboard (committed: %s)", async committed => {
    state.committed = committed;
    const root = mkdtempSync(join(tmpdir(), "mex-terminal-completion-")); roots.push(root);
    mkdirSync(join(root, ".git"));
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("CI", ""); vi.stubEnv("TERM", "xterm");
    Object.defineProperty(stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(stdout, "isTTY", { configurable: true, value: true });
    const result = await runTerminalSetup({ mode: "code-repo", tools: [], openBrowser: false });
    expect(result).toMatchObject({ outcome: "complete", exitCode: 0 });
    if (committed) {
      expect(result.message).toContain("Setup complete");
      expect(result.message).not.toContain("Review and commit");
    } else {
      expect(result.message).toContain("Review and commit");
    }
    expect(result.message).toContain("Run `mex` to open the dashboard.");
    expect(result.message).not.toMatch(/Hub|--browser/u);
  });
});
