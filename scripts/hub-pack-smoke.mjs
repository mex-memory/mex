import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createBenchmarkEnvironment } from "./release-benchmark/environment.mjs";
import {
  removeFixtureRoot,
  trackChildClose,
  waitForChildClose,
} from "../test/fixture-home-cleanup.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OFFICIAL_SKILLS = ["mex-statechart"];
const RETIRED_SKILLS = ["mex-inbox", "mex-relay"];
const CURRENT_PACKED_WORKERS = [
  "dist/file-index-worker.js",
  "dist/hub-worker.js",
  "dist/knowledge-read-worker.js",
  "dist/knowledge-write-worker.js",
  "dist/knowledge-rules-worker.js",
  "dist/record-backup-worker.js",
  "dist/review-worker.js",
];
const CURRENT_PACKED_ASSETS = [
  "dist/cli.js",
  "dist/index.js",
  "dist/background-runtime.js",
  "dist/folders-place.js",
  "dist/knowledge-search.js",
  "skills/mex-statechart/SKILL.md",
  "skills/mex-statechart/scripts/runtime.mjs",
  ...CURRENT_PACKED_WORKERS,
];
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  throw new Error("The packed Hub smoke must run through npm so its CLI entry is known.");
}
const work = mkdtempSync(join(tmpdir(), "mex-hub-pack-smoke-"));
const smokeEnv = createBenchmarkEnvironment(work);
// In-process graph lookups resolve the record directory used by the smoke CLI.
const graphLocationOptions = { home: join(smokeEnv.MEX_HOME, ".mex") };
// Reuse npm's configured cache (setup-node restores it in CI). The consumer
// projects and node_modules remain fresh; cached registry tarballs do not carry
// project state. Prefer cached metadata while allowing uncached dependencies.
const npmCache = runNpm(["config", "get", "cache"], root).trim();
let retainWorkspace = false;
let child;

try {
  const packOutput = runNpm([
    "pack",
    "--json",
    "--cache",
    npmCache,
    "--pack-destination",
    work,
  ], root);
  const packResult = parsePackResult(packOutput);
  const tarball = join(work, basename(packResult.filename));
  verifyPackedSkillTrees(packResult);
  verifyPackedRetirement(packResult);
  const project = join(work, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "package.json"), "{\n  \"private\": true\n}\n");
  writeFileSync(join(project, ".gitignore"), "node_modules/\n");
  writeFileSync(join(project, "CLAUDE.md"), "# Consumer Claude instructions\n\nKeep this line byte-for-byte.\n");
  writeFileSync(join(project, "AGENTS.md"), "# Consumer Codex instructions\n\nKeep this line byte-for-byte.\n");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "packed.ts"), "export function packedService(input: number): number {\n  return input * 2;\n}\n");
  run("git", ["init", "--quiet"], project);
  run("git", ["config", "user.name", "Packed Ada"], project);
  run("git", ["config", "user.email", "packed@example.test"], project);
  run("git", ["add", ".gitignore", "package.json", "CLAUDE.md", "AGENTS.md", "src"], project);
  run("git", ["commit", "--quiet", "-m", "test fixture"], project);
  const beforeInstallAgentSurfaces = snapshotAgentSurfaces(project);
  runNpm([
    "install",
    tarball,
    "--no-audit",
    "--no-fund",
    "--omit=dev",
    "--prefer-offline",
    "--cache",
    npmCache,
  ], project);
  if (
    JSON.stringify(snapshotAgentSurfaces(project)) !== JSON.stringify(beforeInstallAgentSurfaces)
    || [".claude", ".agents"].some((clientRoot) => OFFICIAL_SKILLS.some((skill) => (
      existsSync(join(project, clientRoot, "skills", skill))
    )))
  ) {
    throw new Error("Plain npm install mutated project skills or root agent instructions.");
  }

  const installed = join(project, "node_modules", "mex-agent");
  const installedPackageVersion = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version;
  if (installedPackageVersion !== packResult.version) {
    throw new Error("The installed package version did not match the npm pack result.");
  }
  verifyInstalledPackageSkillTrees(installed);
  verifyInstalledRetirement(installed);
  assert(!existsSync(join(installed, "dist", "hub-legacy")), "The packed package still ships the 0.8 Hub.");
  const declaration = readFileSync(join(installed, "dist", "index.d.ts"), "utf8");
  if (/StatechartArtifact|DiagramRepository|Hub(?:Job|Api|Session|Capabilities|Activity|Wiki)|runHubCommand|TeamRelay|RelayHandoff/.test(declaration)) {
    throw new Error("Private Hub or Relay declarations leaked through the package root.");
  }

  const cli = join(installed, "dist", "cli.js");
  const cliHelp = run(process.execPath, [cli, "--help"], project);
  if (/^\s*(?:skills|status)\s+/mu.test(cliHelp)) throw new Error("The packed help exposed a removed command.");

  const assets = verifyPackedHubAssets(installed, packResult);
  const foregroundHome = join(work, "foreground-home");
  const backgroundHome = join(work, "background-home");
  run(process.execPath, [cli, "index", "status", "--json"], project, { ...smokeEnv, MEX_HOME: foregroundHome });
  const beforeMachineReads = snapshotProtectedProjectState(project);
  await verifyForegroundHub({ cli, project, home: foregroundHome, assets, version: installedPackageVersion });
  await verifyBackgroundHub({ cli, project: work, home: backgroundHome, version: installedPackageVersion });
  assert(
    JSON.stringify(snapshotProtectedProjectState(project)) === JSON.stringify(beforeMachineReads),
    "The packaged MEX dashboard mutated protected project state.",
  );

  process.stdout.write("Packed MEX dashboard and official agent-skills smoke test passed.\n");
} finally {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  if (child) await waitForChildClose(child);
  if (retainWorkspace || process.env.MEX_KEEP_SMOKE_WORK === "1") {
    process.stdout.write(`Retained packed smoke workspace: ${work}\n`);
  } else {
    await removeFixtureRoot(work);
  }
}

function parsePackResult(output) {
  let parsed;
  const trimmed = output.trim();
  const jsonStart = trimmed.lastIndexOf("\n[");
  const candidate = jsonStart === -1 ? trimmed : trimmed.slice(jsonStart + 1);
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    throw new Error("npm pack --json did not emit strict JSON.", { cause: error });
  }
  const result = Array.isArray(parsed) ? parsed[0] : parsed;
  if (
    !result
    || typeof result.filename !== "string"
    || result.filename.length === 0
    || typeof result.version !== "string"
    || !Array.isArray(result.files)
  ) {
    throw new Error("npm pack --json omitted its filename, version, or file inventory.");
  }
  return result;
}

function packedPaths(packResult) {
  return new Set(packResult.files.map((file) => file?.path).filter((path) => (
    typeof path === "string"
  )));
}

function verifyPackedRetirement(packResult) {
  const packedFiles = packedPaths(packResult);
  for (const path of packedFiles) {
    if (path === "templates" || path.startsWith("templates/")) {
      throw new Error("The npm pack tarball still ships templates/.");
    }
    if (RETIRED_SKILLS.some((skill) => path === `skills/${skill}` || path.startsWith(`skills/${skill}/`))) {
      throw new Error(`The npm pack tarball still ships the retired ${path} skill tree.`);
    }
  }
  for (const path of packedFiles) {
    if (/(?:^|\/)[^/]*worker[^/]*\.js$/u.test(path) && !CURRENT_PACKED_WORKERS.includes(path)) {
      throw new Error(`The npm pack tarball still ships retired worker ${path}.`);
    }
  }
  for (const path of CURRENT_PACKED_ASSETS) {
    if (!packedFiles.has(path)) {
      throw new Error(`The npm pack tarball omitted current asset ${path}.`);
    }
  }
}

function verifyInstalledRetirement(installed) {
  assert(!existsSync(join(installed, "templates")), "The installed package still ships templates/.");
  for (const skill of RETIRED_SKILLS) {
    assert(!existsSync(join(installed, "skills", skill)), `The installed package still ships the retired ${skill} skill tree.`);
  }
  for (const path of CURRENT_PACKED_ASSETS) {
    const absolute = join(installed, path);
    assert(existsSync(absolute), `The installed package omitted ${path}.`);
    const asset = lstatSync(absolute);
    assert(asset.isFile() && asset.size > 0, `The installed ${path} is not a nonempty regular file.`);
  }
}

function verifyPackedSkillTrees(packResult) {
  const packedFiles = packedPaths(packResult);
  for (const skill of OFFICIAL_SKILLS) {
    const source = join(root, "skills", skill);
    const sourceFiles = collectTreeFiles(source);
    const expected = sourceFiles.map((file) => `skills/${skill}/${file.path}`);
    const actual = [...packedFiles]
      .filter((path) => path.startsWith(`skills/${skill}/`))
      .sort((left, right) => left.localeCompare(right, "en"));
    expected.sort((left, right) => left.localeCompare(right, "en"));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`The npm pack tarball did not contain the complete ${skill} tree.`);
    }
    for (const required of ["SKILL.md", "agents/openai.yaml"]) {
      if (!sourceFiles.some((file) => file.path === required)) {
        throw new Error(`The canonical ${skill} source omitted ${required}.`);
      }
    }
    if (!sourceFiles.some((file) => file.path.startsWith("references/"))) {
      throw new Error(`The canonical ${skill} source omitted its progressive references.`);
    }
  }
}

function verifyInstalledPackageSkillTrees(installed) {
  for (const skill of OFFICIAL_SKILLS) {
    assertTreesEqual(
      join(root, "skills", skill),
      join(installed, "skills", skill),
      `installed package ${skill}`,
    );
  }
}

function assertTreesEqual(source, destination, label, { ignoredDestinationFiles = new Set() } = {}) {
  const sourceFiles = collectTreeFiles(source);
  const destinationFiles = collectTreeFiles(destination).filter((file) => (
    !ignoredDestinationFiles.has(file.path)
  ));
  const sourcePaths = sourceFiles.map((file) => file.path);
  const destinationPaths = destinationFiles.map((file) => file.path);
  if (JSON.stringify(destinationPaths) !== JSON.stringify(sourcePaths)) {
    throw new Error(`The ${label} file inventory did not match its packaged source.`);
  }
  for (let index = 0; index < sourceFiles.length; index += 1) {
    if (!sourceFiles[index].bytes.equals(destinationFiles[index].bytes)) {
      throw new Error(`The ${label} changed ${sourceFiles[index].path} while copying it.`);
    }
  }
}

function collectTreeFiles(directory, relativeRoot = "") {
  if (!existsSync(directory)) throw new Error(`Expected directory is missing: ${directory}`);
  const result = [];
  for (const name of readdirSync(directory).sort((left, right) => left.localeCompare(right, "en"))) {
    const absolute = join(directory, name);
    const relativePath = relativeRoot.length === 0 ? name : `${relativeRoot}/${name}`;
    const stats = lstatSync(absolute);
    if (stats.isSymbolicLink()) {
      throw new Error(`Packaged and managed skill trees must not contain symlinks: ${absolute}`);
    }
    if (stats.isDirectory()) {
      result.push(...collectTreeFiles(absolute, relativePath));
      continue;
    }
    if (!stats.isFile()) {
      throw new Error(`Packaged and managed skill trees must contain regular files: ${absolute}`);
    }
    result.push({ path: relativePath, bytes: readFileSync(absolute) });
  }
  return result;
}

function snapshotAgentSurfaces(project) {
  const files = [];
  for (const path of [
    join(project, "CLAUDE.md"),
    join(project, "AGENTS.md"),
    join(project, ".claude"),
    join(project, ".agents"),
    join(project, ".mex"),
  ]) {
    collectSnapshotFiles(project, path, files);
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return files;
}

function snapshotProtectedProjectState(
  project,
  {
    includeRuntimeState = true,
    includeGraphIndex = includeRuntimeState,
    includeWikiIndex = true,
  } = {},
) {
  const status = run("git", [
    "--no-optional-locks",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ], project);
  const candidates = [
    join(project, ".mex", "events"),
    join(project, ".mex", "team"),
    join(project, ".mex", "context"),
    join(project, ".mex", "excluded"),
    join(project, ".mex", "topics"),
    join(project, ".mex", "ROUTER.md"),
    join(project, ".mex", "config.json"),
    join(project, "src"),
  ];
  if (includeRuntimeState) {
    const localRoot = join(project, ".mex", "local");
    if (existsSync(localRoot)) {
      for (const name of readdirSync(localRoot)) {
        if (name.startsWith("team.db")) candidates.push(join(localRoot, name));
      }
    }
  }
  for (const name of existsSync(join(project, ".mex")) ? readdirSync(join(project, ".mex")) : []) {
    if (
      (includeWikiIndex && name.startsWith("wiki.db"))
      || (includeGraphIndex && name.startsWith("graph.db"))
    ) {
      candidates.push(join(project, ".mex", name));
    }
  }
  candidates.push(
    join(project, ".git", "HEAD"),
    join(project, ".git", "index"),
    join(project, ".git", "refs", "heads"),
  );

  const files = [];
  for (const candidate of candidates) collectSnapshotFiles(project, candidate, files);
  files.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return {
    files,
    status,
  };
}

function collectSnapshotFiles(project, path, files) {
  if (!existsSync(path)) return;
  const stats = statSync(path, { bigint: true });
  if (stats.isDirectory()) {
    for (const name of readdirSync(path)) collectSnapshotFiles(project, join(path, name), files);
    return;
  }
  if (!stats.isFile()) return;
  files.push({
    path: path.slice(project.length + 1),
    bytes: readFileSync(path).toString("base64"),
    mtimeNs: stats.mtimeNs.toString(),
  });
}

function run(command, args, cwd, env = smokeEnv) {
  const result = spawnSync(command, args, {
    cwd, env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) {
    throw new Error(
      `${command} ${args.join(" ")} could not start: ${result.error.message}`,
      { cause: result.error },
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed with exit ${String(result.status)}`
      + `${result.signal === null ? "" : ` (signal ${result.signal})`}:\n`
      + `${result.stderr || result.stdout || "The command produced no output."}`,
    );
  }
  return result.stdout;
}

function runNpm(args, cwd) {
  return run(process.execPath, [npmCli, ...args], cwd);
}

function verifyPackedHubAssets(installed, packResult) {
  const hubRoot = join(installed, "dist", "hub");
  const files = new Map(collectTreeFiles(hubRoot).map(({ path, bytes }) => [path, bytes]));
  const packedPaths = new Set(packResult.files.map(({ path }) => path));
  for (const name of ["hub-worker", "background-runtime", "folders-place", "knowledge-read-worker",
    "knowledge-write-worker", "knowledge-search", "review-worker", "knowledge-rules-worker"]) {
    const path = `dist/${name}.js`;
    assert(packedPaths.has(path), `The tarball omitted ${path}.`);
    const worker = lstatSync(join(installed, path));
    assert(worker.isFile() && worker.size > 0, `The installed ${path} is not a nonempty regular file.`);
  }
  for (const file of ["index.html", ".vite/manifest.json"]) {
    assert(files.get(file)?.length > 0 && packedPaths.has(`dist/hub/${file}`), `The packed Hub omitted ${file}.`);
  }
  const manifest = JSON.parse(files.get(".vite/manifest.json").toString("utf8"));
  assert(manifest["index.html"]?.isEntry === true, "The packed Hub has no application entry.");
  const hashedFiles = new Map();
  for (const entry of Object.values(manifest)) {
    for (const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]) {
      assert(files.get(file)?.length > 0 && packedPaths.has(`dist/hub/${file}`), `The packed Hub omitted manifest asset ${file}.`);
      hashedFiles.set(`/${file}`, files.get(file));
    }
  }
  return { html: files.get("index.html"), hashedFiles };
}

async function verifyForegroundHub({ cli, project, home, assets, version }) {
  const port = await freePort();
  const child = startPackagedHub(cli, project, home, ["--foreground", "--no-open", "--port", String(port)]);
  try {
    const link = await readMachineBootstrapUrl(child);
    assert.equal(link.origin, `http://127.0.0.1:${port}`, "The Hub did not bind the chosen loopback port.");
    const { origin } = link;
    const hello = await verifyHello(origin, "terminal", version);
    assertBound(home, { port, pid: child.pid, version, homeId: hello.homeId, mode: "terminal" });

    const readSession = (headers) => localFetch(origin, "/api/v1/session", { headers });
    const readProjects = (headers) => localFetch(origin, "/api/v1/projects", { headers });
    assert.equal((await readSession()).status, 401, "The session read must require a cookie.");
    assert.equal((await readProjects()).status, 401, "The projects read must require a cookie.");
    const token = new URLSearchParams(link.hash.slice(1)).get("token");
    assert(/^[A-Za-z0-9_-]{43}$/u.test(token ?? ""), "The packaged Hub omitted its sign-in token.");
    const exchange = () => localFetch(origin, "/api/v1/session/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ token }),
    });
    const bootstrap = await exchange();
    assert.equal(bootstrap.status, 201, "The bootstrap exchange failed.");
    const setCookie = bootstrap.headers.get("set-cookie");
    assert(setCookie?.startsWith("mex_hub_"), "The bootstrap exchange did not set a Hub cookie.");
    for (const attribute of ["HttpOnly", "SameSite=Strict", "Path=/api/v1"]) {
      assert(setCookie.split(/;\s*/u).includes(attribute), `The Hub cookie omitted ${attribute}.`);
    }
    const { csrfToken, expiresAt } = await bootstrap.json();
    const headers = { cookie: setCookie.split(";", 1)[0] };
    assert.equal((await exchange()).status, 401, "The bootstrap token was accepted twice.");
    const session = await readSession(headers);
    assert.equal(session.status, 200, "The packaged Hub session read failed.");
    const sessionBody = await session.json();
    assert(typeof csrfToken === "string" && csrfToken.length > 0 && sessionBody.csrfToken === csrfToken,
      "The packaged Hub session did not return its CSRF token.");
    assert.equal(sessionBody.expiresAt, expiresAt);
    assert.equal(sessionBody.version, version);
    assert.equal(sessionBody.mode, "terminal");
    assert.equal(realpathSync.native(sessionBody.homePath), realpathSync.native(join(home, ".mex")));

    const projects = await readProjects(headers);
    assert.equal(projects.status, 200, "The packaged Hub projects read failed.");
    const { projects: rows } = await projects.json();
    assert(
      Array.isArray(rows) && rows.length === 1 && rows[0].name === basename(project)
        && rows[0].kind === "git" && rows[0].checkouts?.length === 1
        && rows[0].checkouts[0].exists === true && realpathSync.native(rows[0].checkouts[0].path) === realpathSync.native(project),
      "The packed Hub did not return exactly the registered checkout from its own home.",
    );

    const heartbeat = (writeHeaders) => localFetch(origin, "/api/v1/session/heartbeat", {
      method: "POST", headers: { ...headers, ...writeHeaders },
    });
    const hubUntil = () => readRecord(home, (db) => db.prepare("SELECT hub_until FROM background WHERE id=1").get().hub_until);
    const beforeRejectedWrites = hubUntil();
    assert.equal((await heartbeat({ "x-mex-csrf": csrfToken })).status, 403, "A write without Origin succeeded.");
    assert.equal((await heartbeat({ origin })).status, 403, "A write without CSRF succeeded.");
    assert.equal(hubUntil(), beforeRejectedWrites, "A rejected heartbeat changed the Hub keepalive.");
    assert.equal(await requestWithBadHost(origin), 400, "The packaged Hub accepted a bad Host.");

    const page = await localFetch(origin, "/", { headers: { accept: "text/html" } });
    assert.equal(page.status, 200, "The packaged Hub did not serve its application shell.");
    assert.match(page.headers.get("content-type") ?? "", /^text\/html\b/u);
    assertLocalCsp(page);
    const html = await page.text();
    assert(html.includes('<div id="root"></div>') && Buffer.from(html).equals(assets.html),
      "The packaged Hub served different bytes from its installed HTML.");
    const references = [...html.matchAll(/\s(?:src|href)\s*=\s*(["'])(.*?)\1/giu)].map(([, , path]) => path);
    assert(references.some((file) => file.endsWith(".js")) && references.some((file) => file.endsWith(".css")),
      "The application shell omitted its built JS or CSS reference.");
    for (const file of references) {
      assert(assets.hashedFiles.has(file), `The application shell referenced an asset outside its packed manifest: ${file}`);
    }
    for (const [file, bytes] of assets.hashedFiles) {
      const response = await localFetch(origin, file);
      assert.equal(response.status, 200, `The packaged Hub did not serve ${file}.`);
      assert(Buffer.from(await response.arrayBuffer()).equals(bytes), `The packaged Hub changed the bytes of ${file}.`);
    }
    assert(child.exitCode === null && child.signalCode === null, "The foreground Hub exited before SIGTERM.");
  } finally {
    await stopPackagedHub(child);
  }
  assert.equal(readBound(home), undefined, "The foreground Hub left its hub.bound row behind.");
}

async function verifyBackgroundHub({ cli, project, home, version }) {
  const child = startPackagedHub(cli, project, home, ["--no-open"], { background: true });
  try {
    const link = await readMachineBootstrapUrl(child);
    assertCleanExit(await waitForMachineExit(child), "The background launcher");
    await waitForChildClose(child);
    const hello = await verifyHello(link.origin, "background", version);
    const lease = readLease(home);
    assert(lease.owner && Number.isSafeInteger(lease.pid) && lease.pid > 0 && lease.pid !== child.pid,
      "The background Hub did not acquire a separate process lease.");
    assertBound(home, { port: Number(link.port), pid: lease.pid, version, homeId: hello.homeId, mode: "background" });
  } finally {
    try {
      await stopPackagedHub(child);
    } finally {
      try {
        await requestBackgroundExit(home);
      } catch (error) {
        retainWorkspace = true;
        throw error;
      }
    }
  }
}

function startPackagedHub(cli, project, home, args, { background = false } = {}) {
  const env = { ...smokeEnv, MEX_HOME: home };
  if (background) delete env.MEX_BACKGROUND;
  // Node's Windows ChildProcess.kill("SIGTERM") terminates immediately. Use
  // a private IPC channel to deliver SIGTERM to the same CLI handler there.
  const windows = process.platform === "win32";
  const signalBridge = "process.on('message', message => { if (message === 'SIGTERM') { process.emit('SIGTERM'); process.disconnect(); } }); process.channel?.unref();";
  const preload = windows ? ["--import", `data:text/javascript,${encodeURIComponent(signalBridge)}`] : [];
  return trackChildClose(spawn(process.execPath, [...preload, cli, "hub", ...args], {
    cwd: project, env, windowsHide: true,
    stdio: windows ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  }));
}

async function freePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  const closed = once(listener, "close");
  listener.close();
  await closed;
  return port;
}

function localFetch(origin, path, init) {
  const url = new URL(path, origin);
  assert.equal(url.origin, origin, "The packed smoke attempted an outbound request.");
  return fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(5_000) });
}

async function verifyHello(origin, mode, version) {
  const response = await localFetch(origin, "/api/v1/hello");
  assert.equal(response.status, 200, "The unauthenticated Hub handshake failed.");
  assertLocalCsp(response);
  const body = await response.json();
  assert.equal(body.app, "mex-hub");
  assert.equal(body.mode, mode);
  assert.equal(body.version, version);
  assert.match(body.homeId, /^[A-Za-z0-9_-]{22}$/u);
  return body;
}

function assertLocalCsp(response) {
  const csp = response.headers.get("content-security-policy");
  assert(csp, "The packaged Hub did not send a Content Security Policy.");
  const directives = new Map(csp.split(";").filter((part) => part.trim()).map((part) => {
    const [name, ...sources] = part.trim().split(/\s+/u);
    assert(sources.every((source) => ["'self'", "'none'"].includes(source) || (name === "img-src" && source === "data:")),
      `The packaged Hub CSP permits a nonlocal source in ${name}.`);
    return [name, sources.join(" ")];
  }));
  assert.equal(directives.get("default-src"), "'self'");
  assert.equal(directives.get("frame-ancestors"), "'none'");
  assert.equal(directives.get("object-src"), "'none'");
}

async function requestWithBadHost(origin) {
  const status = await new Promise((resolveStatus, reject) => {
    const req = request(`${origin}/api/v1/hello`, {
      headers: { host: "outside.invalid" }, signal: AbortSignal.timeout(5_000),
    }, (res) => {
      res.resume();
      resolveStatus(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  return status;
}

function readRecord(home, use, { readOnly = true } = {}) {
  const path = join(home, ".mex", "record.db");
  assert(
    lstatSync(path).isFile() && realpathSync(path) === join(realpathSync(home), ".mex", "record.db"),
    "The smoke record.db must be a regular file inside its temporary home.",
  );
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    return use(db);
  } finally {
    db.close();
  }
}

function readLease(home) {
  return readRecord(home, (db) => db.prepare("SELECT owner, pid, request, spawned_at FROM background WHERE id=1").get());
}

function readBound(home) {
  return readRecord(home, (db) => db.prepare("SELECT value FROM settings WHERE scope='hub' AND key='bound'").get()?.value);
}

function assertBound(home, expected) {
  const value = readBound(home);
  assert(value, "The packaged Hub did not publish hub.bound.");
  const { at, ...bound } = JSON.parse(value);
  assert(Number.isFinite(Date.parse(at)), "The packaged Hub published an invalid bound timestamp.");
  assert.deepEqual(bound, expected);
}

async function requestBackgroundExit(home) {
  if (!existsSync(join(home, ".mex", "record.db"))) return;
  const deadline = Date.now() + 15_000;
  let requested = false;
  do {
    const lease = readLease(home);
    if (lease.owner === null && lease.pid === null && lease.request === null
      && (requested || (lease.spawned_at === null && readBound(home) === undefined))) {
      assert.equal(readBound(home), undefined, "The background Hub left its hub.bound row behind.");
      return;
    }
    if (lease.owner !== null && !requested) {
      readRecord(home, (db) => db.prepare("UPDATE background SET request='exit' WHERE id=1").run(), { readOnly: false });
      requested = true;
    }
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error("The packaged background Hub did not clear its lease after the exit request.");
}

function readMachineBootstrapUrl(child) {
  return new Promise((resolveLink, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for packaged Hub startup.\n${stderr}`)), 30_000);
    const append = (output, chunk) => (output + chunk.toString("utf8")).slice(-16_384);
    const onStdout = (chunk) => {
      stdout = append(stdout, chunk);
      const match = stdout.match(/^http:\/\/127\.0\.0\.1:\d+\/\S*#token=[A-Za-z0-9_-]+(?:&\S*)?(?=\r?\n)/mu);
      if (match) finish(new URL(match[0]));
    };
    const onStderr = (chunk) => { stderr = append(stderr, chunk); };
    const onClose = (code, signal) => finish(new Error(`The packaged Hub exited before sign-in (${code ?? signal}).\n${stderr}`));

    function finish(result) {
      clearTimeout(timer);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("close", onClose);
      child.off("error", finish);
      child.stdout.resume();
      child.stderr.resume();
      if (result instanceof Error) reject(result);
      else resolveLink(result);
    }

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("close", onClose);
    child.once("error", finish);
  });
}

async function waitForMachineExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return [child.exitCode, child.signalCode];
  return once(child, "exit", { signal: AbortSignal.timeout(8_000) });
}

async function stopPackagedHub(child) {
  if (!child.pid) return;
  try {
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") child.send("SIGTERM");
      else child.kill("SIGTERM");
      assertCleanExit(await waitForMachineExit(child), "The packaged Hub");
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await waitForChildClose(child);
  }
}

function assertCleanExit([code, signal], label) {
  assert.equal(code, 0, `${label} did not exit cleanly (signal ${signal ?? "none"}).`);
  assert.equal(signal, null, `${label} stopped before cleanup.`);
}
