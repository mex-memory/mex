import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { callGraphEvidence, callGraphGate, HONO, overlayEvidence, overlayGate, pinnedSubject, ZOD } from '../graph.mjs';
import { validEvidence } from '../runner.mjs';

const verdict = "PASS: MEX F1 and precision at least careful grep's";
const invalid = { status: 'fail', reason: 'invalid-evidence' };
const pass = total => ({ status: 'pass', reason: 'checked', checks: { total, failed: 0, skipped: 0 } });
const summary = { repo: 'hono', tip: HONO.commit, compared: 47, overlays: { refresh: 45, warm: 47 }, differences: 0 };
const success = stdout => ({ code: 0, stdout });
const fixture = t => {
  const root = mkdtempSync(join(tmpdir(), 'mex-graph-gate-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test('call graph requires the actual PASS and a successful exit', () => {
  assert.deepEqual(callGraphEvidence(success(`/PRIVATE_PATH\r\n${verdict}\r\n`)), pass(1));
  for (const stdout of ['', 'PASS', `${verdict}\nFAIL`, `Other text ${verdict}`]) {
    assert.deepEqual(callGraphEvidence(success(stdout)), invalid);
  }
  assert.deepEqual(callGraphEvidence({ code: 1, stdout: verdict }), { status: 'fail', reason: 'checks-failed' });
});

test('overlay requires all Hono edits, both arms, zero differences and a successful exit', () => {
  assert.deepEqual(overlayEvidence(success(`{"repo":"hono","step":1,"raw":"/PRIVATE_PATH"}\r\n${JSON.stringify(summary)}\r\n{"minimumFreeMiB":3500}\r\n`)), pass(94));
  for (const row of [
    { ...summary, compared: 30 }, { ...summary, tip: 'another commit' },
    { ...summary, differences: 1 }, { ...summary, overlays: { warm: 47 } },
    { ...summary, overlays: { refresh: 47, warm: 0 } },
    { ...summary, overlays: { refresh: 47, warm: 48 } },
  ]) assert.deepEqual(overlayEvidence(success(JSON.stringify(row))), invalid);
  assert.deepEqual(overlayEvidence(success('not JSON')), invalid);
  assert.deepEqual(overlayEvidence(success(JSON.stringify(summary) + '\n' + JSON.stringify(summary))), invalid);
  assert.deepEqual(overlayEvidence({ code: null, reason: 'timeout', stdout: JSON.stringify(summary) }), { status: 'fail', reason: 'timeout' });
});

test('subject cache fetches the pinned depth once and verifies history on reuse', async t => {
  const cache = fixture(t);
  let tip, depth = '31';
  const commands = [];
  const run = async (command, args, { cwd }) => {
    assert.equal(command, 'git');
    commands.push(args);
    if (args[0] === 'init') writeFileSync(join(cwd, 'HEAD'), 'ref: refs/heads/main\n');
    if (args[0] === 'fetch') tip = HONO.commit;
    if (args[0] === 'rev-parse') return tip ? success(tip + '\n') : { code: 1 };
    return success(args[0] === 'rev-list' ? depth + '\n' : '');
  };
  const path = await pinnedSubject(cache, HONO, run);
  assert.equal(await pinnedSubject(cache, HONO, run), path);
  assert.deepEqual(commands.filter(args => args[0] === 'fetch'), [
    ['fetch', '--quiet', '--no-tags', '--depth=31', HONO.url, HONO.commit + ':refs/heads/main'],
  ]);
  depth = '1';
  await assert.rejects(pinnedSubject(cache, HONO, run), /does not match/);
});

test('live adapters pin the corpora and reduce child output to runner evidence', async t => {
  const root = fixture(t), binary = name => name + (process.platform === 'win32' ? '.exe' : '');
  for (const parts of [
    ['dist', 'cli.js'], ['dist', 'graph-storage.js'], ['dist', 'graph-refresh-replay.mjs'],
    ['node_modules', 'typescript', 'lib', 'typescript.js'], ['native', 'bin', binary('mex-hook')],
    ['native', 'engine', 'target', 'release', binary('mex-graph')],
  ]) {
    const path = join(root, ...parts);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
  for (const key of ['MEX_GRAPH_ENGINE', 'MEX_HOOK_BINARY']) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => { if (previous !== undefined) process.env[key] = previous; });
  }
  const pins = [];
  const prepare = async (_cache, subject) => { pins.push(subject); return join(root, subject.name + '.git'); };
  const calls = [];
  let bothPass = false;
  const run = async (command, args, opts) => {
    if (command === 'git') {
      if (args[0] === 'rev-parse') return success(opts.cwd.endsWith('hono') ? HONO.commit : ZOD.commit);
      return success('');
    }
    assert.equal(command, process.execPath);
    assert.equal(opts.env.MEX_GRAPH_STORAGE, 'v5');
    assert.equal(opts.env.MEX_OFFLINE, '1');
    if (args[0].endsWith('callgraph.mjs')) {
      assert.deepEqual(args.slice(3), ['--binary', opts.env.MEX_HOOK_BINARY, '--gate']);
      calls.push(args[2]);
      return success(bothPass || args[2].endsWith('hono') ? verdict : '/PRIVATE_PATH');
    }
    assert.deepEqual(args.slice(2), ['hono', '--arm=both']);
    assert.equal(opts.env.MEX_BENCH_HONO_HISTORY, join(root, 'hono.git'));
    return success(JSON.stringify(summary));
  };
  assert.deepEqual(await callGraphGate({ root, run, prepare }), invalid);
  bothPass = true;
  assert.deepEqual(await callGraphGate({ root, run, prepare }), pass(2));
  assert.equal(new Set(calls).size, 4);
  const evidence = await overlayGate({ root, run, prepare });
  assert.deepEqual(evidence, pass(94));
  assert.equal(validEvidence(evidence), true);
  assert.deepEqual(pins, [HONO, ZOD, HONO, ZOD, HONO]);
});
