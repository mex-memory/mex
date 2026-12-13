import { describe, expect, it } from "vitest";
import { dashboardArgs } from "../dashboard-args.js";

describe("dashboard launch arguments", () => {
  it("accepts bare mex and the hidden hub alias with their dashboard flags", () => {
    expect(dashboardArgs([])).toEqual({ hub: false, open: true, foreground: false });
    expect(dashboardArgs(["--no-open"])).toEqual({ hub: false, open: false, foreground: false });
    expect(dashboardArgs(["hub"])).toEqual({ hub: true, open: true, foreground: false });
    expect(dashboardArgs(["hub", "--foreground", "--no-open"])).toEqual({ hub: true, open: false, foreground: true });
  });

  it("leaves help, setup options, ports and validation to Commander", () => {
    for (const args of [
      ["--terminal"], ["--folder"], ["--no-wait"], ["setup"], ["--help"], ["--port", "4321"],
      ["hub", "--port", "0"], ["hub", "--help"], ["--foreground"], ["--no-open", "--no-open"], ["hub", "--typo"],
    ]) expect(dashboardArgs(args), args.join(" ")).toBeUndefined();
  });
});
