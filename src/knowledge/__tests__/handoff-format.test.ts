import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseHandoff } from "../handoff-format.js";

// Same vectors as native/capture/handoff_test.go.
const table = JSON.parse(readFileSync(new URL("../../../native/capture/testdata/handoff-vectors.json", import.meta.url), "utf8")) as {
  base: string; fields: Record<string, string>;
  scalars: Array<[string, string]>; badScalars: string[];
  accept: Array<[string, string, string, string]>; refuse: Array<[string, string]>;
};
const { base, fields } = table;
function edit(old: string, repl: string): string {
  expect(base).toContain(old);
  return base.replace(old, () => repl);
}
const accepts = (text: string, want = fields) => expect(parseHandoff(text), JSON.stringify(text)).toEqual({ fields: want });
const refuses = (text: string) => expect(parseHandoff(text), JSON.stringify(text)).toHaveProperty("problem");

describe("handoff format shared vectors", () => {
  it("reads the base file, with LF or CRLF", () => {
    for (const list of [table.scalars, table.badScalars, table.accept, table.refuse]) expect(list.length).toBeGreaterThan(0);
    accepts(base);
    accepts(base.replace(/\n/gu, "\r\n"));
  });

  it.each(["branch", "from", "to"])("reads %s values", key => {
    const old = `${key}: ${fields[key]}`;
    for (const [raw, value] of table.scalars) accepts(edit(old, `${key}: ${raw}`), { ...fields, [key]: value });
    for (const raw of table.badScalars) refuses(edit(old, `${key}: ${raw}`));
    const generated = 'Alex "Al" Smith';
    accepts(edit(old, `${key}: ${JSON.stringify(generated)}`), { ...fields, [key]: generated });
  });

  it("applies the file edits", () => {
    for (const [old, repl, key, value] of table.accept) {
      const want = { ...fields };
      if (key && value) want[key] = value; else if (key) delete want[key];
      accepts(edit(old, repl), want);
    }
    for (const [old, repl] of table.refuse) refuses(edit(old, repl));
  });

  it("counts the 16 KiB limit before CRLF becomes LF, and refuses lone surrogates", () => {
    const full = base + "x".repeat((16 << 10) - base.length);
    accepts(full);
    refuses(full + "x");
    refuses(full.replace(/\n/gu, "\r\n"));
    refuses(base + "\uD800");
  });
});
