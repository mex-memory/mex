import { join, posix } from "node:path";
import { z } from "zod";
import { agentName, earlyAgentsEnabled, type AgentId } from "../model-runner/agents.js";
import pack from "./agent-defaults-v1.json" with { type: "json" };
import { containedDirectory, readBoundedTextFile } from "./files.js";
import { discoverRuleFiles, earlyRuleDirectory, GENERATED_MARK, listRuleSources, ruleBody } from "./rule-files.js";

export const DEFAULTS_SETTING = "agent.defaults";
export const DEFAULTS_HEADING = "\n## MEX defaults\n\nFollow the repository's own instructions where they differ.\n\n";
const topics = {
  scope: /\b(?:unrelated|out of scope|minimal (?:changes?|diff)|focused (?:changes?|PRs?)|one (?:change|topic) per)\b/iu,
  additions: /\b(?:options?|new flags?|new settings?|dependencies|new features?)\b/iu,
  reuse: /\b(?:helpers?|abstractions?|reus(?:e|ing)|duplicat(?:e|ion))\b/iu,
  unused: /\b(?:unused (?:code|imports?|variables?|parameters?|branches?)|dead code)\b/iu,
  conventions: /\b(?:conventions?|naming|error handling|import order|formatter|linter|code style|formatting)\b/iu,
  comments: /\b(?:code comments?|comments?|docstrings?|jsdoc|javadoc)\b/iu,
  logging: /\b(?:logging|log statements?|log (?:secrets|credentials|tokens|passwords|messages))\b/iu,
  behaviour: /\b(?:(?:existing|current) behavio[u]?r|(?:git|commit) history)\b/iu,
  assertions: /\b(?:assertions?|skip(?:ping)? tests?|weaken(?:ing)? tests?|(?:update|regenerate|accept|refresh) (?:the )?snapshots?|snapshots? (?:update|refresh)|-u\b)/iu,
  coverage: /\b(?:regression tests?|add (?:a |new )?tests?|tests? for (?:bug|fix|chang|new)|test (?:coverage|fixtures|framework|placement)|tests? (?:in|under|alongside|live))\b/iu,
  compatibility: /\b(?:compatib(?:le|ility)|breaking changes?|public (?:API|signatures?))\b/iu,
  changelog: /\b(?:change ?logs?|release notes?|news (?:entry|fragment))\b/iu,
  submission: /\b(?:commit messages?|(?:pull requests?|PR) (?:descriptions?|templates?|titles?))\b/iu,
  checks: /\b(?:(?:run|required|report) (?:\w+ ){0,3}(?:checks?|tests?|CI|lint(?:ing)?)|commands? and results|(?:npm|pnpm|yarn|cargo|go) test)\b/iu,
  artifacts: /\b(?:generated (?:files?|artifacts?)|lock[ -]?files?|temp(?:orary)? (?:files?|artifacts?))\b/iu,
} as const;
type RuleId = keyof typeof topics;
const { rules } = z.object({
  version: z.literal(1),
  rules: z.array(z.object({
    id: z.enum(Object.keys(topics) as [RuleId, ...RuleId[]]),
    text: z.string().min(1).regex(/^[^\r\n]+$/u),
  })).length(Object.keys(topics).length),
}).parse(pack);

const directive = /\b(?:always|never|must|shall|should|required|only|prefer|avoid|do not|don't|cannot|may not|make sure|ensure|take care|we (?:use|require|expect))\b|^(?:add|check|describe|document|don't|follow|keep|limit|match|preserve|remove|report|reuse|run|skip|use|write|update|regenerate)\b/iu;
const conflict: Partial<Record<RuleId, RegExp>> = {
  scope: /\b(?:include|bundle|combine|fix|perform)\b.{0,55}\b(?:unrelated|opportunistic|drive-by)\b/iu,
  additions: /\b(?:always|must|required|prefer)\b.{0,65}\b(?:add|introduce|new)\b.{0,35}\b(?:dependencies|features?|flags?|options?|settings?)\b/iu,
  reuse: /\b(?:never|do not|don't)\b.{0,35}\breuse\b/iu,
  unused: /\b(?:keep|retain|preserve|leave)\b.{0,30}\b(?:unused|dead)\b/iu,
  conventions: /\b(?:ignore|bypass|disable|don't follow|do not follow)\b.{0,40}\b(?:conventions|formatter|linter|style)\b/iu,
  comments: /\b(?:always|must|required)\b.{0,50}\b(?:comments?|docstrings?|jsdoc|javadoc)\b|\b(?:full|complete)\b.{0,40}\b(?:comments?|docstrings?|jsdoc|javadoc)\b|\b(?:comments?|docstrings?|jsdoc|javadoc)\b.{0,40}\b(?:every|each)\b.{0,25}\b(?:function|method|class|line|file)\b|\b(?:every|each)\b.{0,25}\b(?:function|method|class)\b.{0,40}\b(?:comments?|docstrings?)\b/iu,
  logging: /\b(?:always log|log every|log all|log secrets|log credentials)\b/iu,
  behaviour: /\b(?:change|replace|rewrite|ignore)\b.{0,35}\b(?:existing|current) behavio[u]?r\b/iu,
  assertions: /\b(?:update|regenerate|accept|refresh)\b.{0,45}\bsnapshots?\b|(?:^|\s)-u\b|\b(?:skip|weaken|remove|delete)\b.{0,35}\b(?:tests?|assertions?)\b/iu,
  coverage: /\b(?:skip|omit|do not add|don't add|no need for)\b.{0,50}\b(?:tests?|coverage)\b/iu,
  compatibility: /\b(?:allow|accept|encourage|prefer|need not preserve)\b.{0,40}\b(?:breaking changes?|compatibility)\b/iu,
  changelog: /\b(?:always|must|every|each)\b.{0,50}\b(?:change ?logs?|release notes?|news (?:entry|fragment))\b|\b(?:never|do not|don'?t)\b.{0,30}\b(?:write|add|include)\b.{0,30}\b(?:change ?logs?|release notes?)\b/iu,
  submission: /\b(?:ignore|don't use|do not use)\b.{0,40}\b(?:template|conventions|rules)\b/iu,
  checks: /\b(?:skip|don't run|do not run)\b.{0,30}\b(?:tests?|checks?|lint|CI)\b/iu,
  artifacts: /\b(?:always|must|required|ensure)\b.{0,45}\b(?:commit|include|check in)\b.{0,45}\b(?:generated|lock[ -]?files?|temp(?:orary)?)\b/iu,
};
const negative = /\b(?:never|avoid|do not|don't|must not|no longer)\b/iu;
const conditional = /\b(?:only (?:if|when)|unless|except)\b/iu;
/** A sentence that states the same constraint, not one that merely shares a word with it. */
const restates: Partial<Record<RuleId, RegExp>> = {
  scope: /\b(?:unrelated|out of scope|drive-by)\b.{0,80}\b(?:refactor\w*|renam\w*|chang\w*|diff|patch|edit)\b|\b(?:keep|leave)\b.{0,40}\b(?:unrelated|focused|minimal)\b|\b(?:only|just) what (?:was )?(?:asked|requested|the task)\b/iu,
  additions: /\b(?:never|don'?t|do not|avoid)\b.{0,60}\b(?:add|introduc)\w*\b.{0,40}\b(?:options?|flags?|settings?|dependencies|features?)\b|\b(?:unless (?:asked|requested)|without being asked)\b/iu,
  reuse: /\b(?:reus(?:e|ing)(?: an)? existing|existing (?:helper|abstraction)|look for an existing|don'?t duplicate|do not duplicate|avoid duplicat)/iu,
  unused: /\b(?:remove|delete)\b.{0,40}\b(?:unused|dead code)\b|\b(?:unused|dead code)\b.{0,40}\b(?:remove|delete)\b/iu,
  conventions: /\b(?:formatter|linter|auto-formatter|code style|surrounding code|neighbouring code|neighboring code|existing style|pep-?8)\b/iu,
  comments: /\b(?:comments?|docstrings?)\b.{0,60}\b(?:only (?:to|when|for)|don'?t restate|not obvious)\b|\b(?:only add|add a comment only)\b/iu,
  logging: /\b(?:never log|don'?t log|do not log|log(?:ging)? only|only log)\b/iu,
  behaviour: /\b(?:existing|current) behavio[u]?r\b.{0,60}\b(?:keep|preserve|intended|unless)\b|\b(?:keep|preserve)\b.{0,40}\b(?:existing|current) behavio[u]?r\b/iu,
  assertions: /\b(?:never|don'?t|do not)\b.{0,40}\b(?:weaken|delete|skip|remove)\b.{0,40}\b(?:assert|test)/iu,
  coverage: /\bregression tests?\b|\btests? (?:that )?(?:should |must )?fails? before\b|\b(?:add|write|include)\b.{0,40}\b(?:a )?(?:regression )?tests?\b.{0,50}\b(?:bug|fix)\b/iu,
  compatibility: /\b(?:backwards?[ -]compat|don'?t break|do not break|keep(?:ing)? (?:it )?compat)/iu,
  changelog: /\b(?:release notes?|change ?logs?)\b.{0,80}\b(?:section|required|when|don'?t need|do not need|only)\b|\b(?:add|mention\w*|include|write)\b.{0,50}\b(?:release notes?|change ?logs?)\b/iu,
  submission: /\b(?:commit messages?|pull[- ]requests?|\bPRs?\b).{0,60}\b(?:template|guidelines|format)\b|\b(?:template|guidelines)\b.{0,50}\b(?:commit messages?|pull[- ]requests?)\b/iu,
  checks: /\b(?:report|include) the (?:exact )?commands? and results\b|\brun the checks\b.{0,50}\b(?:report|results)\b/iu,
  artifacts: /\b(?:don'?t|do not|never)\b.{0,40}\b(?:commit|check in|include)\b.{0,40}\b(?:lockfiles?|generated|temporary)\b/iu,
};
const unsupported: readonly AgentId[] = ["cursor", "gemini", "kiro", "antigravity", "opencode", "devin"];
export const NO_NATIVE_DEFAULTS = "agents without a native rule file";

type Omission = { id: string; reason: "conflict" | "repeat" | "related rule"; path: string };
export interface DefaultsReport {
  available: number;
  omitted: Omission[];
  unavailable: string[];
  enabled: boolean;
  /**
   * Whether any rule file carries the defaults. False means only Codex gets
   * them, from its session start. Reports saved before this field are read as true.
   */
  inFiles?: boolean;
}
export interface AgentDefaults {
  rules: typeof rules;
  report: DefaultsReport;
}

/** The last defaults selection for this checkout, in pack order. */
export function defaultRuleTexts(report: DefaultsReport | undefined): string[] {
  if (!report?.enabled) return [];
  const omitted = new Set(report.omitted.map(rule => rule.id));
  return rules.filter(rule => !omitted.has(rule.id)).map(rule => rule.text);
}

const contributorPath = /(?:^|\/)(?:contributing|(?:cod(?:e|ing)[-_ ]?)?style|testing|development|developer[-_ ]guide|maintaining|conventions|pull[-_ ]request[-_ ]template)(?:[._-][^/]*)?\.(?:mdx?|rst|txt)$|(?:^|\/)(?:contributing|pull_request_template)\/.+\.(?:mdx?|rst|txt)$|^(?:docs?|documentation)\/.*(?:contribut|development|coding[-_ ]style).*\.(?:mdx?|rst|txt)$/iu;
const extraInstructions = /^(?:\.kiro\/steering|\.agents?\/rules)\/.+\.md$/iu;

function* instructions(body: string): Generator<string> {
  const prose = body.replace(/<!--[\s\S]*?-->/gu, "").replace(/^\s*(?:\x60{3,}|~{3,}).*$/gmu, "");
  for (const raw of prose.split(/\n\s*\n|(?<=\S)\n(?=\s*(?:[-*+]|\d+[.)]|#)\s)/u)) {
    const paragraph = raw.trim().replace(/^(?:[-*+]|\d+[.)])\s+/u, "").replace(/[*\x60]/gu, "").replace(/\s+/gu, " ");
    for (const sentence of paragraph.split(/(?<=[.!?])\s+/u)) {
      if (directive.test(sentence) || /^(?:npm|pnpm|yarn|cargo|go) test\b/u.test(sentence)) yield sentence;
    }
  }
}

function omissions(sources: Iterable<{ path: string; body: string }>): Omission[] {
  const result = new Map<RuleId, Omission>();
  for (const { path, body } of sources) for (const text of instructions(body)) for (const { id, text: rule } of rules) {
    if (!topics[id].test(text)) continue;
    const opposite = conflict[id]?.test(text) && (
      id === "comments" || id === "changelog" ? !conditional.test(text) && !/\bonly\b/iu.test(text)
        : id === "assertions" ? !negative.test(text) : true
    );
    const same = text.toLowerCase() === rule.toLowerCase() || restates[id]?.test(text) === true;
    if (!opposite && !same) continue;
    const reason = opposite ? "conflict" as const : "repeat" as const;
    const previous = result.get(id);
    if (previous?.reason !== "conflict" && (!previous || reason === "conflict")) result.set(id, { id, reason, path });
  }
  return rules.flatMap(({ id }) => result.get(id) ?? []);
}

/**
 * Select the default pack for a checkout. Native-format integrations can use
 * these same ordered rules and omissions without depending on the planner.
 */
export function selectAgentDefaults(root: string, options: {
  enabled?: boolean; installedAgents?: readonly AgentId[]; listed?: readonly string[]; generated?: readonly string[];
} = {}): AgentDefaults {
  const enabled = options.enabled !== false;
  if (!enabled) return { rules: [], report: { enabled, available: 0, omitted: [], unavailable: [] } };
  const earlyAgents = earlyAgentsEnabled();
  const unavailable = earlyAgents ? unsupported.filter(agent => options.installedAgents?.includes(agent)).map(agentName) : [];
  const listed = listRuleSources(root, options.listed);
  function* sources() {
    for (const file of discoverRuleFiles(root, listed)) yield { path: file.path, body: ruleBody(file.text) };
    let bytes = 0;
    for (const name of [...new Set(listed)].sort()) {
      if (!contributorPath.test(name) && !(earlyAgents && extraInstructions.test(name))) continue;
      if (!earlyAgents && earlyRuleDirectory(name)) continue;
      if (/(?:^|\/)(?:node_modules|vendor|fixtures?)\//u.test(name)) continue;
      try {
        const parent = posix.dirname(name);
        if (parent !== "." && !containedDirectory(root, parent.split("/"))) continue;
        const body = readBoundedTextFile(join(root, name), 256 * 1024);
        if (!body || body.includes(GENERATED_MARK)) continue;
        bytes += Buffer.byteLength(body);
        if (bytes > 8 * 1024 * 1024) break;
        yield { path: name, body: ruleBody(body) };
      } catch { /* unreadable or redirected repository input */ }
    }
    for (const body of options.generated ?? []) yield { path: "MEX rule entries", body };
  }
  const omitted = omissions(sources());
  const retained = rules.filter(rule => !omitted.some(item => item.id === rule.id));
  return { rules: retained, report: { enabled, available: retained.length, omitted, unavailable } };
}

export const defaultsScope = (root: string): string => "checkout:" + root;
export const DEFAULTS_REPORT = "native.defaults.v1";
export function parseDefaultsReport(value: string | undefined): DefaultsReport | undefined {
  if (!value) return undefined;
  try {
    return z.object({
      enabled: z.boolean(), available: z.number().int().min(0).max(rules.length),
      omitted: z.array(z.object({ id: z.string(), reason: z.enum(["conflict", "repeat", "related rule"]), path: z.string() })),
      unavailable: z.array(z.string()),
      inFiles: z.boolean().optional(),
    }).parse(JSON.parse(value));
  } catch { return undefined; }
}

/** One line for the setup screen and `mex status`: what was added, where, and what was left out. */
export function defaultsSummary(report: DefaultsReport, agentInstructions = true): string {
  if (!report.enabled) return "Defaults: off";
  const count = report.available === 1 ? "1 rule" : `${report.available} rules`;
  const left = report.omitted.length;
  const omitted = left ? ` · ${left} left out because your rules already cover ${left === 1 ? "it" : "them"}` : "";
  const agents = earlyAgentsEnabled() ? report.unavailable : report.unavailable.filter(name =>
    name === agentName("claude-code") || name === agentName("codex") || name === NO_NATIVE_DEFAULTS);
  const unavailable = agents.length ? ` · not available for ${agents.join(", ")}` : "";
  const where = !agentInstructions ? "available for supported agents"
    : report.inFiles === false ? "given to Codex when a session starts" : "added to your agents' instructions";
  return `Defaults: ${count} against common agent mistakes, ${where}${omitted}${unavailable}`;
}

/** The command under the defaults line that switches them. */
export function defaultsSwitch(report: DefaultsReport): string {
  return report.enabled ? "mex config set agent.defaults off removes them" : "mex config set agent.defaults on adds them";
}
