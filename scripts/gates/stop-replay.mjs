// Local tool, not a gate: replays saved Claude Code transcripts and Codex
// rollouts through a built hook and lists every Stop send-back, so a person
// can label each one right or wrong. Transcripts are read at run time only.
// Its output holds commands from those sessions: keep it out of the repo.
//
//   node scripts/gates/stop-replay.mjs prepare --repo <repo> --commit <rev> --checkout <new dir> --home <dir> --hook <exe> [--mark-upgraded]
//   node scripts/gates/stop-replay.mjs run --hook <exe> --home <dir> --checkout <dir> --out <file.json> [--lean] [--suffix <text>] <transcript>...
//
// prepare adds a detached worktree of <repo> at <rev> and turns MEX on there
// in the scratch home, without models, then waits for the code map. run sends
// each session's events to the hook with the session's file changes made in
// the checkout, then puts every changed file back. It never runs a command
// from a session, and never writes outside the checkout, the home or --out.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from './process.mjs';
import { replayEvents, sendEvents, sentBack } from './replay-events.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const shellTools = new Set(['Bash', 'PowerShell']);
const editTools = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
const clip = (text, n = 240) => { const s = String(text ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function options(argv) {
  const out = { files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lean' || a === '--mark-upgraded') out[a.slice(2)] = true;
    else if (a.startsWith('--')) out[a.slice(2)] = argv[++i];
    else out.files.push(a);
  }
  return out;
}

export function homeEnv(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:MEX_|GIT_)/i.test(key)));
  const dirs = { MEX_HOME: home, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'la'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex'), COPILOT_HOME: join(home, 'copilot'),
    TEMP: join(home, 'tmp'), TMP: join(home, 'tmp') };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return { ...env, ...dirs, MEX_OFFLINE: '1', MEX_TELEMETRY: '0', DO_NOT_TRACK: '1', MEX_SETUP_BACKGROUND_AGENTS: '0' };
}

// ── File changes ──

// Applies a unified diff's hunks to text. Each hunk is found at its line
// number, else at its only other match. Returns null when a hunk is missing.
export function applyUnifiedDiff(before, diff) {
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const trailing = before === '' || /\r?\n$/.test(before);
  const lines = before === '' ? [] : before.replace(/\r?\n$/, '').split(/\r?\n/);
  const hunks = [];
  for (const raw of String(diff).split('\n')) {
    const line = raw.replace(/\r$/, '');
    const head = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (head) { hunks.push({ at: Number(head[1]) - 1, old: [], new: [] }); continue; }
    const hunk = hunks.at(-1);
    if (!hunk || line.startsWith('\\')) continue;
    if (line.startsWith(' ') || line === '') { hunk.old.push(line.slice(1)); hunk.new.push(line.slice(1)); }
    else if (line.startsWith('-')) hunk.old.push(line.slice(1));
    else if (line.startsWith('+')) hunk.new.push(line.slice(1));
  }
  let shift = 0;
  for (const hunk of hunks) {
    // A blank line at the diff's end can be the split's leftover, not context.
    while (hunk.old.length && hunk.new.length && hunk.old.at(-1) === '' && hunk.new.at(-1) === '' && !matches(lines, hunk.at + shift, hunk.old)) {
      hunk.old.pop(); hunk.new.pop();
    }
    let at = Math.max(0, Math.min(hunk.at + shift, lines.length));
    if (hunk.old.length === 0 && hunk.at === -1) at = 0;
    if (!matches(lines, at, hunk.old)) {
      const found = [];
      for (let i = 0; i + hunk.old.length <= lines.length; i++) if (matches(lines, i, hunk.old)) found.push(i);
      if (found.length !== 1) return null;
      at = found[0];
    }
    lines.splice(at, hunk.old.length, ...hunk.new);
    shift = at - hunk.at + hunk.new.length - hunk.old.length;
  }
  return lines.join(eol) + (trailing && lines.length ? eol : '');
}

function matches(lines, at, block) {
  if (at < 0 || at + block.length > lines.length) return false;
  return block.every((line, i) => lines[at + i] === line);
}

function replaceText(text, oldText, newText, all) {
  if (!text.includes(oldText)) return null;
  return all ? text.split(oldText).join(newText) : text.replace(oldText, () => newText);
}

class Disk {
  constructor(checkout, commit) {
    this.checkout = resolve(checkout);
    this.commit = commit;
    this.saved = new Map();
    this.notes = [];
  }

  inside(path) {
    if (typeof path !== 'string' || !isAbsolute(path)) return null;
    const full = resolve(path);
    const rel = relative(this.checkout, full);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(/[\\/]/).includes('.git')) return null;
    return full;
  }

  rel(full) {
    return relative(this.checkout, full).replaceAll('\\', '/');
  }

  read(full) {
    return existsSync(full) ? readFileSync(full, 'utf8') : null;
  }

  // The file as the session found it: its bytes at the session's commit the
  // first time the session touches it, else what the checkout has.
  base(full) {
    if (!this.saved.has(full)) {
      this.saved.set(full, existsSync(full) ? readFileSync(full) : null);
      if (this.commit) {
        const rel = relative(this.checkout, full).replaceAll('\\', '/');
        try {
          const bytes = execFileSync('git', ['-C', this.checkout, 'show', this.commit + ':' + rel], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
          this.write(full, bytes);
        } catch { /* New at that commit, or the commit is gone: keep the checkout's file. */ }
      }
    }
    return this.read(full);
  }

  write(full, data) {
    if (!this.saved.has(full)) this.saved.set(full, existsSync(full) ? readFileSync(full) : null);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
  }

  remove(full) {
    if (!this.saved.has(full)) this.saved.set(full, existsSync(full) ? readFileSync(full) : null);
    if (existsSync(full)) unlinkSync(full);
  }

  restore() {
    for (const [full, bytes] of this.saved) {
      if (bytes === null) { if (existsSync(full)) unlinkSync(full); }
      else { mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, bytes); }
    }
    this.saved.clear();
  }

  // Makes one finished edit, as the recorded result says. Returns the
  // checkout-relative files it edited, including any it could not change.
  apply(tool, input, result) {
    const done = [];
    const note = (why, path) => this.notes.push(why + ': ' + this.rel(path));
    if (tool === 'apply_patch') {
      for (const [path, change] of Object.entries(result?.changes ?? {})) {
        const full = this.inside(path);
        if (!full) continue;
        if (change.type === 'add') this.write(full, String(change.content ?? ''));
        else if (change.type === 'delete') { this.base(full); this.remove(full); }
        else {
          const before = this.base(full) ?? '';
          const after = applyUnifiedDiff(before, change.unified_diff ?? '');
          // The hook still records the edit; only the file on disk stays as it was.
          if (after === null) { note('patch did not apply', full); done.push(this.rel(full)); continue; }
          const target = change.move_to ? this.inside(change.move_to) : full;
          if (!target) continue;
          if (target !== full) { this.remove(full); }
          this.write(target, after);
        }
        done.push(this.rel(full));
      }
      return done;
    }
    const full = this.inside(input.file_path ?? input.notebook_path);
    if (!full || tool === 'NotebookEdit') return done;
    const recorded = result && typeof result === 'object' ? result : {};
    if (!this.saved.has(full) && typeof recorded.originalFile === 'string') this.write(full, recorded.originalFile);
    const before = this.base(full);
    let after = null;
    if (tool === 'Write') after = String(input.content ?? '');
    else if (tool === 'Edit') after = before === null ? null : replaceText(before, input.old_string ?? '', input.new_string ?? '', input.replace_all);
    else if (tool === 'MultiEdit') {
      after = before;
      for (const edit of input.edits ?? []) {
        if (after === null) break;
        after = replaceText(after, edit.old_string ?? '', edit.new_string ?? '', edit.replace_all);
      }
    }
    if (after === null) note('edit did not apply', full);
    else this.write(full, after);
    this.change = after === null ? null : { before, after };
    done.push(this.rel(full));
    return done;
  }
}

// ── Structured results ──

const lines = (text) => text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);

// The shortest line edit from a to b (Myers), as [' ' | '-' | '+', line].
// Past maxSteps differences it gives up and replaces the whole middle.
function lineDiff(a, b, maxSteps = 4000) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const head = a.slice(0, start).map((line) => [' ', line]);
  const tail = a.slice(endA).map((line) => [' ', line]);
  const x0 = a.slice(start, endA), y0 = b.slice(start, endB);
  const n = x0.length, m = y0.length, max = n + m;
  const whole = () => [...x0.map((line) => ['-', line]), ...y0.map((line) => ['+', line])];
  if (!n || !m || max > 2 * maxSteps) return [...head, ...whole(), ...tail];
  const v = new Int32Array(2 * max + 2);
  const trace = [];
  for (let d = 0; d <= Math.min(max, maxSteps); d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && x0[x] === y0[y]) { x++; y++; }
      v[max + k] = x;
      if (x < n || y < m) continue;
      const ops = [];
      for (let step = trace.length - 1; step > 0; step--) {
        const before = trace[step];
        const diagonal = x - y;
        const from = diagonal === -step || (diagonal !== step && before[max + diagonal - 1] < before[max + diagonal + 1]) ? diagonal + 1 : diagonal - 1;
        const fromX = before[max + from], fromY = fromX - from;
        while (x > fromX && y > fromY) { ops.push([' ', x0[--x]]); y--; }
        if (x === fromX) ops.push(['+', y0[--y]]);
        else ops.push(['-', x0[--x]]);
      }
      while (x > 0 && y > 0) { ops.push([' ', x0[--x]]); y--; }
      return [...head, ...ops.reverse(), ...tail];
    }
  }
  return [...head, ...whole(), ...tail];
}

/**
 * The structuredPatch Claude Code reports for an edit: hunks of changed
 * lines with three lines of context, line numbers from 1.
 */
export function structuredPatch(before, after, context = 3) {
  const ops = lineDiff(lines(before), lines(after));
  const at = [];
  let oldLine = 1, newLine = 1;
  for (const [kind] of ops) {
    at.push([oldLine, newLine]);
    if (kind !== '+') oldLine++;
    if (kind !== '-') newLine++;
  }
  const changes = ops.flatMap(([kind], i) => kind === ' ' ? [] : [i]);
  // Changes closer than twice the context share a hunk.
  const out = [];
  for (let i = 0; i < changes.length;) {
    const begin = changes[i];
    let last = begin;
    while (i + 1 < changes.length && changes[i + 1] - last <= 2 * context) last = changes[++i];
    i++;
    const from = Math.max(0, begin - context), to = Math.min(ops.length - 1, last + context);
    const part = ops.slice(from, to + 1);
    const oldLines = part.filter(([kind]) => kind !== '+').length, newLines = part.filter(([kind]) => kind !== '-').length;
    out.push({ oldStart: oldLines ? at[from][0] : at[from][0] - 1, oldLines, newStart: newLines ? at[from][1] : at[from][1] - 1, newLines,
      lines: part.map(([kind, line]) => kind + line) });
  }
  return out;
}

// The result Claude Code gives an Edit, Write or MultiEdit hook. A subagent's
// transcript doesn't keep it, so it is rebuilt from the change the replay made.
function structuredResult(tool, input, { before, after }) {
  const filePath = input.file_path;
  if (tool === 'Write') {
    return before === null ? { type: 'create', filePath, content: after, structuredPatch: [], originalFile: null, userModified: false }
      : { type: 'update', filePath, content: after, structuredPatch: structuredPatch(before, after), originalFile: before, userModified: false };
  }
  if (tool === 'Edit') {
    return { filePath, oldString: input.old_string, newString: input.new_string, originalFile: before,
      structuredPatch: structuredPatch(before, after), userModified: false, replaceAll: Boolean(input.replace_all) };
  }
  return { filePath, edits: input.edits, originalFileContents: before, structuredPatch: structuredPatch(before, after), userModified: false };
}

// ── Sessions ──

function readRecords(file) {
  const records = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* A torn last line. */ }
  }
  return records;
}

// Claude Code keeps each subagent's transcript next to the session's, in
// <session>/subagents/agent-<id>.jsonl, with its type in agent-<id>.meta.json.
function subagentsOf(file) {
  const dir = join(dirname(file), basename(file, '.jsonl'), 'subagents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => /^agent-[\w-]+\.jsonl$/.test(name)).sort().map((name) => {
    const records = readRecords(join(dir, name));
    let meta = {};
    try { meta = JSON.parse(readFileSync(join(dir, name.replace(/\.jsonl$/, '.meta.json')), 'utf8')); } catch { /* No meta: no type. */ }
    const id = records.find((row) => row.agentId)?.agentId ?? name.slice('agent-'.length, -'.jsonl'.length);
    return { id, type: typeof meta.agentType === 'string' ? meta.agentType : undefined, records };
  }).filter((sub) => sub.records.length);
}

function exitOf(event, input, result) {
  if (event === 'PostToolUseFailure') {
    const m = /^Exit code (\d+)/.exec(String(input.error ?? ''));
    return m ? Number(m[1]) : 'failed';
  }
  if (result && typeof result === 'object' && 'exit_code' in result) return result.exit_code;
  const m = /^Exit code: (\d+)/.exec(typeof input.tool_response === 'string' ? input.tool_response : '');
  if (m) return Number(m[1]);
  if (result && typeof result === 'object' && result.interrupted) return 'interrupted';
  if (result && typeof result === 'object' && (result.backgroundTaskId || input.tool_input?.run_in_background)) return 'background';
  return 0;
}

async function hook(binary, agent, event, input, env, cwd) {
  const started = performance.now();
  const result = await runProcess(binary, [agent, event], { cwd, env, input: JSON.stringify(input), timeoutMs: 30_000, maxBytes: 8 << 20 });
  const ms = performance.now() - started;
  let reply = null;
  try { reply = JSON.parse(result.stdout); } catch { /* Counted as a broken reply. */ }
  return { reply, ms, code: result.code, reason: result.reason };
}

function branchCommit(checkout, branch, before) {
  for (const ref of [branch, 'origin/' + branch]) {
    try {
      const sha = execFileSync('git', ['-C', checkout, 'rev-list', '-1', '--before=' + before, ref, '--'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (sha) return sha;
    } catch { /* The branch is gone here. */ }
  }
  return null;
}

/**
 * Replays one saved session. send(agent, event, input) returns the hook's
 * reply and the time it took. Every file the session changed in the
 * checkout is put back afterwards, whatever happens.
 */
export async function replaySession(file, { send, checkout, lean = false, suffix = '' }) {
  const records = readRecords(file);
  const codex = records.some((row) => row.type === 'session_meta');
  const agent = codex ? 'codex' : 'claude-code';
  const meta = codex ? records.find((row) => row.type === 'session_meta')?.payload : null;
  // A suffix gives a second replay into the same home its own session, so
  // the first replay's turn cursor and send-back budget don't carry over.
  const session = String(meta?.id ?? records.find((row) => row.sessionId)?.sessionId ?? basename(file, '.jsonl')) + (suffix ? '-' + suffix : '');
  // A Codex rollout names its commit. A Claude Code transcript names only
  // its branch: take that branch's last commit before the session began.
  const started = records.find((row) => row.timestamp)?.timestamp;
  const branch = records.find((row) => row.gitBranch)?.gitBranch;
  const commit = meta?.git?.commit_hash ?? (branch && started ? branchCommit(checkout, branch, started) : null);
  let known = commit;
  if (commit) {
    try { execFileSync('git', ['-C', checkout, 'cat-file', '-e', commit + '^{commit}'], { stdio: 'ignore' }); }
    catch { known = null; }
  }
  const disk = new Disk(checkout, known);
  const out = { file, agent, session, commit, base: (codex ? '' : 'recorded original file text, else ')
    + (known ? 'the session commit for each touched file' : "the checkout's file"),
    events: 0, turns: 0, turnsWithEdits: 0, subagentTurns: 0, stops: 0, sentBack: [], quiet: [], denied: [], broken: 0, notes: disk.notes, ms: [] };
  const subagents = codex ? [] : subagentsOf(file);
  out.subagents = subagents.length;
  let events;
  try { events = replayEvents(records, { agent, log: file, checkout, session, subagents }); }
  catch (error) { out.skipped = error.message; return out; }
  // A turn's edits and commands, for listing a send-back. What a background
  // subagent did after the last Stop counts toward the next one, as in the
  // hook, even when the host's prompt with its result starts that turn.
  const fresh = (from) => ({ commands: from ? from.commands.filter((c) => c.subagent) : [],
    edits: from ? [...from.subagentEdits] : [], subagentEdits: from ? [...from.subagentEdits] : [] });
  let turn = fresh();
  const kept = lean ? events.filter(({ event, input }) => event !== 'PostToolBatch'
    && (!input.tool_name || shellTools.has(input.tool_name) || editTools.has(input.tool_name))) : events;
  try {
    await sendEvents(kept, async (event, input, { result, repeat }) => {
      const tool = input.tool_name;
      if (event === 'UserPromptSubmit') turn = fresh(turn);
      const by = input.agent_id ? { subagent: input.agent_id } : {};
      // The file changes before its PostToolUse, as when the tool ran.
      if (event === 'PostToolUse' && editTools.has(tool)) {
        disk.change = null;
        const changed = disk.apply(tool, input.tool_input ?? {}, result);
        if (!codex && tool !== 'apply_patch' && disk.change && (typeof input.tool_response !== 'object' || input.tool_response === null)) {
          input = { ...input, tool_response: structuredResult(tool, input.tool_input, disk.change) };
        }
        turn.edits.push(...changed.filter((rel) => !turn.edits.includes(rel)));
        if (by.subagent) turn.subagentEdits.push(...changed.filter((rel) => !turn.subagentEdits.includes(rel)));
      }
      if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && shellTools.has(tool)) {
        turn.commands.push({ command: clip(input.tool_input?.command), exit: exitOf(event, input, result), ...by });
      }
      const sent = await send(agent, event, input);
      out.events++;
      out.ms.push(sent.ms);
      if (!sent.reply || sent.code !== 0) out.broken++;
      const specific = sent.reply?.hookSpecificOutput;
      if (event === 'PreToolUse' && (specific?.permissionDecision === 'deny' || sent.reply?.decision === 'block')) {
        out.denied.push({ turn: out.turns + 1, tool, ...by, reason: clip(specific?.permissionDecisionReason ?? sent.reply?.reason, 400) });
      }
      if (event !== 'Stop') return sent.reply;
      if (repeat) {
        out.sentBack.at(-1).repeatSentBack = sentBack(sent.reply);
        return sent.reply;
      }
      out.stops++;
      out.turns++;
      if (turn.edits.length) out.turnsWithEdits++;
      if (turn.subagentEdits.length) out.subagentTurns++;
      if (sentBack(sent.reply)) {
        // Codex carries the reason in the block; Claude Code in Stop context.
        const reason = sent.reply.reason ?? sent.reply.hookSpecificOutput?.additionalContext ?? '';
        out.sentBack.push({ turn: out.turns, reason, personLine: sent.reply.systemMessage ?? '',
          commands: turn.commands.slice(-40), commandCount: turn.commands.length, edits: turn.edits, subagentEdits: turn.subagentEdits });
      } else if (turn.edits.length) {
        // A turn with edits and no send-back, to look for a check that should have fired.
        out.quiet.push({ turn: out.turns, commands: turn.commands.slice(-40), commandCount: turn.commands.length,
          edits: turn.edits, subagentEdits: turn.subagentEdits });
      }
      turn = fresh();
      return sent.reply;
    });
  } finally {
    disk.restore();
  }
  const sorted = out.ms.sort((a, b) => a - b);
  out.p50 = sorted[Math.floor(sorted.length / 2)] ?? 0;
  out.p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  delete out.ms;
  return out;
}

// ── Setup ──

async function prepare({ repo, commit, checkout, home, hook, wait = '30', 'mark-upgraded': upgraded }) {
  if (!repo || !commit || !checkout || !home || !hook) throw new Error('prepare needs --repo, --commit, --checkout, --home and --hook');
  // Without a hook, setup saves no commands or CI checks for agents, and Stop
  // would have nothing to check. Give it the build under test, both where
  // install looks for one and where setup's entry checks look.
  const env = { ...homeEnv(resolve(home)), MEX_HOOK_BINARY: resolve(hook) };
  const bin = join(resolve(home), '.mex', 'bin');
  mkdirSync(bin, { recursive: true });
  copyFileSync(resolve(hook), join(bin, process.platform === 'win32' ? 'mex-hook.exe' : 'mex-hook'));
  // Setup in a linked worktree writes the repository's shared exclude file.
  // Keep the owner's repository as it was.
  const common = execFileSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const exclude = join(common, 'info', 'exclude');
  const before = existsSync(exclude) ? readFileSync(exclude) : null;
  try {
    if (!existsSync(checkout)) execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', resolve(checkout), commit], { stdio: 'inherit' });
    // A repo that still carries MEX 0.8 files asks for `mex upgrade`, which
    // would make a branch in the owner's repository. In the scratch worktree
    // only, the config can say the upgrade is done instead.
    const config = join(resolve(checkout), '.mex', 'config.json');
    if (upgraded && existsSync(config)) {
      const data = JSON.parse(readFileSync(config, 'utf8'));
      writeFileSync(config, JSON.stringify({ ...data, upgrade: { from: '0.8' } }, null, 2) + '\n');
    }
    const result = await runProcess(process.execPath, [join(root, 'dist', 'cli.js'), 'setup'], { cwd: resolve(checkout), env, timeoutMs: 20 * 60_000 });
    process.stdout.write(result.stdout);
    if (result.code !== 0) throw new Error('setup exited ' + (result.reason ?? result.code));
    if (/has MEX 0\.8 files/.test(result.stdout)) throw new Error('Setup stopped at the 0.8 upgrade question. Run prepare again with --mark-upgraded.');
  } finally {
    if (before === null) { if (existsSync(exclude)) unlinkSync(exclude); }
    else writeFileSync(exclude, before);
  }
  // Direct-test checks need the code map, which setup finishes in the background.
  const deadline = Date.now() + Number(wait) * 60_000;
  const projects = join(resolve(home), '.mex', 'projects');
  while (Date.now() < deadline) {
    const ready = existsSync(projects) && readdirSync(projects).some((p) => {
      const dir = join(projects, p, 'index', 'graph-checkouts');
      return existsSync(dir) && readdirSync(dir).length > 0;
    });
    if (ready) {
      // As in the gate replay: the hook's background jobs stay off, so
      // nothing outside the replay changes the record while it runs.
      const launcher = join(resolve(home), '.mex', 'bin', 'launcher.json');
      if (existsSync(launcher)) unlinkSync(launcher);
      console.log('Code map ready.');
      return;
    }
    await new Promise((done) => setTimeout(done, 10_000));
  }
  console.log('The code map is not ready yet; direct-test checks stay silent until it is.');
}

async function run(opts) {
  if (!opts.hook || !opts.home || !opts.checkout || !opts.out || !opts.files.length) {
    throw new Error('run needs --hook, --home, --checkout, --out and transcripts');
  }
  const env = homeEnv(resolve(opts.home));
  const results = existsSync(opts.out) ? JSON.parse(readFileSync(opts.out, 'utf8')) : [];
  const done = new Set(results.map((r) => r.file));
  for (const file of opts.files) {
    if (done.has(file)) continue;
    const started = Date.now();
    const checkout = resolve(opts.checkout);
    const send = (agent, event, input) => hook(resolve(opts.hook), agent, event, input, env, checkout);
    const result = await replaySession(file, { send, checkout, lean: opts.lean, suffix: opts.suffix });
    result.seconds = Math.round((Date.now() - started) / 1000);
    results.push(result);
    // Written after each session, so a cut-off run resumes where it stopped.
    writeFileSync(opts.out + '.tmp', JSON.stringify(results, null, 1));
    renameSync(opts.out + '.tmp', opts.out);
    console.log([basename(file), result.agent, 'events ' + result.events, 'stops ' + result.stops, 'subagents ' + (result.subagents ?? 0),
      'subagent turns ' + (result.subagentTurns ?? 0), 'sent back ' + result.sentBack.length,
      'denied ' + result.denied.length, result.skipped ?? '', result.seconds + ' s'].join(' · '));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const opts = options(rest);
  try {
    if (command === 'prepare') await prepare(opts);
    else if (command === 'run') await run(opts);
    else throw new Error('Usage: stop-replay.mjs prepare|run ... (see the top of the file)');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
