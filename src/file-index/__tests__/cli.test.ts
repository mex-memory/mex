import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { program } from "../../cli.js";

it("keeps index status and outline machine-readable with --json on either side of the subcommand", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mex-index-cli-"));
  const cwd = process.cwd();
  const exitCode = process.exitCode;
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    mkdirSync(home);
    for (const key of ["MEX_HOME", "HOME", "USERPROFILE"]) vi.stubEnv(key, home);
    vi.stubEnv("MEX_BACKGROUND", "0");
    vi.stubEnv("MEX_TELEMETRY", "0");
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "example.ts"), "export function answer() { return 42; }\n");
    process.chdir(repo);
    const run = async (args: string[], code = 0) => {
      log.mockClear();
      process.exitCode = 0;
      await program.parseAsync(["index", ...args], { from: "user" });
      expect(process.exitCode).toBe(code);
      return log.mock.calls.flat().join("\n");
    };
    expect(await run(["status"])).toContain("no index yet");
    expect(JSON.parse(await run(["status", "--json"]))).toMatchObject({ indexed: false });
    expect(JSON.parse(await run(["--json", "outline", "example.ts"], 1))).toEqual({ path: "example.ts", not_indexed: "not in the index" });
    await run(["--workers", "0", "--json"]);
    expect(JSON.parse(await run(["--json", "status"]))).toMatchObject({ indexed: 1 });
    expect(JSON.parse(await run(["outline", "example.ts", "--json"]))).toMatchObject({
      path: "example.ts", symbols: expect.arrayContaining([expect.objectContaining({ name: "answer" })]),
    });
  } finally {
    process.chdir(cwd);
    process.exitCode = exitCode;
    log.mockRestore();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
