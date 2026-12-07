import { runBackground } from "./background.js";

/** Runs the background process directly; the CLI reaches the same loop through `mex __background`. */
const entry = process.argv[1];
const reason = await runBackground(entry ? { entry } : {});
process.exitCode = reason === "error" ? 1 : 0;
