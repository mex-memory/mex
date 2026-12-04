import { execFile } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { binaryFileName } from "../../shim/binary.js";

const native = fileURLToPath(new URL("../../../../native/", import.meta.url));
const exec = promisify(execFile);

export async function behaviorHookBinary(directory: string, timeout = 240_000): Promise<string> {
  const prebuilt = process.env.MEX_HOOK_BINARY;
  if (prebuilt) return prebuilt;

  const binary = join(directory, binaryFileName());
  // A cold Go build can outlast the worker's RPC deadline if it blocks the event loop.
  await exec("go", ["build", "-buildvcs=false", "-tags=mex_behavior_test", "-o", binary, "./cmd/mex-hook"], {
    cwd: native,
    env: { ...process.env, CGO_ENABLED: "0" },
    timeout,
    windowsHide: true,
  });
  return binary;
}
