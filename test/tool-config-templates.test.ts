import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkToolConfigSync } from "../src/drift/checkers/tool-config-sync.js";
import { extractFrontmatter, extractGroundings, findMexAnchors } from "../src/markdown.js";
import { MEX_INSTRUCTIONS_END, MEX_INSTRUCTIONS_START } from "../src/tool-config.js";

/** Exact historical managed blocks still shipped in this checkout's instruction files. */
const CLAUDE_MANAGED_BLOCK = [
  "<!-- mex-agent:skills:start -->",
  "## MEX agent skills",
  "- At the start of every session, read `.mex/AGENTS.md` and `.mex/ROUTER.md` before project work; follow `ROUTER.md` to load only the relevant context.",
  "- For a project-knowledge question, run `mex wiki query \"<question>\" --limit 5 --json` before broad file discovery. Inspect matched terms and cached per-grounding health; a partial match is a lead and changed means re-check. If the index is unavailable, follow `ROUTER.md` or use `mex graph scope \"<task>\"`; ordinary reads never rebuild or refresh indexes.",
  "- When MEX context materially helps your work, mention MEX and the relevant finding naturally in your explanation. Tie the mention to what it helped you understand, decide, or verify. Avoid fixed phrases, standalone acknowledgements, repeated mentions, or narrating routine context loading. This replaces older MEX instructions requiring a fixed acknowledgement or context-loading narration.",
  "- Do not claim an author, date, or historical event unless the retrieved data actually provides it.",
  "- After a MEX write, say exactly what changed and its sharing boundary: a local draft is checkout-only and nothing is shared; a canonical artifact is written to the working tree and requires commit/push to share.",
  "- Use `/mex-statechart` when asked to explain behavior with a state diagram. Generate in scratch space; show native Mermaid or readable terminal output. Hub viewing is optional; saving requires its explicit review.",
  "- Skill activation is not approval for canonical actions.",
  "<!-- mex-agent:skills:end -->",
].join("\n");
const CODEX_MANAGED_BLOCK = CLAUDE_MANAGED_BLOCK.replace("`/mex-statechart`", "`$mex-statechart`");

const roots: string[] = [];
const unsupportedEmbedded = [".cursorrules", ".windsurfrules", "copilot-instructions.md"];
const capabilityGuidance = [
  "mex capabilities --json",
  "smallest relevant structured resolver",
  "mex inbox contract --action <command-id> --json",
  "mex relay contract --action <command-id> --json",
  "explicitly asks to create, save, or draft a checkout-local Inbox or Relay draft",
  "preview and apply that exact draft without asking for redundant confirmation",
  "publishing, approving, rejecting, withdrawing, marking stale, repairing, taking or acknowledging, or closing",
  "requires fresh explicit confirmation after semantic preview",
  "Git commit, push, and pull as separate actions requiring their own authorization",
];

const supersededBlanketApprovalGuidance =
  "wait for explicit human approval before running an apply command";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Templates are checked out with the platform's line endings -- this repo has
 * no `text` attribute for them, so Windows gets CRLF and CI gets LF from the
 * same commit -- while the renderers always emit LF. Comparing raw bytes made
 * three of these assertions fail for every Windows contributor and pass in CI,
 * which is a property of the checkout, not of the templates under test.
 */
const readText = (path: string): string =>
  readFileSync(path, "utf-8").replace(/\r\n/g, "\n");

describe("shipped code-graph agent guidance", () => {
  it("keeps shipped grounding examples inert while the populated dogfood grounding stays real", () => {
    for (const name of ["architecture", "conventions", "decisions", "setup", "stack"]) {
      const content = readText(join("templates", "context", `${name}.md`));
      expect(extractFrontmatter(content)?.grounds_to, `templates/${name}`).toEqual([]);
      expect(content, `templates/${name}`).toContain("[`someFunction()`](mex://function:<tier-1-id>)");
      expect(findMexAnchors(content), `templates/${name} examples must stay inert`).toEqual([]);
    }

    const dogfoodPattern = readText(".mex/patterns/dogfood-mex-setup.md");
    const dogfoodGroundings = extractGroundings(dogfoodPattern);
    expect(dogfoodGroundings.length).toBeGreaterThan(0);
    expect(findMexAnchors(dogfoodPattern).map((anchor) => anchor.nodeId))
      .toEqual(expect.arrayContaining(dogfoodGroundings.map((grounding) => grounding.node)));
    for (const name of ["architecture", "conventions", "decisions", "setup", "stack"]) {
      const content = readText(join(".mex/context", `${name}.md`));
      expect(content, `.mex/${name}`).not.toContain("mex://function:<tier-1-id>");
      expect(content, `.mex/${name}`).not.toContain("[YYYY-MM-DD]");
    }

    for (const area of ["templates", ".mex"]) {
      const patterns = readText(join(area, "patterns/README.md"));
      expect(patterns).toContain("grounds_to:");
      expect(patterns).toContain('- node: "function:<tier-1-id>"');
      // The shipped template teaches node-only groundings; this repository's
      // own scaffold is maintained separately and may still show the older form.
      if (area === "templates") expect(patterns).not.toContain("<base64url-fingerprint>");
      expect(patterns).toContain("[`someFunction()`](mex://function:<tier-1-id>)");
      expect(findMexAnchors(patterns), `${area}/patterns examples must stay inert`).toEqual([]);
    }
  });

  it("keeps common guidance aligned without promising skills to unsupported clients", () => {
    const unsupported = unsupportedEmbedded.map((name) => (
      readText(join("templates/.tool-configs", name))
    ));
    expect(new Set(unsupported).size).toBe(1);
    for (const content of unsupported) {
      expect(content).toContain("mex impact <symbol|file>");
      expect(content).toContain("mex graph query <who-calls|what-calls|where-defined> <symbol>");
      expect(content).toContain("adjudicate any AMBIGUOUS grounding");
      expect(content).toContain("refreshed grounding is re-emitted");
      for (const guidance of capabilityGuidance) expect(content).toContain(guidance);
      expect(content).not.toContain(MEX_INSTRUCTIONS_START);
      expect(content).not.toMatch(/[/$]mex-(?:inbox|relay)/u);
      expect(content).not.toContain(supersededBlanketApprovalGuidance);
    }

    const claude = readText("templates/.tool-configs/CLAUDE.md");
    expect(claude).toContain(CLAUDE_MANAGED_BLOCK);
    expect(claude).toContain("/mex-statechart");
    expect(claude).not.toContain("$mex-statechart");
    expect(claude).not.toContain(supersededBlanketApprovalGuidance);
  });

  it("keeps maintained equivalents aligned and OpenCode delegated to guided AGENTS.md", () => {
    const maintainedUnsupported = unsupportedEmbedded.map((name) => (
      readText(join(".mex/.tool-configs", name))
    ));
    expect(new Set(maintainedUnsupported).size).toBe(1);
    expect(maintainedUnsupported[0]).toContain("mex impact <symbol|file>");
    expect(readText(".mex/.tool-configs/CLAUDE.md"))
      .toContain(CLAUDE_MANAGED_BLOCK);
    const agents = readText("templates/AGENTS.md");
    expect(agents).toContain("mex graph query <who-calls|what-calls|where-defined> <symbol>");
    expect(agents).toContain(MEX_INSTRUCTIONS_START);
    expect(agents).toContain("mention MEX and the relevant finding naturally in your explanation");
    expect(agents).not.toMatch(/[/$]mex-(?:inbox|relay)/u);
    for (const guidance of capabilityGuidance) expect(agents).toContain(guidance);
    expect(agents).not.toContain(supersededBlanketApprovalGuidance);
    const agentMemory = readText("templates/agent-memory/AGENTS.md");
    for (const guidance of capabilityGuidance) expect(agentMemory).toContain(guidance);
    expect(agentMemory).not.toContain(supersededBlanketApprovalGuidance);
    expect(agentMemory).toContain(MEX_INSTRUCTIONS_START);
    expect(agentMemory).not.toMatch(/[/$]mex-(?:inbox|relay)/u);
    const maintainedAgents = readText(".mex/AGENTS.md");
    for (const guidance of capabilityGuidance) expect(maintainedAgents).toContain(guidance);
    expect(maintainedAgents).not.toContain(supersededBlanketApprovalGuidance);
    expect(maintainedAgents).toContain(MEX_INSTRUCTIONS_START);
    expect(maintainedAgents).not.toMatch(/[/$]mex-(?:inbox|relay)/u);
    for (const guidance of capabilityGuidance) expect(maintainedUnsupported[0]).toContain(guidance);
    for (const file of ["templates/.tool-configs/opencode.json", ".mex/.tool-configs/opencode.json"]) {
      expect(JSON.parse(readText(file)).instructions).toContain(".mex/AGENTS.md");
    }
  });

  it("keeps identical build notes and client-specific managed instructions", () => {
    const buildNote = [
      "> **0.9 build (`next`)**",
      "> `main` holds MEX 0.9 releases. Branch from `v0.8.5` for 0.8 fixes.",
      "> Tickets, plan and procedure are in the private mex-design repo:",
      "> oss/0.9/, starting from AGENT.md.",
      "> During this build, skip 0.8 ROUTER/GROW knowledge upkeep, `mex wiki query`,",
      "> `mex logging`, `mex timeline`, and the Inbox and Relay skills.",
      "> Use the existing instruction files for build and test commands only.",
      "",
      "",
    ].join("\n");
    expect(readText("CLAUDE.md"))
      .toBe(`${buildNote}${CLAUDE_MANAGED_BLOCK}\n`);
    expect(readText("AGENTS.md"))
      .toBe(`${buildNote}${CODEX_MANAGED_BLOCK}\n`);
    expect(readText(".mex/AGENTS.md"))
      .toMatch(/^---\n[\s\S]*?\n---\n\n/u);
    const body = readText(".mex/AGENTS.md").replace(/^---\n[\s\S]*?\n---\n\n/u, "");
    expect(body.slice(0, buildNote.length)).toBe(buildNote);
  });

  it("passes tool-config-sync after installation", () => {
    const root = mkdtempSync(join(tmpdir(), "mex-tool-configs-"));
    roots.push(root);
    writeFileSync(join(root, "CLAUDE.md"), `${CLAUDE_MANAGED_BLOCK}\n`);
    writeFileSync(join(root, "AGENTS.md"), `${CODEX_MANAGED_BLOCK}\n`);
    const content = readText("templates/.tool-configs/.cursorrules");
    for (const path of [".cursorrules", ".windsurfrules", ".github/copilot-instructions.md"]) {
      const destination = join(root, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, content);
    }
    expect(checkToolConfigSync(root)).toEqual([]);
    expect(readText(join(root, "CLAUDE.md"))).toContain(MEX_INSTRUCTIONS_END);
  });
});
