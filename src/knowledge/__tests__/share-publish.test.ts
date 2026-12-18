import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as runner from "../../git-run.js";
import { prepareShare } from "../share-plan.js";
import { publishShareBranch, runShare, shareDestination } from "../share.js";
import { note } from "../store.js";
import { shareRepo } from "./share-fixtures.js";

const github = "https://github.com/acme/api";
const executeGit = runner.runGit;

describe("opening a pull request after a share", () => {
  it.skipIf(process.platform === "win32").each(["opened", "signed out", "missing"] as const)(
    "pushes to a local test remote and gives the right result when gh is %s", (status) => {
      const { root, git } = shareRepo();
      const base = dirname(root);
      const bare = join(base, "origin.git");
      execFileSync("git", ["init", "--bare", "-q", "-b", "main", bare], { windowsHide: true, stdio: "pipe" });
      const bin = join(base, "bin");
      mkdirSync(bin);
      if (status !== "missing") writeFileSync(join(bin, "gh"), status === "opened" ? `#!/bin/sh
case "$*" in
  *"--repo ${github}"*) printf '%s\\n' '${github}/pull/42';;
  *) exit 2;;
esac
` : "#!/bin/sh\nprintf '%s\\n' 'Please run gh auth login. PASSWORD=credential1234' >&2\nexit 1\n", { mode: 0o700 });
      // Only a synthetic gh can run. Skip inherited PATH entries with a real
      // installation, even when this test runs by itself on a developer's Mac.
      const systemGit = execFileSync("which", ["git"], { encoding: "utf8", windowsHide: true }).trim();
      mkdirSync(join(base, "tools"));
      writeFileSync(join(base, "tools", "git"), `#!/bin/sh\nexec "${systemGit}" "$@"\n`, { mode: 0o700 });
      vi.stubEnv("PATH", [bin, join(base, "tools")].join(delimiter));
      vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
      git("remote", "add", "origin", github + ".git");
      const options = { projectPath: root };
      note({ text: "Write stable examples for the API." }, options);
      const plan = prepareShare(options);
      const result = runShare(options, plan.revision, { pr: false });
      const redirect = vi.spyOn(runner, "runGit").mockImplementation((request) => {
        if (!request.args.includes("push")) return executeGit(request);
        expect(request.args).toContain(github + ".git");
        return executeGit({ ...request, args: request.args.map(arg => arg === github + ".git" ? bare : arg) });
      });
      try {
        const published = publishShareBranch(root, { ...result, base: plan.base, baseName: plan.baseName,
          count: 1, destination: shareDestination(root).revision });
        expect(published).toMatchObject(status === "opened" ? { status: "opened", url: github + "/pull/42" }
          : { status: "pushed", url: github + "/compare/main...mex%2F" + result.branch.split("/")[1] + "?expand=1" });
        if (status !== "opened") {
          expect(published.detail).toContain(status === "missing" ? "isn’t installed" : "gh auth login");
          expect(JSON.stringify(published)).not.toContain("credential1234");
        }
        expect(execFileSync("git", ["-C", bare, "rev-parse", result.branch], {
          encoding: "utf8", windowsHide: true,
        }).trim()).toBe(result.commit);
      } finally { redirect.mockRestore(); }
    },
  );
});
