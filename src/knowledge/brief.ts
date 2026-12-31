import { execFile, spawnSync } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { nativeBinary } from "./check.js";
import { knowledgeProject, type KnowledgeOptions, type KnowledgeProject } from "./context.js";
import { KnowledgeError } from "./contract.js";
import { ENTRY_KINDS, parseEntry } from "./entry.js";
import { containedDirectory, readEntryFile } from "./files.js";
import { isUnsupportedInference } from "./unsupported.js";

type BriefItem = { id: string; line: string; level: string; verdict: string; tokens: number };
type BriefTarget = Pick<KnowledgeProject, "root" | "location" | "projectId">;
const processLimits = { encoding: "utf8" as const, timeout: 5_000, maxBuffer: 512 * 1024, windowsHide: true };

export interface BriefPreview {
  ok: true;
  text: string;
  token_bound: number;
  items: BriefItem[];
  lane?: BriefItem[];
  corrections?: BriefItem[];
  coverage: { files: Array<{ path: string; agents: string[]; scope: string[]; ids: string[]; hash: string }> };
}

function checkAgent(agent: string) {
  if (agent !== "claude-code" && agent !== "codex") throw new KnowledgeError("INVALID_AGENT", "Brief previews support claude-code or codex.");
}

const invalidPath = () => new KnowledgeError("INVALID_PATH", "The brief's path must be inside this checkout.");
function relativeBriefPath(root: string, area = ".") {
  const path = relative(root, resolve(root, area)).split("\\").join("/");
  if (path === ".." || path.startsWith("../") || isAbsolute(path)) throw invalidPath();
  return path;
}

function briefCommand(project: BriefTarget, agent: string, path: string, env?: NodeJS.ProcessEnv) {
  const binary = nativeBinary(env);
  if (!binary) throw new KnowledgeError("CHECKS_UNAVAILABLE", "The native check evaluator is missing. Reinstall mex or set MEX_HOOK_BINARY.");
  const input = JSON.stringify({
    checkout: project.root, mex_home: project.location.home, record_directory: project.location.directory,
    project_id: project.projectId, agent, path,
  });
  return { binary, input, env: { ...process.env, ...env, MEX_BACKGROUND: "1" } };
}

function readBrief(stdout: string, success: boolean): BriefPreview {
  let parsed: BriefPreview | { ok: false; error?: string };
  try { parsed = JSON.parse(stdout); }
  catch { throw new KnowledgeError("BRIEF_UNAVAILABLE", "The native evaluator gave no brief."); }
  if (!success || !parsed?.ok) throw new KnowledgeError("BRIEF_UNAVAILABLE", "The session-start brief could not be read.");
  return parsed;
}

function briefEntry(project: BriefTarget, item: BriefItem) {
  try {
    if (item.level === "team") {
      const text = [join(project.root, ".mex", "learned", `${item.id}.md`),
        ...ENTRY_KINDS.map(kind => join(project.root, ".mex", "learned", kind, `${item.id}.md`))]
        .map(path => readEntryFile(path)).find(value => value !== undefined);
      return text === undefined ? undefined : parseEntry(text);
    }
    const directory = containedDirectory(project.location.home, ["projects", project.projectId, item.level === "hint" ? "hints" : "notes"]);
    const text = directory ? readEntryFile(join(directory, `${item.id}.md`)) : undefined;
    return text === undefined ? undefined : parseEntry(text);
  } catch { return undefined; }
}

/** Drop old automatic code-facts from a session brief without rewriting stored entries. */
export function withholdUnsupportedBrief(preview: BriefPreview, project: BriefTarget): BriefPreview {
  const drop = new Set<string>();
  for (const item of [...preview.items, ...preview.lane ?? [], ...preview.corrections ?? []]) {
    const entry = briefEntry(project, item);
    if (entry && isUnsupportedInference(entry)) drop.add(item.id);
  }
  if (!drop.size) return preview;
  const keep = (items?: BriefItem[]) => items?.filter(item => !drop.has(item.id));
  const withheld = [...preview.items, ...preview.lane ?? [], ...preview.corrections ?? []].filter(item => drop.has(item.id));
  const correctionLines = new Set((preview.corrections ?? []).filter(item => drop.has(item.id)).map(item => item.line));
  const next: BriefPreview = {
    ...preview,
    items: keep(preview.items) ?? [],
    text: preview.text.split("\n").filter(line =>
      ![...drop].some(id => line.endsWith(` (${id})`)) && !correctionLines.has(line)).join("\n"),
    token_bound: Math.max(0, preview.token_bound - withheld.reduce((n, item) => n + item.tokens, 0)),
    coverage: { files: preview.coverage.files.map(file => ({ ...file, ids: file.ids.filter(id => !drop.has(id)) })) },
  };
  const lane = keep(preview.lane), corrections = keep(preview.corrections);
  if (lane) next.lane = lane; else delete next.lane;
  if (corrections) next.corrections = corrections; else delete next.corrections;
  return next;
}

/** Preview the native hook's projection without registering, recording a
 * delivery, scanning rule files, or rebuilding generated files. */
export function previewBrief(options: KnowledgeOptions, agent: string, area?: string): BriefPreview {
  checkAgent(agent);
  const project = knowledgeProject(options);
  const { binary, input, env } = briefCommand(project, agent, relativeBriefPath(project.root, area), options.env);
  const result = spawnSync(binary, ["--brief-run"], { ...processLimits, input, env, windowsHide: true });
  return withholdUnsupportedBrief(readBrief(result.stdout, !result.error && result.status === 0), project);
}

async function checkedBriefPath(root: string, area?: string) {
  if (area && /[\x00\r\n]/u.test(area)) throw invalidPath();
  const path = relativeBriefPath(root, area);
  if (!path) return path;
  // The Go runner accepts a normalized checkout-relative path of at most 2 KiB.
  const parts = path.split("/");
  if (Buffer.byteLength(path) > 2048 || path.includes(":") || parts.some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw invalidPath();
  }
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        current = await realpath(current);
        relativeBriefPath(root, current);
        if (!(await lstat(current)).isDirectory()) throw invalidPath();
      } else if (!info.isDirectory()) throw invalidPath();
    } catch { throw invalidPath(); }
  }
  return path;
}

/** The Hub already resolved the registration. Run the same evaluator without blocking its event loop. */
export async function previewBriefAsync(
  project: BriefTarget, agent: string, area: string | undefined, options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<BriefPreview> {
  checkAgent(agent);
  const path = await checkedBriefPath(project.root, area);
  const { binary, input, env } = briefCommand(project, agent, path, options.env);
  options.signal?.throwIfAborted();
  return new Promise((complete, reject) => {
    const child = execFile(binary, ["--brief-run"], { ...processLimits, env, signal: options.signal, killSignal: "SIGKILL", windowsHide: true },
      (error, stdout) => {
        try { complete(withholdUnsupportedBrief(readBrief(stdout, !error), project)); }
        catch (error) { reject(error); }
      });
    child.stdin?.on("error", () => { /* The evaluator may exit before reading stdin. */ });
    child.stdin?.end(input);
  });
}
