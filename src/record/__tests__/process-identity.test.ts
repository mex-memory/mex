import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cliEntryPath } from "../../hooks/shim/launcher.js";
import { commandMatchesHome, commandTokens, endProcessTree, helperForHome, identifyBackgroundHelper, identifyProcess, isMexCommand, listProcessCommands, listWindowsProcessCommands, LOOKUP_MS, PROCESS_LIST_MS, windowsPowerShellArgs } from "../process-identity.js";

const temps: string[] = [];
const leftovers: Array<{ kill(signal?: NodeJS.Signals): boolean }> = [];
afterEach(() => {
  for (const child of leftovers.splice(0)) {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};

async function untilDead(pid: number): Promise<void> {
  const start = Date.now();
  while (alive(pid)) {
    if (Date.now() - start > 5_000) throw new Error(`process ${pid} is still running`);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}

it("gives the machine list longer than one pid lookup, and lets the script run", () => {
  expect(LOOKUP_MS).toBe(5_000);
  expect(PROCESS_LIST_MS).toBeGreaterThan(LOOKUP_MS);
  const args = windowsPowerShellArgs("Get-Process");
  expect(args).toContain("Bypass");
  expect(args.at(-1)).toBe("Get-Process");
});

it("retries a cold Windows list once and uses only the complete second snapshot", () => {
  const command = 'node "C:\\MEX Ω\\cli.js" __background';
  const snapshot = vi.fn(() => "87 " + Buffer.from(command, "utf16le").toString("base64") + "\r\n")
    .mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "ETIMEDOUT", stdout: "42 YQA=\r\n" }); });
  expect(listWindowsProcessCommands(snapshot)).toEqual({ ok: true, processes: [{ pid: 87, command }] });
  expect(snapshot).toHaveBeenCalledTimes(2);
});

it("refuses a second Windows timeout or a failed query even with partial output", () => {
  for (const code of ["ETIMEDOUT", "EACCES"]) {
    const snapshot = vi.fn(() => { throw Object.assign(new Error(), { code, stdout: "42 YQA=\r\n" }); });
    expect(listWindowsProcessCommands(snapshot)).toEqual({ ok: false, reason: code === "ETIMEDOUT" ? "timeout" : "unreadable" });
    expect(snapshot).toHaveBeenCalledTimes(code === "ETIMEDOUT" ? 2 : 1);
  }
  expect(listWindowsProcessCommands(() => "")).toEqual({ ok: false, reason: "unreadable" });
});

it("names a quiet pid as this home's helper only when the command says so", () => {
  const home = "C:\\mex\\home";
  const entry = "C:\\mex\\dist\\cli.js";
  const ours = `"C:\\node.exe" "${entry}" __background "${home}"`;
  expect(helperForHome(40, home, entry, { alive: () => true, read: () => ({ status: "ok", command: ours }) })).toBe("ours");
  expect(helperForHome(40, home, entry, { alive: () => true, read: () => ({ status: "ok", command: "C:\\Windows\\notepad.exe" }) })).toBe("other");
  expect(helperForHome(40, "C:\\mex\\other", entry, { alive: () => true, read: () => ({ status: "ok", command: ours }) })).toBe("other");
  expect(helperForHome(40, home, entry, { alive: () => true, read: () => ({ status: "timeout" }) })).toBe("unknown");
  expect(helperForHome(40, home, entry, { alive: () => true, read: () => ({ status: "unreadable" }) })).toBe("unknown");
  expect(helperForHome(40, home, entry, { alive: () => false, read: () => ({ status: "ok", command: "C:\\Windows\\notepad.exe" }) })).toBe("gone");
});

it("splits a command into arguments and does not treat a longer path as the same home", () => {
  const command = "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\mex\\dist\\cli.js\" __background \"C:\\mex\\home a\"";
  expect(commandTokens(command)).toEqual([
    "C:\\Program Files\\nodejs\\node.exe", "C:\\mex\\dist\\cli.js", "__background", "C:\\mex\\home a",
  ]);
  const entry = "C:\\mex\\dist\\cli.js";
  expect(commandMatchesHome(command, entry, "C:\\mex\\home a")).toBe(true);
  expect(commandMatchesHome(command, entry, "C:\\mex\\home")).toBe(false);
  expect(commandMatchesHome(command, "C:\\other\\dist\\cli.js", "C:\\mex\\home a")).toBe(false);
  expect(commandMatchesHome("C:\\Windows\\notepad.exe", entry, "C:\\mex\\home a")).toBe(false);
  expect(commandMatchesHome("node.exe C:\\mex\\dist\\graph-candidate.js", entry, "C:\\mex\\home a")).toBe(false);
});

it("requires a live Windows Node image and the exact background command before signaling", async () => {
  const home = "C:\\mex\\my home";
  const entry = "C:\\Program Files\\mex\\dist\\cli.js";
  const command = `"C:\\Program Files\\nodejs\\node.exe" --max-old-space-size=512 "${entry}" __background "${home}"`;
  const identify = (image: string, args = command, alive = () => true) => identifyBackgroundHelper(40, home, entry, 700, {
    platform: "win32", alive, read: async () => ({ status: "ok", image, command: args }),
  });

  expect(await identify("node.exe")).toBe("mex");
  expect(await identify("notepad.exe")).toBe("other");
  expect(await identify("node.exe", command.replace("__background", "hub"))).toBe("other");
  expect(await identify("node.exe", command.replace(home, home + "-other"))).toBe("other");
  let calls = 0;
  expect(await identify("node.exe", command, () => ++calls === 1)).toBe("gone");
});

it("stops this home's helper and leaves another home's helper running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mex-proc-"));
  temps.push(dir);
  const homeA = join(dir, "a");
  const homeB = join(dir, "b");
  const entry = cliEntryPath() ?? "";
  const sleeper = (home: string) => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", entry, "__background", home], {
    stdio: "ignore", windowsHide: true,
  });
  const first = sleeper(homeA);
  const second = sleeper(homeB);
  leftovers.push(first, second);
  const listed = await listProcessCommands();
  expect(listed.ok).toBe(true);
  if (!listed.ok) return;
  const commands = new Map(listed.processes.map(row => [row.pid, row.command]));
  expect(commandMatchesHome(commands.get(first.pid!) ?? "", entry, homeA)).toBe(true);
  expect(commandMatchesHome(commands.get(first.pid!) ?? "", entry, homeB)).toBe(false);
  expect(commandMatchesHome(commands.get(second.pid!) ?? "", entry, homeA)).toBe(false);
  endProcessTree(first.pid!);
  await untilDead(first.pid!);
  expect(alive(second.pid!)).toBe(true);
});

it("does not read a command for a process that is already gone", async () => {
  let reads = 0;
  expect(await identifyProcess(12, { alive: () => false, read: async () => { reads += 1; return { status: "ok", command: "node __background" }; } }))
    .toEqual({ kind: "gone" });
  expect(reads).toBe(0);
});

it("treats a lookup that says the process exited as gone", async () => {
  expect(await identifyProcess(12, { alive: () => true, read: async () => ({ status: "gone" }) })).toEqual({ kind: "gone" });
});

it("treats a process that exits during a slow lookup as gone", async () => {
  let running = true;
  const read = async () => {
    running = false;
    return { status: "timeout" as const };
  };
  expect(await identifyProcess(12, { alive: () => running, read })).toEqual({ kind: "gone" });
});

it("says the check timed out when the process is still there", async () => {
  expect(await identifyProcess(12, { alive: () => true, read: async () => ({ status: "timeout" }) }))
    .toEqual({ kind: "unknown", reason: "timeout" });
});

it("says the command could not be read", async () => {
  expect(await identifyProcess(12, { alive: () => true, read: async () => ({ status: "unreadable" }) }))
    .toEqual({ kind: "unknown", reason: "unreadable" });
  expect(await identifyProcess(12, { alive: () => true, read: async () => { throw new Error("failed"); } }))
    .toEqual({ kind: "unknown", reason: "unreadable" });
});

it("names MEX's helper without its folder", async () => {
  const command = "\"C:\\Program Files\\nodejs\\node.exe\" --max-old-space-size=512 C:\\mex\\cli.js __background";
  const found = await identifyProcess(12, { alive: () => true, read: async () => ({ status: "ok", command }) });
  expect(found).toEqual({ kind: "mex", name: "node.exe" });
  expect(found.name).not.toMatch(/[\\/]/u);
  expect(isMexCommand(command)).toBe(true);
});

it("names the code-map worker and not a folder with a similar name", async () => {
  const worker = "C:\\node\\node.exe C:\\mex\\dist\\graph-candidate.js";
  expect(await identifyProcess(12, { alive: () => true, read: async () => ({ status: "ok", command: worker }) }))
    .toEqual({ kind: "mex", name: "node.exe" });
  const similar = "C:\\node\\node.exe C:\\temp\\mex-graph-candidate-abc\\app.js";
  expect(await identifyProcess(12, { alive: () => true, read: async () => ({ status: "ok", command: similar }) }))
    .toEqual({ kind: "other", name: "node.exe" });
  expect(isMexCommand("C:\\Windows\\notepad.exe C:\\notes\\graph-candidate.js")).toBe(false);
});

it("names this program when the command runs it", async () => {
  const entry = process.argv[1];
  expect(entry).toBeTruthy();
  const command = `node ${entry} uninstall`;
  expect(await identifyProcess(12, { alive: () => true, read: async () => ({ status: "ok", command }) }))
    .toMatchObject({ kind: "mex" });
});

it("does not treat another program as MEX", async () => {
  const command = "C:\\Windows\\System32\\notepad.exe";
  expect(await identifyProcess(12, { alive: () => true, read: async () => ({ status: "ok", command }) }))
    .toEqual({ kind: "other", name: "notepad.exe" });
});

it("stops a process and the child it started, and leaves another process running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mex-process-tree-"));
  temps.push(dir);
  const script = join(dir, "parent.mjs");
  const pidFile = join(dir, "child-pid");
  writeFileSync(script, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true });",
    "child.unref();",
    "writeFileSync(process.argv[2], String(child.pid ?? ''));",
    "setInterval(() => {}, 1000);",
  ].join("\n"));
  const parent = spawn(process.execPath, [script, pidFile], { stdio: "ignore", windowsHide: true });
  leftovers.push(parent);
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  leftovers.push(bystander);
  const started = Date.now();
  let childPid = 0;
  while (!childPid) {
    try { childPid = Number(readFileSync(pidFile, "utf8")); } catch { /* not written yet */ }
    if (Date.now() - started > 5_000) throw new Error("the child pid was not written");
    if (!childPid) await new Promise(resolve => setTimeout(resolve, 20));
  }
  expect(parent.pid).toBeGreaterThan(1);
  expect(childPid).toBeGreaterThan(1);
  leftovers.push({ kill() { try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ } return true; } });
  expect(alive(parent.pid!)).toBe(true);
  expect(alive(childPid)).toBe(true);
  expect(alive(bystander.pid!)).toBe(true);
  endProcessTree(parent.pid!);
  await untilDead(parent.pid!);
  await untilDead(childPid);
  expect(bystander.pid).toBeGreaterThan(1);
  expect(alive(bystander.pid!)).toBe(true);
});

it("treats an already exited process as stopped", async () => {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", windowsHide: true });
  leftovers.push(child);
  await new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    child.once("error", reject);
  });
  expect(() => endProcessTree(child.pid!)).not.toThrow();
});
