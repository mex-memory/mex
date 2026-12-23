import { remap } from '../delivery-replay/convert.mjs';

const text = (content) => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((block) => ['text', 'input_text', 'output_text'].includes(block.type)).map((block) => block.text).join('\n') : '';

// Codex hook payloads name the shell tool Bash, whatever the rollout calls it.
const codexShell = new Set(['exec_command', 'shell', 'local_shell', 'Bash']);
// Claude Code writes this when the person stops a reply. No Stop runs then.
const interrupted = /^\[Request interrupted by user/;
// Claude Code adds this after a Stop hook sends the agent back.
const stopFeedback = /^Stop hook feedback:/;
// Claude Code writes these prompts itself and sends them to the prompt hook
// like the person's: a background task's or subagent's result, another
// session's message, the turn after a usage limit resets. Older transcripts
// carry no origin, only the text.
const hostKinds = new Set(['task-notification', 'peer', 'auto-continuation']);
const hostPrompt = (row, prompt) => hostKinds.has(row.origin?.kind)
  || /^<task-notification>\s*<task-id>/.test(prompt)
  || /^Another Claude session sent a message:\s*<(?:agent|cross-session)-message from=/.test(prompt);

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A command's mentions of the recorded checkout, spelled with either slash
 * or as a Git Bash /c/ path, become the replay checkout in the same
 * spelling. Agents often start with `cd <checkout> && …`: left as it was,
 * every path after it would point outside the replay checkout.
 */
export function remapCommand(command, oldRoot, newRoot) {
  if (typeof command !== 'string' || !command) return command;
  const from = String(oldRoot).replace(/[\\/]+$/, '').split(/[\\/]/);
  const to = String(newRoot).replace(/[\\/]+$/, '').split(/[\\/]/);
  if (from.filter(Boolean).length < 2) return command;
  const drive = (parts) => /^[a-z]:$/i.test(parts[0]) ? parts[0][0].toLowerCase() : null;
  const spellings = [[from.join('/'), to.join('/')], [from.join('\\'), to.join('\\')]];
  if (drive(from) && drive(to)) spellings.push(['/' + drive(from) + '/' + from.slice(1).join('/'), '/' + drive(to) + '/' + to.slice(1).join('/')]);
  // Windows paths ignore case; a POSIX checkout's don't.
  const flags = drive(from) ? 'gi' : 'g';
  for (const [old, fresh] of spellings) {
    command = command.replace(new RegExp(escape(old) + '(?=$|[\\\\/\\s"\'`;&|)])', flags), () => fresh);
  }
  return command;
}

// A row's time, never earlier than the rows before it in the same transcript:
// Claude Code writes a few rows out of order, and they keep their place.
const clock = (row, last) => {
  const at = Date.parse(row?.timestamp ?? '');
  return Number.isFinite(at) ? Math.max(last, at) : last;
};

// A call Claude Code turned down before it ran gets no PostToolUseFailure.
// Input it rejects as invalid gets no hook at all; a denial (by the person,
// a permission rule, auto mode, a safety check or a PreToolUse hook) comes
// after PreToolUse. Newer transcripts mark a denial on its result row; for
// older ones these are the host's own words for them.
const invalid = /^<tool_use_error>/;
const denied = /^(?:Permission to use .+ has been denied|Permission for this action was denied|The server-side auto mode classifier gave no verdict|Claude Code can't be sure it read this command|The user doesn't want to proceed with this tool use|Claude requested permissions to|Dangerous \S+ operation detected|This command could not be checked for dangerous|PreToolUse:\S+ hook (?:blocking )?error)/;

/** The calls in a transcript that never ran: id → 'invalid' or 'denied'. */
function turnedDown(records) {
  const out = new Map();
  for (const row of records) {
    if (row.type !== 'user' || !Array.isArray(row.message?.content)) continue;
    const marked = row.permissionDecision?.decision === 'reject' || typeof row.toolDenialKind === 'string';
    for (const block of row.message.content) {
      if (block.type !== 'tool_result' || !block.is_error) continue;
      const output = text(block.content).trimStart();
      if (invalid.test(output)) out.set(block.tool_use_id, 'invalid');
      else if (marked || denied.test(output)) out.set(block.tool_use_id, 'denied');
    }
  }
  return out;
}

// The tool events one Claude Code row sends: a PreToolUse per call in an
// assistant row; per result in a user row a PostToolUse or
// PostToolUseFailure, then the batch.
function claudeTools(row, calls, { root, checkout, emit, rejected = new Map() }) {
  const content = row.message?.content;
  if (row.type === 'assistant' && Array.isArray(content)) {
    for (const block of content.filter((item) => item.type === 'tool_use' && rejected.get(item.id) !== 'invalid')) {
      const input = { ...block.input };
      for (const key of ['file_path', 'path', 'notebook_path']) {
        if (typeof input[key] === 'string') input[key] = remap(input[key], root, checkout);
      }
      if (typeof input.command === 'string') input.command = remapCommand(input.command, root, checkout);
      const tool = { tool_name: block.name, tool_input: input, tool_use_id: block.id };
      calls.set(block.id, tool);
      emit('PreToolUse', tool);
    }
    return;
  }
  if (row.type !== 'user' || !Array.isArray(content)) return;
  const results = content.filter((block) => block.type === 'tool_result');
  // The structured result belongs to a row's only tool result.
  const recorded = results.length === 1 && row.toolUseResult && typeof row.toolUseResult === 'object'
    && !Array.isArray(row.toolUseResult) ? row.toolUseResult : null;
  const batch = [];
  for (const block of results) {
    if (!calls.has(block.tool_use_id)) continue;
    const tool = calls.get(block.tool_use_id);
    calls.delete(block.tool_use_id);
    const output = text(block.content);
    if (rejected.has(block.tool_use_id)) continue;
    if (block.is_error) {
      emit('PostToolUseFailure', { ...tool, error: output, is_interrupt: false }, null);
    } else {
      // PostToolUse carries the tool's structured result, PostToolBatch
      // the text the model saw.
      emit('PostToolUse', { ...tool, tool_response: recorded ?? output }, recorded ?? output);
      batch.push({ ...tool, tool_response: output });
    }
  }
  if (batch.length) emit('PostToolBatch', { tool_calls: batch });
}

// Merges event lists that are each in time order. On a tie the earlier list
// goes first, so the main agent's event precedes its subagent's.
function byTime(lists) {
  const next = lists.map(() => 0);
  const out = [];
  for (;;) {
    let pick = -1;
    for (let i = 0; i < lists.length; i++) {
      if (next[i] < lists[i].length && (pick < 0 || lists[i][next[i]].at < lists[pick][next[pick]].at)) pick = i;
    }
    if (pick < 0) return out;
    const { at: _at, ...item } = lists[pick][next[pick]++];
    out.push(item);
  }
}

// The apply_patch input Codex sends its hook, rebuilt from a recorded file
// change. Hunks are placed by their context lines, as in a real patch.
function codexPatch(changes) {
  const lines = ['*** Begin Patch'];
  for (const [path, change] of changes) {
    if (change.type === 'add') {
      lines.push('*** Add File: ' + path);
      const body = String(change.content ?? '').replace(/\r?\n$/, '');
      if (body) for (const line of body.split(/\r?\n/)) lines.push('+' + line);
    } else if (change.type === 'delete') {
      lines.push('*** Delete File: ' + path);
    } else {
      lines.push('*** Update File: ' + path);
      if (change.move_to) lines.push('*** Move to: ' + change.move_to);
      for (const line of String(change.unified_diff ?? '').split('\n')) {
        if (line.startsWith('@@')) lines.push('@@');
        else if (/^[ +-]/.test(line) && !/^(?:---|\+\+\+) /.test(line)) lines.push(line.replace(/\r$/, ''));
      }
    }
  }
  lines.push('*** End Patch');
  return lines.join('\n');
}

/**
 * Turns a saved Claude Code transcript or Codex rollout into the hook events
 * its host sent, in order. Each item is { event, input }. A finished tool
 * call also carries `result`, the recorded result, for a caller that replays
 * the file changes. A Stop goes where the main agent finished a turn.
 *
 * `subagents` are a Claude Code session's subagent transcripts, each
 * { id, type, records }. Their tool calls go in by time among the main
 * agent's events, under the main session with the subagent's agent_id and
 * agent_type, after a SubagentStart, as Claude Code sends them.
 */
export function replayEvents(records, { agent, log, checkout, session, checkout_root: oldRoot, subagents = [] }) {
  const codex = agent === 'codex';
  const root = oldRoot ?? (codex ? records.find((row) => row.type === 'session_meta')?.payload?.cwd
    : records.find((row) => row.cwd)?.cwd);
  if (typeof root !== 'string' || !/^(?:[a-z]:[\\/]|\/)/i.test(root) || root.length < 2) throw new Error('Missing recorded checkout');
  const model = codex ? records.find((row) => row.type === 'turn_context' && row.payload?.model)?.payload.model
    : records.find((row) => row.type === 'assistant' && row.message?.model !== '<synthetic>' && row.message?.model)?.message.model;
  const events = [];
  const item = (event, data, result) => ({ event, input: {
    hook_event_name: event, session_id: session, transcript_path: log, cwd: checkout, model, ...data,
  }, ...(result === undefined ? {} : { result }) });
  const emit = (event, data, result) => events.push(item(event, data, result));
  // A turn the agent worked in ends in one Stop. After a recorded send-back
  // the host marks the agent's next Stop in that turn as continuing.
  let busy = false;
  let continuing = false;
  const stop = (send = emit) => {
    if (!busy) return;
    send('Stop', { stop_hook_active: continuing });
    busy = false;
    continuing = false;
  };
  emit('SessionStart', { source: 'startup' });
  const calls = new Map();
  if (codex) {
    // Codex 0.170 records each command and file change as an item. Older
    // rollouts record only the tool calls.
    const items = records.some((row) => row.type === 'event_msg' && row.payload?.type === 'item_completed'
      && ['CommandExecution', 'FileChange'].includes(row.payload.item?.type));
    for (const { type, payload } of records) {
      if (!payload) continue;
      if (type === 'compacted') emit('PostCompact', { trigger: 'auto' });
      if (type === 'event_msg' && payload.type === 'task_complete') stop();
      if (type === 'event_msg' && payload.type === 'item_completed' && items) {
        const item = payload.item;
        if (item?.type === 'CommandExecution') {
          const argv = Array.isArray(item.command) ? item.command : [item.command];
          const tool = { tool_name: 'Bash', tool_input: { command: remapCommand(String(argv.at(-1) ?? ''), root, checkout) }, tool_use_id: item.id };
          busy = true;
          emit('PreToolUse', tool);
          // Codex 0.170 sends the output without its "Exit code:" header.
          emit('PostToolUse', { ...tool, tool_response: String(item.aggregated_output ?? '') }, item);
        }
        if (item?.type === 'FileChange') {
          const changes = Object.entries(item.changes ?? {}).map(([path, change]) => [remap(path, root, checkout),
            change.move_path ? { ...change, move_to: remap(change.move_path, root, checkout) } : change]);
          if (!changes.length) continue;
          const tool = { tool_name: 'apply_patch', tool_input: { command: codexPatch(changes) }, tool_use_id: item.id };
          busy = true;
          emit('PreToolUse', tool);
          const code = item.status === 'completed' ? 0 : 1;
          emit('PostToolUse', { ...tool, tool_response: 'Exit code: ' + code + '\nWall time: 0 seconds\nOutput:\n'
            + String(item.stdout ?? '') + String(item.stderr ?? '') }, { ...item, changes: Object.fromEntries(changes) });
        }
        continue;
      }
      if (type !== 'response_item') continue;
      if (payload.type === 'message' && payload.role === 'user') {
        const prompt = text(payload.content);
        if (prompt && !prompt.startsWith('<')) {
          stop();
          emit('UserPromptSubmit', { prompt });
        }
      }
      if (payload.type === 'message' && payload.role === 'assistant') busy = true;
      if (items) continue;
      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const args = payload.type === 'function_call' ? JSON.parse(payload.arguments || '{}') : { command: payload.input };
        if (payload.name === 'exec_command') args.command ??= args.cmd;
        if (codexShell.has(payload.name)) {
          args.command = Array.isArray(args.command) ? args.command.map((part) => remapCommand(part, root, checkout)) : remapCommand(args.command, root, checkout);
          if (typeof args.workdir === 'string') args.workdir = remapCommand(args.workdir, root, checkout);
        }
        if (payload.name === 'apply_patch' && typeof args.command === 'string') {
          args.command = args.command.replace(/^(\*\*\* (?:Add File:|Delete File:|Update File:|Move to:) )(.+)$/gm,
            (_line, prefix, path) => prefix + remap(path, root, checkout));
        }
        const tool = { tool_name: codexShell.has(payload.name) ? 'Bash' : payload.name, tool_input: args, tool_use_id: payload.call_id };
        calls.set(payload.call_id, tool);
        busy = true;
        emit('PreToolUse', tool);
      }
      if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        const tool = calls.get(payload.call_id);
        if (!tool) continue;
        calls.delete(payload.call_id);
        // A failed command goes to PostToolUse too, its exit code in the
        // output's header.
        emit('PostToolUse', { ...tool, tool_response: text(payload.output) }, payload);
      }
    }
    stop();
  } else {
    // Each event keeps its row's time, to place subagents' events among them.
    let now = -Infinity;
    const timed = (list, extra = {}) => (event, data, result) => list.push({ ...item(event, { ...data, ...extra }, result), at: now });
    const main = events.splice(0).map((start) => ({ ...start, at: now }));
    const add = timed(main);
    const tools = { root, checkout, emit: add, rejected: turnedDown(records) };
    let ended = null;
    for (const row of records) {
      if (row.isSidechain) continue;
      now = clock(row, now);
      if (row.type === 'system' && row.subtype === 'compact_boundary') add('PostCompact', { trigger: row.compactMetadata?.trigger ?? 'auto' });
      const content = row.message?.content;
      if (row.type === 'assistant' && Array.isArray(content)) {
        // Claude Code writes a message as one row per block: a finished
        // message's later rows are not new work.
        if (row.message.id === undefined || row.message.id !== ended) busy = true;
        claudeTools(row, calls, tools);
        const id = row.message.id;
        if (['end_turn', 'stop_sequence'].includes(row.message.stop_reason) && (id === undefined || id !== ended)) {
          ended = id;
          stop(add);
        }
      }
      if (row.type !== 'user' || row.isCompactSummary) continue;
      const prompt = text(content);
      if (interrupted.test(prompt)) {
        busy = false;
        continuing = false;
        continue;
      }
      if (row.isMeta && stopFeedback.test(prompt)) {
        busy = true;
        continuing = true;
        continue;
      }
      if (prompt && ((!row.isMeta && !prompt.startsWith('<')) || hostPrompt(row, prompt))) {
        stop(add);
        add('UserPromptSubmit', { prompt });
      }
      claudeTools(row, calls, tools);
    }
    now = Infinity;
    stop(add);
    add('SessionEnd', { reason: 'other' });
    const lists = [main];
    for (const sub of subagents) {
      const list = [];
      const subAdd = timed(list, { agent_id: sub.id, ...(sub.type ? { agent_type: sub.type } : {}) });
      const subCalls = new Map();
      const rejected = turnedDown(sub.records);
      // A subagent has no prompt or Stop hook here: its task is the main
      // agent's tool call, and its end is SubagentStop, which MEX doesn't use.
      now = clock(sub.records.find((row) => row.timestamp), -Infinity);
      subAdd('SubagentStart', {});
      for (const row of sub.records) {
        now = clock(row, now);
        claudeTools(row, subCalls, { root, checkout, emit: subAdd, rejected });
      }
      lists.push(list);
    }
    events.push(...byTime(lists));
  }
  return events;
}

/**
 * Reports a Stop reply that sends the agent back. Codex reads a block
 * decision. Claude Code gets context at Stop instead, which continues the
 * turn without showing the person a hook error.
 */
export function sentBack(reply) {
  const specific = reply?.hookSpecificOutput;
  return reply?.decision === 'block'
    || (specific?.hookEventName === 'Stop' && typeof specific.additionalContext === 'string' && specific.additionalContext !== '');
}

/**
 * Sends each event in order with send(event, input, item), which returns the
 * hook's reply. A sent-back agent stops again, and its host marks that Stop
 * as continuing; nothing new happened in a replay, so it follows at once.
 */
export async function sendEvents(events, send) {
  for (const item of events) {
    const reply = await send(item.event, item.input, item);
    if (item.event === 'Stop' && !item.input.stop_hook_active && sentBack(reply)) {
      await send('Stop', { ...item.input, stop_hook_active: true }, { ...item, repeat: true });
    }
  }
}
