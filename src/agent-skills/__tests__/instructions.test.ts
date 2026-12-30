import { describe, expect, it } from "vitest";
import { MEX_INSTRUCTIONS_END, MEX_INSTRUCTIONS_START } from "../../tool-config.js";
import { planInstructionRewrite } from "../../upgrade/cleanup-plan.js";

const old = `${MEX_INSTRUCTIONS_START}\nOld wiki query, logging and timeline instructions.\n${MEX_INSTRUCTIONS_END}`;

describe("upgrade instruction rewrite", () => {
  it("keeps the historical managed-marker strings", () => {
    expect(MEX_INSTRUCTIONS_START).toBe("<!-- mex-agent:skills:start -->");
    expect(MEX_INSTRUCTIONS_END).toBe("<!-- mex-agent:skills:end -->");
  });

  it("rewrites a managed block and preserves BOM, CRLF and surrounding bytes", () => {
    const prefix = "\uFEFF# User heading\r\n\r\n";
    const suffix = "\r\n\r\nUser footer\r\n";
    const before = `${prefix}${old.replace(/\n/gu, "\r\n")}${suffix}`;
    const plan = planInstructionRewrite(before);

    expect(plan.review).toBe(false);
    expect(plan.after?.startsWith(prefix)).toBe(true);
    expect(plan.after?.endsWith(suffix)).toBe(true);
    expect(plan.after).not.toMatch(/(?<!\r)\n/u);
    expect(plan.after).not.toContain("Old wiki query");
    expect(plan.after).toContain("mex note");
    expect(planInstructionRewrite(plan.after!)).toEqual({ review: false });
  });

  it.each([
    ["start only", `${MEX_INSTRUCTIONS_START}\nbody\n`],
    ["end only", `body\n${MEX_INSTRUCTIONS_END}\n`],
    ["duplicate", `${old}\n${old}\n`],
  ])("requires review for %s markers", (_name, content) => {
    expect(planInstructionRewrite(content)).toEqual({ review: true });
  });

  it("requires review rather than rewriting an oversized previous managed block", () => {
    const content = [
      MEX_INSTRUCTIONS_START,
      "x".repeat(32 * 1024),
      MEX_INSTRUCTIONS_END,
    ].join("\n");
    expect(planInstructionRewrite(content)).toEqual({ review: true });
  });
});
