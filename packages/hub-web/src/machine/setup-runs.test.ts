import type { MachineSetupRun } from "@mex/hub-contracts/machine";
import { expect, it } from "vitest";
import { currentSetup, latestSelection } from "./setup-runs";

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
