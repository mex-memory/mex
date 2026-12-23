package check

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	localrecord "github.com/mex-memory/mex/native/record"
	"go.yaml.in/yaml/v3"
)

const (
	optionalFolder = "private/packages/reports"
	optionalFile   = optionalFolder + "/package.json"
	optionalLink   = "../../../.modules/reports/src"
)

// optionalWrapper is a typical build wrapper: helpers, then one test for the
// source folder around the only call.
const optionalWrapper = `import fs from 'node:fs';
import spawn from 'cross-spawn';
import path from 'path';
import { fileURLToPath } from 'url';

const dirname = path.dirname(fileURLToPath(import.meta.url));

const ROOT = path.resolve(dirname);
const NEW_LINE = '\n';

class Lines {
  constructor() {
    this._lines = [];
    this.add = this.add.bind(this);
  }

  get joined() {
    return this._lines.join(NEW_LINE);
  }
}

function run(...args) {
  const lines = new Lines();
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', args, { cwd: ROOT, env: process.env });
    child.stdout.on('data', lines.add);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(lines.joined);
      } else {
        resolve(lines.joined);
      }
    });
  });
}

const hasSource = fs.existsSync(path.resolve(ROOT, 'src'));
if (hasSource) {
  await run('build:esm');
}
`

func optionalEntry(t *testing.T, root, name, body string) *Entry {
	t.Helper()
	write(t, root, optionalFile, `{"name":"reports","scripts":{"`+name+`":"`+body+`"}}`)
	return setupRecipeEntry(t, root, optionalFile, "/scripts/"+name, "pnpm --filter reports run "+name, true)
}

func TestOptionalSourceGuardsScriptsAndRestoresThem(t *testing.T) {
	src := filepath.Join(filepath.FromSlash(optionalFolder), "src")
	for _, tc := range []struct{ name, script, body string }{
		{"shell else", "test", `if [ -e src ]; then pnpm test-all; else echo 'skip test: the source (.modules) is not checked out'; fi`},
		{"shell without else", "test", `if [ -e src ]; then pnpm test-all; fi`},
		{"a flag that reads like a keyword", "test", `if [ -e src ]; then npm run all --if-present; else echo skip; fi`},
		{"shell and", "test", `[ -e ./src ] && pnpm test-all || echo skip`},
		{"cmd", "test", `if exist src (pnpm test-all) else (echo skip)`},
		{"node wrapper", "build", `node ./check.mjs`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, optionalFolder+"/check.mjs", optionalWrapper)
			e := optionalEntry(t, root, tc.script, tc.body)
			check := func(guarded bool) {
				t.Helper()
				res := guardResult(t, evaluator(t, root), e, guarded)
				if guarded && !strings.Contains(res.Conflict, optionalFolder+"/src") {
					t.Fatalf("the reason must name the missing folder: %q", res.Conflict)
				}
			}
			check(true)
			own := *e
			own.ID, own.Source.Type, own.Source.Producer = "mx_person01", "person", ""
			guardResult(t, evaluator(t, root), &own, false)

			// A checkout without links has the link's target as text.
			write(t, root, optionalFolder+"/src", optionalLink)
			check(true)
			// The submodule alone doesn't turn the text back into a link.
			write(t, root, ".modules/reports/src/a.ts", "export {}")
			check(true)

			if err := os.Remove(filepath.Join(root, src)); err != nil {
				t.Fatal(err)
			}
			write(t, root, optionalFolder+"/src/a.ts", "export {}")
			check(false)
			if err := os.RemoveAll(filepath.Join(root, src)); err != nil {
				t.Fatal(err)
			}
			check(true)
		})
	}
}

func TestOptionalSourceAcceptsARealLink(t *testing.T) {
	root := t.TempDir()
	write(t, root, optionalFolder+"/check.mjs", optionalWrapper)
	// Windows decides between a file and a folder link when it is made.
	write(t, root, ".modules/reports/src/a.ts", "export {}")
	link := filepath.Join(root, filepath.FromSlash(optionalFolder), "src")
	if err := os.Symlink(filepath.FromSlash(optionalLink), link); err != nil {
		t.Skip("links need a privilege here:", err)
	}
	build := optionalEntry(t, root, "build", "node ./check.mjs")
	guardResult(t, evaluator(t, root), build, false)
	if err := os.RemoveAll(filepath.Join(root, ".modules")); err != nil {
		t.Fatal(err)
	}
	guardResult(t, evaluator(t, root), build, true)
	write(t, root, ".modules/reports/src/a.ts", "export {}")
	guardResult(t, evaluator(t, root), build, false)

	// Nothing outside the checkout is looked at, so nothing is proven.
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(t.TempDir(), "gone"), link); err != nil {
		t.Skip("links need a privilege here:", err)
	}
	guardResult(t, evaluator(t, root), build, false)
}

func TestOptionalSourceKeepsShellScriptsThatMayWork(t *testing.T) {
	for _, body := range []string{
		`if [ -e src ]; then pnpm a; elif [ -e lib ]; then pnpm b; else echo skip; fi`,
		`if [ -e src ]; then pnpm a; fi; pnpm b; if [ -e lib ]; then pnpm c; fi`,
		`if [ -e src ]; then pnpm a; fi; pnpm b; if [ -e lib ]; then pnpm c; else echo skip; fi`,
		`if [ -e src ]; then pnpm a; fi; pnpm b`,
		`if [ -f .env ]; then pnpm a; fi`,
		`[ -e src ] && pnpm a ; pnpm b || echo skip`,
		`[ -e src ] && pnpm a || pnpm b || echo skip`,
		`if [ ! -e src ]; then pnpm fetch; fi`,
	} {
		t.Run(body, func(t *testing.T) {
			root := t.TempDir()
			guardResult(t, evaluator(t, root), optionalEntry(t, root, "test", body), false)
		})
	}
}

func TestOptionalSourceKeepsOrdinaryFiles(t *testing.T) {
	for _, tc := range []struct{ name, at, text string }{
		{"a script", "test", "#!/bin/sh\n./run/all\n"},
		{"one line ending in a newline", "src", "../other/src\n"},
		{"prose", "src", "see ../other/src"},
		{"no path", "src", "source"},
		{"an absolute path", "src", "/opt/src"},
		{"a command", "test", "./run;./all"},
		{"a path in another file", ".nvmrc", "lts/iron"},
		{"a long file", "src", strings.Repeat("a/", 600) + "b"},
		{"an empty file", "src", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, optionalFolder+"/"+tc.at, tc.text)
			e := optionalEntry(t, root, "test", `if [ -e `+tc.at+` ]; then pnpm all; else echo skip; fi`)
			guardResult(t, evaluator(t, root), e, false)
		})
	}
}

func TestOptionalSourceReadsOnlySimpleWrappers(t *testing.T) {
	const head = "import { existsSync } from 'node:fs';\nimport { execSync } from 'node:child_process';\n"
	for _, tc := range []struct {
		name, text string
		guarded    bool
	}{
		{"relative to the package folder", head + "if (existsSync('src')) execSync('tsc');\n", true},
		{"file url", head + "if (existsSync(new URL('./src', import.meta.url))) { execSync('tsc'); }\n", true},
		{"import.meta.dirname", head + "import { join } from 'node:path';\nif (existsSync(join(import.meta.dirname, 'src'))) { execSync('tsc') }\n", true},
		{"process.cwd", head + "import * as path from 'path';\nconst at = path.join(process.cwd(), 'src')\nif (existsSync(at)) { execSync('tsc') }\n", true},
		{"prints otherwise", head + "if (existsSync('src')) { execSync('tsc'); } else { console.log('skipped: ' + 'no source'); }\n", true},
		{"stops early", head + "if (!existsSync('src')) {\n  console.log('No source, skipping');\n  process.exit(0);\n}\nexecSync('tsc');\n", true},
		{"arrow helper", head + "const build = async () => { execSync('tsc'); };\nif (existsSync('src')) { await build(); }\n", true},
		{"plain options", head + "const options = { stdio: 'inherit' };\nif (existsSync('src')) { execSync('tsc', options); }\n", true},
		{"two missing trees", head + "if (existsSync('src')) { execSync('tsc'); }\nif (existsSync('tests')) { execSync('vitest'); }\n", true},

		{"work after the test", head + "if (existsSync('src')) { execSync('tsc'); }\nexecSync('node copy.mjs');\n", false},
		{"work before the test", head + "execSync('node copy.mjs');\nif (existsSync('src')) { execSync('tsc'); }\n", false},
		{"work otherwise", head + "if (existsSync('src')) { execSync('tsc'); } else { execSync('node fetch.mjs'); }\n", false},
		{"another test otherwise", head + "if (existsSync('src')) { execSync('tsc'); } else if (existsSync('lib')) { execSync('tsc -p lib'); }\n", false},
		{"work when missing", head + "if (!existsSync('src')) { execSync('git submodule update'); }\n", false},
		{"message only, then work", head + "if (!existsSync('src')) { console.log('no source'); }\nexecSync('tsc');\n", false},
		{"work in a message", head + "if (!existsSync('src')) { console.log(execSync('make')); process.exit(0); }\n", false},
		{"work in a template", head + "if (!existsSync('src')) { console.log(`${execSync`make`}`); process.exit(0); }\n", false},
		{"work in a constant", head + "const out = execSync('make');\nif (existsSync('src')) { execSync('tsc'); }\n", false},
		{"work in an option", head + "const out = { made: execSync('make') };\nif (existsSync('src')) { execSync('tsc'); }\n", false},
		{"function called at once", head + "const out = function () { execSync('make'); }();\nif (existsSync('src')) { execSync('tsc'); }\n", false},
		{"static class member", head + "class A { static made = execSync('make'); }\nif (existsSync('src')) { execSync('tsc'); }\n", false},
		{"continued on the next line", head + "const a = 'x'\n(execSync('make'))\nif (existsSync('src')) { execSync('tsc') }\n", false},
		{"unbraced body on the next line", head + "if (existsSync('src'))\n  execSync('tsc')\nexecSync('make')\n", false},
		{"imports a repository file", "import './work.mjs';\n" + head + "if (existsSync('src')) { execSync('tsc'); }\n", false},
		{"later import after an exit", head + "if (!existsSync('src')) { process.exit(0); }\nimport './work.mjs';\n", false},
		{"two conditions", head + "if (existsSync('src') || process.env.CI) { execSync('tsc'); }\n", false},
		{"another existsSync", "import { existsSync } from 'some-package';\nif (existsSync('src')) { build(); }\n", false},
		{"unknown path", head + "const at = process.env.SOURCE;\nif (existsSync(at)) { execSync('tsc'); }\n", false},
		{"outside the checkout", head + "if (existsSync('../../../../src')) { execSync('tsc'); }\n", false},
		{"an install", head + "if (!existsSync('node_modules')) { console.log('install first'); process.exit(1); }\nexecSync('tsc');\n", false},
		{"a build result", head + "if (existsSync('dist')) { execSync('node dist/a.js'); }\n", false},
		{"source of an installed package", head + "if (existsSync('node_modules/a/src')) { execSync('tsc'); }\n", false},
		{"a source tree that is there", head + "if (existsSync('tests')) { execSync('vitest'); }\nif (existsSync('spec')) { execSync('mocha'); }\n", false},
		{"unclosed", head + "if (existsSync('src')) { execSync('tsc');\n", false},
		{"too large", head + "if (existsSync('src')) { execSync('tsc'); }\n//" + strings.Repeat("x", maxWrapperBytes), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, optionalFolder+"/check.mjs", tc.text)
			if tc.name == "a source tree that is there" {
				write(t, root, optionalFolder+"/tests/a.ts", "export {}")
			}
			e := optionalEntry(t, root, "build", "node check.mjs")
			guardResult(t, evaluator(t, root), e, tc.guarded)
			if tc.guarded {
				write(t, root, optionalFolder+"/src/a.ts", "export {}")
				guardResult(t, evaluator(t, root), e, false)
			}
		})
	}
}

func TestOptionalSourceReadsCommonJSWrappers(t *testing.T) {
	for _, tc := range []struct {
		name, text string
		guarded    bool
	}{
		{"module", "'use strict';\nconst fs = require('fs');\nconst path = require('path');\nif (fs.existsSync(path.join(__dirname, '..', 'src'))) { require('./work.js'); }\n", true},
		{"member and return", "const { existsSync: there } = require('node:fs');\nif (!there('src')) return;\nrequire('./work.js');\n", true},
		{"loads a repository file", "const work = require('./work.js');\nconst fs = require('fs');\nif (fs.existsSync('src')) { work(); }\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, optionalFolder+"/tools/check.cjs", tc.text)
			e := optionalEntry(t, root, "build", "node ./tools/check.cjs")
			guardResult(t, evaluator(t, root), e, tc.guarded)
		})
	}
}

func TestOptionalSourceLeavesOtherNodeCommandsAlone(t *testing.T) {
	for _, body := range []string{
		"node ./check.mjs --force", "node --import tsx ./check.mjs", "node ./missing.mjs", "node ../../../../check.mjs",
		"node $WRAPPER", "node ./check.mjs && tsc", "tsx ./check.mjs",
	} {
		t.Run(body, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, optionalFolder+"/check.mjs", optionalWrapper)
			guardResult(t, evaluator(t, root), optionalEntry(t, root, "build", body), false)
		})
	}
	// A pre script that works makes the command worth running.
	root := t.TempDir()
	write(t, root, optionalFolder+"/check.mjs", optionalWrapper)
	write(t, root, optionalFile, `{"name":"reports","scripts":{"prebuild":"node generate.mjs","build":"node ./check.mjs"}}`)
	guardResult(t, evaluator(t, root), setupRecipeEntry(t, root, optionalFile, "/scripts/build", "pnpm --filter reports run build", true), false)
}

func TestCleanupCannotProveAnIdleBuild(t *testing.T) {
	for _, tc := range []struct {
		hook    string
		guarded bool
	}{
		{"rimraf build", true}, {"rm -rf dist && npx rimraf 'lib/**'", true},
		{"shx rm -rf dist", true}, {"del-cli dist", true},
		{"rimraf build && tsc", false}, {"rimraf build; tsc", false},
		{"node generate.mjs", false}, {"rm -rf $(node generate.mjs)", false},
	} {
		for _, hook := range []string{"prebuild", "postbuild"} {
			t.Run(hook+"/"+tc.hook, func(t *testing.T) {
				root := t.TempDir()
				write(t, root, optionalFolder+"/check.mjs", optionalWrapper)
				write(t, root, optionalFile, `{"name":"reports","scripts":{"`+hook+`":"`+tc.hook+`","build":"node ./check.mjs"}}`)
				guardResult(t, evaluator(t, root), setupRecipeEntry(t, root, optionalFile, "/scripts/build", "pnpm --filter reports run build", true), tc.guarded)
			})
		}
	}
}

// Delivery counts cached files against a shared limit. The extra reads here
// must not use it up.
func TestOptionalSourceStaysOutOfTheDeliveryCache(t *testing.T) {
	root := t.TempDir()
	write(t, root, optionalFolder+"/check.mjs", optionalWrapper)
	write(t, root, optionalFolder+"/src", optionalLink)
	e := optionalEntry(t, root, "build", "node ./check.mjs")
	ev := evaluator(t, root)
	guardResult(t, ev, e, true)
	for _, name := range []string{"check.mjs", "src"} {
		if _, cached := ev.files.cache[optionalFolder+"/"+name]; cached {
			t.Fatalf("%s was added to the cache", name)
		}
	}
}

// Neither the wrapper nor the folder is in a check, so no recorded hash moves.
func TestOptionalSourceMovesTheStoredVerdict(t *testing.T) {
	root := t.TempDir()
	write(t, root, optionalFolder+"/check.mjs", optionalWrapper)
	write(t, root, optionalFolder+"/src/a.ts", "export {}")
	e := optionalEntry(t, root, "build", "node ./check.mjs")
	raw, err := yaml.Marshal(map[string]Entry{"mex": *e})
	if err != nil {
		t.Fatal(err)
	}
	write(t, root, ".mex/learned/"+e.ID+".md", "---\n"+string(raw)+"---\nBuild.\n")
	store := &memoryStore{rows: map[string]localrecord.Verdict{}}
	run := func(want string, reused int) {
		t.Helper()
		report, err := RunStage(StageOptions{Checkout: root, ProjectID: "p1", Store: store})
		if err != nil || report.Counts[want] != 1 || report.Reused != reused {
			t.Fatalf("want %s reused %d, got %+v, %v", want, reused, report, err)
		}
	}
	src := filepath.Join(root, filepath.FromSlash(optionalFolder), "src")
	run(Held, 0)
	run(Held, 1)
	if err := os.RemoveAll(src); err != nil {
		t.Fatal(err)
	}
	write(t, root, optionalFolder+"/src", optionalLink)
	run(Broken, 0)
	run(Broken, 1)
	// The wrapper now builds without the folder.
	write(t, root, optionalFolder+"/check.mjs", optionalWrapper+"await run('build:types');\n")
	run(Held, 0)
	write(t, root, optionalFolder+"/check.mjs", optionalWrapper)
	run(Broken, 0)
	if err := os.Remove(src); err != nil {
		t.Fatal(err)
	}
	write(t, root, optionalFolder+"/src/a.ts", "export {}")
	run(Held, 0)
}
