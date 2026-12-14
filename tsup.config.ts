import { defineConfig } from "tsup";

// Only the library entry needs public declarations.
export default defineConfig([
  // A cold dashboard starts two isolates (the job runner and its HTTP worker).
  // They share this file on disk. Opening hundreds of split CLI modules twice is
  // especially expensive on Windows. Keep the rest of the CLI split and lazy.
  {
    entry: { "background-runtime": "src/record/background-runtime.ts" },
    format: ["esm"], target: "node22", platform: "node", outDir: "dist",
    clean: false, splitting: false, dts: false, minify: true, keepNames: true,
    // Both packages resolve sibling files at runtime.
    external: ["jsonc-parser", "web-tree-sitter"],
    noExternal: [/^(?!jsonc-parser(?:\/|$)|web-tree-sitter(?:\/|$)).+/],
    esbuildOptions(options) { options.preserveSymlinks = true; },
    banner: { js: "import {createRequire as __mexCreateRequire} from 'node:module';var require=__mexCreateRequire(import.meta.url);" },
  },
  { entry: { "hook-fallback": "src/install/fallback-entry.ts" }, format: ["cjs"], target: "node22", outDir: "dist", outExtension: () => ({ js: ".cjs" }), clean: false, splitting: false, dts: false, noExternal: ["jsonc-parser"] },
  { entry: { runtime: "src/statechart/helper.ts" }, format: ["esm"], target: "node22", outDir: "skills/mex-statechart/scripts", minify: true, outExtension: () => ({ js: ".mjs" }), clean: false, splitting: false, dts: false, noExternal: ["@mex/hub-contracts", "zod"] },
  {
    entry: {
      cli: "src/cli-bootstrap.ts",
      "graph-candidate": "src/graph/candidate-entry.ts",
      "graph-storage": "src/graph/storage.ts",
      "setup-graph": "src/setup/next-graph-entry.ts",
      hook: "src/hooks/shim/hook-entry.ts",
      "file-index-worker": "src/file-index/worker-entry.ts",
      "hub-worker": "src/hub/machine/worker-entry.ts",
      "knowledge-rules-worker": "src/hub/machine/knowledge-rules-worker.ts",
      "knowledge-share-worker": "src/hub/machine/knowledge-share-worker.ts",
      "record-backup-worker": "src/record/backup-entry.ts",
      "folders-place": "src/hub/machine/folders-place.ts",
      "knowledge-read-worker": "src/hub/machine/knowledge-read-worker.ts",
      "knowledge-write-worker": "src/hub/machine/knowledge-write-worker.ts",
      "knowledge-search": "src/hub/machine/knowledge-search.ts",
      "review-worker": "src/hub/machine/review-worker.ts",
    },
    format: ["esm"],
    target: "node20",
    outDir: "dist",
    clean: true,
    // Split so modules reached only through dynamic import() — the Ink TUI,
    // and React — stay in their own chunks. With one
    // bundle, esbuild hoists every external import to the top of cli.js and
    // each command, even --version, paid to load them.
    splitting: true,
    sourcemap: true,
    dts: false,
    // Bundle the private contracts and read dependencies to reduce per-process
    // module resolution. Preserve the dependency overlay during bundling.
    noExternal: [
      "@mex/hub-contracts", "glob", "yaml", "zod", "chalk", "commander",
      "unified", "remark-parse", "remark-frontmatter", "unist-util-visit",
      "simple-git", "cross-spawn",
    ],
    esbuildOptions(options) { options.preserveSymlinks = true; },
    banner: {
      js: "#!/usr/bin/env node\nimport { createRequire as __mexCreateRequire } from 'node:module';\nvar require = __mexCreateRequire(import.meta.url);",
    },
  },
  {
    entry: { index: "src/index.ts" },
    format: ["esm"],
    target: "node20",
    outDir: "dist",
    // clean: false here — the CLI build above already cleans dist on each run,
    // and we don't want the library build to wipe the CLI artifacts.
    clean: false,
    splitting: false,
    sourcemap: true,
    dts: true,
  },
]);
