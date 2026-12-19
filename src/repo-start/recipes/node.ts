import { loadOxc } from "../../file-index/parse-js.js";
import { pointer, record, strings, type Found, type Package, type Purpose, type RepoFiles, type ReviewItem } from "./source.js";

export type Manager = "npm" | "pnpm" | "yarn" | "bun";

/** Script names that mean each purpose, in the order they're preferred. */
export const SCRIPT_PURPOSES: ReadonlyArray<[Purpose, readonly string[]]> = [
  ["test", ["test"]],
  ["build", ["build"]],
  ["lint", ["lint"]],
  ["typecheck", ["typecheck", "type-check", "check-types", "tsc", "types"]],
  ["format", ["format", "fmt"]],
];

const LOCKFILES: ReadonlyArray<[string, Manager]> = [
  ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lockb", "bun"], ["bun.lock", "bun"], ["package-lock.json", "npm"],
];

export interface NodeScan {
  manager: Manager | null;
  packages: Package[];
  found: Found[];
  buildOrder: string[];
  review: ReviewItem[];
}

function managerOf(files: RepoFiles, manifest: Record<string, unknown> | undefined): { manager: Manager | null; lockfiles: string[] } {
  const lockfiles = LOCKFILES.filter(([file]) => files.isFile(file)).map(([file]) => file);
  const declared = typeof manifest?.packageManager === "string" ? manifest.packageManager.split("@")[0] : undefined;
  if (declared === "npm" || declared === "pnpm" || declared === "yarn" || declared === "bun") return { manager: declared, lockfiles };
  const first = LOCKFILES.find(([file]) => lockfiles.includes(file));
  return { manager: first ? first[1] : manifest ? "npm" : null, lockfiles };
}

/** The exact command to run one script, for the root or a workspace package. */
export function scriptCommand(manager: Manager, script: string, pkg: Package | undefined): string {
  if (!pkg || pkg.path === "") return `${manager} run ${script}`;
  switch (manager) {
    case "pnpm": return `pnpm --filter ${pkg.name} run ${script}`;
    case "yarn": return `yarn workspace ${pkg.name} run ${script}`;
    case "bun": return `bun run --filter ${pkg.name} ${script}`;
    default: return `npm run ${script} --workspace ${pkg.path}`;
  }
}

/**
 * The manifest key a workspace command selects its package by, when that is the
 * package's declared name: pnpm, yarn and bun filter by `name`, so a rename leaves
 * the command selecting nothing. npm's `--workspace` names the folder, which the
 * script check's file already pins. `declared` is the manifest's `name` as read now;
 * a name that was only inferred from the folder has no key to check.
 */
export function selectorTarget(manager: Manager | null | undefined, pkg: Package | undefined, declared: unknown): { file: string; pointer: string } | undefined {
  if (!pkg?.path || pkg.kind !== "node" || !manager || manager === "npm" || typeof declared !== "string" || declared !== pkg.name) return undefined;
  return { file: `${pkg.path}/package.json`, pointer: pointer("name") };
}

/** Whether a folder path matches a workspace glob (`**` any depth, `*` one segment). */
export function globMatcher(pattern: string): (path: string) => boolean {
  const clean = pattern.replace(/^\.\//u, "").replace(/\/+$/u, "");
  let source = "";
  for (let i = 0; i < clean.length; i++) {
    const char = clean[i]!;
    if (clean.startsWith("**/", i)) { source += "(?:.*/)?"; i += 2; continue; }
    if (clean.startsWith("/**", i) && i + 3 === clean.length) { source += "(?:/.*)?"; i += 2; continue; }
    if (clean.startsWith("**", i)) { source += ".*"; i += 1; continue; }
    source += char === "*" ? "[^/]*" : char === "?" ? "[^/]" : char.replace(/[.+^$()|[\]{}\\]/gu, "\\$&");
  }
  const regex = new RegExp(`^${source}$`, "u");
  return path => regex.test(path);
}

function workspaceGlobs(files: RepoFiles, manifest: Record<string, unknown>): string[] {
  const declared = Array.isArray(manifest.workspaces) ? strings(manifest.workspaces) : strings(record(manifest.workspaces)?.packages);
  const pnpm = record(files.yaml("pnpm-workspace.yaml"));
  return [...declared, ...strings(pnpm?.packages)];
}

/** Topological order of internal dependencies; only packages that take part. */
export function buildOrder(packages: Array<{ path: string; name: string; deps: string[] }>): string[] {
  const byName = new Map(packages.map(pkg => [pkg.name, pkg]));
  const edges = new Map(packages.map(pkg => [pkg.path, pkg.deps.filter(dep => byName.has(dep) && dep !== pkg.name).map(dep => byName.get(dep)!.path)]));
  const involved = new Set<string>();
  for (const [path, deps] of edges) if (deps.length) { involved.add(path); for (const dep of deps) involved.add(dep); }
  const order: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (path: string) => {
    if (state.get(path) === "done" || state.get(path) === "visiting") return; // a cycle keeps the first order found
    state.set(path, "visiting");
    for (const dep of [...(edges.get(path) ?? [])].sort()) visit(dep);
    state.set(path, "done");
    order.push(path);
  };
  for (const path of [...involved].sort()) visit(path);
  return order;
}

/** Recognize only lists of print/exit commands. A redirect to a file, a
 * substitution, a pipe or an unfamiliar shell construct may do real work. */
export function onlyPrints(body: string): boolean {
  if (!body.trim() || body.length > 4096 || /[$][(]|\x60/u.test(body)) return false;
  const plain = body.replace(/'[^'\n]*'|"(?:[^"\\\n]|\\.)*"/gu, "word").replace(/\s1?>&2(?=\s|;|$)/gu, " ");
  const commands = plain.trim().replace(/;$/u, "").split(/&&|\|\||[;\n]/u);
  return commands.every(command => !/['"\\|&<>#()]/u.test(command)
    && /^(?:echo|printf|true|false|:|exit)(?:\s|$)/u.test(command.trim()));
}

// Optional workspaces sometimes skip a script when their sources aren't
// checked out. Never resolve a symlink or interpret an arbitrary shell path.
const SOURCE_GUARD = /^(?:if\s+)?\[\s+-(?:d|e)\s+(?:\.\/)?(src|source|tests?|specs?|__tests__)\/?\s+\]\s*(?:;\s*then\s+[^;]+;\s*else\s+(.+?)\s*;\s*fi|&&\s*[^|]+\|\|\s*(.+))$/u;

const SOURCE_FOLDER = /^(?:src|source|tests?|specs?|__tests__)$/u;

/** One JavaScript file run with no flags or arguments, inside the package. */
const NODE_FILE = /^node\s+(?:\.\/)?([\w@-][\w@.-]*(?:\/[\w@-][\w@.-]*)*\.[cm]?js)$/u;
const MAX_WRAPPER = 64 << 10;

/** The fields of an ESTree node are read by name, so each is checked on use. */
type Ast = { type: string; [key: string]: unknown };
/** What is known about an expression that has no effect of its own. `path` is
 * relative to the package folder; `name` is a built-in such as `fs.existsSync`. */
type Value =
  | { is: "text"; text: string } | { is: "path"; path: string[] } | { is: "bool"; value: boolean }
  | { is: "name"; name: string } | { is: "plain" };
type Scope = Map<string, Value>;

const PLAIN: Value = { is: "plain" };
const BUILT_INS = new Set(["process", "console", "require", "URL", "Error"]);

function ast(value: unknown): Ast | undefined {
  return value && typeof value === "object" && typeof (value as Ast).type === "string" ? value as Ast : undefined;
}
function asts(value: unknown): Ast[] { return Array.isArray(value) ? value.flatMap(item => ast(item) ?? []) : []; }

/** Steps from one folder to a literal relative path, or undefined once it leaves the package. */
function step(from: string[], text: string): string[] | undefined {
  if (/^\/|[\\:]/u.test(text)) return undefined;
  const path = [...from];
  for (const part of text.split("/")) {
    if (part === "..") { if (path.pop() === undefined) return undefined; }
    else if (part && part !== ".") path.push(part);
  }
  return path;
}

/** Loading a package is taken to have no effect; a repository file may do work when loaded. */
function moduleValue(source: unknown): Value | undefined {
  if (typeof source !== "string") return undefined;
  const name = source.replace(/^node:/u, "");
  if (name === "fs" || name === "path" || name === "url") return { is: "name", name };
  return /^[./#]/u.test(name) && !name.endsWith(".json") ? undefined : PLAIN;
}

/**
 * Reads, and never runs, a wrapper's top-level statements with the source
 * folders as they are now. Only a few effect-free forms are understood; anything
 * else counts as work, so a script that can't be read this way stays recommended.
 */
class WrapperReader {
  /** A source folder the wrapper looks for isn't there. */
  missing = false;
  private stopped = false;
  constructor(private readonly file: string[], private readonly provisioned: (folder: string) => boolean) {}

  /** Whether these statements finish without doing any work. */
  idle(statements: Ast[], scope: Scope, nested = false): boolean {
    // Imports and functions are bound before the first statement runs. An
    // export can load another file then too, even when an exit comes first.
    for (const statement of statements) {
      if (statement.type.startsWith("Export")) return false;
      if (statement.type === "ImportDeclaration" && !this.bindImport(statement, scope)) return false;
      if (statement.type === "FunctionDeclaration") scope.set(String(ast(statement.id)?.name), PLAIN);
    }
    for (const statement of statements) {
      if (this.stopped) return true;
      if (!this.idleStatement(statement, scope, nested)) return false;
    }
    return true;
  }

  private idleStatement(statement: Ast, scope: Scope, nested: boolean): boolean {
    switch (statement.type) {
      case "ImportDeclaration": case "FunctionDeclaration": case "EmptyStatement": return true;
      case "ClassDeclaration":
        scope.set(String(ast(statement.id)?.name), PLAIN);
        return this.inertClass(statement);
      case "VariableDeclaration":
        // A nested `var` would escape the block's scope.
        if (statement.kind !== "const" && statement.kind !== "let" && (nested || statement.kind !== "var")) return false;
        return asts(statement.declarations).every(item => {
          const value = item.init ? this.evaluate(item.init, scope) : PLAIN;
          return !!value && this.bind(ast(item.id), value, scope);
        });
      case "ExpressionStatement": return !!this.evaluate(statement.expression, scope);
      case "BlockStatement": return this.idle(asts(statement.body), new Map(scope), true);
      case "IfStatement": {
        const test = this.evaluate(statement.test, scope);
        if (test?.is !== "bool") return false;
        const branch = ast(test.value ? statement.consequent : statement.alternate);
        return !branch || this.idle([branch], new Map(scope), true);
      }
      case "ReturnStatement": case "ThrowStatement":
        if (statement.argument && !this.evaluate(statement.argument, scope)) return false;
        this.stopped = true;
        return true;
      default: return false;
    }
  }

  private bindImport(statement: Ast, scope: Scope): boolean {
    const value = moduleValue(ast(statement.source)?.value);
    const names = asts(statement.specifiers);
    // `import "x"` is written for what loading it does.
    if (!value || !names.length) return false;
    for (const item of names) {
      const imported = ast(item.imported);
      const member = item.type === "ImportSpecifier" ? String(imported?.name ?? imported?.value) : "default";
      scope.set(String(ast(item.local)?.name), member === "default" ? value : this.member(value, member));
    }
    return true;
  }

  private bind(target: Ast | undefined, value: Value, scope: Scope): boolean {
    if (target?.type === "Identifier") { scope.set(String(target.name), value); return true; }
    if (target?.type !== "ObjectPattern") return false;
    return asts(target.properties).every(item => {
      const key = ast(item.key);
      return item.type === "Property" && !item.computed && key?.type === "Identifier"
        && ast(item.value)?.type === "Identifier" && this.bind(ast(item.value), this.member(value, String(key.name)), scope);
    });
  }

  private inertClass(node: Ast): boolean {
    const parent = ast(node.superClass);
    return (!parent || parent.type === "Identifier") && !asts(node.decorators).length && asts(ast(node.body)?.body).every(member =>
      !member.computed && !asts(member.decorators).length
      && (member.type === "MethodDefinition" || (member.type === "PropertyDefinition" && !member.static)));
  }

  private member(object: Value, property: string): Value {
    if (object.is !== "name") return PLAIN;
    const name = `${object.name}.${property}`;
    if (name === "import.meta.filename") return { is: "path", path: this.file };
    if (name === "import.meta.dirname") return { is: "path", path: this.file.slice(0, -1) };
    return { is: "name", name };
  }

  /** The value of an expression, or undefined when evaluating it may do work. */
  private evaluate(input: unknown, scope: Scope): Value | undefined {
    const node = ast(input);
    if (!node) return undefined;
    switch (node.type) {
      case "Literal":
        return typeof node.value === "string" ? { is: "text", text: node.value }
          : typeof node.value === "boolean" ? { is: "bool", value: node.value } : PLAIN;
      case "TemplateLiteral": {
        const parts = asts(node.expressions);
        if (!parts.every(part => this.evaluate(part, scope))) return undefined;
        const text = (asts(node.quasis)[0]?.value as { cooked?: unknown } | undefined)?.cooked;
        return !parts.length && typeof text === "string" ? { is: "text", text } : PLAIN;
      }
      case "Identifier": {
        const name = String(node.name);
        const bound = scope.get(name);
        if (bound) return bound;
        if (name === "__filename") return { is: "path", path: this.file };
        if (name === "__dirname") return { is: "path", path: this.file.slice(0, -1) };
        return BUILT_INS.has(name) ? { is: "name", name } : PLAIN;
      }
      case "MetaProperty": return { is: "name", name: `${String(ast(node.meta)?.name)}.${String(ast(node.property)?.name)}` };
      case "FunctionExpression": case "ArrowFunctionExpression": return PLAIN;
      case "MemberExpression": {
        const object = this.evaluate(node.object, scope);
        if (!object) return undefined;
        if (node.computed) return this.evaluate(node.property, scope) && PLAIN;
        return this.member(object, String(ast(node.property)?.name));
      }
      case "ArrayExpression": return asts(node.elements).every(item => this.evaluate(item, scope)) ? PLAIN : undefined;
      case "ObjectExpression":
        return asts(node.properties).every(item => item.type === "Property"
          && (!item.computed || this.evaluate(item.key, scope)) && this.evaluate(item.value, scope)) ? PLAIN : undefined;
      case "UnaryExpression": {
        const value = node.operator === "delete" ? undefined : this.evaluate(node.argument, scope);
        return value?.is === "bool" && node.operator === "!" ? { is: "bool", value: !value.value } : value && PLAIN;
      }
      case "BinaryExpression": return this.evaluate(node.left, scope) && this.evaluate(node.right, scope) && PLAIN;
      case "LogicalExpression": {
        const left = this.evaluate(node.left, scope);
        if (left?.is === "bool" && node.operator !== "??") return left.value === (node.operator === "&&") ? this.evaluate(node.right, scope) : left;
        const right = left && this.evaluate(node.right, scope);
        // The right side may not run, so an exit there decides nothing.
        return right && !this.stopped ? PLAIN : undefined;
      }
      case "ConditionalExpression": {
        const test = this.evaluate(node.test, scope);
        return test?.is === "bool" ? this.evaluate(test.value ? node.consequent : node.alternate, scope) : undefined;
      }
      case "AwaitExpression": return this.evaluate(node.argument, scope);
      case "CallExpression": case "NewExpression": {
        const callee = this.evaluate(node.callee, scope);
        if (callee?.is !== "name" || node.optional) return undefined;
        const args: Value[] = [];
        for (const item of asts(node.arguments)) {
          const value = this.evaluate(item, scope);
          if (!value) return undefined;
          args.push(value);
        }
        return this.call(node.type === "NewExpression" ? `new ${callee.name}` : callee.name, args);
      }
      default: return undefined;
    }
  }

  private call(name: string, args: Value[]): Value | undefined {
    const [first, second] = args;
    const located = (path: string[] | undefined): Value => path ? { is: "path", path } : PLAIN;
    switch (name) {
      case "fs.existsSync": {
        // A script runs in its package's folder, so a relative path starts there.
        const path = first?.is === "path" ? first.path : first?.is === "text" ? step([], first.text) : undefined;
        // Other paths, such as build output, come and go: they decide nothing.
        if (path?.length !== 1 || !SOURCE_FOLDER.test(path[0]!)) return PLAIN;
        const value = this.provisioned(path[0]!);
        if (!value) this.missing = true;
        return { is: "bool", value };
      }
      case "path.join":
        if (args.length && args.every(arg => arg.is === "text")) return { is: "text", text: args.map(arg => arg.text).filter(Boolean).join("/") };
        if (first?.is !== "path") return PLAIN;
        // Unlike resolve, join keeps going from the first folder when a part starts with "/".
        return located(args.slice(1).reduce<string[] | undefined>(
          (path, arg) => path && arg.is === "text" ? step(path, arg.text.replace(/^\/+/u, "")) : undefined, first.path));
      case "path.resolve": {
        let path: string[] | undefined = [];
        for (const arg of args) path = arg.is === "path" ? arg.path : arg.is === "text" && path ? step(path, arg.text) : undefined;
        return located(path);
      }
      case "path.dirname": return first?.is === "path" && first.path.length ? located(first.path.slice(0, -1)) : PLAIN;
      case "url.fileURLToPath":
        return first?.is === "path" ? first : first?.is === "name" && first.name === "import.meta.url" ? located(this.file) : PLAIN;
      case "new URL": case "new url.URL":
        return first?.is === "text" && !/[%?#]/u.test(first.text) && second?.is === "name" && second.name === "import.meta.url"
          ? located(step(this.file.slice(0, -1), first.text)) : PLAIN;
      case "process.cwd": return located([]);
      case "process.exit": this.stopped = true; return PLAIN;
      case "require": return first?.is === "text" ? moduleValue(first.text) : undefined;
      case "new Error":
      case "console.log": case "console.info": case "console.warn": case "console.error": case "console.debug": return PLAIN;
      default: return undefined;
    }
  }
}

/** Whether `node <file>` would do nothing because a source folder isn't checked out. */
function skipsWithoutSources(body: string, files: RepoFiles, folder: string): boolean {
  const script = NODE_FILE.exec(body)?.[1];
  if (!script) return false;
  const inPackage = (path: string) => folder ? `${folder}/${path}` : path;
  const path = script.split("/");
  if (path.slice(0, -1).some((_, index) => !files.isDirectory(inPackage(path.slice(0, index + 1).join("/"))))) return false;
  const source = files.read(inPackage(script));
  // Most scripts never look for a file; don't load the parser for those.
  if (!source || source.length > MAX_WRAPPER || !source.includes("existsSync")) return false;
  try {
    const sourceType = script.endsWith(".mjs") ? "module" : script.endsWith(".cjs") ? "commonjs" : "unambiguous";
    const parsed = loadOxc()?.parseSync(script, source, { preserveParens: false, lang: "js", sourceType });
    if (!parsed || parsed.errors.length) return false;
    const reader = new WrapperReader(path, name => files.isDirectory(inPackage(name)));
    return reader.idle(asts(parsed.program.body), new Map()) && reader.missing;
  } catch { return false; }
}

/** Clearing old output before or after a script isn't the script's own work. */
function onlyCleans(body: string): boolean {
  return body.length <= 4096 && body.split("&&").every(command =>
    /^(?:(?:npx\s+)?(?:rimraf|del-cli)|(?:shx\s+)?rm)(?:\s+[\w@./*"'-]+)+$/u.test(command.trim()));
}

function doesWork(scripts: Record<string, unknown>, name: string, files: RepoFiles, folder: string): boolean {
  const text = (key: string) => typeof scripts[key] === "string" ? (scripts[key] as string).trim() : "";
  if (name === "test" && /^(?:vitest|jest)\s+(?:run\s+)?--passWithNoTests(?:=true)?$/u.test(text(name))) return false;
  return !!text(name) && [`pre${name}`, name, `post${name}`].some(key => {
    const body = text(key);
    if (!body || onlyPrints(body) || (key !== name && onlyCleans(body))) return false;
    const skip = body.length <= 4096 && SOURCE_GUARD.exec(body);
    if (skip && onlyPrints(skip[2] ?? skip[3]!)) return files.isDirectory(folder ? folder + "/" + skip[1] : skip[1]!);
    return !skipsWithoutSources(body, files, folder);
  });
}

export function readNode(files: RepoFiles): NodeScan {
  const root = files.json("package.json");
  const { manager, lockfiles } = managerOf(files, root);
  const review: ReviewItem[] = [];
  if (lockfiles.length > 1) {
    review.push({ kind: "two-lockfiles", paths: lockfiles, message: `Two package managers' lockfiles: ${lockfiles.join(" and ")}` });
  }
  if (!root || !manager) return { manager, packages: [], found: [], buildOrder: [], review };

  const manifests: Array<{ path: string; manifest: Record<string, unknown> }> = [{ path: "", manifest: root }];
  const globs = workspaceGlobs(files, root);
  // Negations filter what the other patterns found; they are never walked.
  const excluded = globs.filter(glob => glob.startsWith("!")).map(glob => globMatcher(glob.slice(1)));
  for (const glob of globs.filter(glob => !glob.startsWith("!"))) {
    for (const path of files.glob(glob)) {
      if (path === "" || manifests.some(item => item.path === path) || excluded.some(matches => matches(path))) continue;
      const manifest = files.json(`${path}/package.json`);
      if (manifest) manifests.push({ path, manifest });
    }
  }
  const kept = manifests;
  const packages: Package[] = kept.map(({ path, manifest }) => ({
    path, kind: "node", name: typeof manifest.name === "string" && manifest.name ? manifest.name : path || "(root)",
  }));

  const found: Found[] = [];
  for (const [index, { path, manifest }] of kept.entries()) {
    const scripts = record(manifest.scripts);
    if (!scripts) continue;
    const file = path ? `${path}/package.json` : "package.json";
    for (const [purpose, names] of SCRIPT_PURPOSES) {
      // `echo 'no tests'` is a placeholder, not a test command to recommend.
      const script = names.find(name => doesWork(scripts, name, files, path));
      if (!script) continue;
      const command = scriptCommand(manager, script, packages[index]);
      const at = pointer("scripts", script);
      const selector = selectorTarget(manager, packages[index], manifest.name);
      found.push({
        purpose, package: path, command, source: "config", local: "yes", origin: { file, pointer: at },
        match: `script:${path}:${script}`,
        checks: [
          { kind: "command", role: "complete", target: { run: command, file, pointer: at, checkScript: true } },
          ...(selector ? [{ kind: "key" as const, role: "supporting" as const, target: selector }] : []),
        ],
      });
    }
  }

  const deps = (manifest: Record<string, unknown>) => ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
    .flatMap(field => Object.keys(record(manifest[field]) ?? {}));
  const order = buildOrder(kept.map(({ path, manifest }, index) => ({ path, name: packages[index]!.name, deps: deps(manifest) })));
  return { manager, packages, found, buildOrder: order, review };
}
