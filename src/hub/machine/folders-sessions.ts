import { constants } from "node:fs";
import type * as fs from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { agentSettingsPath } from "../../install/settings.js";
import { jsonLines, object } from "../../record/usage.js";
import { candidateAgents, type CandidateAgent, type FolderSighting } from "./folders-record.js";
import { machineTime } from "./machine-projects.js";

const ENTRY_LIMIT = 2048;
const FILE_LIMIT = 64;
const PREFIX_BYTES = 32 << 10;
const CHUNK_BYTES = 4 << 10;
const SCAN_MS = 600;
const CODEX_SOURCES = new Set<unknown>([undefined, "cli", "vscode", "mcp", "appServer", "app-server"]);
type SessionFs = Pick<typeof fs, "lstat" | "opendir" | "open"> & {
  realpath(path: string): Promise<string>;
};
type File = { path: string; at: number };

async function recentFiles(agent: CandidateAgent, base: string, io: SessionFs, signal: AbortSignal): Promise<File[]> {
  const newest: File[] = [];
  let visited = 0;
  async function scan(directory: string, depth: number) {
    if (signal.aborted || visited >= ENTRY_LIMIT) return;
    try {
      const info = await io.lstat(directory);
      signal.throwIfAborted();
      if (!info.isDirectory() || info.isSymbolicLink() || relative(directory, await io.realpath(directory))) return;
      signal.throwIfAborted();
      const dir = await io.opendir(directory);
      const children: string[] = [];
      try {
        while (!signal.aborted && visited < ENTRY_LIMIT) {
          const entry = await dir.read();
          if (!entry) break;
          visited++;
          if (entry.isSymbolicLink()) continue;
          const path = join(directory, entry.name);
          if (entry.isDirectory() && depth < (agent === "claude-code" ? 1 : 8)) children.push(path);
          if (!entry.isFile() || !entry.name.endsWith(".jsonl") || agent === "claude-code" && depth !== 1) continue;
          signal.throwIfAborted();
          const file = await io.lstat(path).catch(() => undefined);
          if (!file?.isFile() || !file.size || newest.length >= FILE_LIMIT && file.mtimeMs <= newest.at(-1)!.at) continue;
          newest.push({ path, at: file.mtimeMs });
          newest.sort((a, b) => b.at - a.at || a.path.localeCompare(b.path));
          if (newest.length > FILE_LIMIT) newest.pop();
        }
      } finally { await dir.close(); }
      // Codex's directory names are dates. Visit recent dates first when the
      // discovery cap prevents scanning all the older directories.
      for (const child of children.sort().reverse()) await scan(child, depth + 1);
    } catch { /* Missing, redirected or inaccessible session directory. */ }
  }
  await scan(base, 0);
  return newest;
}

function sessionDirectory(agent: CandidateAgent, row: Record<string, unknown>): string | null | undefined {
  if (agent === "claude-code") {
    if (row.isSidechain || row.agentId || typeof row.entrypoint === "string" && /^(?:sdk|print|non.?interactive|headless)/iu.test(row.entrypoint)) return null;
    return typeof row.cwd === "string" && row.cwd ? row.cwd : undefined;
  }
  const payload = object(row.payload);
  if (row.type === "session_meta" && payload && (!CODEX_SOURCES.has(payload.source) || payload.parent_thread_id
    || payload.thread_source && payload.thread_source !== "user" || payload.originator === "codex_exec")) return null;
  if (row.type !== "session_meta" && row.type !== "turn_context") return undefined;
  return typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : undefined;
}

async function firstDirectory(agent: CandidateAgent, path: string, io: SessionFs, signal: AbortSignal): Promise<string | null | undefined> {
  signal.throwIfAborted();
  const expected = await io.lstat(path, { bigint: true });
  if (!expected.isFile() || expected.isSymbolicLink()) return;
  signal.throwIfAborted();
  const handle = await io.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    signal.throwIfAborted();
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino) return;
    signal.throwIfAborted();
    if (relative(path, await io.realpath(path))) return;
    let cwd: string | null | undefined;
    const decoder = jsonLines(row => { cwd = sessionDirectory(agent, row); }, undefined, PREFIX_BYTES);
    const buffer = Buffer.alloc(CHUNK_BYTES);
    for (let offset = 0; offset < PREFIX_BYTES && cwd === undefined;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, PREFIX_BYTES - offset), offset);
      if (!bytesRead) { decoder.end(); break; }
      offset += bytesRead;
      let start = 0;
      // The decoder only sees complete lines up to the first cwd. Bytes read
      // ahead in the last small chunk are discarded without decoding.
      const chunk = buffer.subarray(0, bytesRead);
      for (let nl = chunk.indexOf(10); nl >= 0 && cwd === undefined; nl = chunk.indexOf(10, start)) {
        decoder.write(chunk.subarray(start, nl + 1));
        start = nl + 1;
      }
      if (cwd === undefined && start < chunk.length) decoder.write(chunk.subarray(start));
    }
    return cwd;
  } finally { await handle.close(); }
}

export async function localSessionSightings(userHome: string, env: NodeJS.ProcessEnv, io: SessionFs, signal: AbortSignal): Promise<FolderSighting[]> {
  // An isolated installation can explicitly use the user's standard histories
  // for suggestions. Never fall back to a different profile just because one is empty.
  const sessionEnv = env.MEX_SETUP_USE_DEFAULT_SESSIONS === "1" ? {} : env;
  const sightings: FolderSighting[] = [];
  for (const agent of candidateAgents) {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(SCAN_MS)]);
    try {
      signal.throwIfAborted();
      const home = dirname(agentSettingsPath(agent, userHome, sessionEnv));
      const root = await io.realpath(home);
      budget.throwIfAborted();
      if ((await io.lstat(home)).isSymbolicLink()) continue;
      const base = join(root, agent === "claude-code" ? "projects" : "sessions");
      // Check the newest files first and leave some time for their small prefix
      // reads even if a history contains thousands of entries.
      const discovery = AbortSignal.any([budget, AbortSignal.timeout(SCAN_MS / 2)]);
      for (const file of await recentFiles(agent, base, io, discovery)) {
        if (budget.aborted) break;
        const at = machineTime(file.at);
        if (!at) continue;
        try {
          const path = await firstDirectory(agent, file.path, io, budget);
          if (path) sightings.push({ path, agent, at });
        } catch { /* A file can disappear or be replaced during the scan. */ }
      }
    } catch { signal.throwIfAborted(); /* An agent may have no session history here. */ }
  }
  return sightings;
}
