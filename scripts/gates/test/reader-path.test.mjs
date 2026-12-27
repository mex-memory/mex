import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { callGraphGate, HONO, overlayGate, ZOD } from '../graph.mjs';

const workflow = parse(readFileSync(new URL('../../../.github/workflows/gates.yml', import.meta.url), 'utf8'));
const gitignore = readFileSync(new URL('../../../.gitignore', import.meta.url), 'utf8');
const verdict = "PASS: MEX F1 and precision at least careful grep's";
const summary = { repo: 'hono', tip: HONO.commit, compared: 47, overlays: { refresh: 45, warm: 47 }, differences: 0 };
const success = stdout => ({ code: 0, stdout });
const hookName = process.platform === 'win32' ? 'mex-hook.exe' : 'mex-hook';
const relativeHook = `native/.scratch/${hookName}`;

test('release gates build the Go reader into ignored native/.scratch and keep a clean checkout', () => {
  assert.equal(workflow.permissions.contents, 'read');
  assert.match(gitignore, /^\/native\/\.scratch\/$/m);
  assert.doesNotMatch(gitignore, /^\/?native\/bin\/?$/m);

  const steps = workflow.jobs.gates.steps;
  const build = steps.find(step => step.name === 'Build the Go graph reader');
  assert.equal(build.if, "inputs.release == 'final'");
  assert.equal(build['working-directory'], 'native');
  assert.equal(build.shell, 'bash');
  assert.equal(build.env.CGO_ENABLED, '0');
  assert.equal(build.run, 'go build -trimpath -o ".scratch/mex-hook$([ "$RUNNER_OS" = Windows ] && echo .exe)" ./cmd/mex-hook');
  assert.doesNotMatch(build.run, /bin\/mex-hook/);

  assert.equal(workflow.jobs.gates.env.MEX_HOOK_BINARY, undefined);
  for (const step of steps) {
    if (step.name === 'Run release gates') continue;
    assert.equal(step.env?.MEX_HOOK_BINARY, undefined, step.name ?? step.run ?? step.uses);
  }

  const gates = steps.find(step => step.name === 'Run release gates');
  assert.equal(gates.env.MEX_GATE_CACHE, '${{ runner.temp }}/mex-gate-cache');
  assert.equal(gates.env.MEX_HOOK_BINARY, "native/.scratch/mex-hook${{ runner.os == 'Windows' && '.exe' || '' }}");
  assert.equal(gates.run, 'npm run gates -- --report test-results/gates/${{ runner.os }}.json');
});

test('graph gates resolve a repository-relative MEX_HOOK_BINARY against the checkout root', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mex-graph-reader-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = name => name + (process.platform === 'win32' ? '.exe' : '');
  for (const parts of [
    ['dist', 'cli.js'], ['dist', 'graph-storage.js'], ['dist', 'graph-refresh-replay.mjs'],
    ['node_modules', 'typescript', 'lib', 'typescript.js'],
    ['native', '.scratch', binary('mex-hook')],
    ['native', 'engine', 'target', 'release', binary('mex-graph')],
  ]) {
    const path = join(root, ...parts);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }

  for (const key of ['MEX_GRAPH_ENGINE', 'MEX_HOOK_BINARY']) {
    const previous = process.env[key];
    if (key === 'MEX_HOOK_BINARY') process.env[key] = relativeHook;
    else delete process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }

  const expected = resolve(root, relativeHook);
  assert.equal(expected, resolve(root, 'native', '.scratch', hookName));
  assert.equal(resolve(root, resolve(root, relativeHook)), expected);

  const prepare = async (_cache, subject) => join(root, subject.name + '.git');
  const seen = [];
  const run = async (command, args, opts) => {
    if (command === 'git') {
      if (args[0] === 'rev-parse') return success(opts.cwd.endsWith('hono') ? HONO.commit : ZOD.commit);
      return success('');
    }
    assert.equal(opts.env.MEX_HOOK_BINARY, expected);
    seen.push(args[0]);
    if (args[0].endsWith('callgraph.mjs')) {
      assert.deepEqual(args.slice(3), ['--binary', expected, '--gate']);
      return success(verdict);
    }
    return success(JSON.stringify(summary));
  };

  assert.deepEqual(await callGraphGate({ root, run, prepare }), { status: 'pass', reason: 'checked', checks: { total: 2, failed: 0, skipped: 0 } });
  assert.deepEqual(await overlayGate({ root, run, prepare }), { status: 'pass', reason: 'checked', checks: { total: 94, failed: 0, skipped: 0 } });
  assert.equal(seen.length, 3);
});
