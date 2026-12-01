/**
 * A spinner that keeps moving while this process is blocked.
 *
 * Git and the native checker run synchronously on the main thread, so a timer
 * here cannot draw. A short-lived child shares the terminal and draws the
 * frames itself. Tests pass `write` and stay in-process: they must not spawn
 * or touch the real terminal.
 */
import { spawn, type ChildProcess } from "node:child_process";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ASCII = ["|", "/", "-", "\\"];

const SPIN = "@@SPIN@@";
// The first line travels in the environment. A blocked main thread cannot deliver a message,
// and an environment value cannot hold the NUL that marks the frame.
const CHILD = `
const frames = process.env.MEX_SPINNER_ASCII === "1" ? ["|", "/", "-", "\\\\"] : ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let frame = 0, text = String(process.env.MEX_SPINNER_TEXT ?? "").split(${JSON.stringify(SPIN)}).join(String.fromCharCode(0));
const draw = () => {
  if (!text) return;
  try { process.stdout.write(text.split("\\0").join(frames[frame++ % frames.length])); } catch { /* the terminal went away */ }
};
process.on("SIGINT", () => {});
process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.stop) { try { process.stdout.write("\\r\\x1b[2K"); } catch { /* already gone */ } process.exit(0); }
  if (typeof msg.text === "string") { text = msg.text; draw(); }
});
draw();
setInterval(draw, 80);
`;

export interface Spinner {
  /** `template` may contain one \\0, which becomes the current frame. */
  update(template: string): void;
  /** Clears the line. The in-process spinner clears before this resolves. */
  stop(): Promise<void>;
  /** Bytes the capture child wrote. Empty for a live terminal. */
  output(): string;
}

export function startSpinner(options: { write?: (text: string) => void; capture?: boolean; ascii?: boolean } = {}): Spinner {
  // A supplied writer is a test. Production draws from a child so a blocked main thread still moves.
  if (options.write) return localSpinner(options.write, options.ascii === true);
  try {
    return childSpinner(options);
  } catch {
    return localSpinner(text => { process.stdout.write(text); }, options.ascii === true);
  }
}

function localSpinner(write: (text: string) => void, ascii: boolean): Spinner {
  const frames = ascii ? ASCII : FRAMES;
  let frame = 0, text = "", timer: NodeJS.Timeout | undefined, buffer = "";
  const draw = () => {
    if (!text) return;
    const line = text.split("\0").join(frames[frame++ % frames.length]!);
    buffer += line;
    write(line);
  };
  return {
    update(template) { text = template; draw(); if (!timer) { timer = setInterval(draw, 80); timer.unref(); } },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      text = "";
      write("\r\x1b[2K");
      buffer += "\r\x1b[2K";
      return Promise.resolve();
    },
    output: () => buffer,
  };
}

function childSpinner(options: { capture?: boolean; ascii?: boolean }): Spinner {
  let text = "", buffer = "", child: ChildProcess | undefined;
  const send = (msg: { text?: string; stop?: true }) => { try { child?.send(msg); } catch { /* the child already left */ } };
  const kill = () => { try { child?.kill(); } catch { /* already gone */ } };
  // Spawn on the first line, with that line already in the environment, so the frames move
  // even when the main thread blocks before it can answer the child.
  const ensure = () => {
    if (child) return;
    child = spawn(process.execPath, ["-e", CHILD], {
      stdio: options.capture ? ["ignore", "pipe", "ignore", "ipc"] : ["inherit", "inherit", "ignore", "ipc"],
      windowsHide: true,
      env: { ...process.env, MEX_SPINNER_ASCII: options.ascii ? "1" : "", MEX_SPINNER_TEXT: text.replaceAll("\0", SPIN) },
    });
    child.unref();
    child.stdout?.on("data", (chunk: Buffer) => { buffer += chunk.toString("utf8"); });
    child.on("error", () => undefined);
    process.once("exit", kill);
  };
  return {
    update(template) {
      text = template;
      if (!child) ensure();
      else send({ text: template });
    },
    async stop() {
      if (!child) return;
      process.removeListener("exit", kill);
      send({ stop: true });
      const current = child;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 400);
        current.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      if (current.exitCode === null && current.signalCode === null) kill();
    },
    output: () => buffer,
  };
}
