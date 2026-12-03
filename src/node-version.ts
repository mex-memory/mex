/**
 * Minimum Node.js release, matching `engines.node` in package.json. npm only
 * warns when engines are unmet. Node 22.13 provides SQLite without an extra flag.
 */
export const MINIMUM_NODE_VERSION = "22.13.0";

/**
 * Return the message to print when `version` (as in `process.versions.node`)
 * is older than {@link MINIMUM_NODE_VERSION}, or null when it is supported.
 */
export function unsupportedNodeMessage(version: string): string | null {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  const [requiredMajor = 0, requiredMinor = 0, requiredPatch = 0] = MINIMUM_NODE_VERSION.split(".").map(Number);
  if (major > requiredMajor || (major === requiredMajor
    && (minor > requiredMinor || (minor === requiredMinor && patch >= requiredPatch)))) return null;
  return [
    `mex requires Node.js ${MINIMUM_NODE_VERSION} or newer. You are running Node.js ${version}.`,
    "Upgrade Node.js (download it from https://nodejs.org, or run `nvm install 22` if you use nvm), then run mex again.",
  ].join("\n");
}
