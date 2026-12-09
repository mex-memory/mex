import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Wait until each process has really exited, optionally killing it first.
 * On Windows a killed or closing process already fails a signal-0 check while it
 * still holds its working folder and open files, so deleting a test's home right
 * after fails with EPERM. Waiting on a process handle covers that teardown.
 * Throws when a process is still there after `ms`.
 */
export async function waitForExit(pids: readonly number[], options: { kill?: boolean; ms?: number } = {}): Promise<void> {
  const targets = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
  if (targets.length === 0) return;
  const ms = options.ms ?? 5_000;
  if (process.platform === "win32") {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      // Only node and the graph engine are ours; a reused pid of another program is left alone.
      `$procs = @(Get-Process -Id ${targets.join(",")} -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -in @('node', 'mex-graph') })`,
      "foreach ($p in $procs) { $null = $p.Handle }",
      options.kill ? "foreach ($p in $procs) { try { $p.Kill() } catch { if (!$p.HasExited) { throw } } }" : "",
      "$clock = [Diagnostics.Stopwatch]::StartNew()",
      `foreach ($p in $procs) { if (!$p.WaitForExit([Math]::Max(0, ${ms} - [int]$clock.ElapsedMilliseconds))) { throw "process $($p.Id) did not exit" } }`,
    ].join("\n");
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: ms + 10_000 });
    return;
  }
  if (options.kill) for (const pid of targets) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  const end = Date.now() + ms;
  for (;;) {
    const left = targets.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
    if (left.length === 0) return;
    if (Date.now() > end) throw new Error(`Processes still running: ${left.join(", ")}`);
    await sleep(50);
  }
}
