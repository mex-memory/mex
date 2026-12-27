import { existsSync, readFileSync, realpathSync } from "node:fs";

/**
 * D4: in a dev container, MEX's home is lost when the container is rebuilt
 * unless it sits on a mounted volume. Linux only; anywhere else, or when the
 * mounts can't be read, nothing is claimed.
 */
export interface DurabilityProbe {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
  readonly mounts?: () => string;
  readonly realpath?: (path: string) => string;
}

export function homeLostOnRebuild(home: string, probe: DurabilityProbe = {}): boolean {
  if ((probe.platform ?? process.platform) !== "linux") return false;
  const env = probe.env ?? process.env;
  const exists = probe.exists ?? existsSync;
  const container = exists("/.dockerenv") || exists("/run/.containerenv") || env.REMOTE_CONTAINERS === "true"
    || env.CODESPACES === "true" || Boolean(env.DEVCONTAINER);
  if (!container) return false;
  let path = home, table;
  try { path = (probe.realpath ?? realpathSync)(home); } catch { /* the home may not exist yet */ }
  try { table = (probe.mounts ?? (() => readFileSync("/proc/self/mountinfo", "utf8")))(); } catch { return false; }
  let best: { point: string; type: string } | undefined;
  for (const line of table.split("\n")) {
    const [left, right] = line.split(" - ");
    const point = left?.split(" ")[4];
    const type = right?.split(" ")[0];
    if (!point || !type) continue;
    const mount = point.replace(/\\([0-7]{3})/gu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
    const inside = mount === "/" || path === mount || path.startsWith(mount.endsWith("/") ? mount : mount + "/");
    if (inside && (!best || mount.length >= best.point.length)) best = { point: mount, type };
  }
  // The container's own root (an overlay) is rebuilt with the container; a volume or bind mount isn't.
  if (!best) return false;
  return best.point === "/" || best.type === "overlay" || best.type === "tmpfs";
}
