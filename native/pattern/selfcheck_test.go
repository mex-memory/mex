package pattern

import (
	"strings"
	"testing"
)

func TestSelfCheck(t *testing.T) {
	objected := "import moment from 'moment'\nconst d = moment(x).format('YYYY')\n"
	fixed := "import { format } from 'date-fns'\nconst d = format(x, 'yyyy')\n"
	area := Area{
		"import { format } from 'date-fns'\n",
		"export const x = 1\n",
		"import moment from 'moment' // legacy, being removed\n",
		"console.log('hi')\n",
		"export function f() {}\n",
	}
	cases := []struct {
		name string
		c    Candidate
		area Area
		keep bool
	}{
		{"anti, objected only", Candidate{Type: "anti", Match: "literal", Pattern: "from 'moment'"}, area, true},
		{"anti, structural", Candidate{Type: "anti", Match: "structural", Pattern: "moment($X)"}, area, true},
		{"anti, not in the objected code", Candidate{Type: "anti", Match: "literal", Pattern: "require('moment')"}, area, false},
		{"anti, also in the fix", Candidate{Type: "anti", Match: "literal", Pattern: "const d ="}, area, false},
		{"anti, too common in the area", Candidate{Type: "anti", Match: "structural", Pattern: "import $X from $Y"}, append(Area{}, area[0], area[2], "import a from 'b'", "x"), false},
		{"anti, area unknown", Candidate{Type: "anti", Match: "literal", Pattern: "from 'moment'"}, nil, false},
		{"anti, empty area", Candidate{Type: "anti", Match: "literal", Pattern: "from 'moment'"}, Area{}, true},
		{"rejected", Candidate{Type: "rejected", Match: "literal", Pattern: "moment"}, area[:2], true},
		{"required, fix only", Candidate{Type: "required", Match: "literal", Pattern: "from 'date-fns'"}, nil, true},
		{"required, already there", Candidate{Type: "required", Match: "literal", Pattern: "const d"}, nil, false},
		{"creates", Candidate{Type: "creates", Match: "literal", Pattern: "migrations/*.sql"}, nil, true},
		{"bad structural", Candidate{Type: "anti", Match: "structural", Pattern: "moment("}, area, false},
		{"unknown type", Candidate{Type: "maybe", Match: "literal", Pattern: "x"}, area, false},
	}
	for _, c := range cases {
		c.c.Objected, c.c.Fixed = objected, fixed
		v := SelfCheck(c.c, c.area)
		if v.Keep != c.keep {
			t.Errorf("%s: keep %v (%s)", c.name, v.Keep, v.Reason)
		}
		if v.Reason == "" {
			t.Errorf("%s: no reason", c.name)
		}
	}
}

func TestSelfCheckAreaFrequency(t *testing.T) {
	for _, tc := range []struct {
		name               string
		files, occurrences int
		matched            int
		common             bool
		counts             string
	}{
		{"three occurrences", 20, 3, 1, false, "3 occurrences in 1 of 20 scoped files"},
		{"four in one file", 20, 4, 1, true, "4 occurrences in 1 of 20 scoped files"},
		{"above one percent", 150, 2, 2, true, "2 occurrences in 2 of 150 scoped files"},
		{"exactly one percent", 200, 2, 2, false, "2 occurrences in 2 of 200 scoped files"},
		{"one leftover file", 20, 1, 1, false, "1 occurrence in 1 of 20 scoped files"},
		{"sparse uses in a wide scope", 4640, 4, 3, false, "4 occurrences in 3 of 4640 scoped files"},
		{"concentrated uses above the scaled cap", 4640, 47, 1, true, "47 occurrences in 1 of 4640 scoped files"},
		{"established practice in a wide scope", 4640, 1392, 1392, true, "1392 occurrences in 1392 of 4640 scoped files"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			area := make(Area, tc.files)
			for i := 0; i < tc.matched; i++ {
				area[i] = "console.log(1)\n"
			}
			area[0] += strings.Repeat("console.log(2)\n", tc.occurrences-tc.matched)
			for _, c := range []Candidate{
				{Type: "anti", Match: "literal", Pattern: "console.log(", Objected: "console.log(x)", Fixed: "log(x)"},
				{Type: "rejected", Match: "structural", Pattern: "console.log($X)", Objected: "console.log(x)", Fixed: "log(x)"},
			} {
				v := SelfCheck(c, area)
				if v.Keep == tc.common || v.Common != tc.common || v.Files != tc.files || v.Matched != tc.matched ||
					v.Occurrences != tc.occurrences || !strings.Contains(v.Reason, tc.counts) {
					t.Errorf("%s: %+v", c.Match, v)
				}
			}
		})
	}
}

// What a pattern names: a rule can't stand on keywords and short names, or
// on names the reviewed code declares for itself.
func TestSelfCheckNames(t *testing.T) {
	objected := "func trim(s string, n int) string {\n\tcommonDir := canonical(dir)\n\tfor i, r := range s {\n\t\tif strings.HasPrefix(s, commonDir) {\n\t\t\treturn s[i:]\n\t\t}\n\t}\n\tvar total = 0\n\tconst limit = 3\n\treturn moment.format(r)\n}\n"
	cases := []struct {
		pattern, match string
		keep           bool
	}{
		{"return s[i:]", "literal", false},                   // keywords and short names only
		{"string", "literal", false},                         // a built-in type
		{"commonDir", "literal", false},                      // a local variable
		{"total", "literal", false},                          // var
		{"limit", "literal", false},                          // const
		{"strings.HasPrefix(s, commonDir)", "literal", true}, // names an API
		{"strings.HasPrefix($A, $B)", "structural", true},    // metavariables don't count
		{"canonical(dir)", "literal", true},                  // a call, not a declaration
		{"func trim($$$) string", "structural", true},        // a function name stands
		{"moment.format($X)", "structural", true},            //
		{"The canonical form", "literal", false},             // not in the code at all
	}
	for _, c := range cases {
		v := SelfCheck(Candidate{Type: "anti", Match: c.match, Pattern: c.pattern, Objected: objected, Fixed: "x"}, Area{})
		if v.Keep != c.keep {
			t.Errorf("%q: keep %v (%s)", c.pattern, v.Keep, v.Reason)
		}
	}
	// JavaScript and Python declarations and parameters.
	js := "const { a, b: renamed } = props\nlet counter = 0\nitems.map((item, index) => item.id)\nfunction handle(event) { return event }\n"
	for _, name := range []string{"renamed", "counter", "index", "event"} {
		if v := SelfCheck(Candidate{Type: "anti", Match: "literal", Pattern: name, Objected: js, Fixed: "x"}, Area{}); v.Keep {
			t.Errorf("js %q kept", name)
		}
	}
	py := "def load(path, mode='r'):\n    result = open(path)\n    for line in result:\n        pass\n"
	for _, name := range []string{"path", "mode", "result", "line"} {
		if v := SelfCheck(Candidate{Type: "anti", Match: "literal", Pattern: name, Objected: py, Fixed: "x"}, Area{}); v.Keep {
			t.Errorf("python %q kept", name)
		}
	}
	if v := SelfCheck(Candidate{Type: "anti", Match: "literal", Pattern: "open(path)", Objected: py, Fixed: "x"}, Area{}); !v.Keep {
		t.Errorf("python open(path) dropped: %s", v.Reason)
	}
}

// The review comment's own lines: a pattern must touch them, unless the
// comment sits on a code comment, which may describe any of the block.
func TestSelfCheckAnchor(t *testing.T) {
	objected := "decls := lookupBase(node)\nif len(decls) > 0 && !isConstructor(container) {\n\tbreak\n}\n// Mirrors the reference: strip the prefix\nout := strings.TrimPrefix(name, base)\n"
	check := func(pattern, match, anchor string) bool {
		return SelfCheck(Candidate{Type: "anti", Match: match, Pattern: pattern, Objected: objected, Fixed: "x", Anchor: anchor}, Area{}).Keep
	}
	if !check("isConstructor($X)", "structural", "if len(decls) > 0 && !isConstructor(container) {") {
		t.Error("a pattern on the commented line was dropped")
	}
	if check("lookupBase(node)", "literal", "if len(decls) > 0 && !isConstructor(container) {") {
		t.Error("a pattern on another line was kept")
	}
	if !check("lookupBase(node)", "literal", "") {
		t.Error("no anchor: the line rule must not apply")
	}
	if !check("lookupBase(node)", "literal", "this line is not in the block at all") {
		t.Error("an anchor that isn't in the block must not apply")
	}
	if !check("strings.TrimPrefix", "literal", "\t// Mirrors the reference: strip the prefix") {
		t.Error("an anchor on a code comment must not pin a line")
	}
	// A structural match spanning several lines touches an anchor inside it.
	if !check("if len($D) > 0 && !isConstructor($C) { $$$ }", "structural", "\tbreak") {
		t.Error("a block pattern around the commented line was dropped")
	}
}

func TestStructuralSpans(t *testing.T) {
	code := "a := f(x)\n// f(y) in a comment\nb := f(\n  y\n)\n"
	spans := Spans("structural", "f($X)", code)
	if len(spans) != 2 {
		t.Fatalf("spans %v", spans)
	}
	if got := code[spans[0][0]:spans[0][1]]; got != "f(x)" {
		t.Errorf("first span %q", got)
	}
	if got := code[spans[1][0]:spans[1][1]]; got != "f(\n  y\n)" {
		t.Errorf("second span %q", got)
	}
	if lit := Spans("literal", "f(", code); len(lit) != 3 {
		t.Errorf("literal spans %v", lit)
	}
}

// One plain word is not evidence unless the reviewed code declares it.
// A field, a dotted name or a call still is.
func TestSelfCheckPlainWord(t *testing.T) {
	objected := "provider._constraints = load()\nthis.getLayoutUsecase.execute(\nkinds.USER\ninvalid\nprojects\nrejected\nmiddle\nimport moment from 'moment'\n"
	fixed := "provider.constraints = load()\nthis.getLayoutUsecase.run(\nkinds.ADMIN\nmsg = \"packages\"\nimport { format } from 'date-fns'\n"
	verdict := func(pattern string) Verdict {
		return SelfCheck(Candidate{Type: "anti", Match: "literal", Pattern: pattern, Objected: objected, Fixed: fixed}, Area{})
	}
	for _, pattern := range []string{"invalid", "projects", "rejected", "middle"} {
		if v := verdict(pattern); v.Keep || !strings.Contains(v.Reason, "not a symbol declared") {
			t.Errorf("%q kept (%s)", pattern, v.Reason)
		}
	}
	for _, pattern := range []string{"provider._constraints", "kinds.USER", "this.getLayoutUsecase.execute(", "moment", "from 'moment'"} {
		if v := verdict(pattern); !v.Keep {
			t.Errorf("%q dropped: %s", pattern, v.Reason)
		}
	}
	declared := "func middle() {}\n" + objected
	if v := SelfCheck(Candidate{Type: "anti", Match: "literal", Pattern: "middle", Objected: declared, Fixed: fixed}, Area{}); !v.Keep {
		t.Errorf("declared middle dropped: %s", v.Reason)
	}
}

// A reviewed window can start inside a doc comment whose opening `/**` is above
// it. Backticks in that comment must not turn the code below into a string.
// From Hono's c.json() review (OSS-92): the writer's pattern was dropped.
func TestSelfCheckWindowOpensInsideComment(t *testing.T) {
	objected := "   *   return c.json({ message: 'Hello!' })\n   * })\n   * ```\n   */\n" +
		"  json: JSONRespond = (object: T): JSONRespondReturn<T, U> => {\n" +
		"    const jsonString = JSON.stringify(object)\n" +
		"    return !this.finalized\n      ? new Response(jsonString, {\n          headers: { 'Content-Type': 'application/json' },\n        })\n" +
		"      : this.#newResponse(jsonString)\n  }\n"
	fixed := "  json: JSONRespond = (object: T): JSONRespondReturn<T, U> => {\n" +
		"    return this.#useFastPath()\n      ? Response.json(object)\n      : this.#newResponse(JSON.stringify(object))\n  }\n"
	keep := func(pattern, match, anchor string) Verdict {
		return SelfCheck(Candidate{Type: "anti", Match: match, Pattern: pattern, Objected: objected, Fixed: fixed, Anchor: anchor}, Area{})
	}
	if v := keep("new Response(jsonString, {", "literal", "      ? new Response(jsonString, {"); !v.Keep {
		t.Errorf("literal on the commented line: %s", v.Reason)
	}
	if v := keep("new Response($A, $B)", "structural", "      ? new Response(jsonString, {"); !v.Keep {
		t.Errorf("structural on the commented line: %s", v.Reason)
	}
	// Text that is only in the comment's tail is still not evidence.
	if v := keep("c.json({ message", "literal", ""); v.Keep {
		t.Error("a match inside the leading comment counted as reviewed code")
	}
	// A code line that holds `*/` inside a string is not a comment's end.
	glob := "const files = glob('src/**/*.ts')\nconst s = `x`\nnew Response(files)\n"
	if n := len(codeLiteralSpans("new Response(files)", glob)); n != 1 {
		t.Errorf("a glob string before the code changed what is code: %d matches", n)
	}
}
