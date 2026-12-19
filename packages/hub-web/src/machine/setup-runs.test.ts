import type { MachineRepoSetup, MachineSetupRun } from "@mex/hub-contracts/machine";
import { expect, it } from "vitest";
import { currentSetup, latestSelection } from "./setup-runs";
import { scanResult } from "./setup-journey";

const run = (runId: string, groupId: string | null, state: MachineSetupRun["state"]) => ({ runId, groupId, state }) as MachineSetupRun;

it("shows the newest setup's repos and anything still going, not older finished ones", () => {
  const runs = [run("a", "new", "done"), run("b", "new", "failed"), run("c", "old", "needsYou"), run("d", "old", "done"), run("e", null, "done")];
  expect(currentSetup(runs).map(({ runId }) => runId)).toEqual(["a", "b", "c"]);
  expect(currentSetup([run("e", null, "done"), run("f", null, "done")]).map(({ runId }) => runId)).toEqual(["e"]);
  expect(currentSetup([])).toEqual([]);
});

it("never adds an older background scan to a new analysis selection", () => {
  const runs = [run("a", "new", "done"), run("b", "old", "running"), run("c", "new", "queued")];
  expect(latestSelection(runs).map(row => row.runId)).toEqual(["a", "c"]);
  expect(latestSelection([run("a", null, "done"), run("b", null, "running")])).toHaveLength(1);
  expect(latestSelection([])).toEqual([]);
});

it("keeps the chosen runs across partial retries and does not substitute a newer batch for missing results", () => {
  const runs = [run("other", "new", "running"), run("b", "retry", "done"), run("a", null, "done")];
  expect(currentSetup(runs, ["a", "b"]).map(row => row.runId)).toEqual(["b", "a"]);
  expect(latestSelection(runs, ["a"])).toEqual([runs[2]]);
  expect(currentSetup(runs, ["missing"])).toEqual([]);
  expect(latestSelection(runs, [])).toEqual([]);
});

it("requires a verified checkout and no gaps for automatic completion", () => {
  const done = { ...run("a", "first", "done"), path: "/app", steps: [] };
  const repo = { checkout: "/app" } as MachineRepoSetup;
  expect(scanResult(done, repo, false, false)).toBe("done");
  expect(scanResult(done, repo, true, false)).toBe("checking");
  expect(scanResult(done, repo, false, true)).toBe("unavailable");
  expect(scanResult(done, undefined, false, false)).toBe("unavailable");
  expect(scanResult(done, { ...repo, checkout: "/different" }, false, false)).toBe("unavailable");
  expect(scanResult(done, { ...repo, missingCheckout: true }, false, false)).toBe("missing");
  expect(scanResult({ ...done, steps: [{ kind: "agents", state: "gaps", text: "Unavailable" }] }, repo, false, false)).toBe("gaps");
});
