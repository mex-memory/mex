import { afterEach, describe, expect, it, vi } from "vitest";
import crossSpawn from "cross-spawn";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runModel, selectModel, DEFAULT_MODELS, MAX_MODEL_RESULT_BYTES, MAX_MODEL_PROMPT_BYTES, MAX_MODEL_STREAM_BYTES } from "../index.js";
import { buildModelCommand, claudeSystemPrompt, MODEL_SYSTEM_PROMPT } from "../command.js";
import { openRecordReadOnly } from "../../record/index.js";

const temps: string[] = [], pids: number[] = [];
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mex-model-runner-"))); temps.push(root);
  vi.stubEnv("MEX_HOME", root);
  return root;
}
afterEach(() => { for(const pid of pids.splice(0)) { try { process.kill(pid,"SIGKILL"); } catch {} } vi.unstubAllEnvs(); for(const root of temps.splice(0)) rmSync(root,{recursive:true,force:true}); });
function transport(source: string) {
  return vi.fn((_command: string, args: readonly string[], options: Parameters<typeof crossSpawn>[2]) => crossSpawn(process.execPath, ["-e",source, "--", ...args], options));
}
function saved() {
  const reader = openRecordReadOnly();
  try { return reader?.all<Record<string,unknown>>("SELECT * FROM model_calls") ?? []; } finally { reader?.close(); }
}
const done = (agent: "claude" | "codex", text="answer") => agent === "claude"
  ? [{type:"result",subtype:"success",result:text,usage:{input_tokens:10,cache_read_input_tokens:4,output_tokens:3}}]
  : [{type:"item.completed",item:{type:"agent_message",text}},{type:"turn.completed",usage:{input_tokens:14,cached_input_tokens:4,output_tokens:3}}];

describe("model selection", () => {
  it.each(["claude","codex"] as const)("supports both setups and a missing cheap model for %s", agent => {
    expect(selectModel(agent,{role:"cheap"})).toBe(DEFAULT_MODELS[agent].cheap);
    expect(selectModel(agent,{role:"cheap",setup:"best-only"})).toBe(DEFAULT_MODELS[agent].best);
    expect(selectModel(agent,{role:"best"})).toBe(DEFAULT_MODELS[agent].best);
    expect(selectModel(agent,{role:"cheap",models:{...DEFAULT_MODELS,[agent]:{cheap:null,best:"best-fixture"}}})).toBe("best-fixture");
  });
  it("rejects model names that could be flags", () => {
    expect(() => selectModel("claude",{models:{...DEFAULT_MODELS,claude:{cheap:null,best:"--flag"}}})).toThrow("Invalid model");
  });
  it("pairs each model with its effort in mixed and best-only setups", () => {
    for (const setup of ["mixed", "best-only"] as const) {
      for (const role of ["cheap", "best"] as const) {
        const cheap = setup === "mixed" && role === "cheap";
        const claude = buildModelCommand("claude", "", { role, setup }).args;
        expect(claude.slice(claude.indexOf("--model"), claude.indexOf("--model") + 4))
          .toEqual(["--model", cheap ? "haiku" : "opus", "--effort", "medium"]);
        for (const isolatedText of [false, true]) {
          const codex = buildModelCommand("codex", "-", { role, setup, isolatedText }).args;
          expect(codex.slice(codex.indexOf("--model"), codex.indexOf("--model") + 4)).toEqual([
            "--model", cheap ? "gpt-6-luna" : "gpt-6.2-sol", "-c", `model_reasoning_effort="${cheap ? "high" : "medium"}"`,
          ]);
          expect(codex.includes("--ignore-user-config")).toBe(isolatedText);
        }
        const gemini = buildModelCommand("gemini", "", { role, setup }).args;
        expect(gemini.slice(gemini.indexOf("--model"))).toEqual(["--model", cheap ? "flash" : "pro"]);
        const copilot = buildModelCommand("copilot", "", { role, setup }).args;
        expect(copilot).not.toContain("--model");
        for (const args of [gemini, copilot]) expect(args.some(arg => arg.includes("effort"))).toBe(false);
      }
    }
  });
  it("pins background maintenance to its own model and high effort in every setup", () => {
    for (const setup of [undefined, "mixed", "best-only"] as const) {
      expect(selectModel("claude", { role: "maintenance", setup })).toBe("claude-haiku-5-5");
      expect(selectModel("codex", { role: "maintenance", setup })).toBe("gpt-6-luna");
      const claude = buildModelCommand("claude", "", { role: "maintenance", setup }).args;
      expect(claude.filter(arg => arg === "--model")).toHaveLength(1);
      expect(claude.slice(claude.indexOf("--model"), claude.indexOf("--model") + 4))
        .toEqual(["--model", "claude-haiku-5-5", "--effort", "high"]);
      for (const isolatedText of [false, true]) {
        const codex = buildModelCommand("codex", "-", { role: "maintenance", setup, isolatedText }).args;
        expect(codex.filter(arg => arg === "--model")).toHaveLength(1);
        expect(codex.filter(arg => arg.startsWith("model_reasoning_effort="))).toEqual(['model_reasoning_effort="high"']);
        expect(codex.slice(codex.indexOf("--model"), codex.indexOf("--model") + 4))
          .toEqual(["--model", "gpt-6-luna", "-c", 'model_reasoning_effort="high"']);
      }
    }
    // The shared cheap row that other cheap calls use is unchanged.
    expect(DEFAULT_MODELS.claude).toMatchObject({ cheap: "haiku", cheapEffort: "medium" });
    expect(DEFAULT_MODELS.codex).toMatchObject({ cheap: "gpt-6-luna", cheapEffort: "high" });
  });
  it("never falls back from maintenance to another model", () => {
    const models = { ...DEFAULT_MODELS, claude: { cheap: "cheap-fixture", best: "best-fixture" } };
    expect(() => selectModel("claude", { role: "maintenance", models })).toThrow("Invalid model table entry");
    expect(() => selectModel("claude", { role: "maintenance", models: { ...models, claude: { ...models.claude, maintenance: "--flag" } } }))
      .toThrow("Invalid model table entry");
    for (const maintenanceEffort of [undefined, "medium"]) {
      expect(() => selectModel("claude", { role: "maintenance", models: { ...DEFAULT_MODELS, claude: { ...DEFAULT_MODELS.claude, maintenanceEffort } } }))
        .toThrow("Invalid model table entry");
    }
    for (const agent of ["gemini", "copilot"] as const) expect(() => selectModel(agent, { role: "maintenance" })).toThrow("Invalid model table entry");
  });
  it("prices every maintenance model so automatic admission can run it", async () => {
    const { knownPrice } = await import("../budget-prices.js");
    for (const agent of ["claude", "codex"] as const) expect(knownPrice(selectModel(agent, { role: "maintenance" }))).toBe(true);
  });
  it("uses the best effort when a replacement table has no cheap model", () => {
    const models = { ...DEFAULT_MODELS, claude: { cheap: null, cheapEffort: "low", best: "best-fixture", bestEffort: "high" } };
    const args = buildModelCommand("claude", "", { role: "cheap", models }).args;
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 4))
      .toEqual(["--model", "best-fixture", "--effort", "high"]);
    const withoutEffort = { ...models, claude: { cheap: null, best: "best-fixture" } };
    expect(buildModelCommand("claude", "", { role: "cheap", models: withoutEffort }).args).not.toContain("--effort");
  });
  it("scopes lean flags and permissions to the child command", () => {
    const claude = buildModelCommand("claude","",{role:"cheap"});
    expect(claude.env).toEqual({MEX_BACKGROUND:"1"});
    expect(claude.args).toEqual(expect.arrayContaining(["--safe-mode","--no-session-persistence","--model","haiku","--tools",""]));
    expect(claude.args).not.toContain("--bare");
    const codex = buildModelCommand("codex","-",{role:"best"});
    expect(codex.args).toEqual(expect.arrayContaining(["--ephemeral","hooks","project_doc_max_bytes=0","memories.generate_memories=false","memories.use_memories=false","read-only"]));
    expect(codex.args).not.toContain("--ignore-user-config");
    expect(codex.args).not.toContain("mcp_servers={}");
    expect(codex.env).toEqual({MEX_BACKGROUND:"1"});
  });
  it("gives a read-only call exactly the look-only tools and a turn cap, and nothing that edits", () => {
    const claude = buildModelCommand("claude","",{role:"cheap",access:"read",maxTurns:4});
    const tools = claude.args[claude.args.indexOf("--tools")+1];
    expect(tools).toBe("Read,Grep,Glob");
    expect(claude.args[claude.args.indexOf("--allowedTools")+1]).toBe("Read,Grep,Glob");
    expect(claude.args[claude.args.indexOf("--max-turns")+1]).toBe("4");
    expect(claude.args).not.toContain("acceptEdits");
    expect(buildModelCommand("claude","",{role:"cheap",access:"read",maxTurns:500}).args).toContain("20");
    const codex = buildModelCommand("codex","-",{role:"cheap",access:"read"});
    expect(codex.args[codex.args.indexOf("--sandbox")+1]).toBe("read-only");
    expect(codex.args).toEqual(expect.arrayContaining(["--ignore-user-config", 'approval_policy="never"', 'web_search="disabled"', "mcp_servers={}"]));
    expect(codex.args).not.toContain("--max-turns");
    // The default stays tool-less.
    expect(buildModelCommand("claude","",{role:"cheap"}).args[buildModelCommand("claude","",{role:"cheap"}).args.indexOf("--tools")+1]).toBe("");
  });
  it("isolates Codex evidence judgments from user context and tools", () => {
    const { args } = buildModelCommand("codex", "-", { role: "cheap", isolatedText: true, allowNonGit: true });
    expect(args).toEqual(expect.arrayContaining(["--ignore-user-config", "--ignore-rules", "mcp_servers={}",
      'web_search="disabled"', 'approval_policy="never"', "--skip-git-repo-check"]));
    expect(args.filter((_, i) => args[i - 1] === "--disable")).toEqual(expect.arrayContaining(["shell_tool", "apps", "plugins", "multi_agent_v2"]));
    // Codex's own agent instructions and context notes are replaced by MEX's one line.
    expect(args).toEqual(expect.arrayContaining(["include_permissions_instructions=false", "include_environment_context=false"]));
    expect(args).not.toContain("agents.enabled=false");
    // With the installed Codex's feature list, the extra tools go too, but only the features it knows.
    const lean = buildModelCommand("codex", "-", { role: "cheap", isolatedText: true, codexFeatures: new Set(["view_image", "goals"]) }).args;
    expect(lean).toEqual(expect.arrayContaining(["agents.enabled=false", "skills.include_instructions=false"]));
    expect(lean.filter((_, i) => lean[i - 1] === "--disable")).toEqual(expect.arrayContaining(["view_image", "goals"]));
    expect(lean).not.toContain("browser_use");
    const instructions = args.find(arg => arg.startsWith("model_instructions_file="))!;
    expect(readFileSync(JSON.parse(instructions.slice("model_instructions_file=".length)), "utf8")).toBe(MODEL_SYSTEM_PROMPT);
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(args[args.indexOf("--model") + 1]).toBe(DEFAULT_MODELS.codex.cheap);
  });
  it("puts stage text in Claude's system prompt file and leaves Codex's prompt prefix on stdin", () => {
    const fixed = "Shared stage instructions.\nThe source units follow.\n\n";
    const system = claudeSystemPrompt(fixed);
    expect(system.startsWith(MODEL_SYSTEM_PROMPT + "\n\n")).toBe(true);
    expect(system.endsWith(fixed)).toBe(true);
    const file = buildModelCommand("claude", "", { role: "cheap", systemPromptFile: "C:/temp/stage-prompt.txt" }).args;
    expect(file[file.indexOf("--system-prompt-file") + 1]).toBe("C:/temp/stage-prompt.txt");
    expect(file).not.toContain("--system-prompt");
    expect(file.join("\n")).not.toContain("Shared stage instructions");
    const inline = buildModelCommand("claude", "", { role: "cheap" }).args;
    expect(inline[inline.indexOf("--system-prompt") + 1]).toBe(MODEL_SYSTEM_PROMPT);
    expect(inline).not.toContain("--system-prompt-file");
    const codex = buildModelCommand("codex", "-", { role: "cheap", isolatedText: true }).args;
    expect(codex.at(-1)).toBe("-");
    expect(codex.join("\n")).not.toContain("Shared stage instructions");
    expect(codex).not.toContain("--system-prompt-file");
  });
});

describe("one-shot model runner with fake agents", () => {
  it.each([
    { agent: "gemini", output: JSON.stringify({ response: "answer", stats: { models: {
      "gemini-pro": { tokens: { prompt: 18, cached: 4, candidates: 3, total: 23 } },
      "gemini-flash": { tokens: { prompt: 10, candidates: 2, total: 12 } },
    } } }, null, 2), usage: { input: 24, cache_read: 4, output: 7, estimated: false } },
    { agent: "copilot", output: [
      { type: "assistant.message", data: { content: "answer" } },
      { type: "assistant.usage", id: "turn", data: { inputTokens: 18, cacheReadTokens: 4, outputTokens: 3 } },
    ].map(row => JSON.stringify(row)).join("\n"), usage: { input: 14, cache_read: 4, output: 3, estimated: false } },
    { agent: "copilot", output: JSON.stringify({ type: "assistant.message", data: { content: "answer" } }),
      usage: { estimated: true } },
  ] as const)("records a bounded $agent reply and its usage", async ({ agent, output, usage }) => {
    const root = fixture();
    const prompt = "private evidence ".repeat(4000);
    const spawn = transport(`const fs = require("node:fs");
      const agent = ${JSON.stringify(agent)}, args = process.argv.slice(1);
      const verify = (task) => {
        if (task.length !== ${prompt.length} || args.join(" ").includes("private evidence")) process.exit(10);
        process.stdout.write(${JSON.stringify(output)});
      };
      if (agent === "gemini") {
        const c = JSON.parse(fs.readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, "utf8"));
        if (c.hooksConfig.enabled || c.admin.mcp.enabled || c.tools.core.join() !== "read_file" ||
          args[args.indexOf("--approval-mode") + 1] !== "plan") process.exit(11);
        let input = "";
        process.stdin.on("data", chunk => input += chunk);
        process.stdin.on("end", () => verify(input));
      } else {
        const c = JSON.parse(fs.readFileSync(process.env.COPILOT_HOME + "/config.json", "utf8"));
        if (!c.disableAllHooks || !args.includes("--available-tools=view")) process.exit(12);
        verify(fs.readFileSync("task.txt", "utf8"));
      }`);
    const result = await runModel({ agent, prompt, projectRoot: root, purpose: "deep.test", __internal: { spawn } });
    expect(result.text).toBe("answer");
    expect(result.usage).toMatchObject(usage);
    expect(saved()).toEqual([expect.objectContaining({ agent, estimated: +usage.estimated })]);
  });

  it.each(["gemini", "copilot"] as const)("rejects malformed %s output", async agent => {
    const root = fixture();
    const spawn = transport('process.stdin.resume(); process.stdout.write("{bad-json");');
    await expect(runModel({ agent, prompt: "task", projectRoot: root, purpose: "deep.test", __internal: { spawn } }))
      .rejects.toMatchObject({ category: "protocol" });
    expect(saved()).toEqual([expect.objectContaining({ agent, estimated: 1 })]);
  });

  it.each(["claude","codex"] as const)("pipes the complete %s prompt, drains the terminal record and accounts once", async agent => {
    const root=fixture(), events=done(agent);
    const spawn=transport(`const fs=require('node:fs');let input='';process.stdin.on('data',b=>input+=b);process.stdin.on('end',()=>{fs.writeFileSync('observed.json',JSON.stringify({input,args:process.argv.slice(1),background:process.env.MEX_BACKGROUND}));for(const e of ${JSON.stringify(events)}){process.stdout.write(JSON.stringify(e));process.stdout.write(String.fromCharCode(10));}});`);
    const prompt="PRIVATE_PROMPT_"+"é".repeat(5000);
    const result=await runModel({agent,prompt,projectRoot:root,purpose:"filter.test",__internal:{spawn}});
    const observed=JSON.parse(readFileSync(join(root,"observed.json"),"utf8"));
    expect(observed.input).toBe(prompt); expect(observed.args.join(" ")).not.toContain(prompt); expect(observed.background).toBe("1");
    expect(result.text).toBe("answer");
    expect(result.usage).toMatchObject({input:10,cache_read:4,output:3,estimated:false});
    expect(result.selectedModel).toBe(DEFAULT_MODELS[agent].best);
    expect(saved()).toHaveLength(1); expect(saved()[0]).toMatchObject({agent,model:"unknown",purpose:"filter.test",estimated:0});
    expect(JSON.stringify(saved())).not.toContain("PRIVATE_PROMPT");
  });
  it.each([
    ["claude", ["--model", "claude-haiku-5-5", "--effort", "high"]],
    ["codex", ["--model", "gpt-6-luna", "-c", 'model_reasoning_effort="high"']],
  ] as const)("launches %s maintenance with the pinned model and effort and admits it automatically", async (agent, pinned) => {
    const root = fixture();
    const spawn = transport(`process.stdin.resume();process.stdin.on('end',()=>{for(const e of ${JSON.stringify(done(agent))}){process.stdout.write(JSON.stringify(e));process.stdout.write(String.fromCharCode(10));}});`);
    const result = await runModel({ agent, role: "maintenance", setup: "best-only", prompt: "task", projectRoot: root, purpose: "judge",
      automatic: { estimate: { input: 100, cache_write: 0, cache_read: 0, output: 100 } }, __internal: { spawn } });
    expect(result.selectedModel).toBe(pinned[1]);
    const [command, args] = spawn.mock.calls[0]!;
    expect(command).toBe(agent);
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 4)).toEqual(pinned);
    const reader = openRecordReadOnly()!;
    try { expect(reader.all("SELECT requested_model, state FROM model_batches")).toEqual([{ requested_model: pinned[1], state: "done" }]); }
    finally { reader.close(); }
  });
  it("honors pre-start cancellation and the suite's no-real-agent guard", async () => {
    const root=fixture(), c=new AbortController(); c.abort(); const spawn=transport("process.exit(99)");
    await expect(runModel({agent:"claude",prompt:"task",projectRoot:root,purpose:"test",signal:c.signal,__internal:{spawn}})).rejects.toMatchObject({category:"cancelled"});
    expect(spawn).not.toHaveBeenCalled(); expect(saved()).toHaveLength(0);
    vi.stubEnv("MEX_SETUP_BACKGROUND_AGENTS","0");
    await expect(runModel({agent:"codex",prompt:"task",projectRoot:root,purpose:"test"})).rejects.toMatchObject({
      category:"launch", message:"Background agent commands are off.",
    });
  });
  it("rejects invalid requests before spawning or accounting", async () => {
    const root=fixture(), spawn=transport("process.exit(99)");
    const base={agent:"claude" as const,prompt:"task",projectRoot:root,purpose:"test",__internal:{spawn}};
    for(const invalid of [{projectRoot:""},{timeoutMs:NaN},{purpose:undefined as unknown as string},{purpose:"private text must not be a label"},{models:{...DEFAULT_MODELS,claude:{cheap:null,best:"--bad"}}}]) {
      await expect(runModel({...base,...invalid})).rejects.toMatchObject({category:"arguments"});
    }
    expect(spawn).not.toHaveBeenCalled(); expect(saved()).toHaveLength(0);
  });
  it("releases the reservation without recording usage when no child starts", async () => {
    const root = fixture();
    const spawn = vi.fn((_command: string, _args: readonly string[], options: Parameters<typeof crossSpawn>[2]) =>
      crossSpawn(join(root, "missing-executable"), [], options));
    await expect(runModel({ agent: "codex", prompt: "task", projectRoot: root, purpose: "test",
      automatic: { estimate: { input: 100, cache_write: 0, cache_read: 0, output: 100 } },
      __internal: { spawn },
    })).rejects.toMatchObject({ category: "launch" });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(saved()).toEqual([]);
    const reader = openRecordReadOnly()!;
    try {
      expect(reader.all("SELECT state, admitted_at, charged_units FROM model_batches"))
        .toEqual([{ state: "cancelled", admitted_at: null, charged_units: 0 }]);
    } finally { reader.close(); }
  });
  it.each(["claude","codex"] as const)("accepts a complete large %s result within its declared bound", async agent => {
    const root=fixture(), text="x".repeat(MAX_MODEL_RESULT_BYTES);
    // Keep a large fixture out of the OS command-line limit too.
    const spawn=transport(`process.stdin.resume();const text='x'.repeat(${MAX_MODEL_RESULT_BYTES});const events=${JSON.stringify(done(agent,"PLACEHOLDER"))};for(const e of events){if(e.result)e.result=text;if(e.item)e.item.text=text;process.stdout.write(JSON.stringify(e));process.stdout.write(String.fromCharCode(10));}`);
    const result=await runModel({agent,prompt:"task",projectRoot:root,purpose:"test",__internal:{spawn}});
    expect(result.text).toBe(text); expect(result.usage.estimated).toBe(false); expect(saved()).toHaveLength(1);
  });
  it("refuses oversized input and returns no incomplete or oversized result", async () => {
    const root=fixture(); const spawn=transport("process.exit(99)");
    await expect(runModel({agent:"claude",prompt:"x".repeat(MAX_MODEL_PROMPT_BYTES+1),projectRoot:root,purpose:"test",__internal:{spawn}})).rejects.toMatchObject({category:"prompt"});
    expect(spawn).not.toHaveBeenCalled();
    const large=transport(`process.stdin.resume();process.stdout.write(JSON.stringify({type:'result',subtype:'success',result:'x'.repeat(${MAX_MODEL_RESULT_BYTES+1})}));process.stdout.write(String.fromCharCode(10));`);
    await expect(runModel({agent:"claude",prompt:"task",projectRoot:root,purpose:"test",__internal:{spawn:large}})).rejects.toMatchObject({category:"output"});
    const absent=transport(`process.stdin.resume();process.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));`);
    await expect(runModel({agent:"codex",prompt:"task",projectRoot:root,purpose:"test",__internal:{spawn:absent}})).rejects.toMatchObject({category:"protocol"});
  });
  it("counts distinct Codex tool items and keeps the completed answer below the cap", async () => {
    const root = fixture();
    const item = { id: "item_1", type: "command_execution" };
    const events = ["started", "updated", "completed"].map(phase => ({ type: `item.${phase}`, item }));
    const spawn = transport(`process.stdin.resume(); process.stdout.write(${JSON.stringify([...events, ...done("codex")].map(e => JSON.stringify(e)).join("\n"))});`);
    const result = await runModel({ agent: "codex", prompt: "task", projectRoot: root, purpose: "verify.test",
      readOnlyTools: { maxTurns: 2 }, __internal: { spawn } });
    expect(result.text).toBe("answer");
    expect(saved()).toHaveLength(1);
  });

  it("terminates Codex at the tool cap, discards its answer and records reported usage", async () => {
    const root = fixture();
    const [partial, usage] = done("codex", '{"verdict":"keep"}');
    const events = [
      { type: "thread.started", thread_id: "verify-fixture" },
      { type: "turn.started" },
      { type: "item.started", item: { id: "item_1", type: "command_execution" } },
      { type: "item.completed", item: { id: "item_1", type: "command_execution" } },
      partial, usage,
      { type: "turn.started" },
      { type: "item.completed", item: { id: "item_2", type: "mcp_tool_call" } },
    ];
    const spawn = transport(`process.stdin.resume(); process.stdout.write(${JSON.stringify(events.map(e => JSON.stringify(e)).join("\n") + "\n")}); setInterval(() => {}, 1000);`);
    await expect(runModel({ agent: "codex", prompt: "task", projectRoot: root, purpose: "verify.test", timeoutMs: 10_000,
      readOnlyTools: { maxTurns: 2 }, __internal: { spawn, onSpawn: pid => pids.push(pid) } })).rejects.toMatchObject({ category: "tool_limit" });
    expect(saved()).toEqual([expect.objectContaining({ purpose: "verify.test", input: 10, cache_read: 4, output: 3,
      estimated: 0, session_id: "verify-fixture" })]);
  });

  it("bounds total wall time even when stdout keeps refreshing inactivity", async () => {
    const root=fixture();
    const spawn=transport(`process.stdin.resume();setInterval(()=>{process.stdout.write('{"type":"tick"}');process.stdout.write(String.fromCharCode(10));},5);`);
    await expect(runModel({agent:"codex",prompt:"task",projectRoot:root,purpose:"test",timeoutMs:100,__internal:{spawn,onSpawn:pid=>pids.push(pid)}})).rejects.toMatchObject({category:"timeout"});
    expect(saved()).toHaveLength(1);
  });
  it("rejects malformed output and a stream beyond its total bound", async () => {
    const root=fixture();
    const malformed=transport(`process.stdin.resume();process.stdout.write('not json');process.stdout.write(String.fromCharCode(10));process.stdout.write(JSON.stringify({type:'result',subtype:'success',result:'partial'}));`);
    await expect(runModel({agent:"claude",prompt:"task",projectRoot:root,purpose:"test",__internal:{spawn:malformed}})).rejects.toMatchObject({category:"protocol"});
    const excessive=transport(`process.stdin.resume();const line=JSON.stringify({type:'tick',text:'x'.repeat(1024)})+String.fromCharCode(10);for(let n=0;n<${Math.ceil(MAX_MODEL_STREAM_BYTES / 1024) + 1};n++)process.stdout.write(line);`);
    await expect(runModel({agent:"codex",prompt:"task",projectRoot:root,purpose:"test",__internal:{spawn:excessive}})).rejects.toMatchObject({category:"output"});
    expect(saved()).toHaveLength(2);
  });
  it("cancels an owned child and records the attempt once", async () => {
    const root=fixture(), controller=new AbortController();
    const spawn=transport("process.stdin.resume();setInterval(()=>{},1000)");
    await expect(runModel({agent:"claude",prompt:"task",projectRoot:root,purpose:"test",signal:controller.signal,
      __internal:{spawn,onSpawn:pid=>{pids.push(pid);controller.abort();}}})).rejects.toMatchObject({category:"cancelled"});
    expect(saved()).toHaveLength(1);
  });
  it("keeps failed output out of error messages while recording the attempt", async () => {
    const root=fixture(), secret="PRIVATE_CHILD_TEXT";
    const spawn=transport(`process.stdin.resume();process.stderr.write('${secret} authentication failed');process.exitCode=1;`);
    const error=await runModel({agent:"claude",prompt:"task",projectRoot:root,purpose:"test",__internal:{spawn}}).catch(error=>error);
    expect(error.category).toBe("authentication"); expect(String(error)).not.toContain(secret); expect(saved()).toHaveLength(1);
  });
  it.each([
    ["authentication failed", "authentication", false],
    ["error: unknown option '--safe-mode'\n  --effort <level>", "arguments", false],
    ["error: invalid value for --effort", "failed", false],
    ["error: unknown option '--effort'", "arguments", true],
  ] as const)("does not retry a Claude failure with diagnostic %j and category %j", async (diagnostic, category, withOutput) => {
    const root = fixture();
    const stdout = withOutput ? JSON.stringify(done("claude")[0]) : "";
    const spawn = transport(`process.stdin.resume();
      process.stdout.write(${JSON.stringify(stdout)});
      process.stderr.write(${JSON.stringify(diagnostic + "\n")});
      process.exitCode = 1;`);
    await expect(runModel({ agent: "claude", role: "cheap", prompt: "task", projectRoot: root, purpose: "test", __internal: { spawn } }))
      .rejects.toMatchObject({ category });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args] = spawn.mock.calls[0];
    expect(command).toBe("claude");
    expect(args).toContain("--effort");
    expect(saved()).toHaveLength(1);
  });

  it("retries an old Claude CLI once under the same admission and omits effort for later calls", async () => {
    // Keep the legacy CLI cache out of tests that simulate a current CLI.
    vi.resetModules();
    const { runModel: runLegacyModel } = await import("../index.js");
    const root = fixture();
    const prompt = "Synthetic task";
    const reply = JSON.stringify(done("claude")[0]);
    const spawn = transport(`if (process.argv.includes('--effort')) {
      process.stderr.write("error: unknown option '--effort'\\r\\n");
      process.exitCode = 1;
    } else {
      let input = '';
      process.stdin.on('data', chunk => input += chunk);
      process.stdin.on('end', () => {
        if (input !== ${JSON.stringify(prompt)}) process.exitCode = 2;
        else process.stdout.write(${JSON.stringify(reply)});
      });
    }`);
    const request = { agent: "claude" as const, role: "cheap" as const, prompt, projectRoot: root, purpose: "test", __internal: { spawn } };
    await expect(runLegacyModel(request)).resolves.toMatchObject({ text: "answer", selectedModel: "haiku" });
    expect(spawn).toHaveBeenCalledTimes(2);
    const [, firstArgs] = spawn.mock.calls[0];
    const [retryCommand, retryArgs] = spawn.mock.calls[1];
    const effort = firstArgs.indexOf("--effort");
    expect(firstArgs.slice(effort, effort + 2)).toEqual(["--effort", "medium"]);
    expect(retryCommand).toBe("claude");
    expect(retryArgs).toEqual([...firstArgs.slice(0, effort), ...firstArgs.slice(effort + 2)]);
    expect(saved()).toEqual([expect.objectContaining({ input: 10, output: 3, estimated: 0 })]);
    const reader = openRecordReadOnly()!;
    try { expect(reader.all("SELECT state FROM model_batches")).toEqual([{ state: "done" }]); }
    finally { reader.close(); }

    await expect(runLegacyModel({ ...request, role: "best" })).resolves.toMatchObject({ text: "answer", selectedModel: "opus" });
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(spawn.mock.calls[2][1]).not.toContain("--effort");
    expect(saved()).toHaveLength(2);

    // An older CLI must never silently downgrade background verification.
    await expect(runLegacyModel({ ...request, role: "maintenance" })).rejects.toMatchObject({ category: "arguments" });
    expect(spawn).toHaveBeenCalledTimes(4);
    expect(spawn.mock.calls[3][1]).toEqual(expect.arrayContaining(["claude-haiku-5-5", "--effort", "high"]));
  });

  it("keeps the requested model separate from a reported model", async () => {
    const root=fixture();
    const event={...done("claude")[0],model:"reported-model"};
    const spawn=transport(`process.stdin.resume();process.stdout.write(${JSON.stringify(JSON.stringify(event))});`);
    const result=await runModel({agent:"claude",prompt:"task",projectRoot:root,purpose:"test",__internal:{spawn}});
    expect(result.selectedModel).toBe(DEFAULT_MODELS.claude.best);
    expect(result.usage.model).toBe("reported-model");
    expect(saved()[0]?.model).toBe("reported-model");
  });
});

describe("stage prompt placement", () => {
  const fixed = "Shared stage instructions.\nThe source units follow.\n\n";
  const evidence = "=== PR #12 (merged)\n[i1] maintainer: Keep the public helper.";
  const prompt = fixed + evidence;
  function watch(agent: "claude" | "codex") {
    return transport(`const fs = require("node:fs");
      const args = process.argv.slice(process.argv.indexOf("--") + 1);
      const file = args[args.indexOf("--system-prompt-file") + 1];
      const system = args.includes("--system-prompt-file") ? fs.readFileSync(file, "utf8") : "";
      let input = "";
      process.stdin.on("data", chunk => input += chunk);
      process.stdin.on("end", () => {
        fs.writeFileSync(process.env.MEX_HOME + "/seen.json", JSON.stringify({ args, input, system }));
        for (const event of ${JSON.stringify(done(agent))}) {
          process.stdout.write(JSON.stringify(event));
          process.stdout.write(String.fromCharCode(10));
        }
      });`);
  }
  it("sends Claude only the evidence and Codex the whole prompt", async () => {
    const root = fixture();
    const claude = watch("claude");
    await runModel({ agent: "claude", prompt, fixed, projectRoot: root, purpose: "deep.test", __internal: { spawn: claude } });
    const seen = JSON.parse(readFileSync(join(root, "seen.json"), "utf8")) as { args: string[]; input: string; system: string };
    expect(seen.input).toBe(evidence);
    expect(seen.system).toBe(claudeSystemPrompt(fixed));
    expect(seen.args.join("\n")).not.toContain("Shared stage instructions");
    expect(seen.args.join("\n")).not.toContain("Keep the public helper");
    const systemFile = seen.args[seen.args.indexOf("--system-prompt-file") + 1]!;
    expect(existsSync(systemFile)).toBe(false);
    const codex = watch("codex");
    await runModel({ agent: "codex", prompt, fixed, projectRoot: root, purpose: "deep.test", isolatedText: true, __internal: { spawn: codex } });
    const codexSeen = JSON.parse(readFileSync(join(root, "seen.json"), "utf8")) as { args: string[]; input: string; system: string };
    expect(codexSeen.input).toBe(prompt);
    expect(codexSeen.system).toBe("");
    expect(codexSeen.args).not.toContain("--system-prompt-file");
    const instructions = codexSeen.args.find(arg => arg.startsWith("model_instructions_file="))!;
    expect(readFileSync(JSON.parse(instructions.slice("model_instructions_file=".length)), "utf8")).toBe(MODEL_SYSTEM_PROMPT);
  });
  it("rejects a stage prefix that is not the start of the prompt", async () => {
    const root = fixture();
    await expect(runModel({ agent: "claude", prompt: "evidence only", fixed: "other", projectRoot: root, purpose: "deep.test", __internal: { spawn: watch("claude") } }))
      .rejects.toMatchObject({ category: "arguments" });
    await expect(runModel({ agent: "claude", prompt: "same", fixed: "same", projectRoot: root, purpose: "deep.test", __internal: { spawn: watch("claude") } }))
      .rejects.toMatchObject({ category: "arguments" });
  });
  it("disables caching only in the requested Claude process", async () => {
    const root = fixture();
    vi.stubEnv("DISABLE_PROMPT_CACHING", undefined);
    for (const [agent, disablePromptCaching, want] of [
      ["claude", true, "1"], ["claude", undefined, undefined], ["codex", true, undefined],
    ] as const) {
      const spawn = watch(agent);
      await runModel({ agent, prompt, fixed, projectRoot: root, purpose: "deep.test", disablePromptCaching, __internal: { spawn } });
      expect(spawn.mock.calls[0]?.[2]?.env?.DISABLE_PROMPT_CACHING).toBe(want);
      expect(process.env.DISABLE_PROMPT_CACHING).toBeUndefined();
    }
  });
});

describe("AGENT_MODELS", () => {
  it("has a cheap and a best entry for every release-03 agent and reuses the runner table", async () => {
    const { AGENT_MODELS, DEFAULT_MODELS: defaults } = await import("../models.js");
    for (const agent of ["claude-code", "codex", "cursor", "antigravity", "gemini"]) {
      expect(AGENT_MODELS[agent]).toBeDefined();
      for (const name of [AGENT_MODELS[agent].cheap, AGENT_MODELS[agent].best]) {
        if (name !== null) expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/);
      }
    }
    expect(AGENT_MODELS["claude-code"]).toBe(defaults.claude);
    expect(AGENT_MODELS.codex).toBe(defaults.codex);
  });
});
