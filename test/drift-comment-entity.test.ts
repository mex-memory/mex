import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDriftCheck } from "../src/drift/index.js";
import type { MexConfig } from "../src/types.js";
import type { RunDriftCheckOpts } from "../src/drift/index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string>): MexConfig {
  const projectRoot = mkdtempSync(join(tmpdir(), "mex-comment-entity-"));
  roots.push(projectRoot);
  const scaffoldRoot = join(projectRoot, ".mex");
  mkdirSync(scaffoldRoot, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(join(scaffoldRoot, path), text, "utf8");
  }
  return { projectRoot, scaffoldRoot, aiTools: [] };
}

function injectedRuntime() {
  const checker = vi.fn(() => []);
  const close = vi.fn();
  type InjectedRuntime = NonNullable<Awaited<ReturnType<
    NonNullable<RunDriftCheckOpts["groundingRuntimeLoader"]>
  >>>;
  const runtime = { checker, close } as unknown as InjectedRuntime;
  const groundingRuntimeLoader = vi.fn(async () => runtime);
  return { checker, close, groundingRuntimeLoader };
}

const COMMENT_ONLY_GROUNDS =
  "# Notes\n\n<!-- mex:entity\nid: mx_01K4FAM7W8N9R3T5Y6Q2ZBCHJD\ntype: fact\nstatus: promoted\nrevision: 1\n"
  + "grounds_to:\n  - node: \"function:0123456789abcdef\"\n    fingerprint: \"mh2:64:AAAA\"\n-->\n## A claim\n\nBody.\n";

describe("comment-only mex:entity groundings outside context", () => {
  it("treats a comment-only entity block as grounding-relevant even when the file is not under context/", async () => {
    const config = project({ "AGENTS.md": COMMENT_ONLY_GROUNDS });
    const { checker, groundingRuntimeLoader } = injectedRuntime();

    await runDriftCheck(config, {
      groundingRuntimeLoader,
      graphWarning: () => {},
    });

    expect(groundingRuntimeLoader).toHaveBeenCalledWith(config);
    expect(checker).toHaveBeenCalled();
  });

  it("does not treat a near-miss mex:entitynot marker as entity metadata", async () => {
    const config = project({
      "AGENTS.md": "# Notes\n\n<!-- mex:entitynot\ngrounds_to:\n  - node: \"function:0123456789abcdef\"\n-->\n",
    });
    const { groundingRuntimeLoader } = injectedRuntime();

    await runDriftCheck(config, {
      groundingRuntimeLoader,
      graphWarning: () => {},
    });

    expect(groundingRuntimeLoader).not.toHaveBeenCalled();
  });
});
