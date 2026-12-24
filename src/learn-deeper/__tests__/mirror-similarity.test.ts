import { describe, expect, it } from "vitest";
import { MIN_TWIN_SIMILARITY, twinSimilarity } from "../mirrors.js";

const page = "Configure the templater with jinja_options and ignore_paths before running sqlfluff lint on the project";

describe("twin similarity", () => {
  it("passes the same content in another form and rejects layers that only share a file name", () => {
    const texts = new Map([
      ["docs/source/setup.rst", page + "\n=====\n.. code-block:: ini"],
      ["docsv/setup.md", "# Setup\n" + page + "\n```ini"],
      ["web/controller/sandbox.go", "func CreateSandbox(ctx *gin.Context) { req := BindRequest(ctx); respond(ctx, service.Create(req)) }"],
      ["web/model/sandbox.go", "type SandboxSpec struct { Image string `json:\"image\"`; Timeout int `json:\"timeout\"` }"],
    ]);
    expect(twinSimilarity([["docs/source/setup.rst", "docsv/setup.md"]], texts)).toBeGreaterThanOrEqual(MIN_TWIN_SIMILARITY);
    expect(twinSimilarity([["web/controller/sandbox.go", "web/model/sandbox.go"]], texts)).toBeLessThan(MIN_TWIN_SIMILARITY);
  });

  it("takes the median over twins and ignores twins that were not read", () => {
    const texts = new Map([["a/1", "alpha beta gamma"], ["b/1", "alpha beta gamma"], ["a/2", "alpha beta gamma"], ["b/2", "delta epsilon zeta"],
      ["a/3", "alpha beta gamma"], ["b/3", "alpha beta gamma"]]);
    expect(twinSimilarity([["a/1", "b/1"], ["a/2", "b/2"], ["a/3", "b/3"], ["a/4", "b/4"]], texts)).toBe(1);
    expect(twinSimilarity([["a/4", "b/4"]], texts)).toBe(0);
  });
});
