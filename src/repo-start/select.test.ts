import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { guardPaidKeys, PAID_KEY_GUARD_MS, readKey } from "./keys.js";
import { presentAnalysisOffer } from "./analysis-screen.js";
import { Rich, visible } from "./rich.js";
import { multiSelect, select, selectSkipped, selectSkippedRest, TerminalBlock, terminalRows } from "./select.js";

function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw; return this; },
  }) as unknown as NodeJS.ReadStream;
  const writes: string[] = [];
  return {
    input, rich: new Rich({}), columns: () => 80,
    write: (text: string) => { writes.push(text); },
    async press(key: string) {
      await new Promise<void>(resolve => setImmediate(resolve));
      input.write(key);
    },
    output: () => writes.join(""),
  };
}

const choices = [
  { value: "first", label: "First" },
  { value: "unavailable", label: "Unavailable", disabled: true },
  { value: "last", label: "Last" },
];

describe("terminal selectors", () => {
  it("moves down and back up when both arrows arrive together", async () => {
    const tty = terminal();
    const answer = select(choices, tty);
    await tty.press("\x1b[B\x1b[A");
    await tty.press("\r");
    expect(await answer).toBe("first");
  });

  it.each(["\x1b[B\x1b[A", "\x1bOB\x1bOA", "\x1b[1;1B\x1b[1;1A"])("reads Windows and modified arrows in one chunk (%j)", async (sequence) => {
    const tty = terminal();
    const answer = select(choices, tty);
    await tty.press(sequence);
    await tty.press("\r");
    expect(await answer).toBe("first");
  });

  it("reads the next arrow after a cancelled half escape sequence", async () => {
    const tty = terminal();
    const abort = new AbortController();
    const pending = readKey(tty.input, abort.signal);
    await new Promise<void>(resolve => setImmediate(resolve));
    tty.input.write("\x1b[");
    await new Promise<void>(resolve => setImmediate(resolve));
    abort.abort();
    expect(await pending).toBe("quit");
    const answer = select(choices, tty);
    await tty.press("\x1b[B");
    await tty.press("\x1b[A");
    await tty.press("\x1bOB");
    await tty.press("\x1bOA");
    await tty.press("\r");
    expect(await answer).toBe("first");
  });

  it("moves past disabled rows and selects on Enter", async () => {
    const tty = terminal();
    const answer = select(choices.map(option => ({ ...option, note: `Note for ${option.label}` })), tty);
    await tty.press("\x1b[B");
    await tty.press("\r");
    expect(await answer).toBe("last");
    expect(tty.output()).toContain("›");
    expect(tty.output()).toContain(tty.rich.paint("muted", "Unavailable"));
    expect(tty.output()).toContain(tty.rich.paint("muted", "Note for Unavailable"));
    const firstDraw = stripVTControlCharacters(tty.output()).split("\r\n").slice(0, 3);
    expect(firstDraw.map(line => line.indexOf("Note for"))).toEqual([18, 18, 18]);
    expect(tty.output()).toContain("\x1b[?25l");
    expect(tty.output()).toMatch(/\x1b\[\?25h$/u);
    expect(tty.input.isRaw).toBe(false);
  });

  it("toggles the focused row with Space and preserves other checks", async () => {
    const tty = terminal();
    const answer = multiSelect([{ ...choices[0]!, checked: true }, ...choices.slice(1)], tty);
    await tty.press("\x1b[A");
    await tty.press(" ");
    await tty.press("\r");
    expect(await answer).toEqual(["first", "last"]);
  });

  it.each(["\x1b", "\x03"])("restores the cursor and raw input when dismissed", async key => {
    const tty = terminal();
    const answer = select(choices, tty);
    await tty.press(key);
    expect(await answer).toBeNull();
    expect(tty.output()).toMatch(/\x1b\[\?25h$/u);
    expect(tty.input.isRaw).toBe(false);
  });

  it("prints numbered choices with no terminal controls in plain mode", async () => {
    const tty = terminal();
    const answer = select(choices, { ...tty, rich: null, focus: 2 });
    await tty.press("\r");
    expect(await answer).toBe("last");
    expect(tty.output()).toContain("3. Last");
    expect(tty.output()).not.toContain("\x1b");
  });

  it("does not prompt a pipe", async () => {
    const tty = terminal();
    const input = new PassThrough() as unknown as NodeJS.ReadStream;
    expect(await select(choices, { ...tty, input })).toBeNull();
    expect(tty.output()).toBe("");
  });

  it("counts wrapped lines at the new width before clearing", () => {
    let width = 20;
    const writes: string[] = [];
    const block = new TerminalBlock(text => writes.push(text), () => width);
    const rich = new Rich({ WT_SESSION: "test" });
    const linked = rich.link("PR #42", "https://example.test/pull/42");
    expect(visible(linked)).toBe(6);
    const lines = [linked, "a".repeat(30), ""];
    expect(terminalRows(lines, width)).toBe(4);
    block.draw(lines);
    width = 10;
    block.draw(["Short answer"]);
    expect(writes[1]).toBe("\x1b[5A\r\x1b[0JShort answer\r\n");
  });

  it("uses the terminal width of wide characters and combining marks", () => {
    expect(visible("日本語 e\u0301")).toBe(8);
    expect(terminalRows(["日本語 e\u0301"], 7)).toBe(2);
    expect(terminalRows(["日本語"], 3)).toBe(3);
  });

  it("keeps the case of a typed line, so S is not s", async () => {
    const upper = Object.assign(new PassThrough(), { isTTY: true });
    const pending = select(choices, { rich: null, write: () => undefined, skip: true, skipRest: true, input: upper as unknown as NodeJS.ReadStream });
    await new Promise<void>(resolve => setImmediate(resolve));
    upper.write("S\n");
    expect(await pending).toBe(selectSkippedRest);
    const lower = Object.assign(new PassThrough(), { isTTY: true });
    const one = select(choices, { rich: null, write: () => undefined, skip: true, skipRest: true, input: lower as unknown as NodeJS.ReadStream });
    await new Promise<void>(resolve => setImmediate(resolve));
    lower.write("s\n");
    expect(await one).toBe(selectSkipped);
  });

  it("lets S skip the rest only when that key is offered", async () => {
    const write = () => undefined;
    expect(await select(choices, { rich: null, write, skip: true, skipRest: true, read: async () => "S" })).toBe(selectSkippedRest);
    expect(await select(choices, { rich: null, write, skip: true, skipRest: true, read: async () => "s" })).toBe(selectSkipped);
    const shown: string[] = [];
    expect(await select(choices, { rich: null, write: text => shown.push(text), skip: "skip", read: async () => "S" })).toBe(selectSkipped);
    expect(shown.join("")).toContain("[s] skip");
    expect(shown.join("")).not.toContain("skip the rest");
  });

  it("shows a skip key and does not treat it as a choice", async () => {
    const writes: string[] = [];
    const write = (text: string) => { writes.push(text); };
    expect(await select(choices, { rich: new Rich({}), columns: () => 80, rows: () => 24, write, skip: "skip", read: async () => "s" })).toBe(selectSkipped);
    expect(stripVTControlCharacters(writes.join(""))).toContain("[s] skip");
    writes.length = 0;
    expect(await select(choices, { rich: null, write, skip: "skip", read: async () => "S" })).toBe(selectSkipped);
    expect(writes.join("")).toContain("[s] skip");
    expect(writes.join("")).not.toContain("\x1b");
    const plain = ["s", "enter"];
    expect(await select(choices, { rich: null, write, read: async () => plain.shift()! })).toBe("first");
    expect(plain).toEqual([]);
  });

  it("drops a queued Enter and an Enter during the paid-key guard", async () => {
    const tty = terminal();
    const first = readKey(tty.input);
    await tty.press("\r\r");
    expect(await first).toBe("enter");
    guardPaidKeys(tty.input);
    let settled = false;
    const second = readKey(tty.input).then(key => { settled = true; return key; });
    await new Promise(resolve => setTimeout(resolve, 50));
    await tty.press("\r");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    await new Promise(resolve => setTimeout(resolve, PAID_KEY_GUARD_MS));
    expect(settled).toBe(false);
    await tty.press("\r");
    expect(await second).toBe("enter");
  });

  it("gives stdin back when the offer is skipped, so the next question receives Enter", async () => {
    const tty = terminal();
    const offer = presentAnalysisOffer({
      write: () => {},
      introduction: "MEX read the history.",
      rows: [{ id: "codex", name: "Codex", note: "uses your ChatGPT plan", cost: "uses your ChatGPT plan" }],
      details: () => [],
      comingSoon: "later",
      input: tty.input,
    });
    await tty.press("s");
    expect(await offer).toEqual({ choice: "skip" });
    expect(tty.input.listenerCount("data")).toBe(0);
    expect(tty.input.isRaw).toBe(false);
    expect(tty.input.isPaused()).toBe(true);
    const question = select(
      [{ value: "keep", label: "Keep the suggested command" }, { value: "skip", label: "Skip this question" }],
      { input: tty.input, rich: null, write: () => {} },
    );
    await tty.press("\r");
    expect(await question).toBe("keep");
    expect(tty.input.listenerCount("data")).toBe(0);
    expect(tty.input.isPaused()).toBe(true);
  });

  it("restores the cursor if reading a key fails", async () => {
    const tty = terminal();
    await expect(select(choices, { ...tty, read: async () => { throw new Error("input failed"); } })).rejects.toThrow("input failed");
    expect(tty.output()).toMatch(/\x1b\[\?25h$/u);
  });
});
