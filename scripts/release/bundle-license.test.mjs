import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { makePlan, packagesFor, optionalFor, binaryFor } from './plan.mjs';
import { verifyBundle } from './bundle.mjs';
import { run } from './commands.mjs';

const commit = 'a'.repeat(40), version = '0.9.0-beta.2';
const plan = makePlan({
  event: 'pull_request', version, commit,
  platformVersions: Array(packagesFor(version).length - 1).fill(version),
});
const hook = plan.packages.find((entry) => entry.executable === 'mex-hook');
const root = plan.packages.at(-1);
const miniPlan = { ...plan, packages: [hook, root] };
const license = readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8');
const rootNotices = readFileSync(new URL('../../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8');
const inventory = `MEX dependency notices\n\n${license}\n`;
const crlf = (text) => text.replace(/\r?\n/g, '\r\n');

async function packFixture(directory, target, omit = {}) {
  for (const entry of target.packages) {
    const source = join(directory, entry.name);
    mkdirSync(join(source, 'package', entry.target ? 'bin' : 'dist'), { recursive: true });
    const [os, cpu] = (entry.target || '').split('-');
    writeFileSync(join(source, 'package/package.json'), JSON.stringify({
      name: entry.name, version, license: omit.license === entry.name ? 'Apache-2.0' : 'MIT',
      ...(entry.target ? { os: [os], cpu: [cpu] } : { optionalDependencies: optionalFor(version) }),
    }));
    if (entry.target) {
      writeFileSync(join(source, 'package/bin', binaryFor(entry)), 'binary');
      if (omit.notices !== entry.name) writeFileSync(join(source, 'package/bin/THIRD-PARTY-NOTICES.txt'), omit.platformNotices ?? inventory);
    } else {
      for (const file of ['mex-graph.wasm', 'wasi-engine.mjs']) {
        if (omit.wasi !== file) writeFileSync(join(source, 'package/dist', file), file);
      }
      if (omit.wasi !== 'mex-graph-wasi-notices.txt') {
        writeFileSync(join(source, 'package/dist/mex-graph-wasi-notices.txt'), omit.wasiNotices ?? inventory);
      }
      if (!omit.rootLicense) writeFileSync(join(source, 'package/LICENSE'), omit.rootLicenseText ?? license);
      if (!omit.rootNotices) writeFileSync(join(source, 'package/THIRD_PARTY_NOTICES.md'), omit.rootNoticesText ?? rootNotices);
    }
    await run('tar', ['-czf', '../' + entry.file, 'package'], { cwd: source });
    rmSync(source, { recursive: true, force: true });
  }
  writeFileSync(join(directory, 'release-plan.json'), JSON.stringify(target));
  writeFileSync(join(directory, 'SHA256SUMS'), target.packages.map((entry) => (
    createHash('sha256').update(readFileSync(join(directory, entry.file))).digest('hex') + '  ' + entry.file
  )).join('\n') + '\n');
}

test('root and platform manifests in the repo declare the MIT license', () => {
  const rootManifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(rootManifest.license, 'MIT');
  assert.equal(rootManifest.files.includes('LICENSE'), true);
  assert.equal(rootManifest.files.includes('THIRD_PARTY_NOTICES.md'), true);
  for (const entry of plan.packages.filter((item) => item.target)) {
    const manifest = JSON.parse(readFileSync(new URL(`../../${entry.directory}/package.json`, import.meta.url), 'utf8'));
    assert.equal(manifest.license, 'MIT');
  }
});

test('verifyBundle checks packed license inventories and root notice files', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mex-release-license-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const crlfLicense = crlf(license);
  const crlfNotices = crlf(rootNotices);
  const crlfInventory = crlf(inventory);
  assert.equal(crlfLicense.includes('\r\r'), false);
  assert.equal(crlfNotices.includes('\r\r'), false);
  assert.equal(crlfInventory.includes('\r\r'), false);
  await packFixture(directory, plan, {
    platformNotices: crlfInventory,
    wasiNotices: crlfInventory,
    rootLicenseText: crlfLicense,
    rootNoticesText: crlfNotices,
  });
  assert.equal(await verifyBundle(directory, plan), plan.packages.length);

  for (const [label, omit, match] of [
    ['missing root LICENSE', { rootLicense: true }, /license inventory missing/],
    ['missing root notices', { rootNotices: true }, /license inventory missing/],
    ['missing WASI runner', { wasi: 'mex-graph.wasm' }, /license inventory missing/],
    ['missing platform inventory', { notices: hook.name }, /license inventory missing/],
    ['wrong packed license field', { license: 'mex-agent' }, /Packed license mismatch/],
    ['invalid platform inventory', { platformNotices: 'notices without the project license' }, /project license text missing/],
    ['invalid WASI inventory', { wasiNotices: 'wasi notices without the project license' }, /project license text missing/],
    ['invalid root LICENSE', { rootLicenseText: 'MIT License' }, /Packed LICENSE mismatch/],
    ['invalid root notice', { rootNoticesText: 'Third-party notices' }, /Packed THIRD_PARTY_NOTICES.md mismatch/],
  ]) {
    const failed = mkdtempSync(join(tmpdir(), 'mex-release-license-case-'));
    t.after(() => rmSync(failed, { recursive: true, force: true }));
    await packFixture(failed, miniPlan, omit);
    await assert.rejects(verifyBundle(failed, miniPlan), match, label);
  }
});
