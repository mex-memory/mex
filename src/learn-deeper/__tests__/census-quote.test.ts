import { expect, it } from "vitest";
import { censusFor, censusQuote, emptyCensus, estimateCensus } from "../harvest/estimate.js";
import type { Candidate } from "../harvest/types.js";
import { candidate, fixtureAt } from "./fixtures/observations.js";

const tree = { paths: () => ["AGENTS.md", ".cursor/rules/review.mdc", "src/queue.ts"] };
const hunk = "const value = '界';\n".repeat(80);

function thread(pull: number, count: number, text: string): Candidate {
  return candidate(pull, text, {
    kind: "review-thread",
    prState: "merged",
    title: "Change " + pull,
    prText: "First description for pull " + pull,
    changedPaths: ["src/queue.ts", "src/retry.ts"],
    lines: Array.from({ length: count }, (_, index) => ({
      id: `p${pull}-${index}`,
      role: "maintainer" as const,
      at: `2026-01-${String((index % 27) + 1).padStart(2, "0")}T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
      text: `${text} ${index}`,
      path: "src/queue.ts",
      hunk,
    })),
  });
}

const kept: Candidate[] = [
  thread(1, 36, "Please keep the retry path stable for callers."),
  candidate(2, "Keep the retry helper.", {
    prState: "merged",
    title: "Retry sockets",
    prText: "Sockets drop on the first failure.",
    lines: [
      { id: "keep", role: "maintainer", at: "2026-02-01T00:00:00.000Z", text: "Keep the retry helper. This is a breaking change.", path: "src/queue.ts", hunk: "retry();\n" },
      { id: "keep", role: "maintainer", at: "2026-02-01T00:00:01.000Z", text: "duplicate should be ignored", path: "src/queue.ts" },
      { id: "thanks", role: "maintainer", at: "2026-02-01T00:00:02.000Z", text: "LGTM", path: "src/queue.ts" },
      { id: "shared", role: "maintainer", at: "2026-02-01T00:00:03.000Z", text: "Share this hunk with the next line.", path: "src/queue.ts", hunk: "const value = '界';\n" },
      { id: "shared-2", role: "maintainer", at: "2026-02-01T00:00:04.000Z", text: "Same code as above, still a rule.", path: "src/queue.ts", hunk: "const value = '界';\n" },
    ],
    context: [
      { id: "ctx", role: "other user", at: "2026-02-01T00:00:05.000Z", text: "I tried the old path and it failed open.", path: "src/queue.ts" },
    ],
  }),
  candidate(8, "Leave the old flag out.", {
    kind: "closed-pr",
    prState: "closed",
    lines: [{ id: "closed-8", role: "maintainer", at: fixtureAt, text: "Leave the old flag out of the next release." }],
  }),
  candidate(40, "The regression came from the retry path.", {
    id: "cause-1", kind: "cause-commit", pull: undefined, prState: undefined,
    lines: [{ id: "cause-line", role: "maintainer", at: fixtureAt, text: "The regression came from the retry path." }],
  }),
  candidate(70, "You must always run the tests. You should never skip them.", {
    id: "doc-1", kind: "doc", path: "docs/contributing.md", pull: undefined, prState: undefined, lines: undefined,
  }),
  candidate(9, "not a rule", {
    prState: "merged",
    lines: [{ id: "other-9", role: "other user", at: fixtureAt, text: "I left a note for later." }],
  }),
];

const overlap: Candidate[] = [
  candidate(2, "Sockets drop on the first failure.", {
    id: "gh:pr-text:2", kind: "pr-text", prState: "merged", title: "Retry sockets",
    prText: "Sockets drop on the first failure.",
    lines: [{ id: "desc-2", role: "maintainer", at: "2026-02-02T00:00:00.000Z", text: "The description says to retry. You must not drop the first failure." }],
  }),
  candidate(9, "Please keep the public retry path.", {
    id: "gh:conversation:later-9", prState: "merged",
    lines: [{ id: "maint-9", role: "maintainer", at: "2026-03-01T00:00:00.000Z", text: "Please keep the public retry path." }],
  }),
  thread(3, 4, "Keep the new pull on its own."),
];

const more: Candidate[] = [
  thread(4, 20, "Keep the following pull in the open batch."),
  candidate(71, "Please keep the examples in the guide.", {
    id: "doc-2", kind: "doc", path: "docs/guide.md", pull: undefined, prState: undefined, lines: undefined,
  }),
];

it.each(["quote", "harvest"] as const)("matches a full census in %s mode as candidates arrive", purpose => {
  expect(emptyCensus()).toEqual(censusFor([], { paths: () => [] }));
  const all = [...kept, ...overlap, ...more];
  for (const agent of ["codex", "claude", "claude-code"] as const) {
    const quote = censusQuote(agent, tree);
    let seen: Candidate[] = [];
    for (const chunk of [kept, overlap, more]) {
      const before = quote.census();
      for (let n = 1; n <= chunk.length; n++) {
        const probe = chunk.slice(0, n);
        expect(quote.total(purpose, probe), `${agent} ${n}`).toBe(estimateCensus(censusFor([...seen, ...probe], tree), agent, purpose).total);
        expect(quote.census(), agent).toEqual(before);
      }
      quote.add(chunk);
      seen = [...seen, ...chunk];
      const full = censusFor(seen, tree);
      expect(quote.census(), agent).toEqual(full);
      expect(quote.total(purpose), agent).toBe(estimateCensus(full, agent, purpose).total);
    }
    expect(quote.length).toBe(seen.length);
    const one = censusQuote(agent, tree);
    const stepped: Candidate[] = [];
    for (const item of all) {
      expect(one.total(purpose, [item]), agent).toBe(estimateCensus(censusFor([...stepped, item], tree), agent, purpose).total);
      one.add([item]);
      stepped.push(item);
      expect(one.census(), agent).toEqual(censusFor(stepped, tree));
    }
    const reversed = [...all].reverse();
    one.align(reversed);
    expect(one.census(), agent).toEqual(censusFor(reversed, tree));
    const rebuilt = censusQuote(agent, tree);
    rebuilt.ensure(seen);
    expect(rebuilt.census(), agent).toEqual(quote.census());
  }
});
