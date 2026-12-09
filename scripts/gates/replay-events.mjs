import { remap } from '../delivery-replay/convert.mjs';

const text = (content) => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((block) => ['text', 'input_text', 'output_text'].includes(block.type)).map((block) => block.text).join('\n') : '';

// Codex hook payloads name the shell tool Bash, whatever the rollout calls it.
const codexShell = new Set(['exec_command', 'shell', 'local_shell', 'Bash']);
// Claude Code writes this when the person stops a reply. No Stop runs then.
const interrupted = /^\[Request interrupted by user/;
// Claude Code adds this after a Stop hook sends the agent back.
const stopFeedback = /^Stop hook feedback:/;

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
 */
export function replayEvents(records, { agent, log, checkout, session, checkout_root: oldRoot }) {
  const codex = agent === 'codex';
  const root = oldRoot ?? (codex ? records.find((row) => row.type === 'session_meta')?.payload?.cwd
    : records.find((row) => row.cwd)?.cwd);
  if (typeof root !== 'string' || !/^(?:[a-z]:[\\/]|\/)/i.test(root) || root.length < 2) throw new Error('Missing recorded checkout');
  const model = codex ? records.find((row) => row.type === 'turn_context' && row.payload?.model)?.payload.model
    : records.find((row) => row.type === 'assistant' && row.message?.model !== '<synthetic>' && row.message?.model)?.message.model;
  const events = [];
  const emit = (event, data, result) => events.push({ event, input: {
    hook_event_name: event, session_id: session, transcript_path: log, cwd: checkout, model, ...data,
  }, ...(result === undefined ? {} : { result }) });
  // A turn the agent worked in ends in one Stop. After a recorded send-back
  // the host marks the agent's next Stop in that turn as continuing.
  let busy = false;
  let continuing = false;
  const stop = () => {
    if (!busy) return;
    emit('Stop', { stop_hook_active: continuing });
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
          const tool = { tool_name: 'Bash', tool_input: { command: String(argv.at(-1) ?? '') }, tool_use_id: item.id };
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
    let ended = null;
    for (const row of records) {
      if (row.isSidechain) continue;
      if (row.type === 'system' && row.subtype === 'compact_boundary') emit('PostCompact', { trigger: row.compactMetadata?.trigger ?? 'auto' });
      const content = row.message?.content;
      if (row.type === 'assistant' && Array.isArray(content)) {
        // Claude Code writes a message as one row per block: a finished
        // message's later rows are not new work.
        if (row.message.id === undefined || row.message.id !== ended) busy = true;
        for (const block of content.filter((item) => item.type === 'tool_use')) {
          const input = { ...block.input };
          for (const key of ['file_path', 'path', 'notebook_path']) {
            if (typeof input[key] === 'string') input[key] = remap(input[key], root, checkout);
          }
          const tool = { tool_name: block.name, tool_input: input, tool_use_id: block.id };
          calls.set(block.id, tool);
          emit('PreToolUse', tool);
        }
        const id = row.message.id;
        if (['end_turn', 'stop_sequence'].includes(row.message.stop_reason) && (id === undefined || id !== ended)) {
          ended = id;
          stop();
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
      if (prompt && !row.isMeta && !prompt.startsWith('<')) {
        stop();
        emit('UserPromptSubmit', { prompt });
      }
      const results = (Array.isArray(content) ? content : []).filter((block) => block.type === 'tool_result');
      // The structured result belongs to a row's only tool result.
      const recorded = results.length === 1 && row.toolUseResult && typeof row.toolUseResult === 'object'
        && !Array.isArray(row.toolUseResult) ? row.toolUseResult : null;
      const batch = [];
      for (const block of results) {
        if (!calls.has(block.tool_use_id)) continue;
        const tool = calls.get(block.tool_use_id);
        calls.delete(block.tool_use_id);
        const output = text(block.content);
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
    stop();
    emit('SessionEnd', { reason: 'other' });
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
