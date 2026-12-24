package delivery

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func readPreviewTree(t *testing.T) (checkout, a, b, pkg, hit string) {
	t.Helper()
	a = "export const A = 1;\n"
	b = "export const B = 2;\n"
	pkg = "{\n  \"name\": \"app\",\n  \"scripts\": {\"test\": \"vitest\"},\n  \"private\": true\n}\n"
	hit = "src/util.ts:1:export function Foo() { return Bar; }\n"
	checkout = readPrefixTree(t, map[string]string{
		"src/a.ts":          a,
		"src/b.ts":          b,
		"src/util.ts":       "export function Foo() { return Bar; }\n",
		"src/package.json":  "{\"name\":\"inner\"}\n",
		"package.json":      pkg,
		"go.mod":            "module example.com/app\n\ngo 1.22\n",
		"Cargo.toml":        "[package]\nname = \"app\"\n",
		"tsconfig.json":     "{\n  \"compilerOptions\": {}\n}\n",
		"README.md":         "# App\n",
		"package-lock.json": "{\n  \"lockfileVersion\": 3\n}\n",
	})
	return checkout, a, b, pkg, hit
}

func readPreviewHead(body string, n int) string {
	return string(readPrefixHeadBytes([]byte(body), n))
}

func assertNoPreviewPath(t *testing.T, got []string) {
	t.Helper()
	for _, rel := range []string{"package.json", "go.mod", "Cargo.toml", "src/package.json"} {
		if slices.Contains(got, rel) {
			t.Fatalf("preview marked read: %#v", got)
		}
	}
}

func TestReadPreviewCompound(t *testing.T) {
	checkout, a, b, pkg, hit := readPreviewTree(t)
	both := a + b
	want := []string{"src/a.ts", "src/b.ts"}
	preview := readPreviewHead(pkg, 100)
	listed := "a.ts\nb.ts\npackage.json\nutil.ts\n"
	for _, tc := range []struct {
		name    string
		command string
		stdout  string
		want    []string
	}{
		{"compound", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", both + hit + preview, want},
		{"and", "cat src/a.ts src/b.ts && rg -n 'Foo|Bar' src/util.ts && cat package.json | head -100", both + hit + preview, want},
		{"quoted", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat 'package.json' | head -100", both + hit + preview, want},
		{"reads only", "cat src/a.ts src/b.ts; cat package.json | head -100", both + preview, want},
		{"listing", "ls src; cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", listed + both + hit + preview, want},
		{"go.mod", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat go.mod | head -20", both + hit + readPreviewHead("module example.com/app\n\ngo 1.22\n", 20), want},
		{"cargo", "cat src/a.ts; cat Cargo.toml | head -10", a + readPreviewHead("[package]\nname = \"app\"\n", 10), []string{"src/a.ts"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := verifiedReadPaths(checkout, tc.command, tc.stdout)
			assertReadPrefix(t, got, tc.want)
			assertNoPreviewPath(t, got)
		})
	}
}

func TestReadPreviewTruncated(t *testing.T) {
	checkout, a, b, pkg, hit := readPreviewTree(t)
	short := readPreviewHead(pkg, 2)
	if short == pkg || !strings.HasPrefix(pkg, short) {
		t.Fatalf("fixture preview %q", short)
	}
	cmd := "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -2"
	got := verifiedReadPaths(checkout, cmd, a+b+hit+short)
	assertReadPrefix(t, got, []string{"src/a.ts", "src/b.ts"})
	assertNoPreviewPath(t, got)
}

func TestReadPreviewEligibleOmitsManifest(t *testing.T) {
	checkout, a, b, pkg, hit := readPreviewTree(t)
	cmd := "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100"
	out := a + b + hit + readPreviewHead(pkg, 100)
	got := verifiedScopedPaths(checkout, cmd, out, func(paths []string) bool {
		return slices.Equal(paths, []string{"src/a.ts", "src/b.ts"})
	})
	assertReadPrefix(t, got, []string{"src/a.ts", "src/b.ts"})
	if got := verifiedScopedPaths(checkout, cmd, out, func(paths []string) bool {
		return slices.Contains(paths, "package.json")
	}); got != nil {
		t.Fatalf("eligible saw preview: %#v", got)
	}
}

func TestReadPreviewNegative(t *testing.T) {
	checkout, a, b, pkg, hit := readPreviewTree(t)
	both := a + b
	preview := readPreviewHead(pkg, 100)
	ok := both + hit + preview
	for _, tc := range []struct{ name, command, stdout string }{
		{"wrong preview", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", both + hit + "{\n  \"name\": \"other\"\n}\n"},
		{"short preview", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -2", both + hit + readPreviewHead(pkg, 1)},
		{"full when truncated", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -2", both + hit + pkg},
		{"extra tail", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", ok + "x"},
		{"partial source", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", a + hit + preview},
		{"wrong rg", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", both + "src/util.ts:1:nope\n" + preview},
		{"rg diagnostic", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", both + "rg: src/util.ts: No such file or directory (os error 2)\n" + preview},
		{"cat diagnostic", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", both + hit + "cat: package.json: No such file or directory\n"},
		{"preview first", "cat package.json | head -100; cat src/a.ts src/b.ts", preview + both},
		{"preview only", "cat package.json | head -100", preview},
		{"source head", "cat src/a.ts src/b.ts | head -100", both},
		{"nested", "cat src/a.ts src/b.ts; cat src/package.json | head -100", both + "{\"name\":\"inner\"}\n"},
		{"tsconfig", "cat src/a.ts src/b.ts; cat tsconfig.json | head -100", both + "{\n  \"compilerOptions\": {}\n}\n"},
		{"readme", "cat src/a.ts src/b.ts; cat README.md | head -100", both + "# App\n"},
		{"lockfile", "cat src/a.ts src/b.ts; cat package-lock.json | head -100", both + "{\n  \"lockfileVersion\": 3\n}\n"},
		{"two files", "cat src/a.ts src/b.ts; cat package.json go.mod | head -100", both + preview},
		{"head n", "cat src/a.ts src/b.ts; cat package.json | head -n 100", both + preview},
		{"unbounded", "cat src/a.ts src/b.ts; cat package.json | head", both + preview},
		{"two pipes", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts | head -45; cat package.json | head -100", ok},
		{"two previews", "cat src/a.ts src/b.ts; cat package.json | head -100; cat go.mod | head -20", both + preview + "module example.com/app\n"},
		{"redirect", "cat src/a.ts src/b.ts; cat package.json | head -100 > out", ok},
		{"missing rg bytes", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", both + preview},
		{"quiet rg", "cat src/a.ts src/b.ts; rg 'Foo|Bar' src/util.ts; cat package.json | head -100", both + hit + preview},
		{"hidden", "cat src/a.ts src/b.ts; cat .package.json | head -100", both + preview},
		{"secret", "cat src/a.ts src/b.ts; cat secrets.json | head -100", both + preview},
		{"env override", "FOO=1 cat src/a.ts src/b.ts; cat package.json | head -100", both + preview},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertNilPaths(t, checkout, tc.command, tc.stdout)
		})
	}
	t.Run("missing manifest", func(t *testing.T) {
		root := readPrefixTree(t, map[string]string{
			"src/a.ts":    a,
			"src/b.ts":    b,
			"src/util.ts": "export function Foo() { return Bar; }\n",
		})
		assertNilPaths(t, root, "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", ok)
	})
	t.Run("blank manifest", func(t *testing.T) {
		root := readPrefixTree(t, map[string]string{
			"src/a.ts":     a,
			"src/b.ts":     b,
			"src/util.ts":  "export function Foo() { return Bar; }\n",
			"package.json": "\n",
		})
		assertNilPaths(t, root, "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", both+hit+"\n")
	})
	t.Run("symlink manifest", func(t *testing.T) {
		target := filepath.Join(t.TempDir(), "package.json")
		if err := os.WriteFile(target, []byte(pkg), 0o644); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(filepath.FromSlash(checkout), "package.json")
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, link); err != nil {
			t.Skip(err)
		}
		assertNilPaths(t, checkout, "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -100", ok)
	})
}

func TestReadPreviewPlainCat(t *testing.T) {
	checkout, a, b, pkg, hit := readPreviewTree(t)
	both := a + b
	want := []string{"src/a.ts", "src/b.ts"}
	listed := "a.ts\nb.ts\npackage.json\nutil.ts\n"
	bare := "1:export function Foo() { return Bar; }\n"
	const head2 = "{\n  \"name\": \"app\",\n"
	if !strings.HasPrefix(pkg, head2) || head2 == pkg {
		t.Fatalf("fixture head cut %q", head2)
	}
	for _, tc := range []struct {
		name    string
		command string
		stdout  string
		want    []string
	}{
		{"plain", "cat src/a.ts src/b.ts; cat package.json", both + pkg, want},
		{"and", "cat src/a.ts src/b.ts && cat package.json", both + pkg, want},
		{"quoted", "cat src/a.ts src/b.ts; cat 'package.json'", both + pkg, want},
		{"compound", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", both + hit + pkg, want},
		{"bare rg", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", both + bare + pkg, want},
		{"listing brace", "ls src; cat src/{a,b}.ts; cat package.json", listed + both + pkg, want},
		{"go.mod", "cat src/a.ts src/b.ts; cat go.mod", both + "module example.com/app\n\ngo 1.22\n", want},
		{"cargo", "cat src/a.ts; cat Cargo.toml", a + "[package]\nname = \"app\"\n", []string{"src/a.ts"}},
		{"head cut", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json | head -2", both + hit + head2, want},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := verifiedReadPaths(checkout, tc.command, tc.stdout)
			assertReadPrefix(t, got, tc.want)
			assertNoPreviewPath(t, got)
		})
	}
}

func TestReadPreviewPlainEligibleOmitsManifest(t *testing.T) {
	checkout, a, b, pkg, hit := readPreviewTree(t)
	cmd := "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json"
	out := a + b + hit + pkg
	got := verifiedScopedPaths(checkout, cmd, out, func(paths []string) bool {
		return slices.Equal(paths, []string{"src/a.ts", "src/b.ts"})
	})
	assertReadPrefix(t, got, []string{"src/a.ts", "src/b.ts"})
	if got := verifiedScopedPaths(checkout, cmd, out, func(paths []string) bool {
		return slices.Contains(paths, "package.json")
	}); got != nil {
		t.Fatalf("eligible saw preview: %#v", got)
	}
}

func TestReadPreviewPlainNegative(t *testing.T) {
	checkout, a, b, pkg, hit := readPreviewTree(t)
	both := a + b
	ok := both + hit + pkg
	listed := "a.ts\nb.ts\npackage.json\nutil.ts\n"
	bare := "1:export function Foo() { return Bar; }\n"
	const head2 = "{\n  \"name\": \"app\",\n"
	for _, tc := range []struct{ name, command, stdout string }{
		{"wrong preview", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", both + hit + "{\n  \"name\": \"other\"\n}\n"},
		{"truncated", "cat src/a.ts src/b.ts; cat package.json", both + pkg[:len(pkg)-1]},
		{"head cut only", "cat src/a.ts src/b.ts; cat package.json", both + head2},
		{"missing suffix", "cat src/a.ts src/b.ts; cat package.json", both},
		{"extra tail", "cat src/a.ts src/b.ts; cat package.json", both + pkg + "x"},
		{"partial source", "cat src/a.ts src/b.ts; cat package.json", a + pkg},
		{"wrong rg", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", both + "src/util.ts:1:nope\n" + pkg},
		{"rg diagnostic", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", both + "rg: src/util.ts: No such file or directory (os error 2)\n" + pkg},
		{"cat diagnostic", "cat src/a.ts src/b.ts; cat package.json", both + "cat: package.json: No such file or directory\n"},
		{"preview first", "cat package.json; cat src/a.ts src/b.ts", pkg + both},
		{"preview middle", "cat src/a.ts; cat package.json; cat src/b.ts", a + pkg + b},
		{"preview only", "cat package.json", pkg},
		{"manifest anchor", "cat src/a.ts package.json", a + pkg},
		{"nested", "cat src/a.ts src/b.ts; cat src/package.json", both + "{\"name\":\"inner\"}\n"},
		{"two files", "cat src/a.ts src/b.ts; cat package.json go.mod", both + pkg},
		{"duplicate suffix", "cat src/a.ts src/b.ts; cat package.json; cat package.json", both + pkg + pkg},
		{"duplicate names", "cat src/a.ts src/b.ts; cat package.json; cat go.mod", both + pkg + "module example.com/app\n\ngo 1.22\n"},
		{"redirect", "cat src/a.ts src/b.ts; cat package.json > out", both + pkg},
		{"missing rg bytes", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", both + pkg},
		{"quiet rg", "cat src/a.ts src/b.ts; rg 'Foo|Bar' src/util.ts; cat package.json", both + hit + pkg},
		{"bare wrong", "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", both + "1:nope\n" + pkg},
		{"short prefix", "cat src/a.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", a + bare + pkg},
		{"listing missing", "ls src; cat src/{a,b}.ts; cat package.json", both + pkg},
		{"listing truncated", "ls src; cat src/{a,b}.ts; cat package.json", listed + both + pkg[:len(pkg)-1]},
		{"listing brace order", "ls src; cat src/{b,a}.ts; cat package.json", listed + both + pkg},
		{"hidden", "cat src/a.ts src/b.ts; cat .package.json", both + pkg},
		{"secret", "cat src/a.ts src/b.ts; cat secrets.json", both + pkg},
		{"env override", "FOO=1 cat src/a.ts src/b.ts; cat package.json", both + pkg},
		{"source head", "cat src/a.ts src/b.ts | head -100", both},
		{"full when truncated", "cat src/a.ts src/b.ts; cat package.json | head -2", both + pkg},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertNilPaths(t, checkout, tc.command, tc.stdout)
		})
	}
	t.Run("missing manifest", func(t *testing.T) {
		root := readPrefixTree(t, map[string]string{
			"src/a.ts":    a,
			"src/b.ts":    b,
			"src/util.ts": "export function Foo() { return Bar; }\n",
		})
		assertNilPaths(t, root, "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", ok)
	})
	t.Run("blank manifest", func(t *testing.T) {
		root := readPrefixTree(t, map[string]string{
			"src/a.ts":     a,
			"src/b.ts":     b,
			"src/util.ts":  "export function Foo() { return Bar; }\n",
			"package.json": "\n",
		})
		assertNilPaths(t, root, "cat src/a.ts src/b.ts; cat package.json", both+"\n")
	})
	t.Run("symlink manifest", func(t *testing.T) {
		target := filepath.Join(t.TempDir(), "package.json")
		if err := os.WriteFile(target, []byte(pkg), 0o644); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(filepath.FromSlash(checkout), "package.json")
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, link); err != nil {
			t.Skip(err)
		}
		assertNilPaths(t, checkout, "cat src/a.ts src/b.ts; cat package.json", both+pkg)
		assertNilPaths(t, checkout, "cat src/a.ts src/b.ts; rg -n 'Foo|Bar' src/util.ts; cat package.json", both+bare+pkg)
	})
}

func TestReadPreviewPlainNonSource(t *testing.T) {
	checkout, a, b, _, _ := readPreviewTree(t)
	both := a + b
	ordinary := func(paths []string) bool {
		if len(paths) == 0 {
			return false
		}
		for _, rel := range paths {
			if !ordinarySourcePath(rel) {
				return false
			}
		}
		return true
	}
	for _, tc := range []struct {
		name    string
		command string
		stdout  string
		want    []string
	}{
		{"tsconfig", "cat src/a.ts src/b.ts; cat tsconfig.json", both + "{\n  \"compilerOptions\": {}\n}\n", []string{"src/a.ts", "src/b.ts", "tsconfig.json"}},
		{"readme", "cat src/a.ts src/b.ts; cat README.md", both + "# App\n", []string{"src/a.ts", "src/b.ts", "README.md"}},
		{"lockfile", "cat src/a.ts src/b.ts; cat package-lock.json", both + "{\n  \"lockfileVersion\": 3\n}\n", []string{"src/a.ts", "src/b.ts", "package-lock.json"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := verifiedReadPaths(checkout, tc.command, tc.stdout)
			assertReadPrefix(t, got, tc.want)
			if got := verifiedScopedPaths(checkout, tc.command, tc.stdout, ordinary); got != nil {
				t.Fatalf("eligible admitted non-source: %#v", got)
			}
		})
	}
}
