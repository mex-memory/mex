import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { longPathLimitSentence } from "../record/git-checkout.js";
import { classifyPlace, type Place } from "./place.js";
import type { SetupPlace } from "./free-setup.js";

export function setupPlace(path: string, withoutGit: boolean): SetupPlace | string {
  if (!isAbsolute(path) || path.includes("\0")) return "Enter an absolute folder path.";
  try {
    if (!statSync(path).isDirectory()) return "Choose a folder.";
    const place = classifyPlace(path, { rememberPace: false });
    return refusal(place, withoutGit);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "This folder doesn't exist.";
    return "MEX couldn't open this folder. Check that you can access it.";
  }
}

function refusal(place: Place, withoutGit: boolean): SetupPlace | string {
  switch (place.kind) {
    case "git": return place;
    case "folder": return withoutGit ? place : "This folder has no Git repo. Confirm setup without Git to continue.";
    case "refused": return place.reason === "drive-root"
      ? "MEX doesn't set up drive roots." : "MEX doesn't set up your home folder or folders above it.";
    case "unanswered": return "Git didn't answer. Try again.";
    case "path-too-long": return longPathLimitSentence(place.length);
    case "git-error": return "Git couldn't open this repo. Check the folder in your terminal, then try again.";
  }
}
