import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { verifyBundle } from './bundle.mjs';
import { authorize } from './plan.mjs';
import { npm, npmEnvironment, run } from './commands.mjs';
import { emptyRegistry } from './registry.mjs';

const notesFile = fileURLToPath(new URL('../../RELEASE_NOTES.md', import.meta.url));
const nextReleaseHeading = /^# MEX \S/;
const relativeMarkdownLink = /\[[^\]]*]\((?!https?:\/\/)[^)]+\)/;
const registry = 'https://registry.npmjs.org/';

// A later package list should not open one registry connection per name.
const registryLookupLimit = 4;

function missingPackageMessage(names) {
  const label = names.length === 1 ? 'package' : 'packages';
  const each = names.length === 1 ? 'that name' : 'each name';
  return `Missing npm ${label}: ${names.join(', ')}. Publish a placeholder version under ${each}, then add a trusted publisher for release.yml in the npm-publish environment. See docs/design/ci.md.`;
}

export async function checkRegistryPrerequisites(plan, request = fetch) {
  const names = plan.packages.map((entry) => entry.name);
  const results = [];
  for (let index = 0; index < names.length; index += registryLookupLimit) {
    const batch = names.slice(index, index + registryLookupLimit);
    results.push(...await Promise.all(batch.map(async (name) => {
      try {
        const response = await request(`https://registry.npmjs.org/${name}`, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
        return { name, status: response.status, ok: response.ok };
      } catch (error) {
        return { name, error };
      }
    })));
  }
  const missing = [];
  const problems = [];
  let cause;
  for (const result of results) {
    if (result.error) {
      cause ??= result.error;
      problems.push(`Could not check ${result.name} on npm: ${result.error.message}`);
    } else if (result.status === 404) missing.push(result.name);
    else if (!result.ok) problems.push(`Could not check ${result.name} on npm: HTTP ${result.status}.`);
  }
  const lines = [];
  if (missing.length) lines.push(missingPackageMessage(missing));
  lines.push(...problems);
  if (!lines.length) return;
  const message = lines.join('\n');
  // A rehearsal warns and continues. A real release stops before the gates.
  if (plan.dryRun) return message;
  throw new Error(message, cause ? { cause } : undefined);
}

function retryOriginal(entry, plan, detail) {
  return `${entry.name}@${plan.version}: ${detail} Retry with the original artifact.`;
}

function commandInterrupted(error) {
  return Boolean(error?.signal || error?.killed || error?.timedOut
    || error?.code === 'ETIMEDOUT' || error?.code === 'ABORT_ERR');
}

function npmErrorCode(error) {
  if (commandInterrupted(error) || typeof error?.stdout !== 'string') return undefined;
  let parsed;
  try { parsed = JSON.parse(error.stdout); }
  catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.error?.code !== 'E404') return undefined;
  const codes = [...String(error.stderr ?? '').matchAll(/^npm error code (\S+)\r?$/gm)].map((match) => match[1]);
  if (!codes.includes('E404') || codes.some((code) => code !== 'E404')) return undefined;
  return 'E404';
}

function localIntegrity(file) {
  return 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
}

async function publishedDecision(directory, entry, plan, invoke, npmEnv) {
  const spec = `${entry.name}@${plan.version}`;
  let stdout;
  try {
    stdout = await invoke(['view', spec, '--json', '--prefer-online', `--registry=${registry}`], { env: npmEnv });
  } catch (error) {
    if (npmErrorCode(error) === 'E404') return 'publish';
    throw new Error(retryOriginal(entry, plan, `Could not read the registry metadata. ${error.message}`), { cause: error });
  }
  let metadata;
  try { metadata = JSON.parse(String(stdout ?? '')); }
  catch { throw new Error(retryOriginal(entry, plan, 'Registry metadata was malformed.')); }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error(retryOriginal(entry, plan, 'Registry metadata was malformed.'));
  if (metadata.name !== entry.name || metadata.version !== plan.version) throw new Error(retryOriginal(entry, plan, 'Registry name or version did not match this package.'));
  const integrity = metadata.dist?.integrity;
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) throw new Error(retryOriginal(entry, plan, 'Registry metadata was missing SHA512 integrity.'));
  if (integrity !== localIntegrity(join(directory, entry.file))) throw new Error(retryOriginal(entry, plan, 'Registry SHA512 integrity did not match the local tarball.'));
  return 'skip';
}

// npm 11 refuses `publish --dry-run` for an already published version. Only
// pull-request rehearsals avoid that with an empty loopback registry.
export function isPullRequestRehearsal(plan, env = process.env) {
  return Boolean(plan.dryRun && env.GITHUB_EVENT_NAME === 'pull_request');
}

export function dryRunSummary(plan, verdict, env = process.env) {
  const rehearsal = isPullRequestRehearsal(plan, env);
  const note = rehearsal ? 'PR rehearsal ran npm publish --dry-run against an empty read-only loopback registry on 127.0.0.1.\n' : '';
  const destination = rehearsal ? 'empty read-only loopback registry (PR rehearsal)' : registry;
  return verdict + '\nDry run completed. Nothing was published to npm or GitHub.\n' + note
    + plan.packages.map((entry) => `${entry.name}@${plan.version} -> ${destination} (tag ${plan.distTag})`).join('\n');
}

export async function publishBundle(directory, plan, evidence, { invoke = npm, verify = verifyBundle, env = process.env, log = console.log } = {}) {
  authorize(plan, evidence);
  if (!plan.dryRun && (env.GITHUB_ACTIONS !== 'true' || !['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) || env.GITHUB_SHA !== plan.commit)) throw new Error('Real publishing is allowed only in the protected release workflow');
  await verify(directory, plan);
  const npmEnv = npmEnvironment({ token: !plan.dryRun });
  const skip = new Set();
  if (!plan.dryRun) {
    for (const entry of plan.packages) {
      if (await publishedDecision(directory, entry, plan, invoke, npmEnv) === 'skip') skip.add(entry.name);
    }
  }
  const loopback = isPullRequestRehearsal(plan, env) ? await emptyRegistry() : null;
  const target = loopback ? `${loopback.origin}/` : registry;
  try {
    for (const entry of plan.packages) {
      if (skip.has(entry.name)) {
        log(`Already published: ${entry.name}@${plan.version}; skipping.`);
        continue;
      }
      const args = ['publish', join(directory, entry.file), '--tag', plan.distTag, '--provenance', '--access', 'public', `--registry=${target}`, '--ignore-scripts'];
      if (plan.dryRun) args.push('--dry-run');
      log(loopback
        ? `PR rehearsal: dry-running ${entry.name}@${plan.version} against empty read-only loopback registry ${target} with tag ${plan.distTag}`
        : `${plan.dryRun ? 'Would publish' : 'Publishing'} ${entry.name}@${plan.version} to npmjs.org with tag ${plan.distTag}`);
      log(await invoke(args, { env: npmEnv }));
    }
  } finally { await loopback?.close(); }
}

export function fallbackReleaseNotes(plan) {
  return `Release ${plan.version}. Packages were built from ${plan.commit}.`;
}

function notesLines(markdown) {
  return String(markdown ?? '').replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
}

export function matchingReleaseSection(markdown, version) {
  const lines = notesLines(markdown);
  const header = `# MEX ${version}`;
  const starts = [];
  for (const [index, line] of lines.entries()) if (line === header) starts.push(index);
  if (starts.length > 1) return { status: 'duplicate' };
  if (starts.length === 0) return { status: 'missing' };
  const start = starts[0];
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (nextReleaseHeading.test(lines[index])) { end = index; break; }
  }
  const sectionLines = lines.slice(start, end);
  while (sectionLines.length && sectionLines.at(-1) === '') sectionLines.pop();
  const body = sectionLines.slice(1).join('\n').trim();
  if (!body) return { status: 'empty' };
  return { status: 'ok', section: sectionLines.join('\n') + '\n' };
}

function readReleaseNotesMarkdown(file = notesFile) {
  try { return readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function releaseNotesForPlan(plan, markdown = readReleaseNotesMarkdown()) {
  const found = matchingReleaseSection(markdown ?? '', plan.version);
  if (found.status === 'duplicate') throw new Error(`Duplicate RELEASE_NOTES.md sections for ${plan.version}`);
  const required = plan.version === '0.9.0';
  if (found.status === 'missing') {
    if (required) throw new Error('Missing RELEASE_NOTES.md section for 0.9.0');
    return fallbackReleaseNotes(plan);
  }
  if (found.status === 'empty') throw new Error(`Empty RELEASE_NOTES.md section for ${plan.version}`);
  if (required) {
    if (/\bdraft\b/i.test(found.section)) throw new Error('Draft RELEASE_NOTES.md section for 0.9.0');
    if (relativeMarkdownLink.test(found.section)) throw new Error('RELEASE_NOTES.md section for 0.9.0 must use absolute public links');
  }
  return found.section;
}

export function githubReleaseArgs(directory, plan) {
  return ['release', 'create', plan.tag, '--verify-tag', '--target', plan.commit, '--title', `MEX ${plan.version}`,
    '--notes', releaseNotesForPlan(plan), '--latest',
    ...plan.packages.map((entry) => join(directory, entry.file)), join(directory, 'SHA256SUMS')];
}
export async function githubRelease(directory, plan, evidence) {
  authorize(plan, evidence); await verifyBundle(directory, plan);
  const args = githubReleaseArgs(directory, plan);
  if (plan.dryRun) { console.log('Would run: gh ' + args.map((arg) => "'" + arg.replaceAll("'", "'\"'\"'") + "'").join(' ')); return; }
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_SHA !== plan.commit) throw new Error('GitHub releases run only in the release workflow');
  let exists = false;
  try { await run('gh', ['release', 'view', plan.tag, '--json', 'tagName']); exists = true; }
  catch (error) { if (!/not found|HTTP 404/i.test(String(error.stderr || error.message))) throw error; }
  if (exists) await run('gh', ['release', 'upload', plan.tag, ...plan.packages.map((entry) => join(directory, entry.file)), join(directory, 'SHA256SUMS'), '--clobber']);
  else await run('gh', args);
}
