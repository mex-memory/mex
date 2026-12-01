import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { guardPaidKeys, leaveRawMode, readKey, releaseKeys } from "./keys.js";
import { MARGIN, pad, Rich, visible, wrapText } from "./rich.js";
import { screenMode, wrap } from "./screen.js";
import { TerminalBlock } from "./select.js";
import { DEEP_STAGES, type DeepActivity } from "../learn-deeper/activity.js";

type Print = (line: string) => void;
type Detail = readonly [label: string, value: string];

/** Enter on the confirm screen starts paid work. Skip is only on the list. Esc and Ctrl+C decide nothing there. */
export type AnalysisChoice = "start" | "skip" | "closed";
/** `true` starts and `false` closes, so an older confirm function keeps its meaning. */
export type AnalysisAnswer = AnalysisChoice | boolean;

export interface AnalysisAgentRow {
  id: string;
  name: string;
  /** Shown on the row: a plan, or why this installed agent cannot run. */
  note: string;
  /** "uses your Claude plan" or "uses your ChatGPT plan". Empty when the row cannot run. */
  cost: string;
  disabled?: boolean;
}

export type AnalysisPick = { choice: "start"; index: number } | { choice: "skip" } | { choice: "closed" };

const LIST_KEYS = "[Enter] start (recommended)   [d] details   [s] skip";
const CONFIRM_KEYS = "[Enter] start   [b] go back";

function listKeys(rich: Rich | undefined): string {
  if (!rich) return LIST_KEYS;
  // Enter is the prominent key. "(recommended)" is quiet, like "suggested". Skip is quieter than Enter.
  return `${MARGIN}${rich.paint("orange", "[Enter]")} ${rich.bold("start")} ${rich.dim("(recommended)")}   ${rich.paint("orange", "[d]")} details   ${rich.dim("[s] skip")}`;
}

function confirmKeys(rich: Rich | undefined): string {
  if (!rich) return CONFIRM_KEYS;
  return `${MARGIN}${rich.paint("orange", "[Enter]")} ${rich.bold("start")}   ${rich.paint("orange", "[b]")} go back`;
}

/**
 * Screen A is the agent list. Enter opens screen B, a short confirm. Only Enter on B starts the job.
 * `b` and Esc on B return to A with the same agent focused. Ctrl+C is the same key as Esc here, so it
 * also returns to A; a second one on A closes with no decision.
 */
export async function presentAnalysisOffer(options: {
  rich?: Rich;
  write: Print;
  width?: number;
  introduction: string;
  notices?: readonly string[] | (() => readonly string[]);
  rows: readonly AnalysisAgentRow[];
  focus?: number;
  details: (index: number) => readonly Detail[];
  comingSoon: string;
  read?: () => Promise<string>;
  /** Tests: the terminal the real key reader uses, instead of stdin. */
  input?: NodeJS.ReadStream;
  block?: TerminalBlock;
  onFocus?: (index: number) => void;
}): Promise<AnalysisPick> {
  const { rich, write, introduction, rows, comingSoon } = options;
  const notices = () => typeof options.notices === "function" ? options.notices() : options.notices ?? [];
  const input = options.input ?? process.stdin;
  const read = options.read ?? (() => readKey(input));
  const plainWidth = options.width ?? screenMode().width ?? 80;
  const columns = options.width ?? process.stdout.columns ?? 100;
  const enabled = rows.flatMap((row, i) => row.disabled ? [] : [i]);
  if (!enabled.length) return { choice: "closed" };
  const startAt = options.focus === undefined ? -1 : enabled.indexOf(options.focus);
  let position = startAt >= 0 ? startAt : 0;
  let phase: "list" | "confirm" = "list";
  let open = false;
  // The confirm's Enter starts paid work. Arm once, after that screen is drawn, so a second Enter from the list cannot confirm.
  let armGuard = false;
  const block = rich ? options.block ?? new TerminalBlock() : undefined;
  const labelWidth = Math.max(...rows.map(row => visible(row.name)));
  const table = (index: number) => options.details(index).flatMap(([label, value]) => {
    if (!rich) return wrap(`${label}: ${value}`, plainWidth, 2);
    const width = Math.max(20, Math.min(100, columns) - MARGIN.length - 18);
    const text = label === "Stop it" ? rich.commands(value) : rich.codeTint(value);
    return wrapText(text, width).map((line, i) => `${MARGIN}${rich.dim(pad(i ? "" : label, 17))}${line}`);
  });
  const agentLines = (focus: number) => rows.flatMap((row, i) => {
    const focused = i === focus;
    if (rich) {
      const pointer = focused ? rich.paint("orange", "›") : " ";
      const label = row.disabled ? rich.paint("muted", row.name) : focused ? rich.bold(row.name) : row.name;
      const note = row.disabled ? rich.paint("muted", row.note) : rich.dim(row.note);
      const text = `${pad(label, labelWidth)}  ${note}`;
      return wrapText(text, Math.max(12, Math.min(100, columns - 1) - MARGIN.length - 2))
        .map((line, n) => n ? `${MARGIN}  ${line}` : `${MARGIN}${pointer} ${line}`);
    }
    const marker = focused ? ">" : " ";
    const number = String(row.disabled ? "-" : i + 1);
    return [`${marker} ${number}. ${row.name}  (${row.note})`];
  });
  const draw = () => {
    const focus = enabled[position]!;
    options.onFocus?.(focus);
    const row = rows[focus]!;
    if (phase === "confirm") {
      const question = `Start deep analysis with ${row.name}? It ${row.cost} and runs in the background.`;
      const lines = rich
        ? [...rich.text([question]), "", confirmKeys(rich)]
        : [...wrap(question, plainWidth, 0), "", CONFIRM_KEYS];
      if (block) block.draw(lines);
      else for (const line of lines) write(line);
      return;
    }
    const later = rich ? rich.text([comingSoon], true) : wrap(comingSoon, plainWidth, 0);
    const hint = rich ? `${MARGIN}${rich.dim("↑↓ moves between agents")}` : "↑↓ moves between agents.";
    const lines = [
      ...(rich ? [...rich.section("DEEP ANALYSIS"), ...rich.text([introduction]), ...rich.text(notices().map(line => rich.codeTint(line)), true)]
        : ["Deep analysis", ...wrap(introduction, plainWidth, 0), ...notices().flatMap(line => wrap(line, plainWidth, 0))]),
      "",
      ...agentLines(focus),
      "",
      ...later,
      ...(open ? ["", ...table(focus)] : []),
      "",
      listKeys(rich),
      hint,
    ];
    if (block) block.draw(lines);
    else for (const line of lines) write(line);
  };
  const ownRaw = !options.read && input.isTTY === true && typeof input.setRawMode === "function";
  const wasRaw = ownRaw ? input.isRaw === true : false;
  if (ownRaw && !wasRaw) input.setRawMode(true);
  if (block && process.stdout.isTTY) process.stdout.write("\x1b[?25l");
  try {
    for (;;) {
      draw();
      if (armGuard) {
        armGuard = false;
        if (!options.read) guardPaidKeys(input);
      }
      const key = await read();
      if (phase === "confirm") {
        // Only Enter here queues the job. Esc and Ctrl+C both arrive as "quit", so both go back.
        if (key === "enter") return { choice: "start", index: enabled[position]! };
        if (key === "b" || key === "quit") phase = "list";
        continue;
      }
      if (key === "enter") { phase = "confirm"; armGuard = true; continue; }
      if (key === "s" || key === "S") return { choice: "skip" };
      if (key === "quit") return { choice: "closed" };
      if (key === "d") open = !open;
      else if (key === "up" || key === "down") position = (position + (key === "up" ? enabled.length - 1 : 1)) % enabled.length;
    }
  } finally {
    if (ownRaw && !wasRaw) leaveRawMode(input);
    block?.clear();
    if (block && process.stdout.isTTY) process.stdout.write("\x1b[?25h");
    // The offer used the terminal itself. The next question needs a free stdin.
    if (!options.read) releaseKeys(input);
  }
}

export const WATCH_HINT = "Any key: keep it running in the background · `mex cancel`: stop it";
export const DETACH_HINT = "Run `mex` here to watch it and see your summary · `mex cancel` stops it";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const clean = (text: string) => stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
const count = (number: number) => number.toLocaleString("en-US");
const elapsed = (since: string, now: number) => Math.max(0, Math.floor((now - Date.parse(since)) / 1000)) || 0;

export function activityCount(activity: DeepActivity): string {
  const amount = activity.total === undefined ? activity.done === undefined ? "" : count(activity.done)
    : `${activity.done === undefined ? "" : `${count(activity.done)} of `}${count(activity.total)}`;
  const unit = activity.total !== undefined && activity.unit === "sources" ? "" : activity.unit;
  return amount && `${amount}${unit ? ` ${clean(unit)}` : ""}`;
}

const BAR_CELLS = 12;
const BAR_EIGHTH = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

/** Eighths, so the first cell moves before a full twelfth of the pull requests are read. */
function reviewBar(done: number, total: number, rich: Rich): string {
  const steps = done <= 0 ? 0 : Math.min(BAR_CELLS * 8, Math.ceil(BAR_CELLS * 8 * done / total));
  const cells = Math.floor(steps / 8);
  const eighth = steps % 8;
  const filled = `${"▰".repeat(cells)}${BAR_EIGHTH[eighth] ?? ""}`;
  const empty = "▱".repeat(BAR_CELLS - cells - (eighth ? 1 : 0));
  return `${filled ? rich.cmd(filled) : ""}${empty ? rich.dim(empty) : ""}  `;
}

export function renderReviewProgress(progress: {
  done?: number; total?: number; listed?: number; waitingUntil?: number;
  reading?: "reviews" | "past fixes" | "docs";
  comments?: { done: number; total: number };
  access?: { source: { slug: string; host: string } };
} | undefined, options: {
  rich?: Rich; now?: number; host?: string;
} = {}): string[] {
  const { rich } = options;
  const now = options.now ?? Date.now();
  const total = progress?.total && progress.total > 0 ? progress.total : 0;
  const done = total ? Math.max(0, Math.min(total, progress?.done ?? 0)) : 0;
  const hostName = (progress?.access?.source.host ?? options.host) === "gitlab.com" ? "GitLab" : "GitHub";
  const requests = hostName === "GitLab" ? "merge requests" : "pull requests";
  const waiting = progress?.waitingUntil && progress.waitingUntil > now
    ? ` · GitHub asked MEX to wait ${Math.ceil((progress.waitingUntil - now) / 1000)} s` : "";
  const comments = progress?.comments && progress.comments.total > 0
    ? `reading comments, ${count(progress.comments.done)} of ${count(progress.comments.total)}` : undefined;
  const reading = waiting || (comments ? ` · ${comments}` : progress?.reading ? ` · ${progress.reading}` : "");
  // A read counts only the requests people commented on, and says so. Before that count is known the
  // line has no number, so it never shows a total that later shrinks.
  const label = progress?.listed === undefined ? requests : `${requests} with comments from people`;
  const checking = progress?.listed !== undefined && !total ? `checking which of ${count(progress.listed)} ${requests} have comments from people` : undefined;
  const slug = progress?.access?.source.slug;
  const whose = slug ? `${slug}'s review history` : "review history";
  if (!rich) {
    const countPart = total ? ` · ${count(done)} of ${count(total)} ${label}` : checking ? ` · ${checking}` : "";
    return [`Deep analysis: reading ${whose}${countPart}${reading}`];
  }
  const spin = SPINNER[Math.floor(now / 250) % SPINNER.length]!;
  const bar = total ? reviewBar(done, total, rich) : "";
  const countText = total ? `${count(done)} of ${count(total)} ${label}` : checking ?? `reading ${requests}`;
  const repo = slug ? `${slug}'s` : "this repo's";
  return [
    ...rich.section("DEEP ANALYSIS"),
    ...rich.text([`MEX is reading ${repo} review history on ${hostName}.`]),
    "",
    `${MARGIN}${rich.cmd(spin)} ${bar}${rich.bold(countText)}${reading ? rich.dim(reading) : ""}`,
  ];
}

export function renderAnalysisActivity(root: string, activity: DeepActivity, options: {
  rich?: Rich; now?: number; status?: string;
} = {}): string[] {
  const now = options.now ?? Date.now();
  const { rich, status } = options;
  const repo = clean(basename(root));
  const agent = clean(activity.agent);
  const seconds = elapsed(activity.startedAt, now);
  const time = `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  const progress = activityCount(activity);
  // Time only: the live view shows no token counts (the job still records them).
  const summary = time;
  const current = activity.current;
  const recent = activity.recent.slice(0, 3).map(item =>
    `${clean(item.subject)}${item.title ? ` ${clean(item.title)}` : ""} → ${clean(item.result)}`);
  if (!rich) {
    const stage = DEEP_STAGES[activity.stage] ?? "Running";
    const working = current ? `${agent} is working on ${clean(current.subject)}${current.title ? ` ${clean(current.title)}` : ""} (${elapsed(current.startedAt, now)}s)` : "";
    const completed = DEEP_STAGES.slice(0, activity.stage).flatMap((label, i) => activity.finished[i] ? [`  ${label} · ${clean(activity.finished[i])}`] : []);
    return [["Deep analysis", repo, agent, summary].filter(Boolean).join(" · "), ...completed,
      ...[[stage, progress].filter(Boolean).join(" "), status, working].filter((line): line is string => !!line),
      ...recent.map(item => `  ${item}`)];
  }
  const done = activity.done, total = activity.total;
  const barLength = done !== undefined && total ? Math.max(0, Math.min(12, Math.round(12 * done / total))) : undefined;
  const bar = barLength === undefined ? "" : `${rich.cmd("▰".repeat(barLength))}${rich.dim("▱".repeat(12 - barLength))}  `;
  const stages = DEEP_STAGES.map((stage, i) => {
    const result = activity.finished[i];
    if (i < activity.stage && result) return `${MARGIN}${rich.paint("ok", "✓")} ${pad(stage, 24)}${rich.dim(clean(result))}`;
    if (i !== activity.stage) return `${MARGIN}${rich.dim(`· ${stage}`)}`;
    return `${MARGIN}${rich.cmd(SPINNER[Math.floor(now / 250) % SPINNER.length]!)} ${pad(rich.bold(stage), 24)}${bar}${progress}`;
  });
  return [
    `${rich.pill("DEEP ANALYSIS", "paper")}  ${rich.bold(repo)}${agent ? rich.dim(` · ${agent}`) : ""}        ${rich.dim(summary)}`,
    "", ...stages, "",
    ...(status ? rich.text([status], true) : []),
    ...(current ? rich.text([`${rich.cmd(agent)} is working on ${rich.bold(clean(current.subject))}${current.title ? ` ${rich.dim(clean(current.title))}` : ""}  ${rich.dim(`${elapsed(current.startedAt, now)}s`)}`]) : []),
    ...recent.flatMap(item => rich.text([`  ✓ ${item}`], true)),
    "", ...rich.text([rich.commands(WATCH_HINT)]),
  ];
}
