import { describe, expect, it } from "vitest";
import { homeLostOnRebuild } from "../home-durability.js";

const overlayRoot = "1 0 0:50 / / rw,relatime - overlay overlay rw,lowerdir=/x";
const volume = "2 1 8:1 /var/lib/docker/volumes/mex/_data /root/.mex rw,relatime - ext4 /dev/sda1 rw";
const workspace = "3 1 8:1 /home/me/code /workspaces/my\\040repo rw - ext4 /dev/sda1 rw";
const probe = (mounts: string, extra: Partial<Parameters<typeof homeLostOnRebuild>[1]> = {}) => ({
  platform: "linux" as const, env: {}, exists: (path: string) => path === "/.dockerenv", mounts: () => mounts, realpath: (path: string) => path, ...extra,
});

describe("D4 MEX home in a dev container", () => {
  it("warns when the home sits on the container's own overlay root", () => {
    expect(homeLostOnRebuild("/root/.mex", probe([overlayRoot, workspace].join("\n")))).toBe(true);
  });

  it("stays quiet when a volume is mounted at the home or above it", () => {
    expect(homeLostOnRebuild("/root/.mex", probe([overlayRoot, volume].join("\n")))).toBe(false);
    expect(homeLostOnRebuild("/workspaces/my repo/.mex", probe([overlayRoot, workspace].join("\n")))).toBe(false);
  });

  it("recognizes Codespaces and dev container variables without a marker file", () => {
    for (const env of [{ CODESPACES: "true" }, { REMOTE_CONTAINERS: "true" }]) {
      expect(homeLostOnRebuild("/home/codespace/.mex", probe(overlayRoot, { env, exists: () => false }))).toBe(true);
    }
  });

  it("claims nothing outside a container, off Linux, or when the mounts can't be read", () => {
    expect(homeLostOnRebuild("/root/.mex", probe(overlayRoot, { exists: () => false }))).toBe(false);
    expect(homeLostOnRebuild("/root/.mex", probe(overlayRoot, { platform: "darwin" }))).toBe(false);
    expect(homeLostOnRebuild("/root/.mex", probe("", { mounts: () => { throw new Error("EACCES"); } }))).toBe(false);
    expect(homeLostOnRebuild("/root/.mex", probe(""))).toBe(false);
  });
});
