import { afterEach, expect, it, vi } from "vitest";
import { healPersonalRules, maintainLauncher } from "../../cli-upkeep.js";
import { checkCommandHooks } from "../../install/hook-command-check.js";
import { uiPreference } from "../../settings/values.js";
import { runLocalDashboard } from "../dashboard-start.js";
import { runMachineHub } from "../machine/command.js";

vi.mock("../front-door.js", () => ({ frontDoor: () => ({ caller: "person", connection: "local" }) }));
vi.mock("../../record/index.js", () => ({ openRecordReadOnly: () => undefined }));
vi.mock("../../record/background-stop.js", () => ({ backgroundUninstalled: vi.fn() }));
vi.mock("../../settings/values.js", () => ({ uiPreference: vi.fn(() => "browser") }));
vi.mock("../../install/hook-command-check.js", () => ({ checkCommandHooks: vi.fn() }));
vi.mock("../../cli-upkeep.js", () => ({ healPersonalRules: vi.fn(), maintainLauncher: vi.fn() }));
vi.mock("../machine/command.js", () => ({ runMachineHub: vi.fn(async () => 0) }));

const originalExitCode = process.exitCode;
const local = { hub: false, open: true, foreground: false };

afterEach(() => {
  vi.clearAllMocks();
  process.exitCode = originalExitCode;
});

it("lets the command program handle terminal setup without starting dashboard maintenance", async () => {
  vi.mocked(uiPreference).mockReturnValueOnce("terminal");
  expect(await runLocalDashboard(local, [])).toBe(false);
  expect(checkCommandHooks).not.toHaveBeenCalled();
  expect(healPersonalRules).not.toHaveBeenCalled();
  expect(runMachineHub).not.toHaveBeenCalled();
  expect(maintainLauncher).not.toHaveBeenCalled();
});

it("waits for the current hook paths and personal Git exclusions before starting the dashboard", async () => {
  let finishHooks!: () => void;
  let finishExclusions!: () => void;
  vi.mocked(checkCommandHooks).mockImplementationOnce(() => new Promise<void>(resolve => { finishHooks = resolve; }));
  vi.mocked(healPersonalRules).mockImplementationOnce(() => new Promise<void>(resolve => { finishExclusions = resolve; }));
  const launch = runLocalDashboard(local, []);
  expect(checkCommandHooks).toHaveBeenCalledWith([], "command", { dashboardWillStart: true });
  expect(runMachineHub).not.toHaveBeenCalled();
  finishHooks();
  await Promise.resolve();
  expect(runMachineHub).not.toHaveBeenCalled();
  finishExclusions();
  expect(await launch).toBe(true);
  expect(runMachineHub).toHaveBeenCalledTimes(1);
  expect(maintainLauncher).toHaveBeenCalledTimes(1);
});
