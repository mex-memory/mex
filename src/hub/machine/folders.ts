import { execFile } from "node:child_process";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { getSystemErrorMessage, promisify } from "node:util";
import type { MachineSetupCandidate, MachineSetupFolder, MachineSetupFolders, MachineSetupPath } from "@mex/hub-contracts/machine";
import type { LocationOptions } from "../../record/location.js";
import { refusedReason } from "../../repo-start/place.js";
import type { FolderPlaceReader } from "./folders-place.js";
import { candidateAgents, recordedFolderSightings, recordedSetupFolders, type FolderSighting, type KnownFolder } from "./folders-record.js";
import { localSessionSightings } from "./folders-sessions.js";
import { machineTime } from "./machine-projects.js";

const PAGE_SIZE = 100;
const MAX_SIGHTINGS_PER_AGENT = 500;
const MAX_CANDIDATE_PATHS = 128;
// Match heartbeatMaxAge in native/internal/hook/state.go.
const HEARTBEAT_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_BEAT_BYTES = 64 << 10;
const SLOW = "This drive is slow to answer";
const NO_GIT = "Needs a git repo for Deep analysis and sharing. You can still add this folder.";
const REFUSED = {
  home: "Your home folder can't be set up. Pick a project folder inside it.",
  "above-home": "This folder contains your home folder. Pick a project folder instead.",
  "drive-root": "A drive root can't be set up. Pick a project folder inside it.",
} as const;
const MEX_HOME_REASON = "This is where MEX keeps its data. Pick a project folder instead.";

const slowListing: MachineSetupFolders = { current: null, crumbs: [], folders: [], next: null, problem: { message: SLOW, retry: true } };

const exec = promisify(execFile);
async function windowsDrives(signal: AbortSignal): Promise<string[]> {
  try {
    const { stdout } = await exec("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command", "[System.IO.Directory]::GetLogicalDrives()",
    ], { encoding: "utf8", timeout: 2500, maxBuffer: 4096, windowsHide: true, signal });
    return stdout.split(/\s+/u).filter(path => /^[a-z]:\\$/iu.test(path));
  } catch {
    return [process.env.SystemDrive ?? win32.parse(homedir()).root.slice(0, 2)]
      .filter(drive => /^[a-z]:$/iu.test(drive)).map(drive => drive + "\\");
  }
}

type FolderFs = Pick<typeof fs, "access" | "lstat" | "stat" | "opendir" | "open"> & {
  realpath(path: string): Promise<string>;
};
interface FolderOptions extends LocationOptions {
  home: string;
  recordDirectory: string;
  now: () => number;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  tempRoots?: string[];
  paths?: typeof win32 | typeof posix;
  io?: FolderFs;
  drives?: (signal: AbortSignal) => Promise<string[]>;
  classify?: FolderPlaceReader;
  deadlineMs?: number;
}

function systemReason(error: unknown): string {
  const { errno, code } = (error ?? {}) as NodeJS.ErrnoException;
  if (typeof errno === "number" && errno < 0) return getSystemErrorMessage(errno);
  if (code === "ENOENT") return "the folder wasn't found";
  if (code === "EACCES" || code === "EPERM") return "access is denied";
  if (code === "ELOOP") return "the folder links back to itself";
  if (code === "ENOTDIR") return "the path isn't a folder";
  return "the folder isn't available";
}

export class SetupFolders {
  private readonly path;
  private readonly io;
  private readonly userHome;
  private readonly tempRoots;
  private readonly drives;
  private readonly classify: FolderPlaceReader;
  private readonly mexHomes;
  private active = 0;

  constructor(private readonly options: FolderOptions) {
    this.path = options.paths ?? (process.platform === "win32" ? win32 : posix);
    this.io = options.io ?? fs;
    this.userHome = options.userHome ?? homedir();
    this.tempRoots = options.tempRoots ?? [tmpdir(), ...(this.path === posix ? ["/tmp", "/var/tmp"] : [])];
    this.drives = options.drives ?? windowsDrives;
    this.classify = options.classify ?? (async (...args) => (await import("./folders-place.js")).readFolderPlaces(...args));
    this.mexHomes = [options.home, options.recordDirectory, this.path.join(this.userHome, ".mex")];
  }

  // A timeout ends the response, but a blocked OS call keeps its slot until it
  // returns. Two browsing requests can never consume the whole libuv pool.
  private async limited<T>(fallback: T, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active >= 2) return fallback;
    this.active++;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = run(controller.signal).finally(() => { this.active--; });
    try {
      return await Promise.race([finished, new Promise<T>(resolve => {
        timer = setTimeout(() => {
          resolve(fallback);
          controller.abort();
        }, this.options.deadlineMs ?? 3000);
      })]);
    } finally { clearTimeout(timer); }
  }

  private key(path: string): string {
    const normalized = this.path.resolve(path);
    return this.path === win32 ? normalized.replace(/[A-Z]/gu, letter => letter.toLowerCase()) : normalized;
  }

  private within(root: string, path: string): boolean {
    const rel = this.path.relative(this.key(root), this.key(path));
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + this.path.sep) && !this.path.isAbsolute(rel));
  }

  private input(raw: string): string | undefined {
    let path = raw.trim();
    if (/^(["']).*\1$/su.test(path)) path = path.slice(1, -1);
    if (/^file:/iu.test(path)) {
      try { path = fileURLToPath(path, { windows: this.path === win32 }); }
      catch { return undefined; }
    }
    if (path === "~" || path.startsWith("~/") || this.path === win32 && path.startsWith("~\\")) {
      path = this.path.join(this.userHome, path.slice(2));
    }
    if (this.path === win32) {
      path = path.replaceAll("/", "\\");
      if (/^[a-z]:$/iu.test(path)) path += "\\";
      // Allow extended-length paths, but never Windows device namespaces.
      if (/^\\\\\?\\UNC\\/iu.test(path)) path = "\\\\" + path.slice(8);
      else if (/^\\\\\?\\[a-z]:\\/iu.test(path)) path = path.slice(4);
      if (!/^(?:[a-z]:\\|\\\\[^\\.?][^\\]*\\[^\\]+(?:\\|$))/iu.test(path)
        || path.slice(2).includes(":")) return undefined;
    }
    return this.path.isAbsolute(path) && !path.includes("\0") && path.length <= 32_767 ? this.path.resolve(path) : undefined;
  }

  private async realDirectory(path: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const real = await this.io.realpath(path);
    signal.throwIfAborted();
    if (!(await this.io.stat(real)).isDirectory()) throw Object.assign(new Error("Not a folder"), { code: "ENOTDIR" });
    return real;
  }

  private async realOrPath(path: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    try { return await this.io.realpath(path); } catch { return path; }
  }

  private refusal(path: string, home: string): string | undefined {
    // Inject win32 path semantics in cross-platform tests. In production this
    // goes through the same check as terminal setup.
    const reason = this.path.sep === (process.platform === "win32" ? "\\" : "/")
      ? refusedReason(this.key(path), this.key(home))
      : this.path.dirname(path) === path ? "drive-root"
        : this.key(path) === this.key(home) ? "home"
          : this.within(path, home) ? "above-home" : undefined;
    return reason ? REFUSED[reason] : this.mexHomes.some(root => this.within(root, path)) ? MEX_HOME_REASON : undefined;
  }

  private known(): Map<string, KnownFolder> {
    return new Map(recordedSetupFolders(this.options).map(row => [this.key(row.path), row]));
  }

  private row(path: string, git: boolean, home: string, known: Map<string, KnownFolder>, cannotOpen?: string): MachineSetupFolder {
    const previous = known.get(this.key(path));
    const refusal = this.refusal(path, home);
    return {
      path, displayPath: path, name: this.path.basename(path) || path, git,
      canOpen: !cannotOpen, canAdd: !refusal && !cannotOpen && !previous,
      status: previous?.status ?? "new", repoId: previous?.repoId,
      reason: cannotOpen ?? refusal ?? (!git && !previous ? NO_GIT : undefined),
    };
  }

  private async hasGit(path: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    try {
      const marker = await this.io.lstat(this.path.join(path, ".git"));
      return marker.isDirectory() || marker.isFile() || marker.isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  private async visibleGit(path: string, signal: AbortSignal): Promise<boolean> {
    for (let folder = path; ; folder = this.path.dirname(folder)) {
      if (await this.hasGit(folder, signal)) return true;
      if (this.path.dirname(folder) === folder) return false;
    }
  }

  private async inspect(path: string, home: string, known: Map<string, KnownFolder>, signal: AbortSignal): Promise<MachineSetupFolder> {
    try {
      signal.throwIfAborted();
      await this.io.access(path, constants.R_OK | constants.X_OK);
      return this.row(path, await this.hasGit(path, signal), home, known);
    } catch (error) {
      signal.throwIfAborted();
      return this.row(path, false, home, known, "Can't open: " + systemReason(error));
    }
  }

  private crumbs(path: string): MachineSetupFolders["crumbs"] {
    const crumbs = [];
    for (let current = path; ; current = this.path.dirname(current)) {
      crumbs.push({ path: current, name: this.path.basename(current) || current });
      if (this.path.dirname(current) === current) return crumbs.reverse();
    }
  }

  private async directoryPage(path: string, after: string | undefined, signal: AbortSignal): Promise<string[]> {
    signal.throwIfAborted();
    const dir = await this.io.opendir(path);
    const page: string[] = [];
    // Keep only the first page's worth of names after the cursor. This is
    // stable across reads even when the OS enumerates in a different order.
    try {
      for (;;) {
        signal.throwIfAborted();
        const entry = await dir.read();
        if (!entry) break;
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === ".git" || after !== undefined && entry.name <= after) continue;
        if (page.length > PAGE_SIZE && entry.name >= page[PAGE_SIZE]!) continue;
        page.push(entry.name);
        page.sort();
        if (page.length > PAGE_SIZE + 1) page.pop();
      }
    } finally { await dir.close(); }
    return page;
  }

  list(raw: string | null, after?: string, checkout?: string): Promise<MachineSetupFolders> {
    return this.limited(slowListing, async signal => {
      const empty = { current: null, crumbs: [], folders: [], next: null };
      const path = raw === null ? checkout ?? null : this.input(raw);
      if (path === undefined) return { ...empty, problem: { message: "Enter a full folder path.", retry: false } };
      const home = checkout ?? await this.realOrPath(this.userHome, signal);
      const known = checkout ? new Map<string, KnownFolder>() : this.known();
      if (path === null) {
        const starts = this.path === win32 ? await this.drives(signal) : [home, "/"];
        // Drive enumeration must not try opening each potentially disconnected drive.
        return { ...empty, folders: [...new Set(starts)].map(start => this.row(start, false, home, known)) };
      }
      let current: MachineSetupFolder | null = null;
      let crumbs: MachineSetupFolders["crumbs"] = [];
      try {
        const outside = () => ({ ...empty, problem: { message: "Choose a folder inside this checkout.", retry: false } });
        if (checkout && !this.within(checkout, path)) return outside();
        const real = await this.realDirectory(path, signal);
        if (checkout && (!this.within(checkout, real) || this.path.relative(checkout, real).split(this.path.sep).some(part => part.toLowerCase() === ".git"))) return outside();
        current = this.row(real, false, home, known);
        crumbs = this.crumbs(real).filter(crumb => !checkout || this.within(checkout, crumb.path));
        const names = await this.directoryPage(real, after, signal);
        current = await this.inspect(real, home, known, signal);
        const folders = [];
        for (const name of names.slice(0, PAGE_SIZE)) {
          folders.push(await this.inspect(this.path.join(real, name), home, known, signal));
        }
        return { current, crumbs, folders, next: names.length > PAGE_SIZE ? names[PAGE_SIZE - 1]! : null };
      } catch (error) {
        return { ...empty, current, crumbs, problem: { message: "Can't open: " + systemReason(error), retry: true } };
      }
    });
  }

  check(raw: string): Promise<MachineSetupPath> {
    return this.limited<MachineSetupPath>({ problem: SLOW + ". Try again." }, async signal => {
      const path = this.input(raw);
      if (!path) return { problem: "Enter a full folder path." };
      try {
        const home = await this.realOrPath(this.userHome, signal);
        const real = await this.realDirectory(path, signal);
        signal.throwIfAborted();
        await this.io.access(real, constants.R_OK | constants.X_OK);
        const known = this.known();
        const blocked = this.refusal(real, home);
        if (blocked) return { folder: this.row(real, false, home, known), problem: blocked };
        if (!await this.visibleGit(real, signal)) return { folder: this.row(real, false, home, known), problem: NO_GIT };
        const [place] = await this.classify([real], home, signal);
        if (!place || place.kind === "unanswered") return { problem: SLOW + ". Try again." };
        if (place.kind === "path-too-long") return { problem: "Git can't open this long path. Try a shorter path to the repo." };
        if (place.kind === "git-error") return { problem: "Git couldn't open this repo. " + place.detail.replace(/^fatal:\s*/iu, "") };
        const root = await this.realOrPath(place.root, signal);
        const folder = this.row(root, place.kind === "git", home, known);
        return { folder, problem: folder.reason };
      } catch (error) {
        return { problem: "Can't open: " + systemReason(error) + "." };
      }
    });
  }

  private async heartbeatSightings(signal: AbortSignal): Promise<FolderSighting[]> {
    const out: FolderSighting[] = [];
    for (const agent of candidateAgents) {
      signal.throwIfAborted();
      const path = this.path.join(this.options.home, "heartbeats", agent);
      try {
        // Only this install's real, owned heartbeat directories and small files.
        if (this.key(await this.io.realpath(path)) !== this.key(path)) continue;
        const dir = await this.io.opendir(path);
        try {
          for (let i = 0; i < MAX_SIGHTINGS_PER_AGENT; i++) {
            signal.throwIfAborted();
            const entry = await dir.read();
            if (!entry) break;
            if (!entry.isFile() || entry.isSymbolicLink()) continue;
            try {
              const file = this.path.join(path, entry.name);
              const info = await this.io.lstat(file);
              if (!info.isFile() || info.size > MAX_BEAT_BYTES || info.mtimeMs < this.options.now() - HEARTBEAT_AGE) continue;
              const at = machineTime(info.mtimeMs);
              if (!at) continue;
              signal.throwIfAborted();
              const handle = await this.io.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
              try {
                const buffer = Buffer.alloc(MAX_BEAT_BYTES + 1);
                const { bytesRead } = await handle.read(buffer);
                if (bytesRead > MAX_BEAT_BYTES) continue;
                const beat = JSON.parse(buffer.toString("utf8", 0, bytesRead));
                if (beat?.agent === agent && typeof beat.session_id === "string" && beat.session_id && typeof beat.cwd === "string") {
                  out.push({ path: beat.cwd, agent, at });
                }
              } finally { await handle.close(); }
            } catch { /* A hook can replace or prune the file while this read runs. */ }
          }
        } finally { await dir.close(); }
      } catch { signal.throwIfAborted(); /* An install may have no heartbeats. */ }
    }
    return out;
  }

  candidates(): Promise<MachineSetupCandidate[]> {
    const found: MachineSetupCandidate[] = [];
    return this.limited(found, async signal => {
      const seen = [
        ...recordedFolderSightings(this.options),
        ...await this.heartbeatSightings(signal),
        ...await localSessionSightings(this.userHome, this.options.env ?? process.env, this.io, signal),
      ];
      seen.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      const home = await this.realOrPath(this.userHome, signal);
      const excluded = [...this.tempRoots, ...this.mexHomes];
      const excludedPaths = [...excluded];
      for (const path of excluded) excludedPaths.push(await this.realOrPath(path, signal));
      const skip = (path: string) => excludedPaths.some(root => this.within(root, path));
      const sources = new Map<string, FolderSighting[]>();
      for (const sighting of seen) {
        const path = this.input(sighting.path);
        if (!path || skip(path)) continue;
        const observations = sources.get(this.key(path));
        if (observations) observations.push(sighting);
        else if (sources.size < MAX_CANDIDATE_PATHS) sources.set(this.key(path), [sighting]);
      }
      const directories = new Map<string, { path: string; seen: FolderSighting[] }>();
      for (const [path, observations] of sources) {
        signal.throwIfAborted();
        try {
          const canonical = await this.realDirectory(path, signal);
          if (skip(canonical) || this.refusal(canonical, home) || !await this.visibleGit(canonical, signal)) continue;
          const previous = directories.get(this.key(canonical));
          if (previous) previous.seen.push(...observations);
          else directories.set(this.key(canonical), { path: canonical, seen: observations });
        } catch { /* Missing, inaccessible, or moved folders are not suggestions. */ }
      }
      const entries = [...directories.values()];
      if (!entries.length) return found;
      const known = this.known();
      const places = await this.classify(entries.map(entry => entry.path), home, signal);
      const byRepo = new Map<string, MachineSetupCandidate>();
      for (const [index, place] of places.entries()) {
        if (place?.kind !== "git" || skip(place.root) || this.refusal(place.root, home)) continue;
        const key = this.key(await this.realOrPath(place.commonDir, signal));
        const current = byRepo.get(key);
        const agents = new Map(current?.agents.map(agent => [agent.agent, agent.lastAt]));
        for (const observation of entries[index]!.seen) {
          const previous = agents.get(observation.agent);
          if (!previous || observation.at > previous) agents.set(observation.agent, observation.at);
        }
        const newest = [...agents].map(([agent, lastAt]) => ({ agent, lastAt })).sort((a, b) => b.lastAt.localeCompare(a.lastAt));
        const prior = known.get(this.key(place.root));
        if (current) {
          current.agents = newest;
          if (prior && current.status === "new") Object.assign(current, { status: prior.status, repoId: prior.repoId, canAdd: false });
          continue;
        }
        const root = await this.realOrPath(place.root, signal);
        byRepo.set(key, { ...this.row(root, true, home, known), agents: newest });
      }
      return [...byRepo.values()].sort((a, b) => b.agents[0]!.lastAt.localeCompare(a.agents[0]!.lastAt)).slice(0, 50);
    });
  }
}
