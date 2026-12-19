import type { MachineHookGuardActivity, MachineHookGuardNeed } from "@mex/hub-contracts/machine";
import type { MachineAgent } from "./types";

// A past event can't confirm trust in another configuration folder.
export function hasVerifiedHooks(agent: MachineAgent) {
  return agent.state === "working" && !!agent.lastFiredAt && agent.hooks.canVerify && (agent.id !== "codex" || agent.trust === "approved")
    && (agent.homes?.length ?? 0) <= 1;
}

export const AGENT_LABELS: Record<MachineHookGuardNeed["agent"], string> = { "claude-code": "Claude Code", codex: "Codex" };

export interface HookCardText {
  category: string;
  claim: string;
  /** The one thing to do. */
  reason: string;
}

const outsideMex = "mex can’t change this for you.";

/** Plain words for each hook problem, with its one fix. The agent card and the "needs you" cards share them. */
export function hookCardText(need: Pick<MachineHookGuardNeed, "agent" | "code" | "message" | "path" | "line" | "errorCode" | "fixable">): HookCardText {
  const name = AGENT_LABELS[need.agent];
  const file = need.path ? " (" + need.path + ")" : "";
  switch (need.code) {
    case "removed-again": return {
      category: "Hooks removed again",
      claim: `mex’s hooks were removed from ${name}’s settings twice today. mex put them back the first time.`,
      reason: "If you removed them on purpose, leave them off. mex won’t put them back without asking.",
    };
    case "hooks-stopped": return {
      category: "Hooks stopped working",
      claim: `mex didn’t receive any hooks from a recent ${name} session.`,
      reason: `Start a new ${name} session with hooks enabled. mex checks again within a few minutes. If the warning stays, copy a bug report.`,
    };
    case "hook-error": return {
      category: "A hook problem keeps happening",
      claim: `${name}: ${need.message.replace(/\.$/u, "")}.`,
      reason: "Your agent kept working. Check its hooks and copy a bug report if it happens again.",
    };
    case "settings-syntax": return {
      category: "Settings file has an error",
      claim: `${name}’s settings file has an error on line ${need.line ?? 1}${file}.`,
      reason: `mex never changes a broken file. Fix line ${need.line ?? 1}, and mex checks again by itself.`,
    };
    case "settings-permission": return {
      category: "Can’t write the settings",
      claim: `mex can’t write ${name}’s settings${file}: the file or its folder is read-only.`,
      reason: "Make the file writable for your user, then mex puts its hooks back by itself.",
    };
    case "managed-hooks-only": return {
      category: "Blocked by your organization",
      claim: `Your organization’s settings allow only its own hooks in ${name}, so mex’s hooks don’t run.`,
      reason: outsideMex + " Only your administrator can allow mex’s hooks.",
    };
    case "repo-hooks-disabled": return {
      category: "Hooks off in a repo",
      claim: `A repo’s own settings turn ${name}’s hooks off${file}.`,
      reason: "mex doesn’t override a repo. Remove that setting from the file to turn hooks back on there.",
    };
    case "agent-hooks-disabled": return {
      category: "Hooks turned off",
      claim: `${name}’s own hook switch is off, so it skips every hook, mex’s too.`,
      reason: need.agent === "codex" ? "Turn hooks on in this Codex profile, then check again."
        : "Turn off disableAllHooks in Claude Code’s settings.",
    };
    case "codex-hook-disabled": return {
      category: "Codex hook turned off",
      claim: "A mex hook is off in this Codex profile.",
      reason: "Open /hooks in Codex or Review hooks in the app to turn it on, then check again.",
    };
    case "codex-approval-unknown": return {
      category: "Can’t check approval",
      claim: "mex couldn’t read hook approval for this Codex profile.",
      reason: "Check this profile’s hook settings in Codex, then check again.",
    };
    case "codex-approval-required": return {
      category: "Codex needs your approval",
      claim: "Approve the mex hooks to share project context with Codex.",
      reason: "Type `/hooks` in Codex or select Review hooks beside the message box in the Codex app. Then return here and select Check again.",
    };
    case "powershell-blocked": return {
      category: "PowerShell blocks the hook",
      claim: "Windows PowerShell’s policy blocks the Codex hook script.",
      reason: need.message.replace(/^PowerShell’s .*? blocks the Codex hook script\. /u, "").replace(/^PowerShell's .*? blocks the Codex hook script\. /u, ""),
    };
    case "command-unavailable": return {
      category: "Hook program moved",
      claim: `The mex program ${name}’s hooks call is gone or moved${file}.`,
      reason: "Run `mex install` from the mex you use now. It points the hooks at it.",
    };
    case "settings-home-moved": return {
      category: "Settings folder moved",
      claim: `${name}’s settings folder changed${file}.`,
      reason: "Repair adds mex’s hooks to the new folder. Your old folder is left as it was.",
    };
    case "hooks-edited": return {
      category: "mex’s hooks were edited",
      claim: `Someone changed mex’s hook entries in ${name}’s settings${file}.`,
      reason: "Repair shows the change first and puts back only mex’s own entries.",
    };
    default: return {
      category: "Hooks need a look",
      claim: `${name}: ${need.message}`,
      reason: need.fixable ? "Repair puts mex’s hooks back in order." : outsideMex,
    };
  }
}

/** The quiet Activity line for an automatic restore, e.g. "Claude Code’s settings changed and dropped mex’s hooks; put back 14:02". */
export function restoreLine(item: Pick<MachineHookGuardActivity, "agent" | "at">, time: (date: Date) => string): string {
  return `${AGENT_LABELS[item.agent]}’s settings changed and dropped mex’s hooks; put back ${time(new Date(item.at))}`;
}
