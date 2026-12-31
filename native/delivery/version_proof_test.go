package delivery

import (
	"crypto/sha256"
	"fmt"
	"strings"
	"testing"
)

func TestCurrentMajorGuidanceNeedsVersionAndImplementation(t *testing.T) {
	const file, code = "src/utils/token.ts", "export const signToken = (name, value) => sign(`${name}=${value}`)\n"
	const line = "When changing signed tokens in v5, sign the name together with the value. Do not expect v4 signatures to verify."
	const quote = "The name is signed with the value, so a signature made by v4 never verifies in v5."
	const root = `{"name":"tokens","version":"5.0.3"}`
	symbolIn := func(file string) []string {
		return []string{fmt.Sprintf(`    - kind: symbol
      role: supporting
      target: {file: %q, symbol: signToken}
      saw: {fingerprint: "t1:function:%s"}
      files: {%q: "sha256:%x"}
`, file, strings.Repeat("a", 32), file, sha256.Sum256([]byte(code)))}
	}
	for _, tc := range []struct {
		name   string
		rel    string
		given  bool
		rule   func(*spec)
		change func(*fixture)
	}{
		{name: "current major", given: true},
		{name: "first release of the major", given: true, change: func(f *fixture) { f.file("package.json", `{"name":"tokens","version":"5.0.0"}`) }},
		{name: "module marker beside the code", given: true, change: func(f *fixture) { f.file("src/package.json", `{"type":"module"}`) }},

		{name: "older checkout", change: func(f *fixture) { f.file("package.json", `{"name":"tokens","version":"4.12.1"}`) }},
		{name: "newer checkout", change: func(f *fixture) { f.file("package.json", `{"name":"tokens","version":"6.0.0"}`) }},
		{name: "prerelease", change: func(f *fixture) { f.file("package.json", `{"name":"tokens","version":"5.0.0-rc.1"}`) }},
		{name: "no version", change: func(f *fixture) { f.file("package.json", `{"name":"tokens"}`) }},
		{name: "no manifest", change: func(f *fixture) { f.remove("package.json") }},
		{name: "unreadable manifest", change: func(f *fixture) { f.file("package.json", `{"version":`) }},
		{name: "nested package on another version", change: func(f *fixture) { f.file("src/package.json", `{"name":"inner","version":"1.0.2"}`) }},
		{name: "nested package without a version", change: func(f *fixture) { f.file("src/package.json", `{"name":"inner"}`) }},

		{name: "no implementation check", rule: func(s *spec) { s.checks = nil }},
		{name: "implementation outside the scope", rule: func(s *spec) { s.checks = symbolIn("lib/token.ts") }},
		{name: "implementation changed", change: func(f *fixture) { f.file(file, strings.Replace(code, "${name}=", "", 1)) }},
		{name: "other evidence changed", change: func(f *fixture) { f.file("policy.json", `{"active":false}`) }},
		{name: "file outside the scope", rel: "lib/token.ts"},
		{name: "no file", rel: "-"},

		{name: "review names no version", rule: func(s *spec) { s.sourceQuote = "The name is signed with the value." }},
		{name: "review is about a release", rule: func(s *spec) { s.sourceQuote = quote + " Hold it for the next release." }},
		{name: "newer version in the line", rule: func(s *spec) { s.oneLine, s.sourceQuote = line+" Drop this for v6.", quote+" See v6." }},
		{name: "point version", rule: func(s *spec) {
			s.oneLine, s.sourceQuote = "When changing signed tokens in v5.1, sign the name.", "Changed in v5.1 and v5."
		}},
		{name: "version without a scope phrase", rule: func(s *spec) { s.oneLine = "Keep signed tokens compatible with v5." }},
		{name: "branch", rule: func(s *spec) { s.oneLine = "When changing signed tokens in v5, use the next branch." }},
		{name: "temporary", rule: func(s *spec) { s.oneLine = "When changing signed tokens in v5, temporarily accept both forms." }},
		{name: "backport", rule: func(s *spec) { s.oneLine = "When changing signed tokens in v5, backport the fix." }},
		{name: "history", rule: func(s *spec) { s.oneLine = "Signed tokens include the name in v5, as they have since v4." }},
		{name: "pull request advice", rule: func(s *spec) { s.oneLine = "For v5, open a PR against the main line." }},
		{name: "not followed", rule: func(s *spec) { s.practice = notFollowedPracticeYAML }},
		{name: "too few to tell", rule: func(s *spec) { s.practice = tooFewPracticeYAML }},
		{name: "unchecked practice", given: true, rule: func(s *spec) { s.practice = uncheckedPracticeYAML }},
		{name: "learned from documentation", rule: func(s *spec) { s.source, s.evidence, s.ref = "docs", "docs", "docs/tokens.md" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.file("package.json", root)
			f.file(file, code)
			f.file("lib/token.ts", code)
			f.file("docs/tokens.md", quote)
			s := spec{id: "mx_deep" + strings.Repeat("e", 32), kind: "rule", level: "personal", scope: "src/utils/**",
				source: "review", evidence: "review", producer: "learn-deeper", ref: "https://github.com/acme/tokens/pull/9",
				label: "Learned, trial. Learned from 1 PR", sourceQuote: quote, oneLine: line, checks: symbolIn(file)}
			if tc.rule != nil {
				tc.rule(&s)
			}
			f.heldLearned(s)
			if tc.change != nil {
				tc.change(f)
			}
			rel := file
			if tc.rel != "" {
				rel = strings.TrimPrefix(tc.rel, "-")
			}
			got := shapeAt(t, f, rel, held)
			if (got.action == "given") != tc.given {
				t.Fatalf("given want %v: %+v", tc.given, got)
			}
			if strings.Contains(got.full+got.oneLine, s.oneLine) != tc.given {
				t.Fatalf("instruction text want %v: %+v", tc.given, got)
			}
		})
	}
}

// A versioned folder is where the code lives, not the release it belongs to.
func TestVersionedPathIsNotAReleasePin(t *testing.T) {
	const file = "api/v1/list.ts"
	for _, tc := range []struct {
		name, scope, line string
		given             bool
	}{
		{"named file", file, "When changing the v1 listing in `" + file + "`, keep the tests running.", true},
		{"wider scope", "api/**", "When changing the v1 listing in `" + file + "`, keep the tests running.", false},
		{"another version", file, "Use the v2 listing in `" + file + "`.", false},
		{"backport", file, "Backport listing fixes to `" + file + "`.", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.file(file, "export {}\n")
			f.heldLearned(spec{id: "mx_deep" + strings.Repeat("f", 32), kind: "rule", level: "personal", scope: tc.scope,
				source: "review", evidence: "review", producer: "learn-deeper", ref: "https://github.com/acme/app/pull/7",
				label: "Learned, trial. Learned from 1 PR", oneLine: tc.line})
			got := shapeAt(t, f, file, held)
			if (got.action == "given") != tc.given || strings.Contains(got.full, tc.line) != tc.given {
				t.Fatalf("given want %v: %+v", tc.given, got)
			}
		})
	}
}
