import { basename, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { GRAPH_ENGINE_CONTRACT, GRAPH_ENGINE_ENV, NO_NATIVE_ENGINE, resolveGraphEngine } from "../native-engine.js";

const { resolvePackage, exists, version } = vi.hoisted(() => ({
  resolvePackage: vi.fn(),
  exists: vi.fn(),
  version: vi.fn(),
}));
vi.mock("node:module", async (original) => ({
  ...await original<typeof import("node:module")>(),
  createRequire: () => ({ resolve: resolvePackage }),
}));
vi.mock("node:fs", async (original) => ({
  ...await original<typeof import("node:fs")>(),
  existsSync: exists,
}));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawnSync: version,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it.each([true, false])("resolves the Windows Arm graph engine when native is installed: %s", (installed) => {
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: "win32" },
    arch: { value: "arm64" },
  }));
  vi.stubEnv(GRAPH_ENGINE_ENV, undefined);
  const name = "mex-agent-graph-win32-arm64";
  const directory = resolve("fixture", name);
  const binary = join(directory, "bin", "mex-graph.exe");
  resolvePackage.mockImplementation(() => {
    if (!installed) throw new Error("Optional package missing");
    return join(directory, "package.json");
  });
  exists.mockImplementation((path: string) => path === binary || basename(path) === "mex-graph.wasm");
  version.mockReturnValue({ status: 0, stdout: JSON.stringify({ version: "0.1.0", contract: GRAPH_ENGINE_CONTRACT }) });

  expect(resolveGraphEngine()).toMatchObject(installed
    ? { kind: "native", path: binary }
    : { kind: "wasi", nativeUnavailable: NO_NATIVE_ENGINE });
  expect(resolvePackage.mock.calls).toEqual([[`${name}/package.json`]]);
  expect(version).toHaveBeenCalledTimes(1);
  expect(version.mock.calls[0]?.[0]).toBe(installed ? binary : process.execPath);
});
