package shellparse

import (
	"reflect"
	"strings"
	"testing"
)

const root = "/proj"

func r(path string, offset, limit, tail int) Read {
	return Read{Path: Resolve(root, path), Offset: offset, Limit: limit, Tail: tail}
}

func TestSegments(t *testing.T) {
	got := Segments(`cd src && grep -n "a|b" x.ts | head -5; echo 'x;y'`)
	want := []string{"cd src", `grep -n "a|b" x.ts`, "head -5", "echo 'x;y'"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q", got)
	}
	if !reflect.DeepEqual(CommandParts(`cd src && grep -n "a|b" x.ts | head -5; echo 'x;y'`), want) {
		t.Fatal("CommandParts diverged from Segments")
	}
}

func TestCommandPartsSkipScriptBodies(t *testing.T) {
	body := strings.Repeat("s=1\n", 40)
	script := "cat > /tmp/edit.py <<'EOF'\n" + body + "EOF\nnode edit.mjs; npm run check\n"
	parts := CommandParts(script)
	if !containsPart(parts, "node edit.mjs") || !containsPart(parts, "npm run check") || containsPart(parts, "s=1") {
		t.Fatalf("parts = %q", parts)
	}
	if i, j := partIndex(parts, "node edit.mjs"), partIndex(parts, "npm run check"); i < 0 || j < 0 || i > j {
		t.Fatalf("check is not after the script: %q", parts)
	}
	// A newline after the script is the separator. It must not be swallowed.
	bare := "cat > core/order.js <<'EOF'\nbody\nEOF\nnpm run check\n"
	if parts = CommandParts(bare); !containsPart(parts, "npm run check") || containsPart(parts, "body") {
		t.Fatalf("newline after the script was lost: %q", parts)
	}
	// A line of the script is not a command, even when it looks like the check.
	quoted := "cat > /tmp/edit.py <<'EOF'\nnpm run check\nEOF\nnode edit.mjs\n"
	parts = CommandParts(quoted)
	if containsPart(parts, "npm run check") || !containsPart(parts, "node edit.mjs") {
		t.Fatalf("script line counted as a command: %q", parts)
	}
	ps := "Set-Content core/a.js -Value @'\n" + strings.Repeat("line\n", 30) + "'@; npm run check"
	parts = CommandParts(ps)
	if !containsPart(parts, "npm run check") || containsPart(parts, "line") {
		t.Fatalf("here-string: %q", parts)
	}
	compact := CompactCommand(script)
	if strings.Contains(compact, "s=1") || !strings.Contains(compact, "npm run check") || len(compact) > 200 {
		t.Fatalf("compact = %q (%d)", compact, len(compact))
	}
	if CompactCommand("npm test") != "npm test" {
		t.Fatal("a short command was rewritten")
	}
	huge := strings.Repeat("echo a;", 20000) + "npm run check"
	parts = CommandParts(huge)
	if len(parts) == 0 || parts[0] != TruncatedPart || !containsPart(parts, "npm run check") {
		head := ""
		if len(parts) > 0 {
			head = parts[0]
		}
		t.Fatalf("huge command dropped its tail: %d parts, head %q", len(parts), head)
	}
}

func containsPart(parts []string, want string) bool {
	return partIndex(parts, want) >= 0
}

func partIndex(parts []string, want string) int {
	for i, p := range parts {
		if strings.TrimSpace(p) == want {
			return i
		}
	}
	return -1
}

func TestResolve(t *testing.T) {
	cases := []struct{ cwd, p, want string }{
		{"/proj", "src/a.ts", "/proj/src/a.ts"},
		{"/proj", "../x/./a.ts", "/x/a.ts"},
		{"/proj", "/c/work/a.ts", "c:/work/a.ts"},
		{`C:\proj`, `C:\other\a.ts`, "C:/other/a.ts"},
		{`C:\proj`, `src\a.ts`, "C:/proj/src/a.ts"},
		{"/probe/repo", `/probe/repo\math.js`, "/probe/repo/math.js"},
		{"/proj", "", "/proj"},
	}
	for _, c := range cases {
		if got := Resolve(c.cwd, c.p); got != c.want {
			t.Errorf("Resolve(%q, %q) = %q, want %q", c.cwd, c.p, got, c.want)
		}
	}
}

func TestPosixReads(t *testing.T) {
	cases := []struct {
		cmd     string
		precise bool
		want    []Read
	}{
		{"sed -n 10,20p src/a.ts", false, []Read{r("src/a.ts", 10, 11, 0)}},
		{"head -n 5 src/a.ts", false, []Read{r("src/a.ts", 1, 5, 0)}},
		{"head -3 src/a.ts", false, []Read{r("src/a.ts", 1, 3, 0)}},
		{"tail --lines=4 src/a.ts", false, []Read{r("src/a.ts", 0, 0, 4)}},
		{"cat src/a.ts src/b.ts", false, []Read{r("src/a.ts", 0, 0, 0), r("src/b.ts", 0, 0, 0)}},
		{"cd src; cat a.ts", false, []Read{r("src/a.ts", 0, 0, 0)}},
		{"nl -ba src/a.ts | sed -n 5,9p", true, []Read{r("src/a.ts", 5, 5, 0)}},
		{"cat 'src/a b.ts' | sed -n '3p'", true, []Read{r("src/a b.ts", 3, 1, 0)}},
		{"cat $(ls) ", false, nil},
		{"sed -n 0p a.ts", false, nil},
		{"head -n x a.ts", false, nil},
		{"npm test", false, nil},
		{"cat src/a.ts 2>/dev/null", false, []Read{r("src/a.ts", 0, 0, 0)}},
		{"less src/a.ts", false, []Read{r("src/a.ts", 0, 0, 0)}},
		{"more +10 src/a.ts", false, []Read{r("src/a.ts", 0, 0, 0)}},
		{"rg -n pattern core/money.js", false, []Read{r("core/money.js", 0, 0, 0)}},
		{"git grep -n pattern -- core/order.js", false, []Read{r("core/order.js", 0, 0, 0)}},
		{"cat src/a.ts > /dev/null", false, nil},
		{"grep -r foo .", false, nil},
		{"git show HEAD:file", false, nil},
		{"echo core/order.js", false, nil},
		{"rg -n pattern core", false, nil},
	}
	for _, c := range cases {
		got := Reads(c.cmd, root, c.precise)
		if len(got) == 0 && len(c.want) == 0 {
			continue
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%q: got %+v, want %+v", c.cmd, got, c.want)
		}
	}
}

// The PowerShell cases are the prototype's, with paths now absolute.
func TestPowerShellReads(t *testing.T) {
	cases := []struct {
		cmd  string
		want Read
	}{
		{"Get-Content -Path 'src/core file.ts' -TotalCount 5", r("src/core file.ts", 1, 5, 0)},
		{"gc src/core.ts -Head 3", r("src/core.ts", 1, 3, 0)},
		{"cat -Path src/core.ts -First 4", r("src/core.ts", 1, 4, 0)},
		{"type src/core.ts -Tail 7", r("src/core.ts", 0, 0, 7)},
		{"Get-Content src/core.ts | Select-Object -First 2", r("src/core.ts", 1, 2, 0)},
		{"Get-Content src/core.ts | Select-Object -Last 2", r("src/core.ts", 0, 0, 2)},
		{"(Get-Content 'src/core.ts')[3..8]", r("src/core.ts", 4, 6, 0)},
		{"GET-CONTENT src/core.ts -TotalCount 10 | Select-Object -Last 3", r("src/core.ts", 8, 3, 0)},
		{"cd src; gc core.ts", r("src/core.ts", 0, 0, 0)},
		{"gc x.ts -Raw", r("x.ts", 0, 0, 0)},
		{"$content = Get-Content routes.json -Raw", r("routes.json", 0, 0, 0)},
		{"Get-Content core/order.js 2>$null", r("core/order.js", 0, 0, 0)},
	}
	for _, c := range cases {
		got := Reads(c.cmd, root, false)
		if len(got) != 1 || got[0] != c.want {
			t.Errorf("%q: got %+v, want %+v", c.cmd, got, c.want)
		}
	}
	// -Raw is a whole-file read. Live sessions use it; an unknown flag used to
	// drop the read, which hid the file from anchored rules.
	for _, cmd := range []string{"Get-Content $path", "gc *.ts", "gc x.ts -Tail nope", "(Get-Content x.ts)[8..3]", "gc *.ts -Raw", "Get-Content $path -Raw"} {
		if got := Reads(cmd, root, false); len(got) != 0 {
			t.Errorf("%q should abstain, got %+v", cmd, got)
		}
	}
}

func TestSearchPattern(t *testing.T) {
	cases := map[string]string{
		"Select-String -Path src/*.ts -Pattern 'calculateOrderTotal'": "calculateOrderTotal",
		"sls -Pattern 'one|two' -Path src/core.ts":                    "one|two",
		"Get-ChildItem src -Recurse | Select-String -Pattern total":   "total",
		"rg -n --glob '*.ts' applyDiscount src":                       "applyDiscount",
		"cd src && grep -rn -e total .":                               "total",
		"git grep --regexp=foo":                                       "foo",
		"rg -t ts -- -leading":                                        "-leading",
		"grep -rn --include '*.ts' total src":                         "total",
		"grep -rn --exclude-dir node_modules total src":               "total",
	}
	for cmd, want := range cases {
		if SearchSegment(cmd) == "" {
			t.Errorf("%q: no search segment", cmd)
		}
		if got := SearchPattern(cmd); got != want {
			t.Errorf("%q: pattern %q, want %q", cmd, got, want)
		}
	}
	if SearchPattern("npm test") != "" {
		t.Error("npm test is not a search")
	}
	if got := SearchCwd("cd src && rg x", root); got != Resolve(root, "src") {
		t.Errorf("search cwd = %q", got)
	}
}

func TestOutput(t *testing.T) {
	body := "src/core.ts:2:total\n"
	got, code := Output("Exit code: 0\nWall time: 0.1 seconds\nOutput:\n" + body)
	if got != body || code == nil || *code != 0 {
		t.Errorf("got %q %v", got, code)
	}
	got, code = Output("Exit code: 1\r\nWall time: 2 seconds\r\nOutput:\r\nboom")
	if got != "boom" || code == nil || *code != 1 {
		t.Errorf("got %q %v", got, code)
	}
	got, code = Output(body)
	if got != body || code != nil {
		t.Errorf("plain output changed: %q %v", got, code)
	}
}

// PowerShell's `*>` sends every stream to a file; the command is what's left.
func TestWithoutRedirectsDropsPowerShellAllStreams(t *testing.T) {
	for in, want := range map[string]string{
		`npm run typecheck *> "$lane/typecheck.log"`: "npm run typecheck",
		`npm run build:node *>> build.log`:           "npm run build:node",
		`ls *.ts`:                                    "ls *.ts",
	} {
		if got := strings.Join(strings.Fields(WithoutRedirects(in)), " "); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}

// A redirect to another stream (`2>&1`, `>&2`, `>&-`) or `>& file` leaves no
// word behind: `npm test 2>&1` is the command `npm test`, not `npm test 1`.
func TestWithoutRedirectsDropsStreamCopies(t *testing.T) {
	for in, want := range map[string]string{
		`npm test 2>&1`:                   "npm test",
		`npm test 2>&1 | tail -5`:         "npm test | tail -5",
		`go test ./... >&2`:               "go test ./...",
		`make check 2>&-`:                 "make check",
		`npm run build >& build.log`:      "npm run build",
		`npm test > out.log 2>&1 && echo`: "npm test && echo",
		`echo 2 > file`:                   "echo 2",
		`echo "a >&1 b"`:                  `echo "a >&1 b"`,
	} {
		if got := strings.Join(strings.Fields(WithoutRedirects(in)), " "); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}

func TestPowerShellSkipFirst(t *testing.T) {
	for _, tc := range []struct {
		cmd  string
		want Read
	}{
		{"Get-Content -Path 'src/core file.ts' | Select-Object -Skip 20 -First 14", r("src/core file.ts", 21, 14, 0)},
		{"GET-CONTENT -LiteralPath \"src/file.ts\"|select-object -First 14 -skip 20", r("src/file.ts", 21, 14, 0)},
		{"gc file.ts | Select-Object -Skip 0 -First 1", r("file.ts", 1, 1, 0)},
		{"Get-Content file.ts | Select-Object -Skip 2147483646 -First 1", r("file.ts", 2147483647, 1, 0)},
		{"Get-Content file.ts | Select-Object -First 14", r("file.ts", 1, 14, 0)},
		{"Get-Content file.ts -Head 7 | Select-Object -Last 2", r("file.ts", 6, 2, 0)},
	} {
		for _, precise := range []bool{false, true} {
			if got := Reads(tc.cmd, root, precise); !reflect.DeepEqual(got, []Read{tc.want}) {
				t.Errorf("%q (precise=%t): got %v, want %v", tc.cmd, precise, got, tc.want)
			}
		}
	}
}

func TestPowerShellSkipFirstAbstains(t *testing.T) {
	const reader = "Get-Content file.ts"
	const slice = "Select-Object -Skip 20 -First 14"
	for _, args := range []string{
		"-First 99999999999999999999", "-Last 2147483648",
		"-Skip 20", "-First 0 -Skip 20", "-Skip -1 -First 14", "-Skip 20 -First -1",
		"-Skip 1.5 -First 14", "-Skip $n -First 14", "-First (2+3) -Skip 20",
		"-Skip 2 -Skip 3", "-First 2 -First 3", "-Skip 1 -Last 2",
		"-Skip 2 -First 3 -Unique", "-Skip 2 -First 3 -Skip 4",
		"-Skip 2147483647 -First 1", "-First 2147483648 -Skip 0",
		"-Skip 18446744073709551616 -First 2", "-First 18446744073709551616 -Skip 0",
	} {
		if got := Reads(reader+" | Select-Object "+args, root, true); len(got) != 0 {
			t.Errorf("unexpected read with %q: %v", args, got)
		}
	}
	for _, cmd := range []string{
		reader + " -Raw | " + slice, reader + " -Delimiter x | " + slice,
		reader + " -Tail 10 | " + slice, reader + " -TotalCount 25 | " + slice,
		"(" + reader + ")[2..8] | " + slice, reader + " -Unknown | " + slice,
		reader + " other.ts | " + slice, reader + ",other.ts | " + slice,
		"Get-Content *.ts | " + slice, "Get-Content $path | " + slice,
		reader + " ; Select-Object -First 14", reader + " ; " + slice, reader + " || " + slice, reader + " | | " + slice,
		reader + " | Where-Object { $_ } | " + slice, reader + " | " + slice + " | Out-Null",
		reader + " | Select-Object -First 30 | " + slice, "echo file.ts | " + reader + " | " + slice,
		reader + " | " + slice + " > out", reader + " | " + slice + " |",
		strings.Repeat(" ", maxCommand-len(reader+" | "+slice)) + reader + " | " + slice + " -Unique",
	} {
		if got := Reads(cmd, root, true); len(got) != 0 {
			t.Errorf("unexpected read for %q: %v", strings.TrimSpace(cmd), got)
		}
	}
}
