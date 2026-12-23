import { once } from "node:events";
import { createServer as createPort } from "node:net";
import type { AddressInfo } from "node:net";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { AGENT_VARIABLES } from "../../src/repo-start/caller.js";
import { sandboxPath, withPath } from "./sandbox-path.js";

/** Starting MEX for real in a browser test: a sandboxed home, no agents, and the signed-in link. */
export function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env = { ...process.env, MEX_HOME: root, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, "claude"),
    CODEX_HOME: join(root, "codex"), MEX_SETUP_BACKGROUND_AGENTS: "0", MEX_BACKGROUND: "0", MEX_OFFLINE: "1",
    MEX_TELEMETRY: "0", DO_NOT_TRACK: "1", GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
    ...Object.fromEntries(AGENT_VARIABLES.map(variable => [variable, ""])) };
  return withPath(env, sandboxPath(join(root, "bin")));
}

export async function freePort() {
  const server = createPort();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const closed = once(server, "close");
  server.close();
  await closed;
  return port;
}

export async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const done = once(child, "exit", { signal: AbortSignal.timeout(8_000) });
  const kill = setTimeout(() => child.kill("SIGKILL"), 4_000);
  child.kill("SIGTERM");
  try { await done; }
  finally { clearTimeout(kill); }
}

export function signIn(child: ChildProcess, waitMs = 8_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let diagnostics = "";
    const timer = setTimeout(() => finish(new Error("MEX did not start: " + diagnostics)), waitMs);
    const onStdout = (chunk: Buffer) => {
      out = (out + chunk.toString()).slice(-16_384);
      const url = /http:\/\/127\.0\.0\.1:\d+\/[^\s]*#token=[A-Za-z0-9_-]+(?=\r?\n)/u.exec(out)?.[0];
      if (url) finish(undefined, url);
    };
    const onStderr = (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-4_096); };
    const onExit = () => finish(new Error("MEX stopped before signing in: " + diagnostics));
    const onError = (error: Error) => finish(error);
    function finish(error?: Error, url?: string) {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
      if (error) reject(error);
      else resolve(url!);
    }
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}
