package delivery

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

const readPrefixList = "a.go\nb.go\nnotes.txt\n"

func readPrefixTree(t *testing.T, files map[string]string) string {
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

func readPrefixFixture(t *testing.T) (checkout, a, b string) {
	t.Helper()
	a = "alphaLongerFirstLine\nbeta\n"
	b = "gamma\n"
	checkout = readPrefixTree(t, map[string]string{
		"dir/a.go":      a,
		"dir/b.go":      b,
		"dir/notes.txt": "note\n",
		"dir/.hidden":   "secret\n",
	})
	return checkout, a, b
}

func readPrefixFile(t *testing.T, checkout, rel, body string) {
	t.Helper()
	abs := filepath.Join(filepath.FromSlash(checkout), filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func assertReadPrefix(t *testing.T, got, want []string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("got %#v, want %#v", got, want)
	}
}

func verifiedReadPaths(checkout, command, stdout string) []string {
	return verifiedScopedPaths(checkout, command, stdout, nil)
}

func readPrefixNumberedBody(n int) string {
	var b strings.Builder
	for i := 1; i <= n; i++ {
		b.WriteString("L")
		b.WriteString(strconv.Itoa(i))
		b.WriteByte('\n')
	}
	return b.String()
}

func readPrefixSpanOut(body string, spans ...[2]int) string {
	lines := strings.Split(strings.TrimSuffix(body, "\n"), "\n")
	var b strings.Builder
	for _, sp := range spans {
		for n := sp[0]; n <= sp[1]; n++ {
			b.WriteString(lines[n-1])
			b.WriteByte('\n')
		}
	}
	return b.String()
}

func assertNilPaths(t *testing.T, checkout, command, stdout string) {
	t.Helper()
	if got := verifiedReadPaths(checkout, command, stdout); got != nil {
		t.Fatalf("%s: got %#v", command, got)
	}
}

func TestVerifiedReadPathsMultiFile(t *testing.T) {
	checkout, a, b := readPrefixFixture(t)
	both := a + b
	want := []string{"dir/a.go", "dir/b.go"}
	for _, tc := range []struct {
		name    string
		command string
		stdout  string
		want    []string
	}{
		{"one cat", "cat dir/a.go", a, []string{"dir/a.go"}},
		{"two args", "cat dir/a.go dir/b.go", both, want},
		{"quoted", "cat 'dir/a.go' \"dir/b.go\"", both, want},
		{"spaced", "cat  dir/a.go   dir/b.go", both, want},
		{"brace", "cat dir/{a,b}.go", both, want},
		{"brace order", "cat dir/{b,a}.go", b + a, []string{"dir/b.go", "dir/a.go"}},
		{"semicolon", "cat dir/a.go; cat dir/b.go", both, want},
		{"tight semicolon", "cat dir/a.go;cat dir/b.go", both, want},
		{"and", "cat dir/a.go && cat dir/b.go", both, want},
		{"sed", "sed -n '1,2p' dir/a.go", a, []string{"dir/a.go"}},
		{"sed quotes", "sed -n \"1,2p\" dir/a.go", a, []string{"dir/a.go"}},
		{"sed bare", "sed -n 1,9p dir/a.go", a, []string{"dir/a.go"}},
		{"sed then cat", "sed -n '1,2p' dir/a.go; cat dir/b.go", both, want},
		{"cat then full sed", "cat dir/a.go && sed -n '1,1p' dir/b.go", both, want},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertReadPrefix(t, verifiedReadPaths(checkout, tc.command, tc.stdout), tc.want)
		})
	}
	t.Run("four", func(t *testing.T) {
		files := map[string]string{}
		var body strings.Builder
		var args, want []string
		for _, name := range []string{"a", "b", "c", "d"} {
			rel := "n/" + name + ".go"
			text := name + "\n"
			files[rel] = text
			body.WriteString(text)
			args = append(args, rel)
			want = append(want, rel)
		}
		root := readPrefixTree(t, files)
		assertReadPrefix(t, verifiedReadPaths(root, "cat "+strings.Join(args, " "), body.String()), want)
	})
}

func TestVerifiedReadPathsListing(t *testing.T) {
	checkout, a, b := readPrefixFixture(t)
	body := a + b
	want := []string{"dir/a.go", "dir/b.go"}
	for _, command := range []string{
		"ls dir; cat dir/a.go dir/b.go",
		"ls dir; cat dir/{a,b}.go",
		"ls dir; cat dir/a.go; cat dir/b.go",
	} {
		t.Run(command, func(t *testing.T) {
			assertReadPrefix(t, verifiedReadPaths(checkout, command, readPrefixList+body), want)
		})
	}
	assertReadPrefix(t, verifiedReadPaths(checkout, "ls dir; cat dir/a.go", readPrefixList+a), []string{"dir/a.go"})
}

func TestVerifiedReadPathsSafeSuffix(t *testing.T) {
	checkout, a, b := readPrefixFixture(t)
	c := "one\ntwo\nthree\n"
	readPrefixFile(t, checkout, "dir/c.go", c)
	readPrefixFile(t, checkout, "other", "Foo\n")
	listed := "a.go\nb.go\nc.go\nnotes.txt\n"
	for _, tc := range []struct {
		name    string
		command string
		stdout  string
		want    []string
	}{
		{"rg", "cat dir/a.go dir/b.go; rg -n Foo other", a + b + "other:1:Foo\n", []string{"dir/a.go", "dir/b.go"}},
		{"rg flags", "cat dir/a.go && rg -n -F Foo other", a + "other:1:Foo\n", []string{"dir/a.go"}},
		{"sed tail", "cat dir/a.go && sed -n '1,1p' dir/c.go", a + "one\n", []string{"dir/a.go"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertReadPrefix(t, verifiedReadPaths(checkout, tc.command, tc.stdout), tc.want)
		})
	}
	for _, tc := range []struct{ name, command, stdout string }{
		{"quiet rg", "cat dir/a.go; rg Foo other", a},
		{"both then rg", "cat dir/a.go; cat dir/b.go && rg Foo other", a + b + "hit\n"},
		{"list then rg", "ls dir; cat dir/a.go; rg Foo other", listed + a + "hit\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertNilPaths(t, checkout, tc.command, tc.stdout)
		})
	}
}

func TestVerifiedReadPathsWrongOrder(t *testing.T) {
	checkout, a, b := readPrefixFixture(t)
	for _, tc := range []struct{ command, stdout string }{
		{"cat dir/a.go dir/b.go", b + a},
		{"cat dir/a.go; cat dir/b.go", b + a},
		{"cat dir/b.go && cat dir/a.go", a + b},
		{"cat dir/{a,b}.go", b + a},
		{"sed -n '1,2p' dir/a.go; cat dir/b.go", b + a},
		{"ls dir; cat dir/a.go dir/b.go", readPrefixList + b + a},
	} {
		t.Run(tc.command, func(t *testing.T) {
			assertNilPaths(t, checkout, tc.command, tc.stdout)
		})
	}
}

func TestVerifiedReadPathsMissingBytes(t *testing.T) {
	checkout, a, b := readPrefixFixture(t)
	for _, tc := range []struct{ name, command, stdout string }{
		{"second file", "cat dir/a.go dir/b.go", a},
		{"last byte", "cat dir/a.go dir/b.go", a + b[:len(b)-1]},
		{"semicolon", "cat dir/a.go; cat dir/b.go", a},
		{"brace", "cat dir/{a,b}.go", a},
		{"sed range", "sed -n '1,2p' dir/a.go", "alphaLongerFirstLine\n"},
		{"listing files", "ls dir; cat dir/a.go dir/b.go", readPrefixList + a},
		{"listing itself", "ls dir; cat dir/a.go", a},
		{"before suffix", "cat dir/a.go dir/b.go; rg Foo other", a + "hit\n"},
		{"empty", "cat dir/a.go", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertNilPaths(t, checkout, tc.command, tc.stdout)
		})
	}
}

func TestVerifiedReadPathsNegative(t *testing.T) {
	checkout, a, b := readPrefixFixture(t)
	both := a + b
	list := readPrefixList
	for _, tc := range []struct{ name, command, stdout string }{
		{"pipeline", "cat dir/a.go | cat", a},
		{"redirect", "cat dir/a.go > dir/b.go", a},
		{"input", "cat < dir/a.go", a},
		{"heredoc", "cat dir/a.go <<EOF", a},
		{"substitute", "cat $(echo dir/a.go)", a},
		{"backtick", "cat `echo dir/a.go`", a},
		{"glob", "cat dir/*.go", both},
		{"escape", "cat ../dir/a.go", a},
		{"dotdot", "cat dir/../../a.go", a},
		{"hidden", "cat dir/.hidden", "secret\n"},
		{"flag", "cat -n dir/a.go", a},
		{"dash dash", "cat -- dir/a.go", a},
		{"replace", "sed -n 's/a/b/p' dir/a.go", a},
		{"inplace", "sed -i '1,2p' dir/a.go", a},
		{"sed two files", "sed -n '1,2p' dir/a.go dir/b.go", both},
		{"sed short", "sed -n '1,1p' dir/a.go", a},
		{"sed partial", "sed -n '1,1p' dir/a.go", "alphaLongerFirstLine\n"},
		{"sed later", "sed -n '2,2p' dir/a.go", "beta\n"},
		{"sed dollar", "sed -n '1,$p' dir/a.go", a},
		{"tee", "tee dir/a.go", a},
		{"head", "head -n 2 dir/a.go", a},
		{"or", "cat dir/a.go || cat dir/b.go", both},
		{"background", "cat dir/a.go &", a},
		{"newline", "cat dir/a.go\ncat dir/b.go", both},
		{"unclosed", "cat 'dir/a.go", a},
		{"brace paths", "cat {dir/a.go,dir/b.go}", both},
		{"brace names", "cat dir/{a.go,b.go}", both},
		{"brace nest", "cat dir/{a,{b,c}}.go", both},
		{"brace hidden", "cat dir/{.a,b}.go", both},
		{"brace range", "cat dir/{a..b}.go", both},
		{"quoted brace", "cat 'dir/{a,b}.go'", both},
		{"extra", "cat dir/a.go", a + "x"},
		{"junk prefix", "cat dir/a.go", "x" + a},
		{"crlf", "cat dir/a.go", strings.ReplaceAll(a, "\n", "\r\n")},
		{"stale", "cat dir/a.go", "other\n"},
		{"directory", "cat dir", list},
		{"missing file", "cat dir/a.go dir/missing.go", both},
		{"search only", "rg -n Foo dir", "dir/a.go:1:alpha\n"},
		{"search first", "rg Foo other; cat dir/a.go", "hit\n" + a},
		{"two searches", "cat dir/a.go; rg Foo other; rg Foo other", a + "hit\n"},
		{"rg replace", "cat dir/a.go; rg -r Foo other", a + "x"},
		{"rg paths", "cat dir/a.go; rg Foo dir other", a + "x"},
		{"echo suffix", "cat dir/a.go; echo done", a + "done\n"},
		{"ls and", "ls dir && cat dir/a.go", list + a},
		{"ls flags", "ls -1 dir; cat dir/a.go", list + a},
		{"bad list", "ls dir; cat dir/a.go", "a.go\n" + a},
		{"ls other", "ls other; cat dir/a.go", "a.go\n" + a},
		{"not child", "ls dir; cat other/a.go", list + a},
		{"absolute", "cat /dir/a.go", a},
		{"home", "cat ~/dir/a.go", a},
		{"env", "FOO=1 cat dir/a.go", a},
		{"sudo", "sudo cat dir/a.go", a},
		{"trailing semi", "cat dir/a.go;", a},
		{"empty semi", "cat dir/a.go;; cat dir/b.go", both},
		{"pipe suffix", "cat dir/a.go; rg Foo other | head", a + "x"},
		{"sed write", "cat dir/a.go; sed -n '1,2w' dir/b.go", a},
		{"long command", "cat dir/a.go" + strings.Repeat(" ", readPrefixMaxCommand), a},
		{"long stdout", "cat dir/a.go", strings.Repeat("a", readPrefixMaxBytes+1)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertNilPaths(t, checkout, tc.command, tc.stdout)
		})
	}
	t.Run("relative checkout", func(t *testing.T) {
		assertNilPaths(t, "dir", "cat dir/a.go", a)
	})
	t.Run("backslash checkout", func(t *testing.T) {
		assertNilPaths(t, checkout+"\\", "cat dir/a.go", a)
	})
	t.Run("five", func(t *testing.T) {
		files := map[string]string{}
		var body strings.Builder
		var args []string
		for _, name := range []string{"a", "b", "c", "d", "e"} {
			rel := "n/" + name + ".go"
			text := name + "\n"
			files[rel] = text
			body.WriteString(text)
			args = append(args, rel)
		}
		root := readPrefixTree(t, files)
		assertNilPaths(t, root, "cat "+strings.Join(args, " "), body.String())
	})
	t.Run("huge", func(t *testing.T) {
		body := strings.Repeat("a", 96<<10+1)
		root := readPrefixTree(t, map[string]string{"dir/big.go": body})
		assertNilPaths(t, root, "cat dir/big.go", body)
	})
	t.Run("nul", func(t *testing.T) {
		body := "a\x00b\n"
		root := readPrefixTree(t, map[string]string{"dir/a.go": body})
		assertNilPaths(t, root, "cat dir/a.go", body)
	})
	t.Run("nested", func(t *testing.T) {
		readPrefixFile(t, checkout, "dir/sub/c.go", "c\n")
		listed := "a.go\nb.go\nnotes.txt\nsub\n"
		assertNilPaths(t, checkout, "ls dir; cat dir/sub/c.go", listed+"c\n")
	})
	t.Run("symlink file", func(t *testing.T) {
		target := filepath.Join(t.TempDir(), "a.go")
		if err := os.WriteFile(target, []byte(a), 0o644); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(filepath.FromSlash(checkout), "dir", "a.go")
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, link); err != nil {
			t.Skip(err)
		}
		assertNilPaths(t, checkout, "cat dir/a.go", a)
	})
	t.Run("symlink dir", func(t *testing.T) {
		link := filepath.Join(filepath.FromSlash(checkout), "link")
		if err := os.Symlink(filepath.Join(filepath.FromSlash(checkout), "dir"), link); err != nil {
			t.Skip(err)
		}
		assertNilPaths(t, checkout, "cat link/a.go", a)
	})
}

// Final rg and multi-range sed are unproven suffixes. Their files are not evidence.
func TestVerifiedReadPathsSuffixForm(t *testing.T) {
	checkout, a, b := readPrefixFixture(t)
	readPrefixFile(t, checkout, "src/a.ts", a)
	readPrefixFile(t, checkout, "src/b.ts", b)
	readPrefixFile(t, checkout, "src/other.ts", "Foo\n")
	readPrefixFile(t, checkout, "pkg/hit.go", "Foo\nBar\n")
	lines := readPrefixNumberedBody(425)
	readPrefixFile(t, checkout, "pkg/lines.go", lines)
	both := a + b
	ts := []string{"src/a.ts", "src/b.ts"}
	srcList := "a.ts\nb.ts\nother.ts\n"
	hit := "pkg/hit.go:1:Foo\npkg/hit.go:2:Bar\n"
	foo := "src/other.ts:1:Foo\n"
	two := "pkg/hit.go:1:Foo\n" + foo
	for _, tc := range []struct {
		name    string
		command string
		stdout  string
		want    []string
	}{
		{"brace ts", "cat src/{a,b}.ts", both, ts},
		{"brace alt", "cat src/{a,b}.ts; rg -n 'Foo|Bar' src/other.ts | head -45", both + foo, ts},
		{"ls brace", "ls src; cat src/{a,b}.ts; rg -n 'Foo|Bar|Baz' src/other.ts | head -45", srcList + both + foo, ts},
		{"two head", "cat dir/a.go && rg -n Foo pkg/hit.go src/other.ts | head -12", a + two, []string{"dir/a.go"}},
		{"fixed head", "cat dir/a.go; rg -F -n Foo pkg/hit.go src/other.ts | head -45", a + two, []string{"dir/a.go"}},
		{"quoted alt", "cat dir/a.go; rg -n \"Foo|Bar\" src/other.ts", a + foo, []string{"dir/a.go"}},
		{"rg bytes", "cat dir/a.go; rg -n 'Foo|Bar' pkg/hit.go | head -45", a + hit, []string{"dir/a.go"}},
		{"two bytes", "cat dir/a.go; rg -n Foo pkg/hit.go src/other.ts | head -45", a + two, []string{"dir/a.go"}},
		{"ranges", "cat src/{a,b}.ts; sed -n '225,260p;295,325p;350,425p' pkg/lines.go", both + readPrefixSpanOut(lines, [2]int{225, 260}, [2]int{295, 325}, [2]int{350, 425}), ts},
		{"four", "cat dir/a.go && sed -n \"10,12p;20,21p;30,30p;40,44p\" pkg/lines.go", a + readPrefixSpanOut(lines, [2]int{10, 12}, [2]int{20, 21}, [2]int{30, 30}, [2]int{40, 44}), []string{"dir/a.go"}},
		{"adjacent", "cat dir/a.go; sed -n '225,260p;261,270p' pkg/lines.go", a + readPrefixSpanOut(lines, [2]int{225, 260}, [2]int{261, 270}), []string{"dir/a.go"}},
		{"one range", "cat dir/a.go; sed -n '3,9p' pkg/lines.go", a + readPrefixSpanOut(lines, [2]int{3, 9}), []string{"dir/a.go"}},
		{"range bytes", "cat dir/a.go; sed -n '1,2p;9,9p' pkg/lines.go", a + readPrefixSpanOut(lines, [2]int{1, 2}, [2]int{9, 9}), []string{"dir/a.go"}},
		{"proven sed", "cat src/{a,b}.ts && sed -n '1,1p' src/other.ts", both + "Foo\n", []string{"src/a.ts", "src/b.ts", "src/other.ts"}},
		{"head bound", "cat dir/a.go; rg -n Foo src/other.ts | head -" + strconv.Itoa(readPrefixMaxBytes), a + foo, []string{"dir/a.go"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertReadPrefix(t, verifiedReadPaths(checkout, tc.command, tc.stdout), tc.want)
		})
	}
	for _, tc := range []struct{ name, command, stdout string }{
		{"plain head", "cat dir/a.go; rg Foo src/other.ts | head -45", a + "hit\n"},
		{"partial", "cat src/{a,b}.ts; rg -n 'Foo|Bar' src/other.ts | head -45", a + "hit\n"},
		{"order", "cat src/{a,b}.ts", b + a},
		{"brace head", "cat src/{a,b}.ts | head -45", both},
		{"quiet two", "cat dir/a.go; rg Foo dir other | head -45", a + "x"},
		{"three", "cat dir/a.go; rg -n Foo dir/a.go dir/b.go src/other.ts", a + "x"},
		{"alt quiet", "cat dir/a.go; rg 'Foo|Bar' src/other.ts", a + "x"},
		{"unquoted", "cat dir/a.go; rg -n Foo|Bar src/other.ts", a + "x"},
		{"fixed alt", "cat dir/a.go; rg -n -F 'Foo|Bar' src/other.ts", a + "x"},
		{"empty alt", "cat dir/a.go; rg -n 'Foo|' src/other.ts", a + "x"},
		{"spaced alt", "cat dir/a.go; rg -n 'Foo | Bar' src/other.ts", a + "x"},
		{"pipe path", "cat dir/a.go; rg -n Foo | src/other.ts", a + "x"},
		{"quoted pipe", "cat dir/a.go; rg -n Foo '|' src/other.ts", a + "x"},
		{"no path", "cat src/{a,b}.ts; rg -n 'Foo|Bar' | head -45", both + "x"},
		{"unbounded", "cat dir/a.go; rg -n Foo src/other.ts | head", a + "x"},
		{"head words", "cat dir/a.go; rg -n Foo src/other.ts | head -n 45", a + "x"},
		{"head zero", "cat dir/a.go; rg -n Foo src/other.ts | head -0", a + "x"},
		{"head over", "cat dir/a.go; rg -n Foo src/other.ts | head -" + strconv.Itoa(readPrefixMaxBytes+1), a + "x"},
		{"two heads", "cat dir/a.go; rg -n Foo src/other.ts | head -45 | head -10", a + "x"},
		{"cat head", "cat dir/a.go | head -45", a},
		{"cats head", "cat dir/a.go; cat dir/b.go | head -45", both},
		{"ranges only", "sed -n '225,260p;295,325p;350,425p' src/other.ts", "other\n"},
		{"not proof", "sed -n '1,2p;4,4p' dir/a.go", a},
		{"overlap", "cat dir/a.go; sed -n '225,260p;250,270p' src/other.ts", a + "x"},
		{"touch", "cat dir/a.go; sed -n '225,260p;260,270p' src/other.ts", a + "x"},
		{"five", "cat dir/a.go; sed -n '1,1p;3,3p;5,5p;7,7p;9,9p' src/other.ts", a + "x"},
		{"bare range", "cat dir/a.go; sed -n 3,9p src/other.ts", a + "x"},
		{"sed head", "cat dir/a.go; sed -n '225,260p' src/other.ts | head -45", a + "x"},
		{"subst", "cat dir/a.go; sed -n '225,260p;s/a/b/p' src/other.ts", a + "x"},
		{"dollar", "cat dir/a.go; sed -n '225,$p' src/other.ts", a + "x"},
		{"rg only", "rg -n 'Foo|Bar' src/a.ts src/b.ts | head -45", both},
		{"rg brace", "cat dir/a.go; rg -n Foo src/{a,b}.ts", a + "x"},
		{"rg dotdot", "cat dir/a.go; rg -n Foo ../src/a.ts", a + "x"},
		{"rg first", "rg -n 'Foo|Bar' src/other.ts | head -45; cat dir/a.go", "hit\n" + a},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertNilPaths(t, checkout, tc.command, tc.stdout)
		})
	}
}

func TestVerifiedReadPathsQuotedRG(t *testing.T) {
	checkout, a, _ := readPrefixFixture(t)
	readPrefixFile(t, checkout, "src/app.ts", "const Foo = 1;\n")
	readPrefixFile(t, checkout, "package.json", "{\n  \"name\": \"app\",\n  \"scripts\": {\"Bar\": \"tsc\"}\n}\n")
	quoted := "src/app.ts:1:const Foo = 1;\npackage.json:3:  \"scripts\": {\"Bar\": \"tsc\"}\n"
	assertReadPrefix(t, verifiedReadPaths(checkout, "cat dir/a.go; rg -n 'Foo|\"Bar\"' src package.json", a+quoted), []string{"dir/a.go"})
	assertReadPrefix(t, verifiedReadPaths(checkout, "cat dir/a.go; rg -n Foo .", a+"src/app.ts:1:const Foo = 1;\n"), []string{"dir/a.go"})
}

func TestVerifiedReadPathsExactSed(t *testing.T) {
	checkout, a, _ := readPrefixFixture(t)
	body := "one\ntwo\nthree\nfour\nfive\n"
	readPrefixFile(t, checkout, "dir/c.go", body)
	assertReadPrefix(t, verifiedReadPaths(checkout, "sed -n '1,5p' dir/c.go", body), []string{"dir/c.go"})
	assertReadPrefix(t, verifiedReadPaths(checkout, "sed -n 1,5p dir/c.go", body), []string{"dir/c.go"})
	assertReadPrefix(t, verifiedReadPaths(checkout, "cat dir/a.go; sed -n '2,4p' dir/c.go", a+"two\nthree\nfour\n"), []string{"dir/a.go"})
	assertReadPrefix(t, verifiedReadPaths(checkout, "cat dir/a.go; sed -n '1,2p;4,5p' dir/c.go", a+"one\ntwo\nfour\nfive\n"), []string{"dir/a.go"})
}

func TestVerifiedReadPathsTailRejects(t *testing.T) {
	checkout, a, _ := readPrefixFixture(t)
	readPrefixFile(t, checkout, "src/app.ts", "const Foo = 1;\n")
	readPrefixFile(t, checkout, "dir/c.go", "one\ntwo\nthree\n")
	readPrefixFile(t, checkout, "other", "Foo\n")
	hit := "other:1:Foo\n"
	for _, tc := range []struct{ name, command, stdout string }{
		{"forged sed", "cat dir/a.go; sed -n '1,1p' dir/c.go", a + "ONE\n"},
		{"sed extra", "cat dir/a.go; sed -n '1,1p' dir/c.go", a + "one\ntwo\n"},
		{"sed short", "cat dir/a.go; sed -n '1,2p' dir/c.go", a + "one\n"},
		{"sed body", "cat dir/a.go; sed -n '2,3p' dir/c.go", a + "one\ntwo\nthree\n"},
		{"sed past", "cat dir/a.go; sed -n '2,9p' dir/c.go", a + "two\nthree\n"},
		{"rg bare", "cat dir/a.go; rg -n Foo other", a + "hit\n"},
		{"rg text", "cat dir/a.go; rg -n Foo other", a + "Foo\n"},
		{"rg nopath", "cat dir/a.go; rg -n Foo other", a + "other:Foo\n"},
		{"rg zero", "cat dir/a.go; rg -n Foo other", a + "0:Foo\n"},
		{"rg blank", "cat dir/a.go; rg -n Foo other", a + "\n"},
		{"rg missing", "cat dir/a.go; rg -n Foo other", a},
		{"rg double dotslash", "cat dir/a.go; rg -n Foo .", a + "././src/app.ts:1:const Foo = 1;\n"},
		{"rg diag", "cat dir/a.go; rg -n Foo other", a + "rg: other: No such file or directory (os error 2)\n"},
		{"rg mixed", "cat dir/a.go; rg -n Foo other", a + hit + "rg: other: IO error\n"},
		{"sed diag", "cat dir/a.go; sed -n '1,1p' dir/c.go", a + "sed: can't read dir/c.go: No such file or directory\n"},
		{"head extra", "cat dir/a.go; rg -n Foo other | head -1", a + hit + "other:2:Foo\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertNilPaths(t, checkout, tc.command, tc.stdout)
		})
	}
	t.Run("eligible", func(t *testing.T) {
		cmd := "cat dir/a.go; rg -n Foo other"
		out := a + hit
		if got := verifiedScopedPaths(checkout, cmd, out, func([]string) bool { return false }); got != nil {
			t.Fatalf("eligible false: %#v", got)
		}
	})
	t.Run("eligible sed", func(t *testing.T) {
		cmd := "cat dir/a.go; sed -n '1,1p' dir/c.go"
		out := a + "one\n"
		if got := verifiedScopedPaths(checkout, cmd, out, func(paths []string) bool {
			return slices.Equal(paths, []string{"dir/a.go"})
		}); got != nil {
			t.Fatalf("eligible omitted sed: %#v", got)
		}
	})
}
