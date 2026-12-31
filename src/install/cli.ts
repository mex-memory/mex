import { additionalUninstallPaths, installAgents, installationChanges, previewRemovableDirectories, uninstallAgents, type InstallResult } from "./index.js";
import { recordLocation } from "../record/location.js";
import { assertPurgeLocation } from "./purge-home.js";

function summary(result: InstallResult) {
  return { agents: result.agents, changes: result.changes.map(change => ({ path: change.path, kind: change.kind,
    action: change.after.data === null ? "remove" : change.before.data === null ? "create" : "update" })), notices: result.notices, legacyTracked: result.legacyTracked };
}

export async function runInstall(options: { dryRun?: boolean; json?: boolean } = {}): Promise<void> {
  const result = await installAgents(options);
  if (!options.dryRun && result.agents.some(agent => agent === "claude-code" || agent === "codex")) {
    const { checkCommandHooks } = await import("./hook-command-check.js");
    await checkCommandHooks(["install"], "command", { afterInstall: true });
  }
  const view = summary(result);
  if (options.json) { console.log(JSON.stringify({ dryRun: !!options.dryRun, ...view })); return; }
  if (!result.agents.length) console.log("No supported agent found. Open Claude Code or Codex once, then run mex install.");
  if (!result.agents.length && !view.changes.length) {
    for (const notice of view.notices) console.log(notice);
    return;
  }
  console.log(options.dryRun ? "MEX would change:" : "MEX installation:");
  for (const change of view.changes) console.log(`  ${change.action} ${change.path}`);
  if (!view.changes.length) console.log("  Agent hooks are up to date.");
  for (const notice of view.notices) console.log(notice);
  if (result.agents.length && !options.dryRun && process.stdout.isTTY) console.log("Next: run mex in a repo to turn MEX on there. Undo any time: mex uninstall");
}

export async function runUninstall(options: { dryRun?: boolean; json?: boolean; purge?: boolean } = {}): Promise<void> {
  if (options.purge) assertPurgeLocation();
  const changes = installationChanges();
  const paths = [...new Set([...changes.map(change => change.path), ...additionalUninstallPaths()])];
  const preview = previewRemovableDirectories();
  if (!options.json) {
    if (!paths.length && !preview.directories.length) console.log("No recorded installation changes.");
    else if (paths.length) console.log(options.dryRun
      ? "MEX would restore the following files. It would remove the shim last."
      : "MEX will restore the following files. The shim is removed last.");
    for (const path of paths) console.log(`  ${path}`);
    if (preview.directories.length) {
      console.log(options.dryRun ? "MEX would remove these empty folders:" : "MEX will remove these empty folders:");
      for (const path of preview.directories) console.log(`  ${path}`);
    }
    if (options.dryRun) for (const note of preview.notes) console.log(note);
    if (!options.purge) console.log(options.dryRun ? "MEX data would be kept. Use --purge to delete it." : "MEX data will be kept. Use --purge to delete it.");
  }
  if (options.dryRun) {
    if (options.json) console.log(JSON.stringify({ dryRun: true, paths, directories: preview.directories, notes: preview.notes, purge: !!options.purge }));
    return;
  }
  const result = await uninstallAgents(options);
  if (options.json) console.log(JSON.stringify({ paths, ...result }));
  else if (result.conflicts.length) {
    console.error("Review these uninstall conflicts.");
    for (const path of result.conflicts) console.error(`  ${path}`);
  } else console.log(result.purged ? "MEX is off on this machine. Hooks, runtime and data removed. Run mex install to install again."
    : `MEX is off on this machine. Your notes are kept in ${recordLocation().home}; mex uninstall --purge removes them.`);
  if (!options.json) for (const note of result.notes ?? []) console.log(note);
  if (result.conflicts.length) process.exitCode = 1;
}
