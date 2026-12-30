package capture

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

func TestHandoffSlugMatchesNode(t *testing.T) {
	// Same vectors as src/knowledge/__tests__/handoff.test.ts.
	for in, want := range map[string]string{
		"feat/billing":           "feat-billing",
		"user/ünï code//x":       "user-n-code-x",
		"..hidden.":              "hidden",
		"///":                    "branch",
		strings.Repeat("a", 120): strings.Repeat("a", 100),
	} {
		if got := HandoffSlug(in); got != want {
			t.Errorf("HandoffSlug(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestParseHandoffReadsWhatNodeWrites(t *testing.T) {
	text := "---\nmex: handoff\nversion: 1\nbranch: \"feat/billing\"\nfrom: \"Alex\"\nto: \"Sam\"\ncreated: 2026-11-15\n---\nAlex handed off feat/billing to Sam:\n- Branch: feat/billing (at 1a2b3c4)\n- From Alex: start with the tax rounding\n"
	h, ok := ParseHandoff(text)
	if !ok || h.Branch != "feat/billing" || h.From != "Alex" || !strings.HasPrefix(h.Body, "Alex handed off") || !strings.HasSuffix(h.Body, "tax rounding") {
		t.Fatalf("%+v %v", h, ok)
	}
	for _, bad := range []string{"", "no front matter", "---\nmex: note\nbranch: x\n---\nbody", "---\nmex: handoff\n---\nbody", "---\nmex: handoff\nbranch: x\n---\n"} {
		if _, ok := ParseHandoff(bad); ok {
			t.Errorf("parsed %q", bad)
		}
	}
}

const handoffFront = "mex: handoff\nversion: 1\nbranch: feat/billing\nfrom: alex\ncreated: 2026-11-15\n"

func handoffText(front, body string) string { return "---\n" + front + "---\n" + body }

// handoffWith replaces one line of the valid front matter.
func handoffWith(t *testing.T, old, repl string) string {
	t.Helper()
	if !strings.Contains(handoffFront, old+"\n") {
		t.Fatalf("no line %q", old)
	}
	if repl != "" {
		repl += "\n"
	}
	return handoffText(strings.Replace(handoffFront, old+"\n", repl, 1), "body\n")
}

func handoffJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestParseHandoffAccepts(t *testing.T) {
	valid := handoffText(handoffFront, "body\n")
	legacy := Handoff{Branch: "feat/billing", From: "alex", Body: "body"}
	with := func(old, repl string) string { return handoffWith(t, old, repl) }
	branch := func(raw string) string { return with("branch: feat/billing", "branch: "+raw) }
	from := func(raw string) string { return with("from: alex", "from: "+raw) }
	wantBranch := func(b string) Handoff { return Handoff{Branch: b, From: "alex", Body: "body"} }
	wantFrom := func(f string) Handoff { return Handoff{Branch: "feat/billing", From: f, Body: "body"} }
	wantBody := func(b string) Handoff { return Handoff{Branch: "feat/billing", From: "alex", Body: b} }
	cases := []struct {
		name, text string
		want       Handoff
	}{
		{"legacy plain", valid, legacy},
		{"crlf", strings.ReplaceAll(valid, "\n", "\r\n"), legacy},
		{"no final newline", strings.TrimSuffix(valid, "\n"), legacy},
		{"padded body", handoffText(handoffFront, "\n  body \n\n"), legacy},
		{"rule in body", handoffText(handoffFront, "a\n---\nb\n"), wantBody("a\n---\nb")},
		{"replacement rune in body", handoffText(handoffFront, "a\uFFFDb"), wantBody("a\uFFFDb")},
		{"any order", handoffText("created: 2026-11-15\nfrom: alex\nbranch: feat/billing\nversion: 1\nmex: handoff\n", "body"), legacy},
		{"json to", handoffText(handoffFront+"to: \"Sam Lee\"\n", "body"), legacy},
		{"plain to", handoffText(handoffFront+"to: sam\n", "body"), legacy},
		{"single-quoted to", handoffText(handoffFront+"to: 'Sam'\n", "body"), legacy},
		{"leap day", with("created: 2026-11-15", "created: 2024-02-29"), legacy},
		{"json branch", branch(`"feat/billing"`), legacy},
		{"single-quoted branch", branch(`'feat/billing'`), legacy},
		{"single-quoted from", from(`'Alex Smith'`), wantFrom("Alex Smith")},
		{"plain from with space", from("a teammate"), wantFrom("a teammate")},
		{"plain dotted branch", branch("release/1.2_rc-3"), wantBranch("release/1.2_rc-3")},
		{"plain numeric branch", branch("1234"), wantBranch("1234")},
		{"escaped quotes", from(`"Alex \"Al\" Smith"`), wantFrom(`Alex "Al" Smith`)},
		{"escaped quote at end", from(`"\"Al\""`), wantFrom(`"Al"`)},
		{"escaped backslash", from(`"Alex\\"`), wantFrom(`Alex\`)},
		{"escaped backslash before u", from(`"a\\ud800"`), wantFrom(`a\ud800`)},
		{"json punctuation", from(`"[Alex]: #1, {x} 'y'"`), wantFrom(`[Alex]: #1, {x} 'y'`)},
		{"escaped quote in branch", branch(`"feat/\"x\""`), wantBranch(`feat/"x"`)},
		{"json escapes", branch(`"feat\/\u0062illing"`), legacy},
		{"surrogate pair", branch(`"feat/\ud83d\ude80"`), wantBranch("feat/🚀")},
		{"json unicode and case", branch(`"Feat/Ünïcode-日本"`), wantBranch("Feat/Ünïcode-日本")},
		{"plain unicode and case", branch("Feat/Ünïcode-日本"), wantBranch("Feat/Ünïcode-日本")},
		{"single-quoted unicode and case", branch("'Feat/Ünïcode-日本'"), wantBranch("Feat/Ünïcode-日本")},
		{"decomposed unicode", branch("\"cafe\u0301\""), wantBranch("cafe\u0301")},
	}
	before := GitCalls()
	for _, c := range cases {
		if got, ok := ParseHandoff(c.text); !ok || got != c.want {
			t.Errorf("%s: ParseHandoff(%q) = %+v %v, want %+v", c.name, c.text, got, ok, c.want)
		}
	}
	if GitCalls() != before {
		t.Error("ParseHandoff started git")
	}
}

func handoffRefused(t *testing.T, name, text string) {
	t.Helper()
	if got, ok := ParseHandoff(text); ok || got != (Handoff{}) {
		t.Errorf("%s: ParseHandoff(%q) = %+v %v, want refusal", name, text, got, ok)
	}
}

func TestParseHandoffSizeLimit(t *testing.T) {
	head := handoffText(handoffFront, "")
	full := head + strings.Repeat("x", 16<<10-len(head))
	if _, ok := ParseHandoff(full); !ok {
		t.Fatal("refused a file of exactly 16 KiB")
	}
	handoffRefused(t, "over 16 KiB", full+"x")
	// The limit applies to the stored bytes, carriage returns included.
	handoffRefused(t, "crlf over 16 KiB", strings.ReplaceAll(full, "\n", "\r\n"))

	root := t.TempDir()
	rel := filepath.FromSlash(HandoffRel("feat/billing"))
	handoffPut(t, root, rel, full)
	if _, ok := readHandoff(root, "feat/billing"); !ok {
		t.Error("readHandoff refused a file of exactly 16 KiB")
	}
	handoffPut(t, root, rel, strings.ReplaceAll(full, "\n", "\r\n"))
	if _, ok := readHandoff(root, "feat/billing"); ok {
		t.Error("readHandoff read a CRLF file over 16 KiB")
	}
}

func handoffPut(t *testing.T, root, rel, text string) {
	t.Helper()
	path := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestParseHandoffSharedVectors runs the table that
// src/knowledge/__tests__/handoff-format.test.ts also reads.
func TestParseHandoffSharedVectors(t *testing.T) {
	var table struct {
		Base       string
		Fields     map[string]string
		Scalars    [][2]string
		BadScalars []string
		Accept     [][4]string
		Refuse     [][2]string
	}
	if err := json.Unmarshal([]byte(testdata(t, "handoff-vectors.json")), &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Scalars) == 0 || len(table.BadScalars) == 0 || len(table.Accept) == 0 || len(table.Refuse) == 0 {
		t.Fatal("empty vector table")
	}
	edit := func(old, repl string) string {
		if !strings.Contains(table.Base, old) {
			t.Fatalf("no %q in base", old)
		}
		return strings.Replace(table.Base, old, repl, 1)
	}
	check := func(text, key, value string) {
		want := Handoff{Branch: table.Fields["branch"], From: table.Fields["from"]}
		switch key {
		case "branch":
			want.Branch = value
		case "from":
			want.From = value
		}
		if got, ok := ParseHandoff(text); !ok || got.Branch != want.Branch || got.From != want.From {
			t.Errorf("ParseHandoff(%q) = %+v %v, want %+v", text, got, ok, want)
		}
	}
	check(table.Base, "", "")
	for _, key := range []string{"branch", "from", "to"} {
		old := key + ": " + table.Fields[key]
		for _, c := range table.Scalars {
			check(edit(old, key+": "+c[0]), key, c[1])
		}
		for _, raw := range table.BadScalars {
			handoffRefused(t, key, edit(old, key+": "+raw))
		}
	}
	for _, c := range table.Accept {
		check(edit(c[0], c[1]), c[2], c[3])
	}
	for _, c := range table.Refuse {
		handoffRefused(t, c[0], edit(c[0], c[1]))
	}
}

func TestBranchKeepsExactName(t *testing.T) {
	root := t.TempDir()
	const nbsp = "feat/billing\u00a0"
	for head, want := range map[string]string{
		"ref: refs/heads/feat/billing":     "feat/billing",
		"ref: refs/heads/feat/billing\n":   "feat/billing",
		"ref: refs/heads/feat/billing\r\n": "feat/billing",
		"ref: refs/heads/" + nbsp:          nbsp,
		"ref: refs/heads/" + nbsp + "\n":   nbsp,
		"ref: refs/heads/" + nbsp + "\r\n": nbsp,
		"ref: refs/heads/\u3000feat\n":     "\u3000feat",
		"ref: refs/heads/feat/billing\n\n": "",
		" ref: refs/heads/feat/billing\n":  "",
		"ref: refs/heads/\n":               "",
		strings.Repeat("a", 40) + "\n":     "",
	} {
		handoffPut(t, root, filepath.Join(".git", "HEAD"), head)
		if got := Branch(root); got != want {
			t.Errorf("HEAD %q: Branch = %q, want %q", head, got, want)
		}
	}
	// A branch ending in a Unicode space never takes its neighbour's handoff.
	handoffPut(t, root, filepath.FromSlash(HandoffRel(nbsp)), handoffText(handoffFront, "body\n"))
	handoffPut(t, root, filepath.Join(".git", "HEAD"), "ref: refs/heads/"+nbsp+"\n")
	before := GitCalls()
	if c, ok := HandoffCarry(contract.Event{Checkout: root, SessionID: "s"}); ok || GitCalls() != before {
		t.Errorf("HandoffCarry on %q = %+v %v, git calls %d", nbsp, c, ok, GitCalls()-before)
	}
}

func TestParseHandoffRefusesMalformedFiles(t *testing.T) {
	valid := handoffText(handoffFront, "body\n")
	for _, c := range []struct{ name, text string }{
		{"invalid utf8 in body", handoffText(handoffFront, "bo\xffdy\n")},
		{"invalid utf8 in branch", handoffWith(t, "branch: feat/billing", "branch: \"feat\xc3\"")},
		{"encoded surrogate", handoffText(handoffFront, "\xed\xa0\x80")},
		{"nul in body", handoffText(handoffFront, "bo\x00dy\n")},
		{"nul in from", handoffWith(t, "from: alex", "from: al\x00ex")},
		{"bare cr in body", handoffText(handoffFront, "bo\rdy\n")},
		{"trailing cr", valid + "\r"},
		{"cr cr lf", strings.Replace(valid, "\n", "\r\r\n", 1)},
		{"cr only", strings.ReplaceAll(valid, "\n", "\r")},
		{"empty body", handoffText(handoffFront, "")},
		{"blank body", handoffText(handoffFront, " \n\t\n\u00a0\n")},
		{"empty front matter", handoffText("", "body\n")},
		{"empty front matter before a rule", handoffText("", handoffFront+"---\nbody\n")},
		{"bom", "\uFEFF" + valid},
		{"text before", "\n" + valid},
		{"no closing delimiter", "---\n" + handoffFront + "body\n"},
		{"closing delimiter at eof", "---\n" + handoffFront + "---"},
		{"blank line", handoffText(handoffFront+"\n", "body\n")},
		{"comment line", handoffText(handoffFront+"# note\n", "body\n")},
		{"no colon", handoffText(handoffFront+"to\n", "body\n")},
		{"list item", handoffText(handoffFront+"- to: sam\n", "body\n")},
		{"continuation", handoffWith(t, "from: alex", "from: alex\n  smith")},
		{"unknown field", handoffText(handoffFront+"owner: sam\n", "body\n")},
		{"capitalized field", handoffWith(t, "branch: feat/billing", "Branch: feat/billing")},
		{"quoted field", handoffWith(t, "branch: feat/billing", `"branch": feat/billing`)},
		{"indented field", handoffWith(t, "branch: feat/billing", " branch: feat/billing")},
		{"space before colon", handoffWith(t, "branch: feat/billing", "branch : feat/billing")},
		{"no space after colon", handoffWith(t, "branch: feat/billing", "branch:feat/billing")},
		{"tab after colon", handoffWith(t, "branch: feat/billing", "branch:\tfeat/billing")},
		{"duplicate to", handoffText(handoffFront+"to: sam\nto: sam\n", "body\n")},
		{"conflicting branch", handoffText(handoffFront+"branch: other\n", "body\n")},
		{"wrong kind", handoffWith(t, "mex: handoff", "mex: note")},
		{"capitalized kind", handoffWith(t, "mex: handoff", "mex: Handoff")},
	} {
		handoffRefused(t, c.name, c.text)
	}
	for _, d := range []string{"--", "----", "--- ", " ---", "---yaml", "...", "==="} {
		handoffRefused(t, "opening "+d, d+"\n"+handoffFront+"---\nbody\n")
		handoffRefused(t, "closing "+d, "---\n"+handoffFront+d+"\nbody\n")
		handoffRefused(t, "closing "+d+" before a rule", "---\n"+handoffFront+d+"\nbody\n---\nmore\n")
	}
	for _, line := range strings.Split(strings.TrimSuffix(handoffFront, "\n"), "\n") {
		handoffRefused(t, "missing "+line, handoffWith(t, line, ""))
		handoffRefused(t, "duplicate "+line, handoffText(handoffFront+line+"\n", "body\n"))
		k, _, _ := strings.Cut(line, ":")
		handoffRefused(t, "empty "+k, handoffWith(t, line, k+":"))
		for _, v := range []string{"", " ", `""`, `"  "`, `''`, `' '`} {
			handoffRefused(t, "blank "+k, handoffWith(t, line, k+": "+v))
		}
	}
	for _, v := range []string{"", `""`, `" "`, `''`, "[sam]", "null"} {
		handoffRefused(t, "bad to", handoffText(handoffFront+"to: "+v+"\n", "body\n"))
	}
	for _, v := range []string{"0", "2", "10", "01", "1.0", "+1", "-1", "v1", "one", "[1]", "1 # x"} {
		handoffRefused(t, "version "+v, handoffWith(t, "version: 1", "version: "+v))
	}
	for _, v := range []string{"2026-02-29", "2026-02-30", "2026-13-01", "2026-00-10", "2026-11-00", "2026-11-31",
		"2026-1-15", "2026-11-5", "26-11-15", "20261115", "2026/11/15", "15-11-2026", "+026-11-15",
		"2026-11-15T10:00:00Z", "2026-11-15 10:00", "yesterday", "２０２６-11-15"} {
		handoffRefused(t, "created "+v, handoffWith(t, "created: 2026-11-15", "created: "+v))
	}
}

func TestParseHandoffRefusesBadScalars(t *testing.T) {
	for _, v := range []string{
		// Broken JSON strings.
		`"`, `"abc`, `abc"`, `"abc\`, `"abc\"`, `"a"b"`, `"a" "b"`, `""abc""`, `"abc" x`, `"abc" `, `"abc",`,
		`"a\x41"`, `"a\'b"`, `"a\u12"`, `"a\uZZZZ"`, `"a\u0000b"`, `"a\nb"`, `"a\rb"`, `"a\tb"`, "\"a\tb\"",
		// Unbalanced or ambiguous single quotes.
		`'`, `'abc`, `abc'`, `'abc"`, `"abc'`, `'a'b'`, `'a''b'`, `''abc''`, `'a\'b'`, `'a\nb'`, `'"abc"'`, `'abc' x`,
		// Plain values that are not one clear scalar.
		`[a, b]`, `[a]`, `{a: b}`, `{a}`, `|`, `>`, `|-`, `&a b`, `*a`, `!!str a`, `#a`, `a #b`, `a: b`, `a:`,
		`- a`, `-`, `? a`, `~`, `null`, `NULL`, `a"b`, `a\b`, " a", "a ", "a\u00a0", "a\tb", "a\x7fb",
	} {
		handoffRefused(t, "branch", handoffWith(t, "branch: feat/billing", "branch: "+v))
		handoffRefused(t, "from", handoffWith(t, "from: alex", "from: "+v))
	}
	for _, v := range []string{
		`"\ud800"`, `"a\udc00"`, `"a\uD83D"`, `"\ude80\ud83d"`, `"\ud83d\u0041"`, `"\ud83dx"`,
		`"a\ufffd"`, `"a\uFFFD"`, "\"a\uFFFD\"", "a\uFFFD", "'a\uFFFD'",
		`" feat/billing"`, `"feat/billing "`, `"\u0020feat/billing"`, "\"feat/billing\u00a0\"",
		`' feat/billing'`, `'feat/billing '`,
	} {
		handoffRefused(t, "branch", handoffWith(t, "branch: feat/billing", "branch: "+v))
	}
}

func TestReadHandoffNeedsTheExactBranch(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, ".mex", "handoffs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	put := func(branch, raw string) {
		t.Helper()
		text := handoffWith(t, "branch: feat/billing", "branch: "+raw)
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(HandoffRel(branch))), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	long := strings.Repeat("a", 100)
	for _, c := range []struct{ branch, other string }{
		{"feat/billing", "feat-billing"},
		{"feat/billing", "feat//billing"},
		{"feat/billing", "Feat/Billing"},
		{"feat/billing", "-feat/billing"},
		{"feat/ü", "feat/ö"},
		{"日本", "中国"},
		{long + "x", long + "y"},
	} {
		put(c.branch, handoffJSON(c.other))
		if _, ok := readHandoff(root, c.branch); ok {
			t.Errorf("%q read the handoff of %q", c.branch, c.other)
		}
		put(c.branch, handoffJSON(c.branch))
		if _, ok := readHandoff(root, c.branch); !ok {
			t.Errorf("%q did not read its own handoff", c.branch)
		}
	}
	// Spellings the old parser trimmed into feat/billing.
	for _, raw := range []string{" feat/billing", "feat/billing ", `" feat/billing"`, `'feat/billing '`,
		`"feat/billing`, `feat/billing'`, `""feat/billing""`, `'"feat/billing"'`} {
		put("feat/billing", raw)
		if _, ok := readHandoff(root, "feat/billing"); ok {
			t.Errorf("%q passed for feat/billing", raw)
		}
	}
}
