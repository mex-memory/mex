import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const empty = { treeKb: 0, largestKb: 0 };
const CIM_ROWS = "$ErrorActionPreference = 'Stop'; Get-CimInstance -ClassName Win32_Process " +
  "-Property ProcessId,ParentProcessId,WorkingSetSize | ForEach-Object { " +
  "'{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize }";

/** The sum and largest RSS (KiB) in a snapshot of the requested process tree. */
export function processTreeUsage(out, pid, rssDivisor = 1) {
  const children = new Map(); const rss = new Map();
  for (const line of out.trim().split("\n")) {
    const [p, pp, r] = line.trim().split(/\s+/).map(Number);
    if (![p, pp, r].every(Number.isFinite)) continue;
    rss.set(p, r / rssDivisor);
    if (!children.has(pp)) children.set(pp, []);
    children.get(pp).push(p);
  }
  let treeKb = 0; let largestKb = 0;
  const stack = [pid]; const seen = new Set();
  while (stack.length) {
    const p = stack.pop();
    if (seen.has(p)) continue;
    seen.add(p);
    const resident = rss.get(p) ?? 0;
    treeKb += resident;
    largestKb = Math.max(largestKb, resident);
    for (const c of children.get(p) ?? []) stack.push(c);
  }
  return { treeKb, largestKb };
}

export function sampleProcessTree(pid, signal) {
  try {
    if (process.platform === "win32") {
      return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", CIM_ROWS], {
        encoding: "utf8", windowsHide: true, timeout: 5000, signal,
      }).then(({ stdout }) => processTreeUsage(stdout, pid, 1024), () => empty);
    }
    const stdout = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss="], { encoding: "utf8" });
    return processTreeUsage(stdout, pid);
  } catch { return empty; }
}

/** Keep at most one Windows snapshot in flight, and stop it when the command closes. */
export function processTreeSampler(pid, onSample) {
  const controller = new AbortController();
  let pending = false;
  return {
    sample() {
      if (!pid || pending || controller.signal.aborted) return;
      const usage = sampleProcessTree(pid, controller.signal);
      if (usage instanceof Promise) {
        pending = true;
        void usage.then(value => {
          pending = false;
          if (!controller.signal.aborted) onSample(value);
        });
      } else onSample(usage);
    },
    stop() { controller.abort(); },
  };
}
