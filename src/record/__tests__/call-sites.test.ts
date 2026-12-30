import crossSpawn from "cross-spawn";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRecordReadOnly } from "../index.js";
import { runToolInteractive } from "../../sync/index.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mex-call-sites-"));
  mkdirSync(join(root, ".mex"));
  vi.stubEnv("MEX_HOME", join(root, "user-home"));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
function rows() {
  const reader = openRecordReadOnly()!;
  try { return reader.all<{ purpose: string; agent: string; model: string; input: number; cache_write: number; cache_read: number; output: number; estimated: number; project_id: string; kind: string; session_id: string | null }>("SELECT * FROM model_calls ORDER BY id"); }
  finally { reader.close(); }
}
describe("kept agent launches account without changing outcomes", () => {
  it("records synchronous sync launches while preserving inherited stdio", () => {
    const stub = vi.spyOn(crossSpawn, "sync").mockReturnValue({ status: 0 } as ReturnType<typeof crossSpawn.sync>);
    expect(runToolInteractive("claude", "Synthetic prompt", root)).toBe(true);
    expect(rows().map((r) => [r.purpose, r.agent, r.kind, r.input, r.estimated])).toEqual([
      ["sync.interactive", "claude", "interactive", 0, 0],
    ]);
    expect(stub.mock.calls.every((call) => call[2]?.stdio === "inherit")).toBe(true);
  });
});
