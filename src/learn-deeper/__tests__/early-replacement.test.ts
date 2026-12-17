import { expect, it } from "vitest";
import { supportsEarlyRule } from "../early-replacement.js";

const action = "Use queueTransport instead of directQueue for retry dispatch.";
const source = "directQueue is deprecated. Use queueTransport for retry dispatch.";
const rule = { one_line: action, scope: ["**"], source: { quote: source } };
const supports = (quote: string, claim = action, scope = rule.scope) =>
  supportsEarlyRule(rule, { claim, scope, quotes: [{ id: "next", quote }] });

it("keeps support for the same instruction or source, within the same area", () => {
  expect(supports(action)).toBe(true);
  expect(supports(source)).toBe(true);
  expect(supports(action, action, ["src/worker/**"])).toBe(false);
});

it.each([
  "Do not use directQueue to register callbacks.",
  "Use queueTransport only in the worker when the server is offline.",
  "Use queueTransport instead of directQueue for staging tests.",
  "Use directQueue instead of queueTransport for retry dispatch.",
])("refuses mismatched support even when the extension repeats the old claim: %s", changed => {
  expect(supports(changed)).toBe(false);
  expect(supports(source, changed)).toBe(false);
});
