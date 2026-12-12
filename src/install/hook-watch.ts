import { lstatSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { RecordWriter } from "../record/index.js";
import { HOOK_GUARD_PERIOD_MS, runHookGuard, watchableHookPaths, type HookGuardOptions } from "./hook-guard.js";
import { installPath, samePath } from "./files.js";
import { errorCode } from "./hook-policy.js";

interface Watch { handle: FSWatcher; names: Set<string>; identity: string; }

function watchTarget(path: string): { directory: string; name: string; identity: string } | undefined {
  for (let parent = dirname(path); parent !== path; parent = dirname(path)) {
    try {
      // Prefer the settings directory. Watching the parent catches atomic replacement of the file.
      const info = lstatSync(parent, { bigint: true });
      if (info.isDirectory()) return { directory: parent, name: basename(path), identity: `${info.dev}:${info.ino}:${info.birthtimeNs}` };
      return;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return;
      path = parent;
    }
  }
}

/** Owned by the worker lease. File events request checks and the periodic pass covers missed events. */
export class HookSettingsWatch {
  private watchers = new Map<string, Watch>();
  private dueAt = -Infinity;
  private periodicAt = -Infinity;

  constructor(private readonly writer: RecordWriter, private readonly options: HookGuardOptions = {},
    private readonly clock = Date.now) {}

  async check(dashboardOpened = false): Promise<void> {
    const now = this.clock();
    if (!dashboardOpened && now < this.periodicAt && now < this.dueAt) return;
    this.periodicAt = now + HOOK_GUARD_PERIOD_MS;
    this.dueAt = Infinity;
    const options: HookGuardOptions = { ...this.options, now, trigger: "background" };
    try { await runHookGuard(this.writer, options); }
    catch { /* A contending install owns the lock; the next watch event or poll retries. */ }
    this.bind(watchableHookPaths(this.writer, options));
  }

  private bind(paths: readonly string[]): void {
    const targets = new Map<string, Pick<Watch, "names" | "identity">>();
    for (const path of paths) {
      let target: ReturnType<typeof watchTarget>;
      let canonical: string;
      try { canonical = installPath(path); target = watchTarget(canonical); }
      catch { continue; }
      if (!target) continue;
      const names = targets.get(target.directory)?.names ?? new Set<string>();
      names.add(target.name);
      if (samePath(dirname(canonical), target.directory) && target.name === "hooks.json") {
        names.add("config.toml");
        names.add("requirements.toml");
      }
      targets.set(target.directory, { names, identity: target.identity });
    }
    for (const [directory, current] of this.watchers) {
      if (targets.get(directory)?.identity === current.identity) continue;
      current.handle.close();
      this.watchers.delete(directory);
    }
    for (const [directory, { names, identity }] of targets) {
      const current = this.watchers.get(directory);
      if (current) { current.names = names; continue; }
      try {
        const handle = watch(directory, { persistent: false }, (_event, name) => {
          const registered = this.watchers.get(directory)?.names;
          if (currentPlatformMatch(registered, name)) this.dueAt = Math.min(this.dueAt, this.clock() + 150);
        });
        this.watchers.set(directory, { handle, names, identity });
        const drop = () => { if (this.watchers.get(directory)?.handle === handle) this.watchers.delete(directory); };
        handle.on("close", drop);
        handle.on("error", () => { drop(); handle.close(); });
      } catch { /* Polling still covers paths that cannot be watched. */ }
    }
  }

  close(): void {
    for (const watcher of this.watchers.values()) watcher.handle.close();
    this.watchers.clear();
  }
}

function currentPlatformMatch(names: Set<string> | undefined, value: string | null): boolean {
  if (!names || value === null) return true;
  if (process.platform !== "win32") return names.has(value);
  return [...names].some(name => name.toLowerCase() === value.toLowerCase());
}
