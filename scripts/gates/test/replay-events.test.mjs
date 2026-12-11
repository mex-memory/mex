import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replayEvents, sendEvents, sentBack } from '../replay-events.mjs';

const at = '2026-11-15T12:00:00.000Z';
const claudeOptions = { agent: 'claude-code', log: '/log.jsonl', checkout: '/work/repo', session: 's' };
const codexOptions = { ...claudeOptions, agent: 'codex' };
const names = (events) => events.map(({ event, input }) => event + (input.tool_name ? ':' + input.tool_name : '')
  + (event === 'Stop' ? '(' + input.stop_hook_active + ')' : ''));

const user = (content, extra = {}) => ({ type: 'user', cwd: '/old/repo', timestamp: at, message: { role: 'user', content }, ...extra });
const assistant = (id, content, stop_reason = 'tool_use', extra = {}) => ({ type: 'assistant', cwd: '/old/repo', timestamp: at,
  message: { id, role: 'assistant', model: 'claude-sonnet-5-5', stop_reason, content }, ...extra });
const call = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content, is_error = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error });

test('Claude Code calls get per-call PostToolUse and PostToolUseFailure, then the batch', () => {
  const structured = { filePath: '/old/repo/a.ts', oldString: 'a', newString: 'b', structuredPatch: [], originalFile: 'a\n' };
  const events = replayEvents([
    user('Fix a.ts.'),
    assistant('m1', [call('t1', 'Edit', { file_path: '/old/repo/a.ts', old_string: 'a', new_string: 'b' })]),
    user([result('t1', 'The file was updated.')], { toolUseResult: structured }),
    assistant('m2', [call('t2', 'Bash', { command: 'npm test' }), call('t3', 'Edit', { file_path: '/elsewhere/b.ts' })]),
    user([result('t2', 'Exit code 1\nfailed', true)]),
    user([result('t3', 'ok')]),
    assistant('m3', [{ type: 'text', text: 'Done.' }], 'end_turn'),
  ], claudeOptions);
  assert.deepEqual(names(events), ['SessionStart', 'UserPromptSubmit', 'PreToolUse:Edit', 'PostToolUse:Edit', 'PostToolBatch',
    'PreToolUse:Bash', 'PreToolUse:Edit', 'PostToolUseFailure:Bash', 'PostToolUse:Edit', 'PostToolBatch', 'Stop(false)', 'SessionEnd']);
  const [edit] = events.filter(({ event }) => event === 'PostToolUse');
  assert.deepEqual(edit.input.tool_response, structured, 'the structured result, as Claude Code sends it');
  assert.equal(edit.input.tool_input.file_path, '/work/repo/a.ts');
  assert.deepEqual(edit.result, structured);
  const failure = events.find(({ event }) => event === 'PostToolUseFailure');
  assert.equal(failure.input.error, 'Exit code 1\nfailed');
  assert.equal(failure.input.is_interrupt, false);
  assert.equal(events.filter(({ event }) => event === 'PostToolUse')[1].input.tool_input.file_path, '/outside-checkout');
  assert.equal(events.at(-3).input.tool_calls[0].tool_response, 'ok', 'the batch keeps the text the model saw');
});

test('a Claude Code row with two results sends their text, not one structured result', () => {
  const events = replayEvents([
    user('Go.'),
    assistant('m1', [call('t1', 'Bash', { command: 'a' }), call('t2', 'Bash', { command: 'b' })]),
    user([result('t1', 'one'), result('t2', 'two')], { toolUseResult: { stdout: 'one', stderr: '' } }),
  ], claudeOptions);
  assert.deepEqual(events.filter(({ event }) => event === 'PostToolUse').map(({ input }) => input.tool_response), ['one', 'two']);
});

test('Claude Code turns end in one Stop each, and none after an interrupt', () => {
  const events = replayEvents([
    user('First.'),
    assistant('m1', [{ type: 'thinking', thinking: '' }], 'end_turn'),
    assistant('m1', [{ type: 'text', text: 'Done.' }], 'end_turn'),
    user('Second.'),
    assistant('m2', [call('t1', 'Bash', { command: 'sleep 9' })]),
    user('[Request interrupted by user for tool use]'),
    user('Third.'),
    assistant('m3', [call('t2', 'Bash', { command: 'ls' })]),
    user([result('t2', 'a')]),
    assistant('m4', [call('t3', 'Bash', { command: 'ls' })], 'tool_use', { isSidechain: true }),
    user('Fourth.'),
    assistant('m5', [{ type: 'text', text: 'Hi.' }], null),
  ], claudeOptions);
  assert.deepEqual(names(events), ['SessionStart', 'UserPromptSubmit', 'Stop(false)', 'UserPromptSubmit', 'PreToolUse:Bash',
    'UserPromptSubmit', 'PreToolUse:Bash', 'PostToolUse:Bash', 'PostToolBatch', 'Stop(false)', 'UserPromptSubmit', 'Stop(false)', 'SessionEnd']);
});

test('after recorded Stop feedback, the next Claude Code Stop in that turn is continuing', () => {
  const events = replayEvents([
    user('Go.'),
    assistant('m1', [{ type: 'text', text: 'Done.' }], 'end_turn'),
    user('Stop hook feedback:\nRun the tests.', { isMeta: true }),
    assistant('m2', [call('t1', 'Bash', { command: 'npm test' })]),
    user([result('t1', 'ok')]),
    assistant('m3', [{ type: 'text', text: 'Ran them.' }], 'end_turn'),
    user('Next.'),
    assistant('m4', [{ type: 'text', text: 'Ok.' }], 'end_turn'),
  ], claudeOptions);
  assert.deepEqual(names(events).filter((name) => name.startsWith('Stop')), ['Stop(false)', 'Stop(true)', 'Stop(false)']);
});

const timed = (row, second) => ({ ...row, timestamp: `2026-11-15T12:00:${String(second).padStart(2, '0')}.000Z` });
const tag = (events) => events.map(({ event, input }) => names([{ event, input }])[0] + (input.agent_id ? '@' + input.agent_id : ''));

test('a background subagent works between the main Stops, and its result is the host prompt that starts the next turn', () => {
  const sub = { id: 'a1', type: 'general-purpose', records: [
    timed(user('Make the change.', { isSidechain: true, agentId: 'a1' }), 4),
    timed(assistant('s1', [call('u1', 'Edit', { file_path: '/old/repo/a.ts', old_string: 'a', new_string: 'b' })], 'tool_use', { isSidechain: true }), 5),
    timed(user([result('u1', 'ok')], { isSidechain: true, toolUseResult: { filePath: '/old/repo/a.ts' } }), 6),
    timed(assistant('s2', [{ type: 'text', text: 'Done.' }], 'end_turn', { isSidechain: true }), 7),
  ] };
  const events = replayEvents([
    timed(user('Have a subagent change a.ts.'), 1),
    timed(assistant('m1', [call('t1', 'Agent', { prompt: 'Make the change.', subagent_type: 'general-purpose' })]), 2),
    timed(user([result('t1', 'Async agent launched successfully.')]), 3),
    timed(assistant('m2', [{ type: 'text', text: 'It is working on it.' }], 'end_turn'), 3),
    // Its own notes, not a prompt.
    timed(user('<system-reminder>tools used</system-reminder>', { isMeta: true }), 8),
    timed(user('<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>',
      { origin: { kind: 'task-notification' }, promptSource: 'system' }), 8),
    timed(assistant('m3', [{ type: 'text', text: 'It changed a.ts.' }], 'end_turn'), 9),
  ], { ...claudeOptions, subagents: [sub] });
  assert.deepEqual(tag(events), ['SessionStart', 'UserPromptSubmit', 'PreToolUse:Agent', 'PostToolUse:Agent', 'PostToolBatch', 'Stop(false)',
    'SubagentStart@a1', 'PreToolUse:Edit@a1', 'PostToolUse:Edit@a1', 'PostToolBatch@a1',
    'UserPromptSubmit', 'Stop(false)', 'SessionEnd']);
  for (const { input } of events.filter(({ input }) => input.agent_id)) {
    assert.equal(input.session_id, 's', 'the main session');
    assert.equal(input.agent_type, 'general-purpose');
  }
  const edit = events.find(({ event, input }) => event === 'PostToolUse' && input.agent_id);
  assert.equal(edit.input.tool_input.file_path, '/work/repo/a.ts');
  assert.match(events.at(-3).input.prompt, /^<task-notification>/, 'the result goes in as the host sends it');
  assert.equal(events.some(({ event, input }) => event === 'UserPromptSubmit' && input.prompt === 'Make the change.'), false,
    "the subagent's task is not a prompt");
});

test('a foreground subagent works inside the Agent call, and a hand-back message is a prompt', () => {
  const sub = { id: 'a2', records: [
    timed(user('Run it.', { isSidechain: true }), 3),
    timed(assistant('s1', [call('u1', 'Bash', { command: 'npm test' })], 'tool_use', { isSidechain: true }), 4),
    timed(user([result('u1', 'pass')], { isSidechain: true }), 5),
  ] };
  const events = replayEvents([
    timed(user('Test it with a subagent.'), 1),
    timed(assistant('m1', [call('t1', 'Agent', { prompt: 'Run it.' })]), 2),
    timed(user([result('t1', 'All pass.')]), 6),
    // Written late but kept in place: an out-of-order row doesn't move.
    timed(assistant('m2', [{ type: 'text', text: 'Passed.' }], 'end_turn'), 2),
    timed(user('Another Claude session sent a message:\n<agent-message from="a2">\n[Subagent hand-back] All pass.\n</agent-message>',
      { isMeta: true, origin: { kind: 'peer', from: 'a2' } }), 7),
    timed(assistant('m3', [{ type: 'text', text: 'Noted.' }], 'end_turn'), 8),
  ], { ...claudeOptions, subagents: [sub] });
  assert.deepEqual(tag(events), ['SessionStart', 'UserPromptSubmit', 'PreToolUse:Agent',
    'SubagentStart@a2', 'PreToolUse:Bash@a2', 'PostToolUse:Bash@a2', 'PostToolBatch@a2',
    'PostToolUse:Agent', 'PostToolBatch', 'Stop(false)', 'UserPromptSubmit', 'Stop(false)', 'SessionEnd']);
  assert.equal(events.find(({ input }) => input.agent_id === 'a2').input.agent_type, undefined, 'no meta file: no type');
});

const rollout = (...rows) => [
  { type: 'session_meta', payload: { id: 'c1', cwd: '/old/repo', cli_version: '0.165.0' } },
  { type: 'turn_context', payload: { cwd: '/old/repo', model: 'gpt-6.1-sol' } },
  ...rows.map((payload) => payload.type === 'task_complete' || payload.type === 'item_completed'
    ? { type: 'event_msg', payload } : { type: 'response_item', payload }),
];
const ask = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });

test('Codex tool calls use the names its hooks send, and each task ends in a Stop', () => {
  const events = replayEvents(rollout(
    ask('Test it.'),
    { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test' }), call_id: 'c1' },
    { type: 'function_call_output', call_id: 'c1', output: 'Exit code: 1\nWall time: 1 seconds\nOutput:\nfail' },
    { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: /old/repo/a.ts\n@@\n-a\n+b\n*** End Patch', call_id: 'c2' },
    { type: 'custom_tool_call_output', call_id: 'c2', output: 'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess.' },
    { type: 'task_complete' },
    ask('Again.'),
    { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'ls'] }), call_id: 'c3' },
    { type: 'function_call_output', call_id: 'c3', output: 'Exit code: 0\nOutput:\na' },
  ), codexOptions);
  assert.deepEqual(names(events), ['SessionStart', 'UserPromptSubmit', 'PreToolUse:Bash', 'PostToolUse:Bash',
    'PreToolUse:apply_patch', 'PostToolUse:apply_patch', 'Stop(false)', 'UserPromptSubmit', 'PreToolUse:Bash', 'PostToolUse:Bash', 'Stop(false)']);
  assert.match(events[3].input.tool_response, /^Exit code: 1\n/, 'a failed command goes to PostToolUse with its code');
  assert.match(events[5].input.tool_input.command, /\*\*\* Update File: \/work\/repo\/a\.ts\n/);
});

test('Codex 0.170 items become shell and patch calls, with paths in the replay checkout', () => {
  const events = replayEvents(rollout(
    ask('Fix it.'),
    { type: 'custom_tool_call', name: 'exec', input: 'tools.exec_command({cmd:"npm test"})', call_id: 'x1' },
    { type: 'item_completed', item: { type: 'CommandExecution', id: 'exec-1', command: ['pwsh', '-Command', 'npm test'],
      status: 'failed', aggregated_output: 'fail\n', exit_code: 1 } },
    { type: 'item_completed', item: { type: 'FileChange', id: 'exec-2', status: 'completed', stdout: 'Success.\n',
      changes: {
        '/old/repo/src/a.ts': { type: 'update', unified_diff: '@@ -1,2 +1,2 @@\n keep\r\n-old\r\n+new\r\n', move_path: null },
        '/old/repo/src/b.ts': { type: 'add', content: 'one\ntwo\n' },
        '/other/c.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-x\n+y\n', move_path: null },
      } } },
    { type: 'custom_tool_call_output', call_id: 'x1', output: [{ type: 'input_text', text: 'Script completed' }] },
    { type: 'task_complete' },
  ), codexOptions);
  assert.deepEqual(names(events), ['SessionStart', 'UserPromptSubmit', 'PreToolUse:Bash', 'PostToolUse:Bash',
    'PreToolUse:apply_patch', 'PostToolUse:apply_patch', 'Stop(false)']);
  assert.equal(events[3].input.tool_input.command, 'npm test');
  assert.equal(events[3].input.tool_response, 'fail\n', '0.170 sends no exit code header');
  assert.equal(events[3].result.exit_code, 1);
  assert.equal(events[5].input.tool_input.command, ['*** Begin Patch', '*** Update File: /work/repo/src/a.ts', '@@', ' keep', '-old', '+new',
    '*** Add File: /work/repo/src/b.ts', '+one', '+two', '*** Update File: /outside-checkout', '@@', '-x', '+y', '*** End Patch'].join('\n'));
  assert.match(events[5].input.tool_response, /^Exit code: 0\n/);
  assert.deepEqual(Object.keys(events[5].result.changes), ['/work/repo/src/a.ts', '/work/repo/src/b.ts', '/outside-checkout']);
});

test('a send-back gets one continuing Stop at once, and a continuing Stop never another', async () => {
  const events = [
    { event: 'Stop', input: { stop_hook_active: false } },
    { event: 'Stop', input: { stop_hook_active: true } },
    { event: 'Stop', input: { stop_hook_active: false } },
  ];
  const sent = [];
  await sendEvents(events, async (event, input, item) => {
    sent.push([event, input.stop_hook_active, Boolean(item.repeat)]);
    return { decision: 'block', reason: 'Run the tests.' };
  });
  assert.deepEqual(sent, [['Stop', false, false], ['Stop', true, true], ['Stop', true, false], ['Stop', false, false], ['Stop', true, true]]);
  const quiet = [];
  await sendEvents(events.slice(0, 1), async (event, input) => { quiet.push(input.stop_hook_active); return {}; });
  assert.deepEqual(quiet, [false]);
  assert.equal(sentBack({ decision: 'block' }), true);
  assert.equal(sentBack({ hookSpecificOutput: { permissionDecision: 'deny' } }), false);
});

test('a Claude Code send-back is context at Stop, and gets its continuing Stop too', async () => {
  const claude = { systemMessage: 'MEX asked the agent to run the tests before finishing.',
    hookSpecificOutput: { hookEventName: 'Stop', additionalContext: '[mex proof]\nRun the tests.' } };
  assert.equal(sentBack(claude), true);
  assert.equal(sentBack({ systemMessage: 'MEX noted a rule you crossed.' }), false, 'a person line alone is not a send-back');
  assert.equal(sentBack({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'x' } }), false);
  const sent = [];
  await sendEvents([{ event: 'Stop', input: { stop_hook_active: false } }], async (event, input) => {
    sent.push(input.stop_hook_active);
    return input.stop_hook_active ? {} : claude;
  });
  assert.deepEqual(sent, [false, true]);
});

test('a command that names the recorded checkout names the replay checkout, in the same spelling', () => {
  const windows = (row) => ({ ...row, cwd: 'C:\\Old\\repo' });
  const commands = [
    'cd C:/Old/repo && npm test',
    'cd "C:\\Old\\repo\\src"; ls',
    'cd /c/old/repo && printf x > .changeset/a.md',
    'ls C:/Old/repo2 C:/Old/repository',
  ];
  const events = replayEvents([
    windows(user('Go.')),
    windows(assistant('m1', commands.map((command, i) => call('t' + i, i === 1 ? 'PowerShell' : 'Bash', { command })))),
  ], { ...claudeOptions, checkout: 'D:/work/fixture' });
  assert.deepEqual(events.filter(({ event }) => event === 'PreToolUse').map(({ input }) => input.tool_input.command), [
    'cd D:/work/fixture && npm test',
    'cd "D:\\work\\fixture\\src"; ls',
    'cd /d/work/fixture && printf x > .changeset/a.md',
    'ls C:/Old/repo2 C:/Old/repository',
  ]);
  const codex = replayEvents(rollout(
    ask('Test it.'),
    { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'cd /old/repo && npm test', workdir: '/old/repo' }), call_id: 'c1' },
    { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'ls /old/repo/src /old/repository'] }), call_id: 'c2' },
  ), codexOptions);
  const [exec, shell] = codex.filter(({ event }) => event === 'PreToolUse').map(({ input }) => input.tool_input);
  assert.equal(exec.command, 'cd /work/repo && npm test');
  assert.equal(exec.workdir, '/work/repo');
  assert.deepEqual(shell.command, ['bash', '-lc', 'ls /work/repo/src /old/repository']);
});

test('a call turned down before it ran gets no PostToolUseFailure, and invalid input no hook at all', () => {
  const calls = [
    ['t1', 'Bash', 'Permission to use Bash has been denied. IMPORTANT: You *may* attempt this another way.'],
    ['t2', 'Edit', '<tool_use_error>String to replace not found in file.</tool_use_error>'],
    ['t3', 'Edit', 'PreToolUse:Edit hook error: stopped this edit once.'],
    ['t4', 'Bash', 'Claude Code can\'t be sure it read this command the way the shell will.'],
    ['t5', 'Bash', 'Exit code 1\nfailed'],
    ['t6', 'Bash', 'Some new denial wording.', { permissionDecision: { decision: 'reject', source: 'config' }, toolDenialKind: 'permission-rule' }],
  ];
  const rows = (side) => [
    assistant('m1', calls.map(([id, name]) => call(id, name, { command: 'npm test', file_path: '/old/repo/a.ts' })), 'tool_use', side),
    ...calls.map(([id, , output, marks]) => user([result(id, output, true)], { ...side, ...marks })),
  ];
  const events = replayEvents([user('Go.'), ...rows({})], claudeOptions);
  assert.deepEqual(names(events), ['SessionStart', 'UserPromptSubmit', 'PreToolUse:Bash', 'PreToolUse:Edit', 'PreToolUse:Bash', 'PreToolUse:Bash',
    'PreToolUse:Bash', 'PostToolUseFailure:Bash', 'Stop(false)', 'SessionEnd']);
  assert.deepEqual(events.filter(({ event }) => event === 'PreToolUse').map(({ input }) => input.tool_use_id), ['t1', 't3', 't4', 't5', 't6']);
  assert.deepEqual(events.filter(({ event }) => event === 'PostToolUseFailure').map(({ input }) => input.tool_use_id), ['t5'], 'a marked denial, whatever its words');
  const sub = replayEvents([user('Go.')], { ...claudeOptions, subagents: [{ id: 'a1', records: rows({ isSidechain: true }) }] });
  assert.deepEqual(tag(sub).slice(2, -1), ['SubagentStart@a1', 'PreToolUse:Bash@a1', 'PreToolUse:Edit@a1', 'PreToolUse:Bash@a1', 'PreToolUse:Bash@a1',
    'PreToolUse:Bash@a1', 'PostToolUseFailure:Bash@a1'], 'the same in a subagent');
});
