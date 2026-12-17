import { isTestFile } from "../file-index/classify.js";

const codeExtension = /\.(?:[cm]?[jt]sx?|pyi?|rs|go|rb|php|java|kt|kts|cs|fs|vb|swift|scala|c|cc|cpp|cxx|h|hh|hpp|m|mm|lua|exs?|erl|hrl|clj[cs]?|cljs|dart|vue|svelte|zig|sol|r|sh|bash|sql|css|scss|less|html|htm|pl|pm|ps1|ml|mli|hs|groovy)$/iu;

export function isProductionPath(path: string): boolean {
  return codeExtension.test(path) && !isTestFile(path)
    && !/(?:^|\/)(?:\.[^/]+|docs?|examples?|fixtures?|testdata|mocks?|benchmarks?|vendor|node_modules|config|configs|scripts|build|dist|generated|__generated__)\//iu.test(path)
    && !/(?:^|\/)(?:[^/]+[._-](?:config|conf|test|spec|mock|gen|generated|min)|(?:config|setup|conftest)|test_[^/]+)\.[^/]+$|_(?:test|gen)\.go$|\.pb\.go$/iu.test(path);
}
