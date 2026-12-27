import { expect, it } from "vitest";
import type { JobRow } from "../../record/jobs.js";
import { resultFindings } from "../../repo-start/finish.js";
import { renderFindings } from "../../repo-start/screen.js";
import {
  composeCodeMapSummary, composeDoctorCodeMapDetail, composeGraphCommandLine,
} from "../coverage-line.js";

const go = { total: 4, entries: [{ extension: ".go", files: 4 }] };
const mode = { plain: true, ascii: true, color: false, width: 200 };

function screen(summary: string): string {
  const findings = resultFindings(
    [{ id: "map", kind: "graph-build", state: "done" } as JobRow],
    undefined,
    new Map([["map", summary]]),
  );
  expect(findings).toEqual([{ state: "ok", text: summary }]);
  return renderFindings(findings, mode).join("\n");
}

it("names an uncovered language and keeps a covered map's text", () => {
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 0, nodesCreated: 0, mappedFiles: 0, histogram: go }))
    .toBe("Code map: doesn't cover Go yet. Agents use search there.");
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 2, nodesCreated: 10, mappedFiles: 2, histogram: { total: 8, entries: [{ extension: ".go", files: 8 }] } }))
    .toBe("Code map built: 2 files, 10 definitions. It doesn't cover Go yet. Agents use search there.");
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 1000, nodesCreated: 4210, mappedFiles: 1000, histogram: { total: 5000, entries: [{ extension: ".go", files: 5000 }] } }))
    .toBe("Code map built: 1,000 files, 4,210 definitions. It doesn't cover Go yet. Agents use search there.");
  expect(composeCodeMapSummary({ operation: "refresh", filesIndexed: 2, nodesCreated: 10, mappedFiles: 2, histogram: null }))
    .toBe("Code map refreshed: 2 files, 10 definitions");
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 2, nodesCreated: 10, mappedFiles: 2, histogram: { total: 0, entries: [] } }))
    .toBe("Code map built: 2 files, 10 definitions");
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 2, nodesCreated: 10, mappedFiles: 2, histogram: { total: 1, entries: [{ extension: ".vue", files: 1 }] } }))
    .toBe("Code map built: 2 files, 10 definitions");
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 2, nodesCreated: 10, mappedFiles: 2, histogram: { total: 2, entries: [{ extension: ".go", files: 2 }] } }))
    .toBe("Code map built: 2 files, 10 definitions");
  expect(composeCodeMapSummary({ operation: "unchanged", filesIndexed: 0, nodesCreated: 0, mappedFiles: 2, histogram: null }))
    .toBe("The code map was already current");
  expect(composeCodeMapSummary({ operation: "unchanged", filesIndexed: 0, nodesCreated: 0, mappedFiles: 0, histogram: go }))
    .toBe("Code map: doesn't cover Go yet. Agents use search there.");

  expect(composeDoctorCodeMapDetail("built and fresh", 0, go)).toBe("doesn't cover Go yet. Agents use search there.");
  expect(composeDoctorCodeMapDetail("built and fresh", 2, { total: 8, entries: [{ extension: ".go", files: 8 }] }))
    .toBe("built and fresh. It doesn't cover Go yet. Agents use search there.");
  expect(composeDoctorCodeMapDetail("built and fresh", 2, { total: 0, entries: [] })).toBe("built and fresh");
  expect(composeDoctorCodeMapDetail("built and fresh", 10, { total: 1, entries: [{ extension: ".vue", files: 1 }] })).toBe("built and fresh");

  expect(composeGraphCommandLine("Code graph built: 0 nodes, 0 edges across 0 files in 4ms", 0, go)).toEqual({
    line: "The code map doesn't cover Go yet. Agents use search there.", namedUncovered: true,
  });
  expect(composeGraphCommandLine("Code graph built: 3 nodes, 1 edges across 2 files in 4ms", 2, { total: 8, entries: [{ extension: ".go", files: 8 }] })).toEqual({
    line: "Code graph built: 3 nodes, 1 edges across 2 files in 4ms. The code map doesn't cover Go yet. Agents use search there.",
    namedUncovered: true,
  });
  expect(composeGraphCommandLine("Code graph already fresh; no files indexed (4ms).", 2, null)).toEqual({
    line: "Code graph already fresh; no files indexed (4ms).", namedUncovered: false,
  });
  expect(composeGraphCommandLine("Code graph built: 3 nodes, 1 edges across 2 files in 9ms", 2, { total: 1, entries: [{ extension: ".vue", files: 1 }] }).namedUncovered).toBe(false);
});

it.each([
  [".java", "Java"],
  [".rb", "Ruby"],
  [".php", "PHP"],
  [".kt", "Kotlin"],
] as const)("names %s as %s", (extension, language) => {
  const histogram = { total: 3, entries: [{ extension, files: 3 }] };
  expect(composeDoctorCodeMapDetail("built and fresh", 0, histogram)).toBe(`doesn't cover ${language} yet. Agents use search there.`);
  const summary = composeCodeMapSummary({ operation: "rebuild", filesIndexed: 0, nodesCreated: 0, mappedFiles: 0, histogram });
  expect(summary).toBe(`Code map: doesn't cover ${language} yet. Agents use search there.`);
  expect(summary).not.toContain("built");
  expect(summary).not.toContain("0 files");
  const text = screen(summary);
  expect(text).toBe(`ok Code map: doesn't cover ${language} yet. Agents use search there.`);
  expect(text).not.toContain("built");
  expect(text).not.toContain("0 files");
});

it("names every language when the largest ones tie", () => {
  const histogram = { total: 4, entries: [{ extension: ".java", files: 2 }, { extension: ".go", files: 2 }] };
  expect(composeDoctorCodeMapDetail("built and fresh", 0, histogram)).toBe("doesn't cover Go or Java yet. Agents use search there.");
  const four = { total: 8, entries: [
    { extension: ".php", files: 2 }, { extension: ".java", files: 2 },
    { extension: ".go", files: 2 }, { extension: ".rb", files: 2 },
  ] };
  expect(composeDoctorCodeMapDetail("built and fresh", 0, four)).toBe("doesn't cover Go, Java, or PHP yet. Agents use search there.");
});

it("does not name a language the map already indexes", () => {
  const csharp = { total: 3, entries: [{ extension: ".cs", files: 3 }] };
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 0, nodesCreated: 0, mappedFiles: 0, histogram: csharp }))
    .toBe("Code map built: 0 files, 0 definitions");
  const csharpStopped = { total: 20_000, entries: [{ extension: ".cs", files: 20_000 }], truncated: true };
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 0, nodesCreated: 0, mappedFiles: 0, histogram: csharpStopped }))
    .toBe("Code map built: 0 files, 0 definitions");
  expect(composeDoctorCodeMapDetail("built and fresh", 0, csharpStopped)).toBe("built and fresh");
});

it("names a language when the walk stops early", () => {
  const stopped = { total: 4, entries: [{ extension: ".go", files: 4 }], truncated: true };
  const summary = composeCodeMapSummary({ operation: "rebuild", filesIndexed: 0, nodesCreated: 0, mappedFiles: 0, histogram: stopped });
  expect(summary).toBe("Code map: doesn't cover Go yet. The count stopped early, so more files may be missing. Agents use search there.");
  expect(summary).not.toContain("built");
  expect(summary).not.toContain("0 files");
  expect(summary).not.toContain("built and fresh");
  const doctor = composeDoctorCodeMapDetail("built and fresh", 0, stopped);
  expect(doctor).toBe("doesn't cover Go yet. The count stopped early, so more files may be missing. Agents use search there.");
  expect(doctor).not.toContain("built and fresh");
  const graph = composeGraphCommandLine("Code graph built: 0 nodes, 0 edges across 0 files in 4ms", 0, stopped);
  expect(graph.namedUncovered).toBe(true);
  expect(graph.line).not.toContain("0 files");
  expect(composeDoctorCodeMapDetail("built and fresh", 2, { total: 8, entries: [{ extension: ".go", files: 8 }], truncated: true }))
    .toBe("built and fresh. It doesn't cover Go yet. The count stopped early, so more files may be missing. Agents use search there.");
  const unknown = { total: 4, entries: [], truncated: true };
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 0, nodesCreated: 0, mappedFiles: 0, histogram: unknown }))
    .toBe("Code map built: 0 files, 0 definitions");
  expect(composeDoctorCodeMapDetail("built and fresh", 0, unknown)).toBe("built and fresh");
  expect(composeDoctorCodeMapDetail("built and fresh", 2, { total: 2, entries: [{ extension: ".go", files: 2 }], truncated: true })).toBe("built and fresh");
  expect(composeCodeMapSummary({ operation: "rebuild", filesIndexed: 2, nodesCreated: 10, mappedFiles: 2, histogram: { total: 1, entries: [{ extension: ".vue", files: 1 }], truncated: true } }))
    .toBe("Code map built: 2 files, 10 definitions");
  expect(composeDoctorCodeMapDetail("built and fresh", 10, { total: 1, entries: [{ extension: ".vue", files: 1 }] })).toBe("built and fresh");
});

it("counts a C header with the implementation beside it", () => {
  const cpp = { total: 10, entries: [{ extension: ".h", files: 8 }, { extension: ".cpp", files: 2 }] };
  expect(composeDoctorCodeMapDetail("built and fresh", 0, cpp)).toBe("doesn't cover C++ yet. Agents use search there.");
  expect(composeDoctorCodeMapDetail("built and fresh", 0, cpp)).not.toContain("doesn't cover C yet");
  const c = { total: 10, entries: [{ extension: ".h", files: 8 }, { extension: ".c", files: 2 }] };
  const cLine = composeDoctorCodeMapDetail("built and fresh", 0, c);
  expect(cLine).toBe("doesn't cover C yet. Agents use search there.");
  expect(cLine).not.toContain("C++");
  const headers = composeDoctorCodeMapDetail("built and fresh", 0, { total: 4, entries: [{ extension: ".h", files: 4 }] });
  expect(headers).toBe("doesn't cover C or C++ yet. Agents use search there.");
  expect(headers).not.toBe("doesn't cover C yet. Agents use search there.");
  expect(composeDoctorCodeMapDetail("built and fresh", 0, { total: 6, entries: [
    { extension: ".c", files: 2 }, { extension: ".cpp", files: 2 }, { extension: ".h", files: 2 },
  ] })).toBe("doesn't cover C or C++ yet. Agents use search there.");
});

it("stays an ok line, not an error, and does not say the map is empty", () => {
  const summary = composeCodeMapSummary({ operation: "rebuild", filesIndexed: 0, nodesCreated: 0, mappedFiles: 0, histogram: go });
  const text = screen(summary);
  expect(text).toBe("ok Code map: doesn't cover Go yet. Agents use search there.");
  expect(text.startsWith("ok ")).toBe(true);
  expect(text).not.toContain("built");
  expect(text).not.toContain("!!");
  expect(text).not.toContain("0 files");
  expect(text).not.toContain("0 definitions");
  const mixed = composeCodeMapSummary({ operation: "rebuild", filesIndexed: 2, nodesCreated: 10, mappedFiles: 2, histogram: { total: 8, entries: [{ extension: ".go", files: 8 }] } });
  const mixedText = screen(mixed);
  expect(mixedText.startsWith("ok ")).toBe(true);
  expect(mixedText).toContain("ok Code map built: 2 files, 10 definitions");
  expect(mixedText).toContain("2 files, 10 definitions");
  expect(mixedText).toContain("doesn't cover Go yet");
  expect(mixedText).not.toContain("!!");
  const covered = screen("Code map built: 2 files, 10 definitions");
  expect(covered).toBe("ok Code map built: 2 files, 10 definitions");
  expect(covered).not.toContain("doesn't cover");
  expect(covered).not.toContain("Agents use search");
});
