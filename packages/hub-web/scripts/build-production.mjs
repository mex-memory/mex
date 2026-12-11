// Vitest intentionally sets NODE_ENV=test. Some root tests invoke the package
// build in a child process, so set the production condition before Vite or any
// React dependency is loaded. This keeps the output byte-for-byte independent
// of the caller's ambient test environment.
import { rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.env.NODE_ENV = "production";

const { build } = await import("vite");
const configFile = join(packageRoot, "vite.config.ts");
await build({ configFile, mode: "production", root: packageRoot });
await build({ configFile, mode: "legacy", root: packageRoot });
const legacyOutput = resolve(packageRoot, "../../dist/hub-legacy");
await rename(join(legacyOutput, "legacy.html"), join(legacyOutput, "index.html"));
