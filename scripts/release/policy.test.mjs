import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { makePlan, authorize, requireEvidence, optionalFor, packagesFor, GRAPH_TARGETS } from './plan.mjs';
import { platformPackageName } from '../../src/hooks/shim/binary.ts';
import { graphPlatformPackage } from '../../src/graph/engine-platform.ts';
import { checkManifest, verifyBundle } from './bundle.mjs';
import { checkRegistryPrerequisites, publishBundle, githubReleaseArgs, isPullRequestRehearsal, dryRunSummary } from './publish.mjs';
import { localRegistry } from './registry.mjs';
import { npm, run, npmEnvironment } from './commands.mjs';
import { executePromotion, planPromotion, promoteCli } from './promote.mjs';

const commit = 'a'.repeat(40), version = '0.9.0-beta.2';
const platformCount = packagesFor(version).length - 1;
const input = (extra = {}) => ({ event: 'pull_request', version, commit, platformVersions: Array(platformCount).fill(extra.version || version), ...extra });
const plan = makePlan(input());
const passing = { result: 'success', commit };

test('release artifacts and optional dependencies match the shipped platform resolver and manifests', () => {
  const optional = optionalFor(version);
  const root = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(root.version, lock.version);
  assert.equal(root.version, lock.packages[''].version);
  for (const entry of plan.packages.filter((entry) => entry.target)) {
    const [os, cpu] = entry.target.split('-');
    const manifest = JSON.parse(readFileSync(new URL(`../../${entry.directory}/package.json`, import.meta.url)));
    assert.equal(entry.name, entry.executable === 'mex-graph' ? graphPlatformPackage(os, cpu) : platformPackageName(os, cpu));
    assert.equal(manifest.name, entry.name);
    assert.equal(manifest.version, root.version);
    assert.deepEqual(manifest.os, [os]);
    assert.deepEqual(manifest.cpu, [cpu]);
    assert.equal(entry.file, `${manifest.name}-${version}.tgz`);
    assert.equal(optional[manifest.name], version);
    assert.deepEqual(manifest.files, ['bin']);
    assert.equal(manifest.preferUnplugged, true);
  }
  assert.equal(optional['mex-agent-hook-windows-x64'], version);
  assert.equal(Object.hasOwn(optional, 'mex-agent-hook-win32-x64'), false);
  assert.equal(optional['mex-agent-graph-win32-arm64'], version);
  assert.equal(graphPlatformPackage('win32', 'arm64'), 'mex-agent-graph-win32-arm64');
  assert.equal(graphPlatformPackage('win32', 'ia32'), undefined);
});

test('tags must match all package versions and select exact dist-tags', () => {
  for (const v of ['0.9.0-beta.1', '0.9.0-beta.1.1', '0.9.0-beta.2', '0.9.0-rc.3', '0.9.0']) {
    const p = makePlan(input({ version: v, event: 'push', refType: 'tag', refName: 'v' + v }));
    assert.equal(p.distTag, 'latest'); assert.equal(p.dryRun, false); assert.equal(p.requireGates, true);
    assert.equal(p.packages.length, 13); assert.equal(p.packages.at(-1).name, 'mex-agent');
  }
  assert.equal(makePlan(input({ version: '0.9.0-beta.1.1', event: 'push', refType: 'tag', refName: 'v0.9.0-beta.1.1' })).release, 'beta.1');
  for (const v of ['0.9.0-beta.1.0', '0.9.0-beta.1.01', '0.9.0-rc.1.1']) assert.throws(() => makePlan(input({ version: v })), /version/);
  assert.throws(() => makePlan(input({ event: 'push', refType: 'tag', refName: 'v0.9.0' })), /Tag/);
  assert.throws(() => makePlan(input({ platformVersions: [...Array(platformCount - 1).fill(version), '0.9.0'] })), /versions/);
  assert.throws(() => makePlan(input({ version: '0.9.0-alpha.1' })), /version/);
  assert.throws(() => makePlan(input({ event: 'push', refType: 'branch' })), /tag/);
});

test('PRs always rehearse; manual defaults require gates; real releases cannot bypass', () => {
  assert.equal(makePlan(input({ dryRun: false, requireGates: true })).dryRun, true);
  assert.equal(plan.requireGates, false);
  const manual = makePlan(input({ event: 'workflow_dispatch' }));
  assert.equal(manual.dryRun, true); assert.equal(manual.requireGates, true);
  assert.throws(() => makePlan(input({ event: 'workflow_dispatch', dryRun: false, requireGates: false })), /cannot bypass/);
  assert.throws(() => authorize({ ...plan, dryRun: false }, {}), /cannot bypass/);
  assert.match(authorize(plan, { result: 'skipped' }), /Gates were skipped.*real release would need/);
});

test('same-commit evidence is mandatory and absence really refuses', () => {
  const real = { ...plan, dryRun: false, requireGates: true };
  for (const evidence of [{}, { result: 'skipped', commit }, { result: 'failure', commit }, { result: 'success', commit: 'b'.repeat(40) }]) {
    assert.throws(() => requireEvidence(real, evidence), /exact commit/);
    assert.throws(() => authorize(real, evidence), /exact commit/);
  }
  assert.match(authorize(real, passing), /passed/);
  assert.throws(() => authorize(plan, passing), /Expected absent/);
});

const registryPrefix = 'https://registry.npmjs.org/';
const realPlan = { ...plan, dryRun: false };
const packageNames = realPlan.packages.map((entry) => entry.name);

function missingPackageText(names) {
  const label = names.length === 1 ? 'package' : 'packages';
  const each = names.length === 1 ? 'that name' : 'each name';
  return `Missing npm ${label}: ${names.join(', ')}. Publish a placeholder version under ${each}, then add a trusted publisher for release.yml in the npm-publish environment. See docs/design/ci.md.`;
}

function trackRegistry(respond, target = realPlan) {
  const requested = [];
  const promise = checkRegistryPrerequisites(target, async (url, options) => {
    assert.equal(options.method, 'HEAD');
    assert.equal(new Headers(options.headers).has('authorization'), false);
    assert.equal(options.signal instanceof AbortSignal, true);
    assert.equal(url.startsWith(registryPrefix), true);
    assert.equal(url.includes('?'), false);
    const name = url.slice(registryPrefix.length);
    assert.equal(name.includes('/'), false);
    requested.push(name);
    return respond(name);
  });
  return { promise, requested };
}

async function expectRegistryFailure(respond, message, check) {
  const { promise, requested } = trackRegistry(respond);
  try {
    await promise;
    assert.fail('resolved after ' + (requested.join(', ') || '(no requests)'));
  } catch (error) {
    if (error.name === 'AssertionError') throw error;
    assert.equal(error.message, message);
    assert.doesNotMatch(error.message, /graph-placeholders|setup-graph-packages/);
    if (check) check(error);
  }
  assert.deepEqual(requested, packageNames);
}

test('a dry run warns with the same words and stays quiet when every name exists', async () => {
  assert.equal(plan.dryRun, true);
  let inFlight = 0;
  let maxInFlight = 0;
  const present = trackRegistry(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve();
    inFlight -= 1;
    return new Response(null, { status: 200 });
  }, plan);
  assert.equal(await present.promise, undefined);
  assert.deepEqual(present.requested, packageNames);
  assert.equal(maxInFlight, 4);
  const missing = [packageNames[2], packageNames[11]];
  const absent = trackRegistry((name) => new Response(null, { status: missing.includes(name) ? 404 : 200 }), plan);
  assert.equal(await absent.promise, missingPackageText(missing));
  assert.deepEqual(absent.requested, packageNames);
  const failed = packageNames[5];
  const down = trackRegistry((name) => new Response(null, { status: name === failed ? 503 : 200 }), plan);
  assert.equal(await down.promise, `Could not check ${failed} on npm: HTTP 503.`);
  const cli = readFileSync(new URL('./cli.mjs', import.meta.url), 'utf8');
  assert.match(cli, /const warning = await checkRegistryPrerequisites\(plan\);\s*if \(warning\) summary\(warning\);/);
});

test('registry pre-check passes when every package name exists', async () => {
  assert.equal(packageNames.length, 13);
  let inFlight = 0;
  let maxInFlight = 0;
  const { promise, requested } = trackRegistry(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve();
    inFlight -= 1;
    return new Response(null, { status: 200 });
  });
  await promise;
  assert.deepEqual(requested, packageNames);
  assert.equal(maxInFlight, 4);
});

test('registry pre-check lists every missing package', async () => {
  const missing = [packageNames[2], packageNames[11]];
  await expectRegistryFailure((name) => new Response(null, { status: missing.includes(name) ? 404 : 200 }), missingPackageText(missing));
});

test('registry pre-check names one missing package', async () => {
  const missing = [packageNames[11]];
  await expectRegistryFailure((name) => new Response(null, { status: missing.includes(name) ? 404 : 200 }), missingPackageText(missing));
});

test('registry pre-check names the package on HTTP 503', async () => {
  const failed = packageNames[5];
  await expectRegistryFailure((name) => new Response(null, { status: name === failed ? 503 : 200 }),
    `Could not check ${failed} on npm: HTTP 503.`, (error) => assert.equal(error.cause, undefined));
});

test('registry pre-check names the package on a network error', async () => {
  const failed = packageNames[8];
  await expectRegistryFailure((name) => {
    if (name === failed) throw new Error('offline');
    return new Response(null, { status: 200 });
  }, `Could not check ${failed} on npm: offline`, (error) => assert.equal(error.cause?.message, 'offline'));
});

test('registry pre-check reports missing names and lookup failures together', async () => {
  const missing = packageNames[2];
  const failed = packageNames[5];
  await expectRegistryFailure((name) => new Response(null, { status: name === failed ? 503 : name === missing ? 404 : 200 }),
    `${missingPackageText([missing])}\nCould not check ${failed} on npm: HTTP 503.`);
});

test('registry pre-check points at docs that explain the placeholder', () => {
  const guide = readFileSync(new URL('../../docs/design/ci.md', import.meta.url), 'utf8');
  assert.match(guide, /Publish a placeholder version under the name,\s+then add a trusted publisher for\s+`release\.yml` in the `npm-publish` environment\./);
  assert.match(guide, /every package name in the plan/);
});

test('every packed manifest must be exact and cannot omit platform constraints', () => {
  const root = plan.packages.at(-1);
  checkManifest({ name: root.name, version, license: 'MIT', optionalDependencies: optionalFor(version) }, root, plan);
  assert.throws(() => checkManifest({ name: root.name, version, license: 'MIT', optionalDependencies: {} }, root, plan), /exactly the release platform packages/);
  assert.throws(() => checkManifest({ name: root.name, version: '0.9.0', license: 'MIT', optionalDependencies: optionalFor(version) }, root, plan), /mismatch/);
  assert.throws(() => checkManifest({ name: root.name, version, optionalDependencies: optionalFor(version) }, root, plan), /license/);
  const entry = plan.packages[0];
  assert.throws(() => checkManifest({ name: entry.name, version, license: 'MIT', os: ['linux'], cpu: ['arm64'] }, entry, plan), /constraints/);
  assert.throws(() => checkManifest({ name: entry.name, version, license: 'Apache-2.0', os: ['linux'], cpu: ['x64'] }, entry, plan), /license/);
});

const realPublishEnv = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_SHA: commit };
const realPlanForPublish = { ...plan, dryRun: false, requireGates: true };

function tarballIntegrity(bytes) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64');
}

function writePublishFixtures(t, target = realPlanForPublish) {
  const directory = mkdtempSync(join(tmpdir(), 'mex-release-publish-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bytes = new Map();
  for (const entry of target.packages) {
    const content = Buffer.from(`tarball:${entry.name}@${target.version}`);
    writeFileSync(join(directory, entry.file), content);
    bytes.set(entry.name, content);
  }
  return { directory, bytes };
}

function registryMetadata(entry, target, bytes, extra = {}) {
  return JSON.stringify({
    name: extra.name ?? entry.name,
    version: extra.version ?? target.version,
    dist: extra.dist ?? { integrity: extra.integrity ?? tarballIntegrity(bytes.get(entry.name)) },
  });
}

function authenticMissingVersion(stderr = 'npm error code E404\nnpm error 404 No match found for version') {
  const stdout = JSON.stringify({ error: { code: 'E404' } });
  return Object.assign(new Error(`npm view failed\n${stdout}`), { stderr, stdout });
}

function viewArgs(entry, target) {
  return ['view', `${entry.name}@${target.version}`, '--json', '--prefer-online', '--registry=https://registry.npmjs.org/'];
}

function packagePattern(name) {
  return new RegExp(name.replaceAll('-', '\\-'));
}

async function rejectRealPublish(t, invoke, failedName, extra) {
  const fixtures = writePublishFixtures(t);
  const published = [];
  await assert.rejects(publishBundle(fixtures.directory, realPlanForPublish, passing, {
    log: () => {}, verify: async () => {}, env: realPublishEnv,
    invoke: async (args) => {
      if (args[0] === 'publish') {
        published.push(args);
        return '';
      }
      return invoke(args, fixtures);
    },
  }), (error) => {
    assert.match(error.message, packagePattern(failedName));
    assert.match(error.message, /original artifact/);
    if (extra) extra(error);
    return true;
  });
  assert.equal(published.length, 0);
  return fixtures;
}

// Rehearsal tests always pass env, so a CI parent's GITHUB_EVENT_NAME cannot leak in.
const manualRehearsalEnv = { GITHUB_EVENT_NAME: 'workflow_dispatch' };
const pullRequestEnv = { GITHUB_EVENT_NAME: 'pull_request' };

test('publication rehearses all packages in order with no credentials and no registry views', async () => {
  const calls = [];
  const invoke = async (args, options) => { calls.push({ args, options }); return ''; };
  await publishBundle('/bundle', plan, {}, { invoke, log: () => {}, verify: async () => {}, env: manualRehearsalEnv });
  assert.equal(calls.length, plan.packages.length);
  calls.forEach(({ args, options }, index) => {
    assert.equal(args[0], 'publish');
    assert.ok(args.includes('--dry-run')); assert.ok(args.includes('--provenance')); assert.ok(args.includes(plan.packages[index].file) || args.some((arg) => arg.endsWith(plan.packages[index].file)));
    assert.equal(args[args.indexOf('--tag') + 1], 'latest'); assert.equal(options.env.NODE_AUTH_TOKEN, '');
  });
});

function rehearsalArgs(entry, target, registryUrl) {
  return ['publish', join('/bundle', entry.file), '--tag', target.distTag, '--provenance', '--access', 'public', `--registry=${registryUrl}`, '--ignore-scripts', '--dry-run'];
}

function loopbackRegistryOf(args) {
  const url = args.find((arg) => arg.startsWith('--registry='))?.slice('--registry='.length);
  assert.match(url ?? '', /^http:\/\/127\.0\.0\.1:[1-9]\d*\/$/);
  return url;
}

async function loopbackStatus(url, method = 'GET') {
  const body = ['PUT', 'POST', 'PATCH'].includes(method) ? '{}' : undefined;
  const response = await fetch(url, { method, body, redirect: 'error' });
  await response.arrayBuffer();
  assert.equal(response.headers.has('www-authenticate'), false);
  return response.status;
}

async function assertLoopbackClosed(url) {
  assert.match(url ?? '', /^http:\/\/127\.0\.0\.1:[1-9]\d*\/$/);
  await assert.rejects(fetch(url + 'mex-agent'), TypeError);
}

test('a pull-request rehearsal dry-runs every tarball against an empty read-only loopback registry', async () => {
  const calls = [], lines = [], verified = [];
  let url;
  await publishBundle('/bundle', plan, {}, {
    env: pullRequestEnv, log: (line) => lines.push(line), verify: async (...args) => { verified.push(args); },
    invoke: async (args, options) => {
      assert.equal(verified.length, 1);
      url ??= loopbackRegistryOf(args);
      const entry = plan.packages[calls.length];
      calls.push(args);
      assert.equal(options.env.NODE_AUTH_TOKEN, '');
      assert.equal(options.env.NPM_TOKEN, '');
      assert.equal(await loopbackStatus(url + entry.name), 404);
      assert.equal(await loopbackStatus(url + entry.name, 'HEAD'), 404);
      assert.equal(await loopbackStatus(`${url}${entry.name}/${plan.version}`), 404);
      if (calls.length === 1) {
        for (const method of ['PUT', 'POST', 'PATCH', 'DELETE']) assert.equal(await loopbackStatus(url + entry.name, method), 405);
      }
      return '';
    },
  });
  assert.deepEqual(verified, [['/bundle', plan]]);
  assert.deepEqual(calls, plan.packages.map((entry) => rehearsalArgs(entry, plan, url)));
  await assertLoopbackClosed(url);
  const announcements = lines.filter(Boolean);
  assert.deepEqual(announcements, plan.packages.map((entry) => `PR rehearsal: dry-running ${entry.name}@${version} against empty read-only loopback registry ${url} with tag latest`));
  const summary = dryRunSummary(plan, 'verdict', pullRequestEnv);
  assert.match(summary, /^verdict\nDry run completed\. Nothing was published to npm or GitHub\.\nPR rehearsal ran npm publish --dry-run against an empty read-only loopback registry/);
  for (const entry of plan.packages) assert.ok(summary.includes(`${entry.name}@${version} -> empty read-only loopback registry (PR rehearsal) (tag latest)`));
  assert.doesNotMatch(summary, /npmjs\.org/);
  const cli = readFileSync(new URL('./cli.mjs', import.meta.url), 'utf8');
  assert.match(cli, /summary\(dryRunSummary\(plan, verdict\)\)/);
  assert.match(cli, /isPullRequestRehearsal\(plan\) \? 'an empty read-only loopback registry \(PR rehearsal\)' : 'npmjs\.org'/);
});

test('a pull-request rehearsal propagates npm failures and closes its loopback registry', async () => {
  const failure = Object.assign(new Error('npm publish failed'), { stderr: 'npm error code E403\n' });
  const calls = [];
  let url;
  await assert.rejects(publishBundle('/bundle', plan, {}, {
    env: pullRequestEnv, log: () => {}, verify: async () => {},
    invoke: async (args) => {
      calls.push(args);
      url = loopbackRegistryOf(args);
      assert.equal(await loopbackStatus(url + 'mex-agent'), 404);
      if (calls.length === 3) throw failure;
      return '';
    },
  }), (error) => error === failure);
  assert.equal(calls.length, 3);
  await assertLoopbackClosed(url);
  await assert.rejects(publishBundle('/bundle', plan, {}, {
    env: pullRequestEnv, log: () => {}, verify: async () => { throw new Error('Tarball checksum mismatch'); },
    invoke: async () => assert.fail('published an unverified bundle'),
  }), /checksum mismatch/);
});

test('manual and other non-PR rehearsals keep the public npm registry', async (t) => {
  const parentEvent = process.env.GITHUB_EVENT_NAME;
  process.env.GITHUB_EVENT_NAME = 'pull_request';
  t.after(() => {
    if (parentEvent === undefined) delete process.env.GITHUB_EVENT_NAME;
    else process.env.GITHUB_EVENT_NAME = parentEvent;
  });
  const manual = makePlan(input({ event: 'workflow_dispatch' }));
  const ungated = makePlan(input({ event: 'workflow_dispatch', requireGates: false }));
  for (const [target, evidence, env] of [
    [manual, passing, manualRehearsalEnv],
    [ungated, {}, manualRehearsalEnv],
    [plan, {}, {}],
    [plan, {}, { GITHUB_EVENT_NAME: 'push' }],
    [plan, {}, { GITHUB_EVENT_NAME: 'pull_request_target' }],
    [{ ...plan, event: 'pull_request' }, {}, { ...manualRehearsalEnv, RELEASE_EVENT: 'pull_request' }],
  ]) {
    const calls = [], lines = [];
    await publishBundle('/bundle', target, evidence, {
      env, log: (line) => lines.push(line), verify: async () => {},
      invoke: async (args) => { calls.push(args); return ''; },
    });
    assert.deepEqual(calls, target.packages.map((entry) => rehearsalArgs(entry, target, registryPrefix)));
    assert.deepEqual(lines.filter(Boolean), target.packages.map((entry) => `Would publish ${entry.name}@${version} to npmjs.org with tag latest`));
    assert.equal(dryRunSummary(target, 'verdict', env), 'verdict\nDry run completed. Nothing was published to npm or GitHub.\n'
      + target.packages.map((entry) => `${entry.name}@${version} -> https://registry.npmjs.org/ (tag latest)`).join('\n'));
  }
  const failure = new Error('You cannot publish over the previously published versions');
  await assert.rejects(publishBundle('/bundle', manual, passing, {
    env: manualRehearsalEnv, log: () => {}, verify: async () => {}, invoke: async () => { throw failure; },
  }), (error) => error === failure);
  const pullRequestReal = { ...realPublishEnv, ...pullRequestEnv };
  assert.equal(isPullRequestRehearsal(realPlanForPublish, pullRequestReal), false);
  await assert.rejects(publishBundle('/bundle', realPlanForPublish, passing, {
    env: pullRequestReal, log: () => {}, verify: async () => {}, invoke: async () => assert.fail('published from a pull request'),
  }), /only in the protected release workflow/);
});

test('a real publish preflights every package and skips only identical name, version and SHA512 integrity', async (t) => {
  const { directory, bytes } = writePublishFixtures(t);
  const calls = [];
  const published = [];
  await publishBundle(directory, realPlanForPublish, passing, {
    log: () => {}, verify: async () => {}, env: realPublishEnv,
    invoke: async (args) => {
      calls.push(args);
      if (args[0] === 'view') {
        const entry = realPlanForPublish.packages.find((item) => args[1] === `${item.name}@${realPlanForPublish.version}`);
        assert.deepEqual(args, viewArgs(entry, realPlanForPublish));
        if (entry === realPlanForPublish.packages[0]) return registryMetadata(entry, realPlanForPublish, bytes);
        throw authenticMissingVersion();
      }
      published.push(args); return '';
    },
  });
  assert.deepEqual(calls.slice(0, realPlanForPublish.packages.length).map((args) => args[0]), Array(realPlanForPublish.packages.length).fill('view'));
  assert.equal(calls.filter((args) => args[0] === 'view').length, realPlanForPublish.packages.length);
  assert.equal(published.length, platformCount);
  assert.ok(published.at(-1)[1].endsWith('mex-agent-' + version + '.tgz'));
  assert.equal(published[0][1].endsWith(realPlanForPublish.packages[1].file), true);
});

test('a registry integrity mismatch on the last package aborts before any publish', async (t) => {
  const last = realPlanForPublish.packages.at(-1);
  await rejectRealPublish(t, async (args, { bytes }) => {
    const entry = realPlanForPublish.packages.find((item) => args[1] === `${item.name}@${realPlanForPublish.version}`);
    if (entry === last) return registryMetadata(entry, realPlanForPublish, bytes, { integrity: tarballIntegrity(Buffer.from('other-bytes')) });
    throw authenticMissingVersion();
  }, last.name);
});

test('malformed or mismatched registry metadata aborts before any publish', async (t) => {
  const first = realPlanForPublish.packages[0];
  const { bytes } = writePublishFixtures(t);
  for (const stdout of [
    'not-json',
    JSON.stringify({ version, dist: { integrity: tarballIntegrity(bytes.get(first.name)) } }),
    JSON.stringify({ name: first.name, dist: { integrity: tarballIntegrity(bytes.get(first.name)) } }),
    JSON.stringify({ name: first.name, version, dist: {} }),
    JSON.stringify([{ name: first.name, version }]),
    registryMetadata(first, realPlanForPublish, bytes, { name: 'other-package' }),
    registryMetadata(first, realPlanForPublish, bytes, { version: '0.0.0' }),
  ]) {
    await rejectRealPublish(t, async () => stdout, first.name);
  }
});

test('an authentic npm E404 counts as a missing version and publishes that package', async (t) => {
  const { directory } = writePublishFixtures(t);
  const published = [];
  await publishBundle(directory, realPlanForPublish, passing, {
    log: () => {}, verify: async () => {}, env: realPublishEnv,
    invoke: async (args) => {
      if (args[0] === 'view') throw authenticMissingVersion();
      published.push(args); return '';
    },
  });
  assert.equal(published.length, realPlanForPublish.packages.length);
  assert.ok(published.at(-1)[1].endsWith('mex-agent-' + version + '.tgz'));
});

test('a network failure during publish preflight names the package and writes nothing', async (t) => {
  const failed = realPlanForPublish.packages[4];
  await rejectRealPublish(t, async (args) => {
    if (args[1].startsWith(failed.name + '@')) throw new Error('network unavailable');
    throw authenticMissingVersion();
  }, failed.name, (error) => assert.match(error.message, /network unavailable/));
});

test('publish preflight treats only an authentic npm E404 as a missing version', async (t) => {
  const failed = realPlanForPublish.packages[2];
  const stdoutE404 = JSON.stringify({ error: { code: 'E404' } });
  for (const error of [
    new Error('Bad proxy error {"error":{"code":"E404"}} unavailable'),
    Object.assign(new Error('npm view failed'), { stdout: stdoutE404, stderr: 'npm error code E401\n' }),
    Object.assign(new Error('npm view failed'), { stdout: stdoutE404, stderr: 'npm error code E404\nnpm error code E401\n' }),
    Object.assign(new Error('npm view failed'), { stdout: 'not-json {"error":{"code":"E404"}}', stderr: 'npm error code E404\n' }),
    Object.assign(new Error('npm view failed'), { stderr: 'npm error code E404\nnpm error 404 No match found for version' }),
    Object.assign(authenticMissingVersion(), { killed: true, signal: 'SIGTERM' }),
    Object.assign(new Error('proxy reported E404 while the registry was unreachable'), {
      stderr: 'proxy E404 from cache',
      stdout: JSON.stringify({ error: { code: 'E503' } }),
    }),
  ]) {
    await rejectRealPublish(t, async (args) => {
      if (args[1].startsWith(failed.name + '@')) throw error;
      throw authenticMissingVersion();
    }, failed.name);
  }
});

test('tampered bundle checksum fails before extraction or publishing', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mex-release-checksum-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'release-plan.json'), JSON.stringify(plan));
  for (const entry of plan.packages) writeFileSync(join(directory, entry.file), 'tampered');
  writeFileSync(join(directory, 'SHA256SUMS'), plan.packages.map((entry) => '0'.repeat(64) + '  ' + entry.file).join('\n'));
  await assert.rejects(verifyBundle(directory, plan), /checksum/);
});

test('read-only registry installs only the selected platform, including both Windows graph packages', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mex-release-registry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const entry of plan.packages) {
    const source = join(directory, entry.name); mkdirSync(join(source, 'package'), { recursive: true });
    const [os, cpu] = (entry.target || '').split('-');
    writeFileSync(join(source, 'package/package.json'), JSON.stringify({ name: entry.name, version, ...(entry.target ? { os: [os], cpu: [cpu] } : { optionalDependencies: optionalFor(version) }) }));
    await run('tar', ['-czf', '../' + entry.file, 'package'], { cwd: source });
  }
  const registry = await localRegistry(directory, plan);
  try {
    const metadata = await (await fetch(registry.origin + '/mex-agent')).json();
    assert.equal(Object.keys(metadata.versions[version].optionalDependencies).length, platformCount);
    for (const selected of new Set([`${process.platform}-${process.arch}`, 'win32-x64', 'win32-arm64'])) {
      const [os, cpu] = selected.split('-');
      const project = join(directory, 'consumer-' + selected); mkdirSync(project); writeFileSync(join(project, 'package.json'), '{"private":true}');
      await npm(['install', `mex-agent@${version}`, '--os', os, '--cpu', cpu, '--registry', registry.origin, '--cache', join(directory, 'cache'), '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: project, env: npmEnvironment() });
      const lock = JSON.parse(readFileSync(join(project, 'package-lock.json')));
      assert.equal(lock.packages['node_modules/mex-agent'].version, version);
      // npm may keep unsupported optional metadata in the lock; actual install is decisive.
      const installed = plan.packages.filter((entry) => entry.target).filter(({ name }) => {
        try { readFileSync(join(project, 'node_modules', name, 'package.json')); return true; } catch { return false; }
      });
      assert.deepEqual(installed, plan.packages.filter((entry) => entry.target === selected));
      assert.ok(installed.some(({ name }) => name === `mex-agent-graph-${selected}`));
    }
    const defaultConsumer = join(directory, 'consumer-default'); mkdirSync(defaultConsumer);
    writeFileSync(join(defaultConsumer, 'package.json'), '{"private":true}');
    await npm(['install', 'mex-agent', '--registry', registry.origin, '--cache', join(directory, 'cache'), '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: defaultConsumer, env: npmEnvironment(),
    });
    const defaultInstall = JSON.parse(readFileSync(join(defaultConsumer, 'package-lock.json')));
    assert.equal(defaultInstall.packages['node_modules/mex-agent'].version, version);
  } finally { await registry.close(); }
});

test('workflow authorization, reusable gates, credentials and fast-disk topology stay structural', () => {
  const workflow = parse(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.equal(workflow.on.workflow_dispatch.inputs.require_gates.default, true);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  for (const name of ['graph-binaries', 'build', 'smoke', 'dry-run', 'publish', 'github-release']) assert.ok(workflow.jobs[name].needs.includes('release-gates'));
  assert.deepEqual(workflow.jobs['graph-binaries'].strategy.matrix.include.map(({ target }) => target).sort(), [...GRAPH_TARGETS].sort());
  assert.deepEqual(workflow.jobs['graph-binaries'].strategy.matrix.include.find(({ target }) => target === 'win32-arm64'),
    { os: 'windows-11-arm', target: 'win32-arm64' });
  assert.ok(workflow.jobs.smoke.strategy.matrix.os.includes('windows-11-arm'));
  assert.match(workflow.jobs.plan.steps.at(-1).run, /cli\.mjs plan/);
  assert.ok(workflow.jobs.build.needs.includes('graph-binaries'));
  assert.equal(workflow.jobs['gate-checks'].uses, './.github/workflows/gates.yml');
  assert.equal(workflow.jobs['release-gates'].name, 'Release authorization');
  assert.equal(workflow.jobs.publish.environment, 'npm-publish');
  assert.equal(workflow.jobs.publish.permissions['id-token'], 'write');
  assert.match(workflow.jobs.publish.if, /github.event_name != 'pull_request'/);
  assert.equal(workflow.jobs['dry-run'].environment, undefined);
  assert.equal(workflow.jobs['dry-run'].permissions?.['id-token'], undefined);
  for (const [name, job] of Object.entries(workflow.jobs)) if (name !== 'github-release') assert.notEqual(job.permissions?.contents, 'write');
  assert.equal(workflow.jobs.smoke.steps[0].name, 'Keep temporary files on the fast disk');
  const gates = parse(readFileSync(new URL('../../.github/workflows/gates.yml', import.meta.url), 'utf8'));
  assert.ok(gates.on.workflow_call); assert.ok(gates.on.workflow_dispatch); assert.equal(gates.on.push, undefined);
  assert.ok(gates.jobs['release-gates']); assert.equal(gates.jobs.gates.steps[0].name, 'Keep temporary files on the fast disk');
  assert.ok(githubReleaseArgs('/bundle', plan).includes('--latest')); assert.ok(!githubReleaseArgs('/bundle', plan).includes('--prerelease'));
  assert.ok(githubReleaseArgs('/bundle', plan).includes('--verify-tag'));
  assert.ok(workflow.on.pull_request.paths.includes('RELEASE_NOTES.md'));
  const cli = readFileSync(new URL('./cli.mjs', import.meta.url), 'utf8');
  assert.match(cli, /releaseNotesForPlan\(plan\);\s*const warning = await checkRegistryPrerequisites\(plan\);/);
});

const promotionVersion = version;
const retired = '0.9.0-beta.1 || 0.9.0-beta.1.1';

test('promotion moves every platform tag before the corresponding root tag and retires only the supplied versions', () => {
  const { commands, names } = planPromotion({ version: promotionVersion, retireRange: retired });
  assert.deepEqual(names, packagesFor(promotionVersion).map(({ name }) => name));
  assert.equal(names.length, 13);
  assert.equal(names.at(-1), 'mex-agent');
  assert.deepEqual(commands, [
    ...names.map(name => ['npm', 'dist-tag', 'add', `${name}@${promotionVersion}`, 'latest']),
    ...names.map(name => ['npm', 'dist-tag', 'add', `${name}@${promotionVersion}`, 'next']),
    ['npm', 'deprecate', `mex-agent@${retired}`, 'Install mex-agent to get the current release.'],
    ['gh', 'release', 'edit', `v${promotionVersion}`, '--prerelease=false', '--latest'],
  ]);
  assert.equal(planPromotion({ version: promotionVersion }).commands.some(command => command[1] === 'deprecate'), false);
  for (const version of ['latest', 'v0.9.0-beta.2', '0.9.0-alpha.2', '0.9.0-beta.02', '0.9.0-beta.2+local', '0.8.5']) {
    assert.throws(() => planPromotion({ version }), /release version/);
  }
  for (const retireRange of ['*', '0.9.0', promotionVersion, retired + ' ||']) {
    assert.throws(() => planPromotion({ version: promotionVersion, retireRange }), /retire range/);
  }
});

test('promotion dry run prints commands without checking or changing the registry or GitHub', async () => {
  const lines = [];
  await promoteCli(['--dry-run', `--retire-range=${retired}`, '--', promotionVersion], {
    log: line => lines.push(line),
    invoke: () => assert.fail('dry run attempted a command'),
  });
  assert.equal(lines.length, 28);
  assert.equal(lines[12], `npm dist-tag add mex-agent@${promotionVersion} latest`);
  assert.equal(lines[25], `npm dist-tag add mex-agent@${promotionVersion} next`);
  assert.equal(lines[26], `npm deprecate "mex-agent@${retired}" "Install mex-agent to get the current release."`);
  assert.equal(lines[27], `gh release edit v${promotionVersion} --prerelease=false --latest`);
});

test('OIDC promotion rejects retirement before checking or changing a tag', async () => {
  await assert.rejects(promoteCli(['--oidc', `--retire-range=${retired}`, '--', promotionVersion], {
    invoke: () => assert.fail('OIDC attempted a command with retirement requested'),
  }), /Deprecating versions requires an interactive npm login/);
});

test('OIDC rollback forwards the runner identity and clears npm token credentials', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mex-release-oidc-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cli = join(directory, 'npm.cjs');
  writeFileSync(cli, `
    const assert = require('node:assert/strict');
    const { readFileSync } = require('node:fs');
    assert.equal(process.env.NODE_AUTH_TOKEN, '');
    assert.equal(process.env.NPM_TOKEN, '');
    assert.equal(process.env.ACTIONS_ID_TOKEN_REQUEST_URL, 'https://example.invalid/oidc');
    assert.doesNotMatch(readFileSync(process.env.npm_config_userconfig, 'utf8'), /_authToken/);
    const args = process.argv.slice(2);
    assert.ok(args.includes('--registry=https://registry.npmjs.org/'));
    if (args[0] === 'view') {
      console.log(JSON.stringify(args[2] === 'version' ? '0.8.5' : { latest: '0.8.5' }));
    } else {
      assert.deepEqual(args.slice(0, 5), ['dist-tag', 'add', 'mex-agent@0.8.5', 'latest', '--registry=https://registry.npmjs.org/']);
    }
  `);
  const output = await run(process.execPath, [
    fileURLToPath(new URL('./promote.mjs', import.meta.url)),
    '--oidc', '--rollback-to=0.8.5',
  ], {
    env: { ...process.env, MEX_RELEASE_NPM_CLI: cli, NODE_AUTH_TOKEN: 'unused', NPM_TOKEN: 'unused',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/oidc' },
  });
  assert.match(output, /Verified npm tags for 0\.8\.5: latest/);
});

test('rollback preflights and verifies only latest for the root package', async () => {
  const rollback = planPromotion({ rollbackTo: '0.8.5' });
  assert.deepEqual(rollback.commands, [['npm', 'dist-tag', 'add', 'mex-agent@0.8.5', 'latest']]);
  assert.throws(() => planPromotion({ version: promotionVersion, rollbackTo: '0.8.5' }), /without a promotion version/);
  assert.throws(() => planPromotion({ rollbackTo: 'next' }), /release version/);
  const calls = [];
  const responses = ['"0.8.5"', '', '{"latest":"0.8.5","next":"0.9.0-beta.2"}'];
  await promoteCli(['--rollback-to', '0.8.5'], {
    invoke: async command => { calls.push(command); return responses.shift(); },
    log: () => {},
  });
  assert.deepEqual(calls, [
    ['npm', 'view', 'mex-agent@0.8.5', 'version', '--json', '--prefer-online'],
    ...rollback.commands,
    ['npm', 'view', 'mex-agent', 'dist-tags', '--json', '--prefer-online'],
  ]);
});

test('promotion checks all versions before writing and verifies both tags for all packages', async () => {
  const plan = planPromotion({ version: promotionVersion, retireRange: retired });
  const calls = [];
  const invoke = async command => {
    calls.push(command);
    if (command[3] === 'version') return JSON.stringify(promotionVersion);
    if (command[3] === 'dist-tags') return JSON.stringify({ latest: promotionVersion, next: promotionVersion });
    return '';
  };
  await executePromotion(plan, { invoke, log: () => {} });
  assert.deepEqual(calls, [
    ...plan.names.map(name => ['npm', 'view', `${name}@${promotionVersion}`, 'version', '--json', '--prefer-online']),
    ...plan.commands,
    ...plan.names.map(name => ['npm', 'view', name, 'dist-tags', '--json', '--prefer-online']),
  ]);
});

test('missing packages, partial writes and verification mismatches stop with a recovery report', async () => {
  const plan = planPromotion({ version: promotionVersion });
  for (const failure of ['preflight', 'write', 'verification']) {
    const calls = [], lines = [];
    const invoke = async command => {
      calls.push(command);
      if (command[3] === 'version') return JSON.stringify(failure === 'preflight' && calls.length === 13 ? '0.8.5' : promotionVersion);
      if (command[3] === 'dist-tags') return JSON.stringify({ latest: promotionVersion });
      if (failure === 'write' && command === plan.commands[1]) throw new Error('registry unavailable');
      return '';
    };
    await assert.rejects(executePromotion(plan, { invoke, log: line => lines.push(line) }),
      { message: /exact published version|registry unavailable|next tag/ });
    assert.equal(calls.length, { preflight: 13, write: 15, verification: 41 }[failure]);
    const completed = lines.slice(lines.indexOf('Completed changes:') + 1, lines.indexOf('Unconfirmed changes:'));
    assert.equal(completed.length, failure === 'verification' ? plan.commands.length : 1);
    assert.equal(completed[0], failure === 'preflight' ? '(none confirmed)' : plan.commands[0].join(' '));
    assert.match(lines[0], /^Stopped at: /);
    assert.ok(lines.at(-1).includes(failure === 'verification' ? 'verification did not finish' : 'gh release edit'));
  }
});

test('promotion has a manual dry-run default and uses the protected publishing environment', () => {
  const workflow = parse(readFileSync(new URL('../../.github/workflows/promote.yml', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.ok(workflow.on.workflow_dispatch.inputs.rollback_to);
  assert.equal(workflow.on.workflow_dispatch.inputs.retire_range, undefined);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  const job = workflow.jobs.promote;
  assert.equal(job.environment, 'npm-publish');
  assert.equal(job.permissions.contents, 'write');
  assert.equal(job.permissions['id-token'], 'write');
  const install = job.steps.find(step => step.name === 'Install npm for OIDC dist-tags');
  assert.equal(install.if, '${{ !inputs.dry_run }}');
  assert.match(install.run, /cli\.mjs npm .* 11\.21\.3/);
  const entry = job.steps.at(-1);
  assert.equal(entry.env.NODE_AUTH_TOKEN, undefined);
  assert.match(entry.env.GH_TOKEN, /github\.token/);
  assert.match(entry.run, /promote\.mjs/);
  assert.match(entry.run, /--oidc/);
});
