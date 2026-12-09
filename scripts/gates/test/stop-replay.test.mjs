import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyUnifiedDiff, replaySession } from '../stop-replay.mjs';

test('a unified diff applies at its line, at its only other match, or not at all', () => {
  assert.equal(applyUnifiedDiff('a\r\nb\r\nc\r\n', '@@ -1,3 +1,3 @@\n a\r\n-b\r\n+B\r\n c\r\n'), 'a\r\nB\r\nc\r\n');
  assert.equal(applyUnifiedDiff('x\na\nb\n', '@@ -1,2 +1,3 @@\n a\n+new\n b\n'), 'x\na\nnew\nb\n', 'moved by one line');
  assert.equal(applyUnifiedDiff('a\nb\na\nb\n', '@@ -9,2 +9,2 @@\n a\n-b\n+c\n'), null, 'two places it could go');
  assert.equal(applyUnifiedDiff('a\n', '@@ -1 +1 @@\n-z\n+y\n'), null);
  assert.equal(applyUnifiedDiff('', '@@ -0,0 +1,2 @@\n+one\n+two\n'), 'one\ntwo\n');
  assert.equal(applyUnifiedDiff('1\n2\n3\n4\n5\n6\n', '@@ -1,2 +1,1 @@\n-1\n 2\n@@ -5,2 +4,3 @@\n 5\n+5b\n 6\n'), '2\n3\n4\n5\n5b\n6\n');
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'mex-stop-replay-'));
  const checkout = join(dir, 'repo');
  mkdirSync(join(checkout, 'src'), { recursive: true });
  writeFileSync(join(checkout, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'outside.ts'), 'untouched\n');
  return { dir, checkout };
}

const claudeLog = (checkout, outside) => [
  { type: 'user', cwd: '/old/repo', sessionId: 'sess-1', message: { role: 'user', content: 'Change a.' } },
  { type: 'assistant', cwd: '/old/repo', message: { id: 'm1', role: 'assistant', model: 'm', stop_reason: 'tool_use', content: [
    { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/old/repo/src/a.ts', old_string: '= 1', new_string: '= 2' } },
    { type: 'tool_use', id: 't2', name: 'Write', input: { file_path: outside, content: 'changed\n' } },
    { type: 'tool_use', id: 't3', name: 'Write', input: { file_path: '/old/repo/src/new.ts', content: 'export {};\n' } },
  ] } },
  { type: 'user', cwd: '/old/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    toolUseResult: { filePath: '/old/repo/src/a.ts', originalFile: 'export const a = 1;\n', structuredPatch: [] } },
  { type: 'user', cwd: '/old/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } },
  { type: 'user', cwd: '/old/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: 'ok' }] } },
  { type: 'assistant', cwd: '/old/repo', message: { id: 'm2', role: 'assistant', model: 'm', stop_reason: 'tool_use', content: [
    { type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'npm test' } }] } },
  { type: 'user', cwd: '/old/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't4', content: 'Exit code 1\nboom', is_error: true }] } },
  { type: 'assistant', cwd: '/old/repo', message: { id: 'm3', role: 'assistant', model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } },
].map((row) => JSON.stringify(row)).join('\n') + '\n';

test('a replay makes each edit before its PostToolUse, lists the send-back, and puts every file back', async () => {
  const { dir, checkout } = fixture();
  try {
    const log = join(dir, 'session.jsonl');
    writeFileSync(log, claudeLog(checkout, join(dir, 'outside.ts')));
    const seen = [];
    const send = async (agent, event, input) => {
      const a = readFileSync(join(checkout, 'src', 'a.ts'), 'utf8');
      seen.push([agent, event, input.tool_name ?? '', input.stop_hook_active ?? '', a.includes('= 2'), existsSync(join(checkout, 'src', 'new.ts'))]);
      const reply = event === 'Stop' && !input.stop_hook_active ? { decision: 'block', reason: 'Run the tests.', systemMessage: 'MEX · asked' } : {};
      return { reply, ms: 1, code: 0 };
    };
    const out = await replaySession(log, { send, checkout, lean: true });
    assert.deepEqual(seen, [
      ['claude-code', 'SessionStart', '', '', false, false],
      ['claude-code', 'UserPromptSubmit', '', '', false, false],
      ['claude-code', 'PreToolUse', 'Edit', '', false, false],
      ['claude-code', 'PreToolUse', 'Write', '', false, false],
      ['claude-code', 'PreToolUse', 'Write', '', false, false],
      ['claude-code', 'PostToolUse', 'Edit', '', true, false],
      ['claude-code', 'PostToolUse', 'Write', '', true, false],
      ['claude-code', 'PostToolUse', 'Write', '', true, true],
      ['claude-code', 'PreToolUse', 'Bash', '', true, true],
      ['claude-code', 'PostToolUseFailure', 'Bash', '', true, true],
      ['claude-code', 'Stop', '', false, true, true],
      ['claude-code', 'Stop', '', true, true, true],
      ['claude-code', 'SessionEnd', '', '', true, true],
    ]);
    assert.equal(out.session, 'sess-1');
    assert.equal(out.stops, 1);
    assert.equal(out.turnsWithEdits, 1);
    assert.deepEqual(out.sentBack, [{ turn: 1, reason: 'Run the tests.', personLine: 'MEX · asked', repeatSentBack: false,
      commands: [{ command: 'npm test', exit: 1 }], commandCount: 1, edits: ['src/a.ts', 'src/new.ts'] }]);
    assert.equal(readFileSync(join(checkout, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\n', 'put back');
    assert.equal(existsSync(join(checkout, 'src', 'new.ts')), false, 'a new file is removed');
    assert.equal(readFileSync(join(dir, 'outside.ts'), 'utf8'), 'untouched\n', 'never written outside the checkout');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('files are put back when the hook fails mid-session', async () => {
  const { dir, checkout } = fixture();
  try {
    const log = join(dir, 'session.jsonl');
    writeFileSync(log, claudeLog(checkout, join(dir, 'outside.ts')));
    const send = async (_agent, event) => {
      if (event === 'PreToolUse' && readFileSync(join(checkout, 'src', 'a.ts'), 'utf8').includes('= 2')) throw new Error('hook gone');
      return { reply: {}, ms: 1, code: 0 };
    };
    await assert.rejects(replaySession(log, { send, checkout }), /hook gone/);
    assert.equal(readFileSync(join(checkout, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\n');
    assert.equal(existsSync(join(checkout, 'src', 'new.ts')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an edit that no longer fits the file is still listed, with a note, and the file is left alone', async () => {
  const { dir, checkout } = fixture();
  try {
    const log = join(dir, 'session.jsonl');
    writeFileSync(log, [
      { type: 'user', cwd: '/old/repo', sessionId: 's2', message: { role: 'user', content: 'Change a.' } },
      { type: 'assistant', cwd: '/old/repo', message: { id: 'm1', role: 'assistant', model: 'm', stop_reason: 'tool_use', content: [
        { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/old/repo/src/a.ts', old_string: 'missing', new_string: 'x' } }] } },
      { type: 'user', cwd: '/old/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      { type: 'assistant', cwd: '/old/repo', message: { id: 'm2', role: 'assistant', model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } },
    ].map((row) => JSON.stringify(row)).join('\n'));
    const send = async (_agent, event) => ({ reply: event === 'Stop' ? { decision: 'block', reason: 'r' } : {}, ms: 1, code: 0 });
    const out = await replaySession(log, { send, checkout });
    assert.deepEqual(out.sentBack[0].edits, ['src/a.ts']);
    assert.deepEqual(out.notes, ['edit did not apply: src/a.ts']);
    assert.equal(readFileSync(join(checkout, 'src', 'a.ts'), 'utf8'), 'export const a = 1;\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a Claude Code edit without its original text starts from its branch as it was when the session began', async () => {
  const { dir, checkout } = fixture();
  try {
    const git = (args, date) => execFileSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
      { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    git(['init', '-q', '-b', 'work']);
    writeFileSync(join(checkout, 'src', 'a.ts'), 'export const a = "then";\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'then'], '2026-11-01T00:00:00Z');
    writeFileSync(join(checkout, 'src', 'a.ts'), 'export const a = "now";\n');
    git(['commit', '-q', '-am', 'now'], '2026-11-03T00:00:00Z');
    const log = join(dir, 'session.jsonl');
    writeFileSync(log, [
      { type: 'user', cwd: '/old/repo', gitBranch: 'work', timestamp: '2026-11-02T00:00:00Z', sessionId: 's3', message: { role: 'user', content: 'Go.' } },
      { type: 'assistant', cwd: '/old/repo', message: { id: 'm1', role: 'assistant', model: 'm', stop_reason: 'tool_use', content: [
        { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/old/repo/src/a.ts', old_string: '"then"', new_string: '"edited"' } }] } },
      { type: 'user', cwd: '/old/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        toolUseResult: { filePath: '/old/repo/src/a.ts', originalFile: null, structuredPatch: [] } },
    ].map((row) => JSON.stringify(row)).join('\n'));
    let seen = '';
    const send = async (_agent, event, input) => {
      if (event === 'PostToolUse') seen = readFileSync(join(checkout, 'src', 'a.ts'), 'utf8');
      return { reply: {}, ms: 1, code: 0 };
    };
    const out = await replaySession(log, { send, checkout });
    assert.equal(seen, 'export const a = "edited";\n');
    assert.deepEqual(out.notes, []);
    assert.equal(readFileSync(join(checkout, 'src', 'a.ts'), 'utf8'), 'export const a = "now";\n', 'put back');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a suffix replays a session again under its own session id', async () => {
  const { dir, checkout } = fixture();
  try {
    const log = join(dir, 'session.jsonl');
    writeFileSync(log, claudeLog(checkout, join(dir, 'outside.ts')));
    const ids = new Set();
    const send = async (_agent, _event, input) => { ids.add(input.session_id); return { reply: {}, ms: 1, code: 0 }; };
    const out = await replaySession(log, { send, checkout, suffix: 'r2' });
    assert.equal(out.session, 'sess-1-r2');
    assert.deepEqual([...ids], ['sess-1-r2']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a Claude Code send-back is listed with the reason from its Stop context', async () => {
  const { dir, checkout } = fixture();
  try {
    const log = join(dir, 'session.jsonl');
    writeFileSync(log, claudeLog(checkout, join(dir, 'outside.ts')));
    const stops = [];
    const send = async (_agent, event, input) => {
      if (event !== 'Stop') return { reply: {}, ms: 1, code: 0 };
      stops.push(input.stop_hook_active);
      return { reply: input.stop_hook_active ? {} : { systemMessage: 'MEX asked the agent to run the tests before finishing.',
        hookSpecificOutput: { hookEventName: 'Stop', additionalContext: '[mex proof]\nRun the tests.' } }, ms: 1, code: 0 };
    };
    const out = await replaySession(log, { send, checkout });
    assert.deepEqual(stops, [false, true]);
    assert.equal(out.sentBack.length, 1);
    assert.equal(out.sentBack[0].reason, '[mex proof]\nRun the tests.');
    assert.equal(out.sentBack[0].repeatSentBack, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
