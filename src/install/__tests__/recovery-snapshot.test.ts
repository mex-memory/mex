import { expect, it } from "vitest";
import { decodeRecorded, decodeSnapshot } from "../recovery.js";

it("accepts canonical base64 snapshots and older full records", () => {
  expect(decodeSnapshot(JSON.stringify({ data: null, mode: 0o600 }))).toEqual({ data: null, mode: 0o600 });
  const data = Buffer.from("legacy runtime bytes\n").toString("base64");
  expect(decodeSnapshot(JSON.stringify({ data, mode: 0o644 }))).toEqual({ data, mode: 0o644 });
  expect(decodeRecorded(JSON.stringify({ data, mode: 0o700 }))).toEqual({ data, mode: 0o700 });
});

it("refuses snapshot data that is not canonical base64", () => {
  expect(() => decodeSnapshot(JSON.stringify({ data: "!!!!not-canonical-base64!!!!", mode: 0o644 }))).toThrow(/Invalid installation snapshot/);
  expect(() => decodeSnapshot(JSON.stringify({ data: "YQ", mode: 0o644 }))).toThrow(/Invalid installation snapshot/);
  expect(() => decodeRecorded(JSON.stringify({ data: "!!!!not-canonical-base64!!!!", mode: 0o600 }))).toThrow(/Invalid installation snapshot/);
});
