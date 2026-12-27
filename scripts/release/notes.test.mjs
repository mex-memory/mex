import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makePlan, packagesFor } from './plan.mjs';
import {
  fallbackReleaseNotes, githubReleaseArgs, matchingReleaseSection, releaseNotesForPlan,
} from './publish.mjs';

const commit = 'a'.repeat(40);
const planFor = (version) => makePlan({
  event: 'push', refType: 'tag', refName: 'v' + version, version, commit,
  platformVersions: Array(packagesFor(version).length - 1).fill(version),
});
const betaPlan = planFor('0.9.0-beta.2');
const finalPlan = planFor('0.9.0');
const notes = (body) => `# MEX 0.9.0\n\n${body}\n`;
const approved = notes('Install from npm with `npm i -g mex-agent`.\n\nSee [README](https://github.com/mex-memory/mex/blob/v0.9.0/README.md).');

test('section parsing matches the version header exactly and keeps body Markdown', () => {
  const markdown = [
    '# MEX 0.9.0',
    '',
    'Keep **this** Markdown.',
    '',
    '## Nested heading',
    '',
    '- item',
    '',
    '# MEX 0.9.0-beta.2.1',
    '',
    'Historic notes stay out.',
    '',
  ].join('\n');
  const found = matchingReleaseSection(markdown, '0.9.0');
  assert.equal(found.status, 'ok');
  assert.equal(found.section, '# MEX 0.9.0\n\nKeep **this** Markdown.\n\n## Nested heading\n\n- item\n');
  assert.equal(found.section.includes('Historic notes stay out.'), false);
  assert.equal(found.section.includes('# MEX 0.9.0-beta.2.1'), false);
});

test('a later release heading still ends the section when it has trailing whitespace', () => {
  const markdown = [
    '# MEX 0.9.0',
    '',
    'Final body.',
    '',
    '# MEX 0.9.0-beta.2.1  ',
    '',
    'Historic notes stay out.',
    '',
  ].join('\n');
  const found = matchingReleaseSection(markdown, '0.9.0');
  assert.equal(found.status, 'ok');
  assert.equal(found.section.includes('Final body.'), true);
  assert.equal(found.section.includes('Historic notes stay out.'), false);
  const crlf = matchingReleaseSection(markdown.replaceAll('\n', '\r\n'), '0.9.0');
  assert.equal(crlf.section.includes('Historic notes stay out.'), false);
});

test('CRLF notes keep the same approved 0.9.0 section', () => {
  const lf = approved + '\n# MEX 0.9.0-beta.2\n\nOlder beta notes.\n';
  const crlf = lf.replaceAll('\n', '\r\n');
  assert.deepEqual(matchingReleaseSection(crlf, '0.9.0'), matchingReleaseSection(lf, '0.9.0'));
  assert.equal(releaseNotesForPlan(finalPlan, crlf), matchingReleaseSection(lf, '0.9.0').section);
});

test('beta headers are not treated as the 0.9.0 section', () => {
  const markdown = [
    '# MEX 0.9.0-beta.2',
    '',
    'Beta two notes.',
    '',
    '# MEX 0.9.0-beta.2.1',
    '',
    'Beta two point one notes.',
    '',
    '# MEX 0.9.0',
    '',
    'Final notes with an [absolute](https://github.com/mex-memory/mex) link.',
    '',
  ].join('\n');
  assert.equal(matchingReleaseSection(markdown, '0.9.0').section.includes('Final notes'), true);
  assert.equal(matchingReleaseSection(markdown, '0.9.0').section.includes('Beta two'), false);
  assert.equal(matchingReleaseSection('# MEX 0.9.0-beta.2\n\nOnly beta notes.\n', '0.9.0').status, 'missing');
  assert.equal(matchingReleaseSection('# MEX 0.9.0 \n\nTrailing space is a different header.\n', '0.9.0').status, 'missing');
  assert.equal(matchingReleaseSection('# MEX 0.9.0-beta.2.1\n\nPoint release.\n', '0.9.0-beta.2').status, 'missing');
});

test('0.9.0 notes fail when missing, duplicate, draft or empty', () => {
  assert.throws(() => releaseNotesForPlan(finalPlan, '# MEX 0.9.0-beta.2.1\n\nOlder notes.\n'), /Missing RELEASE_NOTES.md section for 0.9.0/);
  assert.throws(() => releaseNotesForPlan(finalPlan, null), /Missing RELEASE_NOTES.md section for 0.9.0/);
  assert.throws(() => releaseNotesForPlan(finalPlan, `${approved}\n# MEX 0.9.0\n\nSecond copy.\n`), /Duplicate RELEASE_NOTES.md sections for 0.9.0/);
  assert.throws(() => releaseNotesForPlan(finalPlan, '# MEX 0.9.0\n\n'), /Empty RELEASE_NOTES.md section for 0.9.0/);
  assert.throws(() => releaseNotesForPlan(finalPlan, '# MEX 0.9.0\n'), /Empty RELEASE_NOTES.md section for 0.9.0/);
  assert.throws(() => releaseNotesForPlan(finalPlan, notes('Draft notes for the 0.9.0 candidate.')), /Draft RELEASE_NOTES.md section for 0.9.0/);
  assert.throws(() => releaseNotesForPlan(finalPlan, notes('See [README](README.md#upgrading-from-mex-08).')), /absolute public links/);
});

test('old prerelease plans keep the one-liner when no exact section exists', () => {
  const markdown = readFileSync(new URL('../../RELEASE_NOTES.md', import.meta.url), 'utf8');
  assert.equal(matchingReleaseSection(markdown, '0.9.0-beta.2').status, 'missing');
  assert.equal(releaseNotesForPlan(betaPlan, markdown), fallbackReleaseNotes(betaPlan));
  assert.equal(releaseNotesForPlan(betaPlan, '# MEX 0.9.0\n\nFinal notes.\n'), fallbackReleaseNotes(betaPlan));
  const args = githubReleaseArgs('/bundle', betaPlan);
  assert.equal(args[args.indexOf('--notes') + 1], fallbackReleaseNotes(betaPlan));
  assert.equal(args.includes('--verify-tag'), true);
  assert.equal(args.includes('--latest'), true);
  assert.equal(args.includes(betaPlan.commit), true);
  assert.equal(args.includes(`MEX ${betaPlan.version}`), true);
  assert.equal(args.at(-1).endsWith('SHA256SUMS'), true);
});

test('generated argv for 0.9.0 uses the approved RELEASE_NOTES.md section', () => {
  const markdown = readFileSync(new URL('../../RELEASE_NOTES.md', import.meta.url), 'utf8');
  const section = releaseNotesForPlan(finalPlan, markdown);
  assert.equal(section.startsWith('# MEX 0.9.0\n'), true);
  assert.equal(section.includes('# MEX 0.9.0-beta.2.1'), false);
  assert.equal(/\bdraft\b/i.test(section), false);
  assert.match(section, /https:\/\/github\.com\/mex-memory\/mex\/blob\/v0\.9\.0\/README\.md/);
  const args = githubReleaseArgs('/bundle', finalPlan);
  assert.deepEqual(args.slice(0, 8), [
    'release', 'create', 'v0.9.0', '--verify-tag', '--target', commit, '--title', 'MEX 0.9.0',
  ]);
  assert.equal(args[args.indexOf('--notes') + 1], section);
  assert.equal(args.includes('--latest'), true);
  assert.equal(args.includes('--prerelease'), false);
  assert.equal(args.filter((arg) => arg.endsWith('.tgz')).length, finalPlan.packages.length);
  assert.equal(args.at(-1).endsWith('SHA256SUMS'), true);
});

test('retry still uploads assets and leaves existing release text unchanged', () => {
  const source = readFileSync(new URL('./publish.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(exists\) await run\('gh', \['release', 'upload'/);
  assert.equal(source.includes("release', 'edit'"), false);
  const cli = readFileSync(new URL('./cli.mjs', import.meta.url), 'utf8');
  const plan = cli.slice(cli.indexOf("action === 'plan'"), cli.indexOf('} else {'));
  const notesAt = plan.indexOf('releaseNotesForPlan(plan)');
  const registryAt = plan.indexOf('checkRegistryPrerequisites(plan)');
  assert.notEqual(notesAt, -1);
  assert.notEqual(registryAt, -1);
  assert.equal(notesAt < registryAt, true);
});
