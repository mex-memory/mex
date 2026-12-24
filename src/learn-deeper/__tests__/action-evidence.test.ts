import { expect, it } from "vitest";
import { parseNorms } from "../norm-writer.js";
import { statesAction } from "../lesson-text.js";
import { observation, fixturePath } from "./fixtures/observations.js";

const parse = (text: string, quote: string, revised = true, kind = "conventions") => {
  const source = observation(1, { quote, norm: text, stated_as_rule: true, scope: "repo" });
  const row = { text, support: ["o1"], scope: "repo", kind, patternable: false };
  return parseNorms(JSON.stringify({ norms: [row] }), [source], [], new Map(), [fixturePath], false, true, true, revised);
};

it("recognizes the source's exact code identifier even when the writer drops Markdown", () => {
  const quote = "Never log a raw `PaymentFailure` from the billing client.";
  const text = "Never log a raw PaymentFailure from the billing client.";
  expect(parse(text, quote, false).drops).toEqual({ unnamed: 1 });
  expect(parse(text, quote).drafts[0]?.entry.claim).toBe(text);
  for (const other of ["PaymentFailures", "MyPaymentFailure", "Paymentfailure", "Payment"]) {
    expect(parse(text.replace("PaymentFailure", other), quote).drafts).toHaveLength(0);
  }
  expect(parse(text, "Never log a raw failure.").drafts).toHaveLength(0);
  expect(parse("Use the normal flow. PaymentFailure can occur.", quote).drafts).toHaveLength(0);
  expect(parse("Use Stable for releases.", "We release from `Stable`.").drafts).toHaveLength(0);
});

it("requires a concrete annotation operation before accepting it as a pitfall", () => {
  const quote = "Our internal metadata fields must all use the `@Omit()` decorator.";
  const text = "Decorate internal metadata fields with @Omit().";
  expect(parse(text, quote, false, "pitfall").drafts).toHaveLength(0);
  expect(parse(text, quote, true, "pitfall").drafts[0]?.entry.kind).toBe("pitfall");
  expect(statesAction("Annotate exports with `@Public`.", "pitfall", true)).toBe(true);
  for (const bad of ["Decorated with @Omit.", "Annotate fields.", "Decorate everything.", "Decorators are @Omit()."]) {
    expect(statesAction(bad, "pitfall", true)).toBe(false);
  }
});
