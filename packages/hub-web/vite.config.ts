import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hubContractAliases } from "./scripts/contract-aliases.mjs";
import { version } from "../../package.json";

const packageRoot = dirname(fileURLToPath(import.meta.url));
export default defineConfig(({ command }) => ({
  define: { __MEX_HUB_VERSION__: JSON.stringify(version) },
  esbuild: {
    legalComments: "eof",
  },
  plugins: [
    react(), tailwindcss(),
  ],
  resolve: {
    alias: {
      "@": resolve(packageRoot, "src"),
      ...hubContractAliases(packageRoot, command),
    },
  },
  optimizeDeps: {
    // Prebundle the primitives used by the Home progress bars and lazy Jobs dialog.
    include: ["@base-ui/react/progress", "@base-ui/react/alert-dialog"],
  },
  build: {
    outDir: "../../dist/hub",
    emptyOutDir: true,
    manifest: true,
    sourcemap: false,
    target: "es2022",
    rollupOptions: {
      output: {
        entryFileNames: "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:4317",
    },
  },
  test: {
    globalSetup: [resolve(packageRoot, "../../test/harness/temp-root.ts")],
    maxWorkers: 4,
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    css: true,
    restoreMocks: true,
    clearMocks: true,
  },
}));
