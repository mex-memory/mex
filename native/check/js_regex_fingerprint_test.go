package check

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/index"
)

func spanFP(code string, lang language, kind, name string) string {
	n := strings.Count(code, "\n") + 1
	return fingerprintSpan([]byte(code), lang, 1, n, kind, name)
}

func TestJSRegexFingerprint(t *testing.T) {
	same := func(t *testing.T, lang language, a, b string) {
		t.Helper()
		if spanFP(a, lang, "function", "read") != spanFP(b, lang, "function", "read") {
			t.Fatalf("expected the same fingerprint:\n%s\n%s", a, b)
		}
	}
	diff := func(t *testing.T, lang language, a, b string) {
		t.Helper()
		if spanFP(a, lang, "function", "read") == spanFP(b, lang, "function", "read") {
			t.Fatalf("expected different fingerprints:\n%s\n%s", a, b)
		}
	}

	for _, file := range []string{"read.js", "read.ts", "read.tsx"} {
		lang := languageOf(file)
		t.Run(file, func(t *testing.T) {
			// Escaped slash plus a comment delimiter used to swallow flags and following code.
			diff(t, lang, "function read(x) { return x.match(/\\//)?.length }\n", "function read(x) { return x.match(/\\//g)?.length }\n")
			diff(t, lang, "function read(x) { return x.match(/\\//g)?.length }\n", "function read(x) { return x.match(/\\//g)?.size }\n")
			diff(t, lang, "function read(x) { return x.match(/\\//)?.length }\n", "function read(x) { return x.match(/\\/*/)?.length }\n")
			diff(t, lang, "function read(x) { return x.match(/\\/*/) }\n", "function read(x) { return x.match(/\\/*/g) }\n")

			// Character classes can contain // or /* without ending the literal.
			diff(t, lang, "function read(x) { return x.match(/[//]/)?.length }\n", "function read(x) { return x.match(/[//]/g)?.length }\n")
			diff(t, lang, "function read(x) { return x.match(/[//]/g)?.length }\n", "function read(x) { return x.match(/[//]/g)?.size }\n")
			diff(t, lang, "function read(x) { return x.match(/[//]/) }\n", "function read(x) { return x.match(/[/*]/) }\n")
			diff(t, lang, "function read(x) { return /[\\//]/g }\n", "function read(x) { return /[\\//]/i }\n")
			diff(t, lang, "function read(x) { return x.match(/[// ]/) }\n", "function read(x) { return x.match(/[//]/) }\n")
			diff(t, lang, "function read(x) { return x.match(/[//,]/) }\n", "function read(x) { return x.match(/[//]/) }\n")
			diff(t, lang, "function read(x) { return x.match(/[//;]/) }\n", "function read(x) { return x.match(/[//]/) }\n")
			diff(t, lang, "function read(x) { return x.match(/[// ]/g) }\n", "function read(x) { return x.match(/[// ]/i) }\n")
			diff(t, lang, "function read() { return /[//]/ }\n", "function read() { return \"/[//]/\" }\n")
			same(t, lang, "function read(x) { return x.match(/['//]/) // one\n}\n", "function read(x) { return x.match(/['//]/) // two\n}\n")
			same(t, lang, "function read(x) { return x.match(/[\"//]/) /* one */ }\n", "function read(x) { return x.match(/[\"//]/) /* two */ }\n")
			diff(t, lang, "function read(x) { return x.match(/['//]/) }\n", "function read(x) { return x.match(/[\"//]/) }\n")

			// Odd backslashes escape the slash; even backslashes do not.
			diff(t, lang, "function read(x) { return /\\\\\\//g }\n", "function read(x) { return /\\\\\\//i }\n")
			diff(t, lang, "function read(x) { return /\\\\/g }\n", "function read(x) { return /\\\\/i }\n")

			// Expression positions that can start a regex.
			diff(t, lang, "function read(x) { return /\\//g }\n", "function read(x) { return /\\//i }\n")
			diff(t, lang, "function read(x) { if (x) /[//]/g; return x }\n", "function read(x) { if (x) /[//]/i; return x }\n")
			diff(t, lang, "function read(x) { return x ? /\\//g : /\\//i }\n", "function read(x) { return x ? /\\//i : /\\//i }\n")

			// Comment-only edits, layout, trailing commas and semicolons stay held.
			same(t, lang, "function read(x) { return x.match(/\\//g)?.length // one\n}\n", "function read(x) { return x.match(/\\//g)?.length // two\n}\n")
			same(t, lang, "function read(x) { return x.match(/[//]/g) /* one */ }\n", "function read(x) { return x.match(/[//]/g) /* two */ }\n")
			same(t, lang, "function read(x) { return x.match(/\\/*/) /* one */ }\n", "function read(x) { return x.match(/\\/*/) /* two */ }\n")
			same(t, lang, "function read(x) {\n  return x.match( /[//]/g );\n}\n", "function read(x) {\n  return x.match(/[//]/g,);\n}\n")
			same(t, lang, "function read(x) {\r\n  return x.match(/\\//g)?.length\r\n}\r\n", "function read(x) {\n  return x.match(/\\//g)?.length\n}\n")

			// A recorded fingerprint must not keep matching after a real regex change.
			before := spanFP("function read(x) { return x.match(/\\//)?.length }\n", lang, "function", "read")
			after := []byte("function read(x) { return x.match(/\\//g)?.length }\n")
			if matchesFingerprint(after, lang, 1, 2, "function", "read", before) {
				t.Fatal("changed regex still matches the recorded fingerprint")
			}

			// Negative controls: comments, division, strings and ordinary regex flags.
			same(t, lang, "function read(x) { return x // /\\//g\n}\n", "function read(x) { return x // /\\//i\n}\n")
			same(t, lang, "function read(x) { return x /* /[//]/g */ }\n", "function read(x) { return x /* /[//]/i */ }\n")
			same(t, lang, "function read(x) { return x / 2 // one\n}\n", "function read(x) { return x / 2 // two\n}\n")
			diff(t, lang, "function read(x) { return x / 2 }\n", "function read(x) { return x / 3 }\n")
			diff(t, lang, "function read(x) { return x / y / g }\n", "function read(x) { return x / y / i }\n")
			diff(t, lang, "function read() { return \"/\\\\//g\" }\n", "function read() { return \"/\\\\//i\" }\n")
			diff(t, lang, "function read(x) { return /abc/g }\n", "function read(x) { return /abc/i }\n")
			same(t, lang, "function read(x) { return /abc/g // one\n}\n", "function read(x) { return /abc/g // two\n}\n")
			diff(t, lang, "function read(x) { return /[a/]/g }\n", "function read(x) { return /[a/]/i }\n")
			same(t, lang, "function read(x) { return /abc/g; }\n", "function read(x) { return /abc/g }\n")
		})
	}

	// Other languages keep treating // and /* as comments.
	sameGo := func(a, b string) {
		t.Helper()
		if spanFP(a, langCLike, "function", "read") != spanFP(b, langCLike, "function", "read") {
			t.Fatalf("C-like comments changed:\n%s\n%s", a, b)
		}
	}
	sameGo("func read() { return /\\//g }\n", "func read() { return /\\//i }\n")
	sameGo("func read() { return /[//]/g }\n", "func read() { return /[//]/i }\n")
}

func TestJSRegexSymbolCheck(t *testing.T) {
	root := t.TempDir()
	const file = "src/read.js"
	const body = "export function read(x) {\n  return x.match(/\\//)?.length // keep\n}\n"
	write(t, root, file, body)
	ix := &fakeIndex{outlines: map[string][]index.Symbol{file: {
		{Name: "read", Kind: "function", Start: 1, End: 3},
	}}}
	c, err := indexed(t, root, ix).Record("symbol", Supporting, map[string]any{"file": file, "symbol": "read"})
	if err != nil {
		t.Fatal(err)
	}
	check := func(want string, status Status) {
		t.Helper()
		r := indexed(t, root, ix).Evaluate(&Entry{ID: "mx_read", Status: "active", Checks: []Check{c}})
		if r.Verdict != want || r.Checks[0].Status != status {
			t.Fatalf("want %s/%s, got %+v", want, status, r)
		}
	}

	write(t, root, file, "export function read(x) {\n  return x.match(/\\//)?.length // other\n}\n")
	check(Held, Pass)

	write(t, root, file, "export function read(x) {\n  return x.match(/\\//g)?.length // keep\n}\n")
	check(Changed, Fail)

	write(t, root, file, body)
	write(t, root, file, "export function read(x) {\n  return x.match(/\\//)?.size // keep\n}\n")
	check(Changed, Fail)
}
