import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AgentPromptError, createAgentPromptSession, MAX_AGENT_PROMPT_BYTES } from "../agent-prompt.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "mex-agent-prompt-"));
  roots.push(root);
  mkdirSync(join(root, ".mex"));
  return root;
}

function promptPath(root: string, instruction: string): string {
  return join(root, /`([^`]+)`/u.exec(instruction)![1]!);
}

it("writes a private agent-review prompt and removes only that session on cleanup", () => {
  const root = fixture();
  const session = createAgentPromptSession("Keep this prompt", root);
  const path = promptPath(root, session.instruction);
  expect(session.instruction).toContain("agent review");
  expect(path.replaceAll("\\", "/")).toContain("/.mex/local/agent-review-");
  expect(readFileSync(path, "utf8")).toBe("Keep this prompt");
  expect(existsSync(join(path, "..", "owner.json"))).toBe(false);
  session.cleanup();
  expect(existsSync(path)).toBe(false);
  expect(readdirSync(join(root, ".mex/local"))).toEqual([]);
});

it("refuses oversized context instead of silently discarding review evidence", () => {
  const root = fixture();
  expect(() => createAgentPromptSession("x".repeat(MAX_AGENT_PROMPT_BYTES + 1), root)).toThrow(AgentPromptError);
  expect(() => createAgentPromptSession("x".repeat(MAX_AGENT_PROMPT_BYTES + 1), root)).toThrow(/1 MiB/);
  expect(readdirSync(join(root, ".mex"))).toEqual([]);
  const session = createAgentPromptSession("x".repeat(MAX_AGENT_PROMPT_BYTES), root);
  expect(readFileSync(promptPath(root, session.instruction), "utf8")).toHaveLength(MAX_AGENT_PROMPT_BYTES);
  session.cleanup();
});

it("keeps concurrent agent-review sessions isolated until each cleanup", () => {
  const root = fixture();
  const first = createAgentPromptSession("first prompt", root);
  const second = createAgentPromptSession("second prompt", root);
  const firstPath = promptPath(root, first.instruction);
  const secondPath = promptPath(root, second.instruction);
  expect(firstPath).not.toBe(secondPath);
  expect(readFileSync(firstPath, "utf8")).toBe("first prompt");
  expect(readFileSync(secondPath, "utf8")).toBe("second prompt");
  first.cleanup();
  expect(existsSync(firstPath)).toBe(false);
  expect(readFileSync(secondPath, "utf8")).toBe("second prompt");
  second.cleanup();
  expect(readdirSync(join(root, ".mex/local"))).toEqual([]);
});

it("does not follow a junction or symlink at .mex or .mex/local", () => {
  const root = fixture();
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "prompt.md"), "retain");
  const mex = join(root, ".mex");
  const local = join(mex, "local");
  const refuse = () => {
    expect(() => createAgentPromptSession("secret prompt", root)).toThrow(/not a regular directory/);
    expect(readFileSync(join(outside, "prompt.md"), "utf8")).toBe("retain");
    expect(readdirSync(outside)).toEqual(["prompt.md"]);
  };

  symlinkSync(outside, local, "junction");
  refuse();
  rmSync(local, { recursive: true, force: true });
  symlinkSync(outside, local, "dir");
  refuse();
  rmSync(mex, { recursive: true, force: true });
  symlinkSync(outside, mex, "junction");
  refuse();
  rmSync(mex, { recursive: true, force: true });
  symlinkSync(outside, mex, "dir");
  refuse();
});
