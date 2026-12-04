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

// The first line travels in the environment. A blocked main thread cannot deliver a message,
// and JSON escapes the NUL that marks the frame.
const CHILD = `
const frames = process.env.MEX_SPINNER_ASCII === "1" ? ["|", "/", "-", "\\\\"] : ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let frame = 0, text = JSON.parse(process.env.MEX_SPINNER_TEXT), stopped = false;
const draw = () => {
  if (!text) return;
  try { process.stdout.write(text.split("\\0").join(frames[frame++ % frames.length])); } catch { /* the terminal went away */ }
};
process.on("SIGINT", () => {});
process.on("disconnect", () => process.exit(0));
process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  // The process that drew the line clears it. A clear from the parent can lose its carriage return in a Windows
  // console when it lands right after this process's last frame, and the next row then starts mid-line.
  if (msg.stop) {
    // No frame may land after the clear: stop drawing first.
    text = "";
    stopped = true;
    try { process.stdout.write("\\r\\x1b[2K", () => process.send({ cleared: true }, () => process.exit(0))); }
    catch { process.exit(0); }
    return;
  }
  if (typeof msg.text === "string" && !stopped) { text = msg.text; draw(); }
});
draw();
setInterval(draw, 80);
`;

export interface Spinner {
  /** `template` may contain one \\0, which becomes the current frame. */
  update(template: string): void;
  /** Stops drawing and clears the line before this resolves. */
  stop(): Promise<void>;
  /** Bytes the capture child wrote. Empty for a live terminal. */
  output(): string;
}

export function startSpinner(options: { write?: (text: string) => void; capture?: boolean; ascii?: boolean } = {}): Spinner {
  // A supplied writer is a test. Production draws from a child so a blocked main thread still moves.
  if (options.write) return localSpinner(options.write, options.ascii === true);
  return childSpinner(options);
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
  let buffer = "", child: ChildProcess | undefined, fallback: Spinner | undefined;
  let closed: Promise<void> | undefined, stopping: Promise<void> | undefined;
  const send = (msg: { text?: string; stop?: true }) => {
    try { child?.send(msg, () => undefined); } catch { /* the child already left */ }
  };
  const kill = () => { try { child?.kill(); } catch { /* already gone */ } };
  const start = (template: string) => {
    try {
      child = spawn(process.execPath, ["-e", CHILD], {
        stdio: options.capture ? ["ignore", "pipe", "ignore", "ipc"] : ["inherit", "inherit", "ignore", "ipc"],
        windowsHide: true,
        env: { ...process.env, MEX_SPINNER_ASCII: options.ascii ? "1" : "", MEX_SPINNER_TEXT: JSON.stringify(template) },
      });
    } catch {
      fallback = localSpinner(text => { if (!options.capture) process.stdout.write(text); }, options.ascii === true);
      fallback.update(template);
      return;
    }
    child.unref();
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { buffer += chunk; });
    child.on("error", () => undefined);
    closed = new Promise(resolve => child!.once("close", resolve));
    process.once("exit", kill);
  };
  return {
    update(template) {
      if (stopping) return;
      if (fallback) fallback.update(template);
      else if (child) send({ text: template });
      else start(template);
    },
    stop() {
      return stopping ??= (async () => {
        if (fallback) return fallback.stop();
        if (!closed) return;
        send({ stop: true });
        // A busy machine can take a moment to deliver the stop. Only a child that never answers is killed.
        let cleared = false;
        child?.on("message", (message: unknown) => { if ((message as { cleared?: boolean } | null)?.cleared === true) cleared = true; });
        const timer = setTimeout(kill, 2000);
        try { await closed; }
        finally {
          clearTimeout(timer);
          process.removeListener("exit", kill);
        }
        // The child clears its own line as it stops. One that crashed or was killed couldn't, so clear it here.
        if (!cleared) {
          if (options.capture) buffer += "\r\x1b[2K";
          else process.stdout.write("\r\x1b[2K");
        }
      })();
    },
    output: () => fallback?.output() ?? buffer,
  };
}
