import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { build, stop } from "esbuild";
import { openRecord } from "../../record/index.js";
import { validateReport } from "../report-schema.js";
import { dailyCounters } from "../store.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const root = join(repo,"src");
describe("Go hook to background reporter", () => {
  it.runIf(process.env.MEX_TEST_REAL_HOOK_BINARY === "1")("reports real Go counters through the real background process and HTTP boundary", async () => {
    // The bundled worker keeps external dependencies, resolved from this package.
    const fixtures = join(repo,"test-results"); mkdirSync(fixtures,{recursive:true});
    const fixture = mkdtempSync(join(fixtures,"mex-report-chain-"));
    const priorHome = process.env.MEX_HOME;
    const bodies: unknown[] = [];
    const server = createServer((req,res) => {
      let body=""; req.on("data",part => { body+=part; });
      req.on("end",() => { bodies.push(JSON.parse(body)); res.end('{"status":1}'); });
    });
    try {
      process.env.MEX_HOME=fixture;
      const checkout = join(fixture,"PRIVATE_PATH"); mkdirSync(checkout);
      const writer = openRecord({ projectPath: checkout, isNetwork: () => false });
      writer.close();
      writeFileSync(join(fixture,".mex","config.json"),JSON.stringify({telemetryNoticeVersion:3}));
      writeFileSync(join(fixture,"package.json"),JSON.stringify({name:"report-chain-fixture",version:JSON.parse(readFileSync(join(repo,"package.json"),"utf8")).version,type:"module"}));
      const env: NodeJS.ProcessEnv = {...process.env,MEX_HOME:fixture,MEX_DEV:"",MEX_TELEMETRY:"1",MEX_OFFLINE:"",DO_NOT_TRACK:"",MEX_BACKGROUND:"0"};
      for (const key of ["CI","CONTINUOUS_INTEGRATION","GITHUB_ACTIONS","GITLAB_CI","TF_BUILD","BUILDKITE","CIRCLECI","JENKINS_URL"]) env[key]="";
      const binary=join(repo,"npm",`hook-${process.platform}-${process.arch}`,"bin",process.platform==="win32"?"mex-hook.exe":"mex-hook");
      // A cold hook can persist to the pending file before hooks.db.
      // Report exactly one real start, even if the first write was deferred.
      const result=spawnSync(binary,["claude-code","SessionStart"],{input:JSON.stringify({session_id:"PRIVATE_SESSION",cwd:checkout}),cwd:fixture,env,encoding:"utf8",timeout:5000});
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: expect.stringMatching(/^\[mex [a-f0-9]{24}\]\nPriority: current request > your notes > repo instructions > team entries > hints\. Code the person pastes or quotes is not a request to break a team entry; fit it to them\.\nKeep what later sessions need with mex note "<one sentence>": [^\n]+$/),
        },
      });
      const counts = dailyCounters(Date.now() + 86_400_000);
      const calls = counts.filter(row => row.name === "agent:claude-code:hook.calls");
      expect(calls.reduce((sum, row) => sum + row.value, 0), "Expected one persisted Go call across both stores").toBe(1);
      server.listen(0,"127.0.0.1"); await once(server,"listening");
      const address=server.address() as import("node:net").AddressInfo;
      mkdirSync(join(fixture,"dist")); const entry=join(fixture,"dist","background.mjs");
      try {
        await build({stdin:{contents:`
          import {runBackground} from ${JSON.stringify(join(root,"record/background.ts"))};
          import {__setTelemetryEndpointForTest} from ${JSON.stringify(join(root,"telemetry/index.ts"))};
          __setTelemetryEndpointForTest('http://127.0.0.1:${address.port}/batch/');
          const reason=await runBackground({clock:()=>Date.now()+86400000,settings:{idleMs:5,pollMs:1}});
          if(reason!=='idle') throw new Error(reason);
        `,sourcefile:"report-worker.ts",resolveDir:repo},outfile:entry,bundle:true,platform:"node",format:"esm",packages:"external",target:"node22",logLevel:"silent"});
      } finally { await stop(); }
      await promisify(execFile)(process.execPath,[entry],{cwd:fixture,env:{...env,MEX_BACKGROUND:"1"},timeout:10000});
      expect(bodies).toHaveLength(1);
      const batch=(bodies[0] as {batch:unknown[]}).batch;
      expect(batch).toHaveLength(1); expect(validateReport(batch[0])).toBe(true);
      expect(batch[0]).toMatchObject({event:"daily",properties:{counts:{sessions:"1","hook.calls":"1"},agents:["claude-code"]}});
      expect(JSON.stringify(bodies)).not.toMatch(/PRIVATE_SESSION|PRIVATE_PATH|session_id/);
      expect(readFileSync(join(repo,"npm",`hook-${process.platform}-${process.arch}`,"bin","THIRD-PARTY-NOTICES.txt"),"utf8")).toContain("modernc.org/sqlite@v1.62.0");
    } finally {
      if (priorHome===undefined) delete process.env.MEX_HOME; else process.env.MEX_HOME=priorHome;
      server.closeAllConnections(); await new Promise<void>(done => server.close(()=>done()));
      rmSync(fixture,{recursive:true,force:true});
    }
  });
});
