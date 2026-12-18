import { afterEach, describe, expect, it, vi } from "vitest";
import { noteProbe, setSessionPause, surfaces, what } from "../what.js";

const { spawnSync, binary, hooks } = vi.hoisted(() => ({ spawnSync: vi.fn(), binary: { path: "fixture-hook" as string | undefined }, hooks: { exists: false } }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawnSync,
}));
vi.mock("node:fs", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs")>(), existsSync: (path: string) => path === "fixture-hooks.db" ? hooks.exists : false,
}));
vi.mock("../../record/index.js", () => ({ recordLocation: () => ({ hooks: "fixture-hooks.db" }) }));
vi.mock("../native-rank.js", () => ({ rankBinary: () => binary.path }));
vi.mock("../context.js", () => ({ knowledgeProject: () => ({ projectId: "fixture", root: "checkout", location: { home: "/fixture/.mex" } }) }));
afterEach(() => { spawnSync.mockReset(); binary.path = "fixture-hook"; hooks.exists = false; });

describe("session answers come from the hook binary", () => {
  it("asks the binary for the session list and keeps its rows", () => {
    const report = { ok: true, registered: true, session: "s", lines: ["Session s in Codex", "Gave 1 (1 recipe): Run unit tests"], items: [], events: [] };
    spawnSync.mockReturnValue({ status: 0, stdout: JSON.stringify(report) });
    expect(what({ projectPath: "checkout" }, "s")).toEqual(report);
    expect(spawnSync).toHaveBeenLastCalledWith("fixture-hook", ["--what"], expect.objectContaining({ input: JSON.stringify({ cwd: "checkout", session: "s" }) }));
  });

  it("says plainly when the record can't be read, and never claims an empty session", () => {
    spawnSync.mockReturnValue({ status: 1, stdout: JSON.stringify({ ok: false, error: "MEX couldn't read its session record: locked" }) });
    expect(() => what({ projectPath: "checkout" })).toThrow("MEX couldn't read its session record: locked");
    spawnSync.mockReturnValue({ status: null, stdout: "", error: new Error("timed out") });
    expect(() => what({ projectPath: "checkout" })).toThrow("MEX couldn't read its session record. Try again.");
    binary.path = undefined;
    expect(what({ projectPath: "checkout" })).toMatchObject({ ok: true, gave: 0, items: [], lines: [expect.stringContaining("No MEX sessions")] });
    hooks.exists = true;
    expect(() => what({ projectPath: "checkout" })).toThrow("MEX's hook program is missing");
    expect(() => setSessionPause(true, { projectPath: "checkout" })).toThrow("no session can be paused");
  });

  it("sends pause and resume to the binary with the session asked for", () => {
    const result = { ok: true, action: "pause", session: "s", agent: "codex", changed: true, paused: true, repoOff: false, globalOff: false, message: "Paused MEX for the Codex session s." };
    spawnSync.mockReturnValue({ status: 0, stdout: JSON.stringify(result) });
    expect(setSessionPause(true, { projectPath: "checkout" }, "s")).toEqual(result);
    expect(spawnSync).toHaveBeenLastCalledWith("fixture-hook", ["--session-pause"], expect.objectContaining({ input: JSON.stringify({ cwd: "checkout", session: "s", paused: true }) }));
    spawnSync.mockReturnValue({ status: 1, stdout: JSON.stringify({ ...result, ok: false, changed: false, message: "No session in this checkout is paused. Nothing to resume." }) });
    expect(setSessionPause(false, { projectPath: "checkout" })).toMatchObject({ ok: false, message: "No session in this checkout is paused. Nothing to resume." });
    expect(() => setSessionPause(false, { projectPath: "checkout" }, "x\0y")).toThrow("isn't valid");
  });
});

it("keeps the two-second optional probes separate from the surface ledger read", () => {
  const options = { projectPath: "checkout" };
  spawnSync.mockReturnValue({ status: null, stdout: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) });
  for (const kind of ["opened", "wrong"] as const) {
    expect(noteProbe("mx_ruleaa", kind, options)).toBe(false);
    expect(spawnSync).toHaveBeenLastCalledWith("fixture-hook", ["--probe"], expect.objectContaining({ timeout: 2000 }));
  }
  expect(() => surfaces(options)).toThrow("The surface ledger is unavailable.");
  expect(spawnSync).toHaveBeenLastCalledWith("fixture-hook", ["--surfaces"], expect.objectContaining({ timeout: 2000 }));
  expect(noteProbe("mx_ruleaa", "wrong", options, { invocation: "report" })).toBe(false);
  expect(spawnSync).toHaveBeenLastCalledWith("fixture-hook", ["--probe"], expect.objectContaining({ timeout: 10_000 }));
});
