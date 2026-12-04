import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// MEX's background worker runs without a console. On Windows, a console program it
// starts without windowsHide gets a console window of its own, so a person sees a
// terminal flash open every time MEX runs git in the background.
const LAUNCHERS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);
const root = join(import.meta.dirname, "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(path);
    return /\.ts$/u.test(entry.name) && !/\.(?:test|d)\.ts$/u.test(entry.name) ? [path] : [];
  });
}

function unhidden(file: string): string[] {
  const text = readFileSync(file, "utf8");
  if (!text.includes("child_process")) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  // An options variable: the nearest declaration of that name in an enclosing block.
  const declared = (from: ts.Node, name: string): string => {
    for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
      if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
      for (const statement of scope.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        const found = statement.declarationList.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === name);
        if (found?.initializer) return found.initializer.getText(sf);
      }
    }
    return "";
  };
  const collect = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier.getText(sf).includes("child_process")) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) if (LAUNCHERS.has((element.propertyName ?? element.name).text)) names.add(element.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      if (ts.isCallExpression(init) && init.expression.getText(sf).includes("promisify")
        && init.arguments.some(arg => ts.isIdentifier(arg) && names.has(arg.text))) names.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.has(node.expression.text)) {
      const passed = node.arguments.map(arg => ts.isIdentifier(arg) ? declared(node, arg.text) : arg.getText(sf)).join(" ");
      if (!passed.includes("windowsHide")) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        found.push(`${relative(root, file).split(sep).join("/")}:${line} ${node.expression.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("programs MEX starts", () => {
  it("never open a console window on Windows", () => {
    expect(sources(root).flatMap(unhidden)).toEqual([]);
  });
});
