import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { handInProcessRule } from "../practice.js";

const cases = JSON.parse(readFileSync(new URL("../../../test/fixtures/knowledge/hand-in.json", import.meta.url), "utf8")) as
  Array<{ line: string; handIn: boolean; when?: string[] }>;

it.each(cases)("scores hand-in advice consistently with delivery for $line ($when)", ({ line, when, handIn }) => {
  expect(handInProcessRule({ learned: true, kind: "rule", oneLine: line, when: when?.map(type => ({ type })) })).toBe(handIn);
});
