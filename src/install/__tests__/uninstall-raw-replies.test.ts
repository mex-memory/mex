import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { installAgents, uninstallAgents } from "../index.js";
import { openRecord } from "../../record/index.js";
import { learningRunPrefix, UNPARSED_REPLY } from "../../record/learning-rows.js";

const temps: string[] = [];
afterEach(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }); });

async function installed() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "mex-uninstall-raw-"))); temps.push(base);
  const entry = join(base, "cli.js"), fallback = join(base, "fallback.cjs"), binary = join(base, "native");
  for (const file of [entry, fallback, binary]) writeFileSync(file, "// fixture\n");
  const user = join(base, "user"), home = join(user, ".mex"), cwd = join(base, "cwd");
  mkdirSync(cwd, { recursive: true });
  await installAgents({ home, userHome: user, cwd, entry, fallbackFile: fallback, nativeBinary: binary,
    selfTest: () => ({ ok: true }), available: agent => agent === "claude-code" || agent === "codex", env: {} });
  return { home };
}

it("uninstall removes an unreadable model reply kept for an open job, and nothing else of the run", async () => {
  const { home } = await installed();
  const writer = openRecord({ home });
  const raw = JSON.stringify("Prose the model returned instead of JSON.");
  try {
    const set = writer.db.prepare("INSERT INTO settings VALUES(?,?,?)");
    set.run("proj_a", learningRunPrefix("job1") + UNPARSED_REPLY, raw);
    set.run("proj_b", learningRunPrefix("job2") + UNPARSED_REPLY, raw);
    // The copy an earlier build kept outside the run's rows.
    set.run("proj_a", "learning.deep.recent.unparsed.job0", raw);
    set.run("proj_a", learningRunPrefix("job1") + "reply.recent.decisions", JSON.stringify({ text: "kept for resume" }));
    set.run("proj_a", "learning.deep.refused.mx_other", "1");
  } finally { writer.close(); }
  expect((await uninstallAgents({ home })).conflicts).toEqual([]);
  const after = openRecord({ home });
  try {
    expect(after.db.prepare("SELECT value FROM settings WHERE value LIKE '%Prose the model returned%'").all()).toEqual([]);
    // Probe: a person's own setting, and the other rows of the run, are not this cleanup's business.
    expect(after.db.prepare("SELECT key FROM settings WHERE key IN (?,?) ORDER BY key")
      .all(learningRunPrefix("job1") + "reply.recent.decisions", "learning.deep.refused.mx_other").map(row => row.key))
      .toEqual(["learning.deep.refused.mx_other", learningRunPrefix("job1") + "reply.recent.decisions"].sort());
  } finally { after.close(); }
});
