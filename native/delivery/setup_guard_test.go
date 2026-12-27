package delivery

import (
	"crypto/sha256"
	"fmt"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
)

// shapeAt shapes the fixture's only entry for one touched file.
func shapeAt(t *testing.T, f *fixture, rel, verdict string) shaped {
	t.Helper()
	snap, err := entries.Load(f.dir, f.home, f.project, f.root)
	if err != nil || len(snap.Items) != 1 {
		t.Fatal(snap, err)
	}
	env := &shapeEnv{recordDirectory: f.dir, project: f.project, checkout: f.root}
	defer env.close()
	return shape(candidate{item: &snap.Items[0], rel: rel, moment: momentRead, tier: tierFile}, verdict, env)
}

// withheldAlways proves no stored verdict brings a claim back, in any form.
func withheldAlways(t *testing.T, f *fixture, rel string) {
	t.Helper()
	for _, verdict := range []string{held, changed, unknown, broken} {
		if s := shapeAt(t, f, rel, verdict); s.action != "withheld" || s.full != "" || s.oneLine != "" {
			t.Fatalf("stored %s restored %q (%s)", verdict, s.full, s.action)
		}
	}
}

func TestCIOnlyStepIsNeverGivenAsALocalCheck(t *testing.T) {
	const workflow = ".github/workflows/ops.yml"
	for _, tc := range []struct {
		name, permissions, run string
		given                  bool
	}{
		{"privileged script", "permissions: {id-token: write}\n", "node tools/ci.ts refresh", false},
		{"script", "", "node tools/ci.ts check", true},
		{"test runner", "permissions: {id-token: write}\n", "node --test", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			text := "on: pull_request\n" + tc.permissions + "jobs:\n  ops:\n    steps:\n      - run: " + tc.run + "\n"
			f.file(workflow, text)
			f.file("tools/ci.ts", "export {}\n")
			digest := fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(text)))
			f.entry(spec{id: "mx_fact" + strings.Repeat("a", 32), kind: "procedure", source: "ci", ref: workflow, evidence: "mined", producer: "code-facts", level: "personal",
				oneLine: "Local checks from `" + workflow + "` on pull request include `" + tc.run + "`.",
				checks: []string{
					fmt.Sprintf("    - kind: key\n      role: complete\n      target: {file: %q, pointer: /on}\n      saw: {value: pull_request}\n      files: {%q: %q}\n", workflow, workflow, digest),
					fmt.Sprintf("    - kind: command\n      role: complete\n      target: {run: %q, file: %q, pointer: /jobs/ops/steps/0/run, checkScript: true}\n      saw: {exists: true, hash: \"sha256:%x\"}\n      files: {%q: %q}\n", tc.run, workflow, sha256.Sum256([]byte(tc.run)), workflow, digest),
				}})
			if !tc.given {
				withheldAlways(t, f, "src/a.ts")
				return
			}
			s := shapeAt(t, f, "src/a.ts", held)
			if s.action != "given" {
				t.Fatalf("withheld a local check: %+v", s)
			}
			mustHave(t, s.full, tc.run)
		})
	}
}

func TestPlaceholderRecipeIsNeverGiven(t *testing.T) {
	for script, given := range map[string]bool{
		"echo No tests": false,
		"if [ -d tests ]; then vitest run; else echo skip; fi": false,
		"node --test": true,
	} {
		t.Run(script, func(t *testing.T) {
			f := newFixture(t)
			// A similar script must not be offered in its place either.
			manifest := fmt.Sprintf(`{"scripts":{"test":%q,"test:ci":"vitest"}}`, script)
			f.file("package.json", manifest)
			f.entry(spec{id: "mx_setup" + strings.Repeat("a", 24), kind: "recipe", source: "config", ref: "package.json", evidence: "docs", producer: "setup-recipe", level: "personal",
				oneLine: "Tests: `npm run test`",
				checks: []string{fmt.Sprintf("    - kind: command\n      role: complete\n      target: {run: npm run test, file: package.json, pointer: /scripts/test, checkScript: true}\n      saw: {exists: true, hash: \"sha256:%x\"}\n      files: {package.json: \"sha256:%x\"}\n",
					sha256.Sum256([]byte(script)), sha256.Sum256([]byte(manifest)))}})
			if !given {
				withheldAlways(t, f, "src/a.ts")
				return
			}
			if s := shapeAt(t, f, "src/a.ts", held); s.action != "given" {
				t.Fatalf("withheld a real script: %+v", s)
			}
		})
	}
}

func TestOwnerFolderScopeIsNotGivenForAFile(t *testing.T) {
	const owners = ".github/CODEOWNERS"
	const literal = "**/Dockerfile @acme/ops"
	setup := func(t *testing.T) *fixture {
		f := rescueFixture(t)
		f.file(owners, literal+"\n")
		f.entry(spec{id: "mx_fact" + strings.Repeat("b", 32), kind: "fact", scope: "**/Dockerfile/**", source: "mined", ref: owners, evidence: "mined", producer: "code-facts",
			oneLine: "Changes under `**/Dockerfile/**` are reviewed by @acme/ops in `" + owners + "`.",
			checks: []string{fmt.Sprintf("    - kind: pattern\n      role: complete\n      target: {scope: %q, pattern: %q}\n      saw: {count: 1}\n      files: {%q: \"sha256:%x\"}\n",
				owners, literal, owners, sha256.Sum256([]byte(literal+"\n")))}})
		return f
	}
	t.Run("the touched file settles it without an index", func(t *testing.T) {
		f := setup(t)
		f.file("docker/Dockerfile", "FROM scratch\n")
		withheldAlways(t, f, "docker/Dockerfile")
	})
	t.Run("the index settles it without a touched file", func(t *testing.T) {
		f := setup(t)
		plantIndex(t, f, map[string][]plantedSymbol{"docker/Dockerfile": nil})
		withheldAlways(t, f, "")
	})
	t.Run("a real folder keeps its owners", func(t *testing.T) {
		f := setup(t)
		plantIndex(t, f, map[string][]plantedSymbol{"images/Dockerfile/base.txt": nil})
		for _, rel := range []string{"images/Dockerfile/base.txt", ""} {
			if s := shapeAt(t, f, rel, held); s.action != "given" || !strings.Contains(s.full, "@acme/ops") {
				t.Fatalf("withheld a folder at %q: %+v", rel, s)
			}
		}
		// A stored broken verdict is not overridden by a live hold.
		if s := shapeAt(t, f, "images/Dockerfile/base.txt", broken); s.action != "withheld" {
			t.Fatalf("restored a broken fact: %+v", s)
		}
	})
}
