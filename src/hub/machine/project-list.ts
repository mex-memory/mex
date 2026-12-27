import { readFile, stat as statPath } from "node:fs/promises";
import { basename, join } from "node:path";
import { openRecordReadOnly } from "../../record/index.js";
import type { LocationOptions } from "../../record/location.js";

/** The switcher and every page read this list, so it is capped and never blocks on a slow folder. */
export const PROJECT_LIMIT = 500;
export const CHECKOUTS_PER_PROJECT = 64;
const EXISTS_WAIT_MS = 1_500;
const EXISTS_CACHE_LIMIT = 2_048;

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: "git" | "folder";
  readonly shared: boolean;
  readonly provisional: "unborn" | "shallow" | null;
  readonly checkouts: readonly { path: string; state: "on" | "off" | "off until"; offUntil: string | null; exists: boolean; legacy?: true }[];
}

type Check = { exists?: boolean; pending?: Promise<boolean> };
type Stat = (path: string) => Promise<unknown>;

/**
 * Whether checkout folders exist, without blocking the background process. A
 * disconnected network drive can hold a file-system call for many seconds: one
 * check per path stays in flight, and a slow answer falls back to the last one
 * (present, the first time), so the page never claims a folder is gone just
 * because its drive is slow.
 */
export class FolderPresence {
  #checks = new Map<string, Check>();

  constructor(private readonly stat: Stat = statPath, private readonly waitMs = EXISTS_WAIT_MS) {}

  async exists(path: string): Promise<boolean> {
    let check = this.#checks.get(path);
    if (!check) {
      if (this.#checks.size >= EXISTS_CACHE_LIMIT) this.#prune();
      this.#checks.set(path, check = {});
    }
    const entry = check;
    entry.pending ??= this.stat(path).then(() => true, (error: NodeJS.ErrnoException) => error?.code !== "ENOENT" && error?.code !== "ENOTDIR")
      .then(exists => {
        entry.exists = exists;
        entry.pending = undefined;
        return exists;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([entry.pending, new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(entry.exists ?? true), this.waitMs);
        timer.unref?.();
      })]);
    } finally { clearTimeout(timer); }
  }

  /** Forget settled answers first; a check still in flight is kept so a slow path never gets a second one. */
  #prune() {
    for (const [path, check] of this.#checks) if (!check.pending) this.#checks.delete(path);
  }
}

const LEGACY_CACHE_MS = 30_000;
const CONFIG_LIMIT = 1024 * 1024;

/**
 * C9: whether a checkout still has MEX 0.8 files that no upgrade handled (the
 * rule in src/upgrade/marker.ts), read without blocking and cached briefly.
 * Unknown or slow counts as "no", so the card never appears without cause.
 */
export class LegacyFiles {
  #checks = new Map<string, { at: number; value?: boolean; pending?: Promise<boolean> }>();

  constructor(private readonly now: () => number = () => performance.now(), private readonly waitMs = EXISTS_WAIT_MS) {}

  async pending(root: string): Promise<boolean> {
    const now = this.now();
    let check = this.#checks.get(root);
    if (check?.value !== undefined && !check.pending && now - check.at < LEGACY_CACHE_MS) return check.value;
    if (!check) {
      if (this.#checks.size >= EXISTS_CACHE_LIMIT) for (const [key, entry] of this.#checks) if (!entry.pending) this.#checks.delete(key);
      this.#checks.set(root, check = { at: now });
    }
    const entry = check;
    entry.pending ??= readLegacy(root).catch(() => false).then(value => {
      entry.value = value;
      entry.at = this.now();
      entry.pending = undefined;
      return value;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([entry.pending, new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(entry.value ?? false), this.waitMs);
        timer.unref?.();
      })]);
    } finally { clearTimeout(timer); }
  }
}

async function readLegacy(root: string): Promise<boolean> {
  const present = async (path: string) => statPath(path).then(() => true, () => false);
  const [router, context] = await Promise.all([present(join(root, ".mex", "ROUTER.md")), present(join(root, ".mex", "context"))]);
  if (!router && !context) return false;
  const config = join(root, ".mex", "config.json");
  const info = await statPath(config).catch(() => undefined);
  if (!info?.isFile() || info.size > CONFIG_LIMIT) return true;
  try {
    const value = JSON.parse((await readFile(config, "utf8")).replace(/^\uFEFF/u, "")) as { upgrade?: { from?: unknown } } | null;
    return value?.upgrade?.from !== "0.8";
  } catch { return true; }
}

/** A repo removed with its data kept stays out of the list until `mex` runs in it again. */
const LISTED = `NOT EXISTS (SELECT 1 FROM settings WHERE scope=projects.id AND key='repo.removed')`;

/** Every project this home knows, for the repo switcher. Read-only; empty before first use. */
export async function listProjects(location: LocationOptions, presence = new FolderPresence(), legacy = new LegacyFiles()): Promise<ProjectSummary[]> {
  const reader = openRecordReadOnly(location);
  if (!reader) return [];
  let projects, checkouts;
  try {
    projects = reader.all<{ id: string; root_path: string; kind: "git" | "folder"; shared: number }>(
      `SELECT id, root_path, kind, shared FROM projects WHERE ${LISTED} ORDER BY id LIMIT ?`, PROJECT_LIMIT);
    checkouts = reader.all<{ project_id: string; path: string; state: "on" | "off" | "off until"; off_until: string | null; provisional: "unborn" | "shallow" | null }>(
      `SELECT project_id, path, state, off_until, provisional FROM (
         SELECT *, row_number() OVER (PARTITION BY project_id ORDER BY path) AS n FROM checkouts
           WHERE project_id IN (SELECT id FROM projects WHERE ${LISTED} ORDER BY id LIMIT ?)
       ) WHERE n <= ? ORDER BY path`, PROJECT_LIMIT, CHECKOUTS_PER_PROJECT);
  } finally {
    reader.close();
  }
  const found = await Promise.all(checkouts.map(async row => {
    const exists = await presence.exists(row.path);
    return { row, exists, legacy: exists && await legacy.pending(row.path) };
  }));
  const byProject = new Map<string, typeof found>();
  for (const item of found) {
    const rows = byProject.get(item.row.project_id);
    if (rows) rows.push(item);
    else byProject.set(item.row.project_id, [item]);
  }
  return projects.map((project) => {
    const rows = byProject.get(project.id) ?? [];
    return {
      id: project.id,
      name: basename(project.root_path) || project.root_path,
      kind: project.kind,
      shared: project.shared === 1,
      provisional: rows.find(({ row }) => row.provisional !== null)?.row.provisional ?? null,
      checkouts: rows.map(({ row, exists, legacy }) => ({
        path: row.path, state: row.state, offUntil: row.off_until, exists, ...(legacy ? { legacy: true as const } : {}),
      })),
    };
  }).sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}
