// A map of a Go, Java, Ruby or PHP repo indexes nothing and used to report
// that as success. The build already stores those files by extension. The
// sentence is withheld unless they are most of the repo: a few uncovered
// files beside a real map already have their own "Not indexed" line, and
// saying "most" there would be false.

interface CoverageHistogram {
  total: number;
  entries: readonly { extension: string; files: number }[];
  /** The walk stopped early. A language it did see is still named, and the sentence says the count is short. */
  truncated?: boolean;
}

/**
 * Display name for an extension no extractor indexes. Grouped so `.cc` and
 * `.cpp` are one language. `.cs` is not here: C# is indexed, so a C# file is
 * never an uncovered language.
 */
const LANGUAGE: Record<string, string> = {
  ".astro": "Astro",
  ".c": "C",
  ".cc": "C++",
  ".clj": "Clojure",
  ".cljs": "Clojure",
  ".coffee": "CoffeeScript",
  ".cpp": "C++",
  ".cr": "Crystal",
  ".cxx": "C++",
  ".d": "D",
  ".dart": "Dart",
  ".elm": "Elm",
  ".erl": "Erlang",
  ".ex": "Elixir",
  ".exs": "Elixir",
  ".f90": "Fortran",
  ".f95": "Fortran",
  ".go": "Go",
  ".groovy": "Groovy",
  ".hh": "C++",
  ".hpp": "C++",
  ".hrl": "Erlang",
  ".hs": "Haskell",
  ".hxx": "C++",
  ".java": "Java",
  ".jl": "Julia",
  ".kt": "Kotlin",
  ".kts": "Kotlin",
  ".lua": "Lua",
  ".m": "Objective-C",
  ".mm": "Objective-C",
  ".nim": "Nim",
  ".pas": "Pascal",
  ".php": "PHP",
  ".pl": "Perl",
  ".pm": "Perl",
  ".r": "R",
  ".rb": "Ruby",
  ".scala": "Scala",
  ".sol": "Solidity",
  ".svelte": "Svelte",
  ".swift": "Swift",
  ".tcl": "Tcl",
  ".vue": "Vue",
  ".zig": "Zig",
};

function plural(count: number, word: string): string {
  return `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;
}

/** "It doesn't…" after a sentence that already named the map. */
function followOn(sentence: string): string {
  return sentence.replace(/^The code map /u, "It ");
}

/** "doesn't…" after a label that already says "Code map". */
function tail(sentence: string): string {
  return sentence.replace(/^The code map /u, "");
}

const C_IMPL = new Set([".c"]);
const CPP_IMPL = new Set([".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx"]);

/**
 * The language those uncovered files are, when there are more of them than
 * files in the map. A tie names each language (at most three) so one of
 * them is not dropped. Alphabetical, so the words do not depend on walk order.
 * A `.h` file follows the C or C++ implementation beside it. Alone, it is not called C.
 */
function languageName(histogram: CoverageHistogram): string | null {
  const counts = new Map<string, number>();
  let headers = 0, cFiles = 0, cppFiles = 0;
  for (const entry of histogram.entries) {
    if (entry.extension === ".h") { headers += entry.files; continue; }
    if (C_IMPL.has(entry.extension)) cFiles += entry.files;
    if (CPP_IMPL.has(entry.extension)) cppFiles += entry.files;
    const name = LANGUAGE[entry.extension];
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + entry.files);
  }
  if (headers > 0) {
    const add = (name: string) => counts.set(name, (counts.get(name) ?? 0) + headers);
    if (cppFiles > 0 && cFiles === 0) add("C++");
    else if (cFiles > 0 && cppFiles === 0) add("C");
    else if (cppFiles > cFiles) add("C++");
    else if (cFiles > cppFiles) add("C");
    else if (cFiles === 0) add("C or C++");
  }
  if (counts.size === 0) return null;
  let most = 0;
  for (const count of counts.values()) if (count > most) most = count;
  const names = [...counts.keys()].filter(name => counts.get(name) === most).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  const shown = names.slice(0, 3);
  if (shown.length === 1) return shown[0]!;
  if (shown.length === 2) return `${shown[0]} or ${shown[1]}`;
  return `${shown.slice(0, -1).join(", ")}, or ${shown.at(-1)}`;
}

/**
 * The one sentence, or null when the map covers the repo (or uncovered
 * files are not most of it). `mappedFiles` is how many files the map holds,
 * not how many this run happened to re-read.
 */
export function uncoveredCodeMapSentence(mappedFiles: number, histogram: CoverageHistogram | null | undefined): string | null {
  if (!histogram || histogram.total <= mappedFiles) return null;
  const language = languageName(histogram);
  if (!language) return null;
  const early = histogram.truncated ? " The count stopped early, so more files may be missing." : "";
  return `The code map doesn't cover ${language} yet.${early} Agents use search there.`;
}

/** The code-map job's first summary sentence. Later clauses stay with the caller. */
export function composeCodeMapSummary(input: {
  operation: "unchanged" | "refresh" | "rebuild";
  filesIndexed: number;
  nodesCreated: number;
  mappedFiles: number;
  histogram: CoverageHistogram | null | undefined;
}): string {
  const sentence = uncoveredCodeMapSentence(input.mappedFiles, input.histogram);
  // The map holds nothing, so it was not built. "Code map built:" would
  // contradict the sentence. Doctor already says "Code map:" and this tail.
  if (sentence && input.mappedFiles === 0) return `Code map: ${tail(sentence)}`;
  if (input.operation === "unchanged") {
    return sentence ? `The code map was already current. ${followOn(sentence)}` : "The code map was already current";
  }
  const verb = input.operation === "rebuild" ? "built" : "refreshed";
  if (sentence && input.filesIndexed === 0) return `Code map ${verb}: ${tail(sentence)}`;
  const count = `${plural(input.filesIndexed, "file")}, ${plural(input.nodesCreated, "definition")}`;
  return sentence ? `Code map ${verb}: ${count}. ${followOn(sentence)}` : `Code map ${verb}: ${count}`;
}

/** Doctor's fresh-map detail. The state stays fresh: this is not a failure. */
export function composeDoctorCodeMapDetail(freshDetail: string, mappedFiles: number, histogram: CoverageHistogram | null | undefined): string {
  const sentence = uncoveredCodeMapSentence(mappedFiles, histogram);
  if (!sentence) return freshDetail;
  if (mappedFiles === 0) return tail(sentence);
  return `${freshDetail}. ${followOn(sentence)}`;
}

/**
 * The human `mex graph` line. An empty map is replaced, so it does not say
 * "0 files" first. A mixed map keeps its count and adds the sentence.
 * `namedUncovered` means the old extension breakdown would only repeat it.
 */
export function composeGraphCommandLine(line: string, mappedFiles: number, histogram: CoverageHistogram | null | undefined): { line: string; namedUncovered: boolean } {
  const sentence = uncoveredCodeMapSentence(mappedFiles, histogram);
  if (!sentence) return { line, namedUncovered: false };
  if (mappedFiles === 0) return { line: sentence, namedUncovered: true };
  return { line: `${line}${line.endsWith(".") ? " " : ". "}${sentence}`, namedUncovered: true };
}
