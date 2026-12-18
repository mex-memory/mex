import { setPolicy } from "../controls/index.js";
import type { RecordWriter } from "../record/index.js";
import { modelCapPercent } from "../settings/values.js";

import { MIRROR_SETTING } from "./mirrors.js";

const trials = {
  "learning.rejectedAlternatives": ["Deep analysis can test one cited alternative against a reviewed fix.", "Deep analysis skips new alternative checks. Existing entries keep their checks."],
  "learning.versionLimits": ["Deep analysis checks explicit root package version limits on new decisions.", "Deep analysis skips new version limits. Existing entries keep their checks."],
  "learning.linter": ["Deep analysis can suggest enabling a linter rule. No extra model calls.", "Deep analysis skips new linter suggestions. Existing entries keep their checks."],
  "learning.stopCheck": [(cap: number) => `MEX checks changed code against scoped prose rules in the background, within the ${cap}% automatic allowance.`, "MEX skips prose rule checks after Stop and spends no tokens on them."],
  "learning.procedures": [(cap: number) => `Deep analysis can name procedures from co-changes, with up to five cheap calls within the ${cap}% automatic allowance.`, "Deep analysis skips procedure naming and spends no tokens on it."],
  [MIRROR_SETTING]: ["Deep analysis looks for folders kept in step. On by default. No model calls.", "Deep analysis skips looking for folders kept in step."],
  "learning.prDecisions": ["MEX rule files ask for a Decisions section in PR descriptions. This adds no model call.", "MEX rule files omit the PR Decisions instruction. This costs no tokens."],
  // Kept so saved settings and scripts still work. Learned rules no longer
  // load at session start: hooks give each one when its files are touched.
  "learning.alwaysOn": ["Saved. This setting no longer changes anything: broad learned rules come at the first read or edit of a file they cover.", "Saved. This setting no longer changes anything: broad learned rules come at the first read or edit of a file they cover."],
  "learning.deep.issues": ["Deep analysis can read qualifying closed issues within its estimated budget.", "Deep analysis skips closed issues and spends no tokens on them."],
} as const;

export type LearningTrial = keyof typeof trials;
export const learningTrials = Object.keys(trials) as LearningTrial[];

export function isLearningTrial(key: string): key is LearningTrial {
  return Object.hasOwn(trials, key);
}

export function setLearningTrial(writer: RecordWriter, key: LearningTrial, value: string, directory: string): { confirmation: string; project: string } {
  if (value !== "on" && value !== "off") throw new Error(`Use on or off for ${key}.`);
  const checkout = writer.checkout(directory);
  if (!checkout) throw new Error("MEX is not registered here. Run `mex` first.");
  setPolicy(writer, checkout.project_id, key, value === "on");
  const confirmation = trials[key][value === "on" ? 0 : 1];
  return { confirmation: typeof confirmation === "function" ? confirmation(modelCapPercent(writer)) : confirmation, project: checkout.project_id };
}
