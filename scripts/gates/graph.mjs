import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runProcess } from './process.mjs';

// Same revisions as graph-engine-bench/setup.sh. Hono needs 30 edits plus its base.
export const HONO = Object.freeze({
  name: 'hono', url: 'https://github.com/honojs/hono.git',
  commit: '676c8f80fcafc49e6e74c847a8f0d9c44cc7faee', depth: 31,
});
export const ZOD = Object.freeze({
  name: 'zod', url: 'https://github.com/colinhacks/zod.git',
  commit: 'b500a2ee95134f81d74da7911d7378dd2853d042', depth: 1,
});
const HONO_EDITS = 30 + 17; // History plus the Hono synthetic edit sequence.
const unavailable = { status: 'unavailable', reason: 'tool-unavailable' };
const invalid = { status: 'fail', reason: 'invalid-evidence' };
const pass = (total) => ({ status: 'pass', reason: 'checked', checks: { total, failed: 0, skipped: 0 } });

function failure(result) {
  if (result.reason === 'tool-unavailable') return unavailable;
  if (result.reason || result.code !== 0) return { status: 'fail', reason: result.reason ?? 'checks-failed' };
}

export function callGraphEvidence(result) {
  return failure(result) ?? (result.stdout.split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean).at(-1)
    === "PASS: MEX F1 and precision at least careful grep's" ? pass(1) : invalid);
}

export function overlayEvidence(result) {
  const failed = failure(result);
  if (failed) return failed;
  let summaries;
  try {
    summaries = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(row => Object.hasOwn(row, 'compared'));
  } catch { return invalid; }
  const [summary] = summaries;
  if (summaries.length !== 1 || summary.repo !== HONO.name || summary.tip !== HONO.commit
    || summary.compared !== HONO_EDITS || summary.differences !== 0
    || !['refresh', 'warm'].every(arm => Number.isSafeInteger(summary.overlays?.[arm])
      && summary.overlays[arm] > 0 && summary.overlays[arm] <= summary.compared)) return invalid;
  return pass(2 * summary.compared);
}

function graphEnvironment(root, work) {
  return {
    ...process.env, MEX_HOME: join(work, 'home'), MEX_TELEMETRY: '0', MEX_OFFLINE: '1',
    DO_NOT_TRACK: '1', MEX_BACKGROUND: '0', MEX_GRAPH_STORAGE: 'v5',
    MEX_GRAPH_ENGINE_LANGUAGES: 'typescript,javascript,python,rust,csharp',
    MEX_GRAPH_ENGINE: resolve(root, process.env.MEX_GRAPH_ENGINE || join('native', 'engine', 'target', 'release', executable('mex-graph'))),
    MEX_HOOK_BINARY: resolve(root, process.env.MEX_HOOK_BINARY || join('native', 'bin', executable('mex-hook'))),
    MEX_BENCH_CLI: join(root, 'dist', 'cli.js'),
  };
}

const executable = (name) => process.platform === 'win32' ? name + '.exe' : name;
const cacheRoot = () => resolve(process.env.MEX_GATE_CACHE || join(tmpdir(), 'mex-gate-cache'), 'graph');

function removeWork(path) {
  if (!lstatSync(path).isDirectory()) { unlinkSync(path); return; }
  for (const name of readdirSync(path)) removeWork(join(path, name));
  rmdirSync(path);
}

async function git(run, cwd, args) {
  const result = await run('git', args, { cwd, timeoutMs: 300_000 });
  if (result.code !== 0 || result.reason) throw new Error('Graph gate Git command failed');
  return result.stdout.trim();
}

export async function pinnedSubject(cache, subject, run) {
  const path = join(cache, `${subject.name}-${subject.commit}-d${subject.depth}.git`);
  mkdirSync(path, { recursive: true });
  const ref = 'refs/heads/main';
  if (!existsSync(join(path, 'HEAD'))) await git(run, path, ['init', '--bare', '--initial-branch=main', '--quiet']);
  let tip;
  try { tip = await git(run, path, ['rev-parse', '--verify', ref]); } catch { /* Empty cache. */ }
  if (!tip) {
    await git(run, path, ['fetch', '--quiet', '--no-tags', `--depth=${subject.depth}`, subject.url, `${subject.commit}:${ref}`]);
    tip = await git(run, path, ['rev-parse', '--verify', ref]);
  }
  if (tip !== subject.commit || Number(await git(run, path, ['rev-list', '--first-parent', '--count', ref])) !== subject.depth) {
    throw new Error('Graph gate cache does not match the subject pin');
  }
  return path;
}

export async function callGraphGate({ root, cache = cacheRoot(), run = runProcess, prepare = pinnedSubject }) {
  const work = mkdtempSync(join(tmpdir(), 'mex-call-graph-gate-'));
  try {
    const env = graphEnvironment(root, work);
    if (![env.MEX_BENCH_CLI, env.MEX_GRAPH_ENGINE, env.MEX_HOOK_BINARY, join(root, 'dist', 'graph-storage.js'),
      join(root, 'node_modules', 'typescript', 'lib', 'typescript.js')].every(existsSync)) return unavailable;
    let verdict;
    for (const subject of [HONO, ZOD]) {
      const checkout = join(work, subject.name);
      try {
        const bare = await prepare(cache, subject, run);
        await git(run, work, ['-c', 'core.autocrlf=false', 'clone', '--quiet', '--shared', bare, checkout]);
        if (await git(run, checkout, ['rev-parse', 'HEAD']) !== subject.commit) return invalid;
      } catch { return unavailable; }
      const result = await run(process.execPath, [join(root, 'scripts', 'graph-bench', 'callgraph.mjs'),
        '--repo', checkout, '--binary', env.MEX_HOOK_BINARY, '--gate'], {
        cwd: root, env: { ...env, MEX_HOME: join(work, subject.name + '-home') }, timeoutMs: 300_000,
      });
      const evidence = callGraphEvidence(result);
      if (evidence.status === 'fail' || (evidence.status === 'unavailable' && !verdict)) verdict = evidence;
    }
    return verdict ?? pass(2);
  } finally { removeWork(work); }
}

export async function overlayGate({ root, cache = cacheRoot(), run = runProcess, prepare = pinnedSubject }) {
  const work = mkdtempSync(join(tmpdir(), 'mex-overlay-gate-'));
  try {
    const env = graphEnvironment(root, work);
    const replay = join(root, 'dist', 'graph-refresh-replay.mjs');
    if (![env.MEX_BENCH_CLI, env.MEX_GRAPH_ENGINE, replay].every(existsSync)) return unavailable;
    let bare;
    try { bare = await prepare(cache, HONO, run); } catch { return unavailable; }
    return overlayEvidence(await run(process.execPath, [replay, work, HONO.name, '--arm=both'], {
      cwd: root, env: { ...env, MEX_BENCH_HONO_HISTORY: bare, TMPDIR: work, TEMP: work, TMP: work },
      timeoutMs: 45 * 60_000, maxBytes: 8 << 20,
    }));
  } finally { removeWork(work); }
}
