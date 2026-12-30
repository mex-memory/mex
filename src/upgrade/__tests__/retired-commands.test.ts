import { describe, expect, it } from "vitest";
import { retiredCommands } from "../retired-commands.js";

describe("retired command detection in authored text", () => {
  it.each([
    ["plain retired command", "Run mex wiki query now.", ["wiki"]],
    ["help form", "See mex help wiki.", ["wiki"]],
    ["global option prefix", "Run mex --terminal wiki query --json.", ["wiki"]],
    ["port prefix", "Run mex --port 3000 logging --json.", ["logging"]],
    ["equals port prefix", "Run mex --port=3000 wiki.", ["wiki"]],
    ["equals port wiki query", "Run mex --port=3000 wiki query old.", ["wiki"]],
    ["local bin launcher", "Run ./node_modules/.bin/mex wiki query old.", ["wiki"]],
    ["windows launcher", "Run mex.cmd wiki query old.", ["wiki"]],
    ["windows path launcher", "Run .\\node_modules\\.bin\\mex.cmd wiki query old.", ["wiki"]],
    ["interposed setup next", "Run mex setup --terminal next.", ["setup next"]],
    ["prefixed interposed setup next", "Run mex --port=3000 setup --folder next.", ["setup next"]],
    ["retired graph wiki option", "Start with mex graph scope login --wiki.", ["graph scope --wiki"]],
    ["wiki option before the task", "Start with mex graph scope --wiki \"login flow\".", ["graph scope --wiki"]],
    ["prefixed graph wiki option", "Start with mex --terminal graph scope task --wiki.", ["graph scope --wiki"]],
    ["help graph wiki option", "See mex help graph scope task --wiki.", ["graph scope --wiki"]],
    ["graph parent flags before wiki", "Start with mex graph --json --root src scope task --wiki.", ["graph scope --wiki"]],
    ["quoted equals port prefix", "Run mex --port='3000' wiki query old.", ["wiki"]],
    ["double-quoted equals port prefix", "Run mex --port=\"3000\" wiki query old.", ["wiki"]],
    ["quoted graph root before wiki", "Start with mex graph --root='src dir' scope login --wiki.", ["graph scope --wiki"]],
    ["double-quoted graph root before wiki", "Start with mex graph --root=\"src dir\" scope login --wiki.", ["graph scope --wiki"]],
    ["quoted windows path launcher", "Run 'C:\\Program Files\\nodejs\\mex.cmd' wiki query old.", ["wiki"]],
    ["double-quoted windows path launcher", "Run \"C:\\Program Files\\nodejs\\mex.cmd\" wiki query old.", ["wiki"]],
    ["quoted wiki command", "Run mex 'wiki' query old.", ["wiki"]],
    ["double-quoted wiki command", "Run mex \"wiki\" query old.", ["wiki"]],
    ["quoted help wiki command", "See mex help 'wiki'.", ["wiki"]],
    ["quoted graph scope wiki option", "Start with mex graph 'scope' login --wiki.", ["graph scope --wiki"]],
    ["quoted wiki flag", "Start with mex graph scope login '--wiki'.", ["graph scope --wiki"]],
    ["quoted interposed setup next", "Run mex setup --terminal 'next'.", ["setup next"]],
  ])("recognizes %s", (_label, text, commands) => {
    expect(retiredCommands(text)).toEqual(commands);
  });

  it.each([
    ["live graph scope", "Start with mex graph scope \"<task>\"."],
    ["quoted wiki flag in the task", "Start with mex graph scope \"check --wiki flag\"."],
    ["single-quoted wiki flag in the task", "Start with mex graph scope 'use --wiki later'."],
    ["wiki flag after a separator", "Start with mex graph scope -- --wiki."],
    ["live graph query", "Use mex graph query who-calls parse."],
    ["live setup terminal", "Run mex setup --terminal."],
    ["lookalike names", "See mex heartbeat_check and mex status.md."],
    ["path lookalike", "See ./mex status.md and ./node_modules/.bin/mex status.md."],
    ["live doctor", "Use mex doctor after install."],
    ["live launcher doctor", "Use mex.cmd doctor after install."],
    ["quoted live port doctor", "Use mex --port='3000' doctor after install."],
    ["double-quoted live port doctor", "Use mex --port=\"3000\" doctor after install."],
    ["quoted live graph root", "Start with mex graph --root='src dir' scope \"<task>\"."],
    ["quoted root with wiki data in the task", "Start with mex graph --root='src dir' scope \"check --wiki flag\"."],
    ["quoted windows path live doctor", "Use 'C:\\Program Files\\nodejs\\mex.cmd' doctor after install."],
    ["double-quoted windows path live doctor", "Use \"C:\\Program Files\\nodejs\\mex.cmd\" doctor after install."],
    ["quoted lookalike names", "See mex 'status.md' and mex \"heartbeat_check\"."],
    ["quoted live doctor command", "Use mex 'doctor' after install."],
    ["glued quoted launcher lookalike", "See mex\"status.md\"."],
  ])("does not misclassify %s", (_label, text) => {
    expect(retiredCommands(text)).toEqual([]);
  });
});
