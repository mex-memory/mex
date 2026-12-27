/**
 * One key from the terminal, for the setup screen's choices: Enter takes the suggested
 * answer, a letter or number picks one. Raw mode where the terminal has it, so no Enter
 * is needed after a letter; a line otherwise. Ctrl+C and a closed input read as "quit",
 * which every caller treats as skipping, never as consent.
 *
 * The parser is ours, not Node's keypress decoder. That decoder is one generator for the
 * stream: removing the listener inside a chunk drops the rest of the chunk, and aborting
 * on a half sequence (`Esc` `[`) leaves the generator there, so the next arrow is lost.
 */
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";

export type Key = "enter" | "quit" | string;

const ESC = "\u001b";
/** Lone Esc is Esc only after this, so a slow arrow sequence is not read as a close. */
const ESC_DELAY_MS = 500;
const ARROWS: Record<string, Key> = { A: "up", B: "down", C: "right", D: "left" };

interface KeyState {
  decoder: StringDecoder;
  buffer: string;
  queue: Key[];
  timer?: ReturnType<typeof setTimeout>;
  /** Keys that arrive before this are not choices. A confirm screen sets it so a typed-ahead Enter cannot start paid work. */
  ignoreUntil: number;
  guardTimer?: ReturnType<typeof setTimeout>;
  waiter?: (key: Key) => void;
  onData: (chunk: Buffer | string) => void;
  onEnd: () => void;
}

const states = new WeakMap<NodeJS.ReadStream, KeyState>();

function clearTimer(state: KeyState): void {
  if (state.timer) clearTimeout(state.timer);
  state.timer = undefined;
}

function clearGuard(state: KeyState): void {
  if (state.guardTimer) clearTimeout(state.guardTimer);
  state.guardTimer = undefined;
}

/** Drop a half-read sequence so the next screen starts clean. */
function reset(state: KeyState): void {
  clearTimer(state);
  clearGuard(state);
  state.ignoreUntil = 0;
  state.decoder = new StringDecoder("utf8");
  state.buffer = "";
  state.queue.length = 0;
}

function deliver(state: KeyState, key: Key): void {
  const waiter = state.waiter;
  if (!waiter) { state.queue.push(key); return; }
  state.waiter = undefined;
  waiter(key);
}

/** One complete key, or undefined when the buffer is only a prefix of a sequence. */
function take(buffer: string): { used: number; key?: Key } | undefined {
  if (!buffer) return undefined;
  const first = buffer[0]!;
  if (first === "\u0003" || first === "\u0004") return { used: 1, key: "quit" };
  if (first === "\r") return { used: buffer[1] === "\n" ? 2 : 1, key: "enter" };
  if (first === "\n") return { used: 1, key: "enter" };
  if (first === "\t") return { used: 1, key: "tab" };
  if (first === " ") return { used: 1, key: "space" };
  if (first !== ESC) {
    const code = buffer.codePointAt(0)!;
    const char = String.fromCodePoint(code);
    if (char >= " " && char !== "\u007f") return { used: char.length, key: char };
    return { used: char.length };
  }
  if (buffer.length < 2) return undefined;
  const second = buffer[1]!;
  if (second === "[") return takeCsi(buffer);
  if (second === "O") return takeSs3(buffer);
  // Alt+key and other two-byte sequences are not choices. A second Esc stays, so it can start an arrow.
  if (second === ESC) return { used: 1, key: "quit" };
  return { used: 2 };
}

function takeCsi(buffer: string): { used: number; key?: Key } | undefined {
  let i = 2;
  while (i < buffer.length) {
    const code = buffer.charCodeAt(i);
    if (code >= 0x30 && code <= 0x3f) { i++; continue; }
    if (code >= 0x20 && code <= 0x2f) { i++; continue; }
    if (code >= 0x40 && code <= 0x7e) {
      const key = ARROWS[buffer[i]!];
      return { used: i + 1, ...(key ? { key } : {}) };
    }
    // A new Esc inside a broken sequence starts over.
    return { used: 1, key: "quit" };
  }
  return undefined;
}

function takeSs3(buffer: string): { used: number; key?: Key } | undefined {
  if (buffer.length < 3) return undefined;
  const key = ARROWS[buffer[2]!];
  return { used: 3, ...(key ? { key } : {}) };
}

function pump(state: KeyState): void {
  const quiet = state.ignoreUntil > Date.now();
  for (;;) {
    const next = take(state.buffer);
    if (!next) break;
    state.buffer = state.buffer.slice(next.used);
    if (next.key && !quiet) deliver(state, next.key);
  }
  // A corrupted prefix must not sit forever and swallow the next arrow.
  if (state.buffer.length > 64) state.buffer = "";
  // The guard timer owns the buffer until it fires. Clearing it here would accept a typed-ahead Enter.
  if (quiet) return;
  clearTimer(state);
  if (state.buffer !== ESC) return;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    if (state.buffer !== ESC || state.ignoreUntil > Date.now()) return;
    state.buffer = "";
    deliver(state, "quit");
  }, ESC_DELAY_MS);
}

function attach(input: NodeJS.ReadStream): KeyState {
  const existing = states.get(input);
  if (existing) return existing;
  const state = { decoder: new StringDecoder("utf8"), buffer: "", queue: [], ignoreUntil: 0 } as unknown as KeyState;
  // One listener for the whole screen. Removing it inside a chunk would drop the rest of that chunk.
  state.onData = (chunk: Buffer | string) => {
    state.buffer += state.decoder.write(chunk);
    pump(state);
  };
  state.onEnd = () => deliver(state, "quit");
  input.on("data", state.onData);
  input.on("end", state.onEnd);
  states.set(input, state);
  return state;
}

/**
 * Leave raw mode with no console read pending. On Windows a read still pending when raw mode ends is restarted
 * as a line read, and Windows Terminal cannot cancel that: it swallows the next Enter, so the next question
 * looks dead, and it keeps the process from exiting. Stop the read first; the next screen starts its own.
 */
export function leaveRawMode(input: NodeJS.ReadStream): void {
  if (typeof input.setRawMode !== "function" || !input.isRaw) return;
  const handle = (input as unknown as { _handle?: { reading?: boolean; readStop?: () => number } })._handle;
  if (handle?.reading && typeof handle.readStop === "function") {
    handle.reading = false;
    try { handle.readStop(); } catch { /* the terminal is already gone */ }
    // The stream still counts that read as in flight. Without this the next screen's resume never asks for data,
    // the loop empties, and the process ends while a question waits for a key.
    const stream = (input as unknown as { _readableState?: { reading?: boolean } })._readableState;
    if (stream) stream.reading = false;
  }
  try { input.setRawMode(false); } catch { /* the terminal is already gone */ }
}

/**
 * The screen is over. Drop the listener, leave raw mode, and pause, on every path.
 * A listener left in place keeps reading after setup, so the next question never sees Enter
 * and the process stays up after its last line.
 */
export function releaseKeys(input: NodeJS.ReadStream = process.stdin): void {
  const state = states.get(input);
  if (!state) return;
  clearTimer(state);
  clearGuard(state);
  input.removeListener("data", state.onData);
  input.removeListener("end", state.onEnd);
  const waiter = state.waiter;
  state.waiter = undefined;
  states.delete(input);
  input.pause();
  leaveRawMode(input);
  waiter?.("quit");
}

function nextKey(state: KeyState, input: NodeJS.ReadStream, signal?: AbortSignal): Promise<Key> {
  if (signal?.aborted) { reset(state); return Promise.resolve("quit"); }
  if (input.readableEnded && !state.queue.length) return Promise.resolve("quit");
  if (state.queue.length) return Promise.resolve(state.queue.shift()!);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (key: Key) => {
      if (settled) return;
      settled = true;
      state.waiter = undefined;
      input.removeListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
      resolve(key);
    };
    const onAbort = () => { reset(state); finish("quit"); };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      state.waiter = undefined;
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    };
    state.waiter = finish;
    input.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else input.resume();
  });
}

/** How long a paid confirm ignores keys after it is drawn. Long enough that a second Enter still in flight cannot start the job. */
export const PAID_KEY_GUARD_MS = 300;

/**
 * For a screen whose Enter starts paid work. Drops keys already queued or sitting in the buffer,
 * and ignores keys that arrive before the guard ends, so one typed on the previous screen cannot confirm.
 */
export function guardPaidKeys(input: NodeJS.ReadStream = process.stdin, ms = PAID_KEY_GUARD_MS): void {
  if (!input.isTTY || typeof input.setRawMode !== "function") return;
  const state = attach(input);
  clearTimer(state);
  clearGuard(state);
  state.queue.length = 0;
  state.buffer = "";
  state.decoder = new StringDecoder("utf8");
  state.ignoreUntil = Date.now() + ms;
  const timer = setTimeout(() => {
    if (state.guardTimer !== timer) return;
    state.guardTimer = undefined;
    state.buffer = "";
    state.decoder = new StringDecoder("utf8");
    state.ignoreUntil = 0;
  }, ms);
  state.guardTimer = timer;
  timer.unref?.();
}

/** `signal` stops waiting (it reads as "quit") and gives the terminal back, so a finished watch never holds the process. */
export async function readKey(input: NodeJS.ReadStream = process.stdin, signal?: AbortSignal): Promise<Key> {
  if (signal?.aborted) return "quit";
  if (!input.isTTY || typeof input.setRawMode !== "function") return readLine(input, signal);
  const state = attach(input);
  const wasRaw = input.isRaw === true;
  if (!wasRaw) input.setRawMode(true);
  try { return await nextKey(state, input, signal); }
  finally {
    input.pause();
    if (!wasRaw) leaveRawMode(input);
  }
}

/** A numbered menu with ten or more rows needs the complete reply. */
export function readChoiceLine(input: NodeJS.ReadStream = process.stdin): Promise<Key> {
  return readLine(input, undefined, true);
}

async function readLine(input: NodeJS.ReadStream, signal?: AbortSignal, full = false): Promise<Key> {
  const reader = createInterface({ input, terminal: false });
  try {
    const answer = await new Promise<string | undefined>(resolve => {
      reader.once("close", () => resolve(undefined));
      reader.once("line", resolve);
      signal?.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    if (answer === undefined) return "quit";
    const trimmed = answer.trim();
    return trimmed === "" ? "enter" : full ? trimmed : trimmed.slice(0, 1);
  } finally { reader.close(); }
}
