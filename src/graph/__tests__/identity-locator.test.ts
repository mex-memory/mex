import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordLocation } from "../../record/location.js";
import * as project from "../../record/project.js";
import { graphLocation, verifiedGraphLocation } from "../storage.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "mex-graph-id-"));
  roots.push(dir);
  return dir;
};

describe("graph location when the project id is unknown", () => {
  it("does not write a locator, and does not remember the failure", () => {
    const home = temp();
    const root = temp();
    vi.spyOn(project, "projectIdentity").mockReturnValue({ kind: "unknown", rootPath: root, reason: "unanswered" } as project.ProjectIdentity);
    const options = { home, isNetwork: () => false as const };
    expect(() => verifiedGraphLocation(root, options)).toThrow(/didn't finish reading this repo's history, so MEX didn't open this repo's index/u);
    expect(() => graphLocation(root, options)).toThrow(/didn't finish reading this repo's history/u);
    expect(() => graphLocation(root, options)).toThrow(/didn't finish reading this repo's history/u);
    const location = recordLocation({ ...options, create: false });
    expect(existsSync(join(location.directory, "index-checkouts"))).toBe(false);
  });
});
