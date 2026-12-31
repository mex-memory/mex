import { describe, expect, it } from "vitest";
import { timestampNs } from "../input.js";

const expected = BigInt(Date.parse("2026-12-01T08:30:00.123Z")) * 1_000_000n + 456_789n;
const equivalent = (fraction: string) => [
  `2026-12-01T08:30:00.${fraction}Z`,
  `2026-12-01T14:00:00.${fraction}+05:30`,
  `2026-12-01T14:00:00.${fraction}+0530`,
  `2026-12-01T04:30:00.${fraction}-04:00`,
  `2026-12-01T04:30:00.${fraction}-0400`,
];

describe("timestampNs", () => {
  it("reads equivalent Z, colon and compact offset timestamps at nanosecond precision", () => {
    for (const value of equivalent("123456789")) expect(timestampNs(value)).toBe(expected);
  });
  it("orders timestamps one nanosecond apart across Z, colon and compact offsets", () => {
    for (const earlier of equivalent("123456789")) {
      for (const later of equivalent("123456790")) {
        const before = timestampNs(earlier)!, after = timestampNs(later)!;
        expect(before < after).toBe(true);
        expect(after - before).toBe(1n);
      }
    }
  });
  it("returns undefined for a malformed timestamp", () => {
    for (const value of ["yesterday", ""]) expect(timestampNs(value)).toBeUndefined();
  });
});
