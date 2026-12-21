package delivery

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

const guardPrefix = "export function node() { return 1; }\n"

func guardCheckout(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for rel, body := range files {
		abs := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(abs, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return filepath.ToSlash(root)
}

func guardTree(t *testing.T) string {
	t.Helper()
	return guardCheckout(t, map[string]string{
		"src/node.go":  guardPrefix,
		"src/short.go": "short\n",
		"dir/c.go":     "one\ntwo\nthree\n",
	})
}

func assertGuardPaths(t *testing.T, checkout, command, stdout string, want []string) {
	t.Helper()
	got := verifiedScopedPaths(checkout, command, stdout, nil)
	if !slices.Equal(got, want) {
		t.Fatalf("%s: got %#v, want %#v", command, got, want)
	}
}

func assertGuardNil(t *testing.T, checkout, command, stdout string) {
	t.Helper()
	if got := verifiedScopedPaths(checkout, command, stdout, nil); got != nil {
		t.Fatalf("%s: got %#v", command, got)
	}
}

func TestReadPrefixGuardPositive(t *testing.T) {
	checkout := guardTree(t)
	want := []string{"src/node.go"}
	for _, tc := range []struct {
		name, command, stdout string
	}{
		{"file hit", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "other.ts:1:const Foo = 1;\n"},
		{"pathless", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "1:const Foo = 1;\n"},
		{"dir child", "cat src/node.go; rg -n Foo src", guardPrefix + "src/app.ts:4:Foo\n"},
		{"two files", "cat src/node.go; rg -n Foo pkg/hit.go src/other.ts", guardPrefix + "pkg/hit.go:1:Foo\nsrc/other.ts:2:Foo\n"},
		{"dot", "cat src/node.go; rg -n Foo .", guardPrefix + "src/app.ts:1:Foo\n"},
		{"dot slash", "cat src/node.go; rg -n Foo .", guardPrefix + "./src/app.ts:1:Foo\n"},
		{"alt", "cat src/node.go; rg -n 'Foo|Bar' other.ts", guardPrefix + "other.ts:1:Bar\n"},
		{"alts16", "cat src/node.go; rg -n 'A0|A1|A2|A3|A4|A5|A6|A7|A8|A9|A10|A11|A12|A13|A14|A15' other.ts", guardPrefix + "other.ts:1:A15\n"},
		{"star", "cat src/node.go; rg -n 'Foo\\*' other.ts", guardPrefix + "other.ts:1:Foo*\n"},
		{"quote", "cat src/node.go; rg -n '\"Bar\"' other.ts", guardPrefix + "other.ts:3:  \"Bar\": 1\n"},
		{"fixed", "cat src/node.go && rg -n -F Foo other.ts", guardPrefix + "other.ts:1:Foo\n"},
		{"head", "cat src/node.go; rg -n Foo other.ts | head -2", guardPrefix + "other.ts:1:Foo\nother.ts:2:Foo\n"},
		{"listing", "ls src; cat src/node.go; rg -n Foo other.ts", "node.go\nshort.go\n" + guardPrefix + "other.ts:1:Foo\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertGuardPaths(t, checkout, tc.command, tc.stdout, want)
		})
	}
	assertGuardPaths(t, checkout, "cat src/node.go", guardPrefix, want)
	assertGuardPaths(t, checkout, "sed -n '1,3p' dir/c.go", "one\ntwo\nthree\n", []string{"dir/c.go"})
	assertGuardPaths(t, checkout, "cat src/short.go; sed -n '1,1p' dir/c.go", "short\none\n", []string{"src/short.go"})
}

func TestReadPrefixGuardNegative(t *testing.T) {
	checkout := guardTree(t)
	hit := guardPrefix + "other.ts:1:Foo\n"
	for _, tc := range []struct {
		name, command, stdout string
	}{
		{"forged", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "other.ts:4:wrong\n"},
		{"empty", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "1:\n"},
		{"empty path", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "other.ts:1:\n"},
		{"short", "cat src/short.go; rg -n Foo other.ts", "short\n" + "other.ts:1:Foo\n"},
		{"cross path", "cat src/node.go; rg -n Foo src/other.ts", guardPrefix + "other.ts:1:Foo\n"},
		{"cross dir", "cat src/node.go; rg -n Foo src", guardPrefix + "pkg/other.ts:1:Foo\n"},
		{"diagnostic", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "rg: other.ts: No such file or directory (os error 2)\n"},
		{"mixed diag", "cat src/node.go; rg -n Foo other.ts", hit + "rg: other.ts: IO error\n"},
		{"unnumbered", "cat src/node.go; rg Foo other.ts", guardPrefix + "other.ts:1:Foo\n"},
		{"zero", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "0:Foo\n"},
		{"traversal", "cat src/node.go; rg -n Foo src", guardPrefix + "src/../other.ts:1:Foo\n"},
		{"dotslash file", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "./other.ts:1:Foo\n"},
		{"pathless two", "cat src/node.go; rg -n Foo a.ts b.ts", guardPrefix + "1:Foo\n"},
		{"ambiguous", "cat src/node.go; rg -n Foo .", guardPrefix + "1:2:Foo\n"},
		{"blank", "cat src/node.go; rg -n Foo other.ts", guardPrefix + "\n"},
		{"missing tail", "cat src/node.go; rg -n Foo other.ts", guardPrefix},
		{"head extra", "cat src/node.go; rg -n Foo other.ts | head -1", hit + "other.ts:2:Foo\n"},
		{"alts17", "cat src/node.go; rg -n 'A0|A1|A2|A3|A4|A5|A6|A7|A8|A9|A10|A11|A12|A13|A14|A15|A16' other.ts", guardPrefix + "other.ts:1:A0\n"},
		{"listing short", "ls src; cat src/short.go; rg -n Foo other.ts", "node.go\nshort.go\nshort\nother.ts:1:Foo\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertGuardNil(t, checkout, tc.command, tc.stdout)
		})
	}
}
