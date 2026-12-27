import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { npm, npmEnvironment, run } from './commands.mjs';
import { isReleaseVersion, packagesFor } from './plan.mjs';

const ROOT_PACKAGE = 'mex-agent';
const RETIRE_MESSAGE = 'Install mex-agent to get the current release.';
const REGISTRY = '--registry=https://registry.npmjs.org/';

export function planPromotion({ version, retireRange, rollbackTo }) {
  const rollback = rollbackTo !== undefined;
  if (rollback && (version !== undefined || retireRange !== undefined)) {
    throw new Error('Use --rollback-to without a promotion version or retire range.');
  }
  const target = rollback ? rollbackTo : version;
  const stableRollback = rollback && typeof target === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(target);
  if (!stableRollback && !isReleaseVersion(target)) throw new Error('Unsupported release version.');

  const names = rollback ? [ROOT_PACKAGE] : packagesFor(target).map(({ name }) => name);
  const tags = rollback ? ['latest'] : ['latest', 'next'];
  const commands = tags.flatMap(tag => names.map(name => ['npm', 'dist-tag', 'add', `${name}@${target}`, tag]));
  if (retireRange !== undefined) {
    // Exact versions joined by || keep retirement from matching unrelated releases.
    const retired = retireRange.split('||').map(part => part.trim());
    if (retired.some(item => !isReleaseVersion(item) || !item.includes('-') || item === target)) {
      throw new Error('The retire range must list exact prerelease versions joined by ||, excluding the promotion version.');
    }
    commands.push(['npm', 'deprecate', `${ROOT_PACKAGE}@${retired.join(' || ')}`, RETIRE_MESSAGE]);
  }
  if (!rollback) commands.push(['gh', 'release', 'edit', `v${target}`, '--prerelease=false', '--latest']);
  return { version: target, names, tags, commands };
}

function display(command) {
  return command.map(arg => /^[\w@./=-]+$/.test(arg) ? arg : JSON.stringify(arg)).join(' ');
}

export async function executePromotion(plan, { dryRun = false, oidc = false, invoke, log = console.log } = {}) {
  if (oidc && plan.commands.some(([tool, command]) => tool === 'npm' && command === 'deprecate')) {
    throw new Error('Deprecating versions requires an interactive npm login. Use the PowerShell promotion script.');
  }
  if (dryRun) {
    for (const command of plan.commands) log(display(command));
    return;
  }
  if (!invoke) {
    const env = npmEnvironment({ token: !oidc });
    invoke = ([tool, ...args]) => tool === 'npm' ? npm([...args, REGISTRY], { env }) : run(tool, args);
  }

  let completed = 0;
  let step;
  try {
    for (const name of plan.names) {
      step = ['npm', 'view', `${name}@${plan.version}`, 'version', '--json', '--prefer-online'];
      if (JSON.parse(await invoke(step)) !== plan.version) throw new Error('Expected an exact published version.');
    }
    for (const command of plan.commands) {
      step = command;
      await invoke(command);
      completed++;
    }
    for (const name of plan.names) {
      step = ['npm', 'view', name, 'dist-tags', '--json', '--prefer-online'];
      const tags = JSON.parse(await invoke(step));
      for (const tag of plan.tags) {
        if (tags?.[tag] !== plan.version) throw new Error(`Expected ${name}'s ${tag} tag to be ${plan.version}.`);
      }
    }
  } catch (error) {
    log(`Stopped at: ${display(step)}`);
    log('Completed changes:');
    for (const command of plan.commands.slice(0, completed)) log(display(command));
    if (!completed) log('(none confirmed)');
    log('Unconfirmed changes:');
    for (const command of plan.commands.slice(completed)) log(display(command));
    if (completed === plan.commands.length) log('(all commands completed; npm verification did not finish)');
    throw error;
  }
  log(`Verified npm tags for ${plan.version}: ${plan.tags.join(', ')}.`);
}

export async function promoteCli(args, options) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { 'dry-run': { type: 'boolean' }, oidc: { type: 'boolean' }, 'retire-range': { type: 'string' }, 'rollback-to': { type: 'string' } },
  });
  if (positionals.length > 1) throw new Error('Supply one release version.');
  const plan = planPromotion({ version: positionals[0], retireRange: values['retire-range'], rollbackTo: values['rollback-to'] });
  await executePromotion(plan, { ...options, dryRun: values['dry-run'], oidc: values.oidc });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await promoteCli(process.argv.slice(2));
  } catch (error) {
    console.error(error.stderr?.trim() || error.message);
    process.exitCode = 1;
  }
}
