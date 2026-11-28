package delivery

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

func TestSearchSpanGrepFilters(t *testing.T) {
	f := rescueFixture(t)
	plantIndex(t, f, map[string][]plantedSymbol{"web/src/a.ts": {{"compose", "function", 1, 3}}})
	indexedSource(t, f, "web/src/a.ts", "function compose() {\n return sharedPool;\n}\n")
	separators := []string{"/"}
	if filepath.Separator != '/' {
		separators = append(separators, string(filepath.Separator))
	}
	for _, sep := range separators {
		for _, tc := range []struct {
			filter, root string
			want         bool
		}{
			{"*.ts", "web", true},
			{"**/*.ts", "web", true},
			{"src/**/*.ts", "web", false},
			{"{a,b}.ts", "web", true},
			{"{web/src/a,lib/b}.ts", "web", true},
			{"{**/a,b}.ts", "web", true},
			{"web/**/*.ts", ".", true},
			{"web/**/*.ts", "web", true},
			{"src/*.ts", "web/src", false},
			{"/{a,b}.ts", "web", false},
			{"web/src/[!b].ts", "web", true},
			{"!src/", "web", false},
			{"!*.py", "web", true},
			{"*.TS", "web", false},
			{"*.js", "web", false},
			{"type:ts", "web", true},
			{"type:py", "web", false},
			{"type:unknown", "web", false},
			{"*.ts", "web/src/a.ts", true},
			{"web/**/*.ts", "", true},
		} {
			t.Run(tc.filter+"/"+tc.root+"/"+sep, func(t *testing.T) {
				tool := grep(`\bcompose\b`, strings.ReplaceAll("web/src/a.ts", "/", sep))
				tool.Input.Filter = tc.filter
				if tc.root != "" {
					tool.Input.Path = strings.ReplaceAll(filepath.ToSlash(filepath.Join(f.root, tc.root)), "/", sep)
				}
				ev := f.event(contract.PostToolBatch, tool)
				got := StudySpans(ev, f.env())
				if (len(got) == 1) != tc.want {
					t.Fatalf("got %d spans, want delivery %t", len(got), tc.want)
				}
			})
		}
	}
}

func TestSearchSpanGrepGlobRoot(t *testing.T) {
	f := rescueFixture(t)
	const definition = "src/middleware/combine/index.ts"
	const other = "src/middleware/cache/index.test.ts"
	plantIndex(t, f, map[string][]plantedSymbol{definition: {{"compose", "function", 1, 3}}})
	indexedSource(t, f, definition, "function compose() {\n return sharedPool;\n}\n")
	f.file(other, "// compose is used here\n")
	for _, sep := range []string{"/", `\`} {
		for _, tc := range []struct {
			name, filter, root, cwd, output string
			want                            int
		}{
			{"glob from path", "middleware/**/*.ts", "src", "", "No files found", 0},
			{"glob from checkout cwd", "src/middleware/**/*.ts", "src", "", definition + "\n" + other, 1},
			{"glob from subfolder cwd", "middleware/**/*.ts", "middleware", "src", definition, 1},
			{"checkout prefix from subfolder cwd", "src/middleware/**/*.ts", "middleware", "src", "No files found", 0},
			{"outside search path", "src/middleware/**/*.ts", "src/middleware/cache", "", other, 0},
			{"explicit file", "src/middleware/**/*.ts", definition, "", definition, 1},
		} {
			t.Run(tc.name+"/"+sep, func(t *testing.T) {
				tool := grep("compose", strings.ReplaceAll(tc.output, "/", sep))
				tool.Input.Filter = tc.filter
				// Use native paths on Unix and exercise both spellings on Windows.
				tool.Input.Path = tc.root
				if filepath.Separator == '\\' {
					tool.Input.Path = strings.ReplaceAll(tc.root, "/", sep)
				}
				ev := f.event(contract.PostToolBatch, tool)
				ev.Cwd = filepath.Join(f.root, tc.cwd)
				if got := len(StudySpans(ev, f.env())); got != tc.want {
					t.Fatalf("got %d spans, want %d", got, tc.want)
				}
			})
		}
	}
}

// Codex searches through the shell, usually with a file filter. A filter that
// admits the definition gets the card; one that excludes it, or one that
// can't be read exactly, gets nothing.
func TestSearchSpanShellFilters(t *testing.T) {
	f := rescueFixture(t)
	f.agent = "codex"
	plantIndex(t, f, map[string][]plantedSymbol{"web/src/a.ts": {{"compose", "function", 1, 3}}})
	indexedSource(t, f, "web/src/a.ts", "function compose() {\n return sharedPool;\n}\n")
	abs := filepath.Join(f.root, "web", "src")
	for _, tc := range []struct {
		command, cwd string
		want         bool
	}{
		// The live novu shapes, and their unfiltered controls.
		{"grep -rn compose web", "", true},
		{"rg -n compose web", "", true},
		{"grep -rn --include=*.ts compose web", "", true},
		{"rg -n -g *.ts compose web", "", true},
		{"rg -n -t ts compose web", "", true},

		// grep: fnmatch on base names; any exclusion wins.
		{"grep -rn --include '*.ts' compose web", "", true},
		{`grep -rn --include="*.ts" compose web`, "", true},
		{"grep -rn --include=*.js compose web", "", false},
		{"grep -rn --include=*.js --include=*.ts compose web", "", true},
		{"grep -rn --include=[ab].ts compose web", "", true},
		{"grep -rn --exclude=*.ts compose web", "", false},
		{"grep -rn --exclude=*.py compose web", "", true},
		{"grep -rn --exclude-dir=src compose web", "", false},
		{"grep -rn --exclude-dir=web compose web", "", false},
		{"grep -rn --exclude-dir=node_modules compose web", "", true},
		{"grep -rn --exclude-dir=w* compose web/src", "", false},
		{"grep -rn --include='*.{ts,js}' compose web", "", false},
		{"grep -rn --include='src/*.ts' compose web", "", false},
		{"grep -rn --incl=*.ts compose web", "", false},
		{"grep -rn --exclude-from=list compose web", "", false},
		{"grep -rnT compose web", "", true},
		{"grep -rn -e compose --include=*.ts web", "", true},
		{"grep -n --include=*.ts compose web/src/a.ts", "", true},
		{"grep -n --exclude=*.py compose web/src/a.ts", "", false},

		// rg: globs from cwd, the last word on case, types after globs.
		{"rg -n -g '*.ts' compose web", "", true},
		{"rg -n --glob=*.ts compose web", "", true},
		{"rg -n --glob '*.js' compose web", "", false},
		{"rg -n -g '*.js' -g '*.ts' compose web", "", true},
		{"rg -n -g '!*.ts' compose web", "", false},
		{"rg -n -g '!src/' compose web", "", false},
		{"rg -n -g '!*.py' compose web", "", true},
		{"rg -n -g 'web/**/*.ts' compose web", "", true},
		{"rg -n -g 'src/**/*.ts' compose web", "", false},
		{"rg -n -g 'src/*.ts' compose", "web", true},
		{"rg -n -g '[ab].ts' compose web", "", true},
		{"rg -n --iglob '*.TS' compose web", "", true},
		{"rg -n -g '*.TS' compose web", "", false},
		{"rg -n --glob-case-insensitive -g '*.TS' compose web", "", true},
		{"rg -n -tts compose web", "", true},
		{"rg -n --type=ts compose web", "", true},
		{"rg -n --type ts -t js compose web", "", true},
		{"rg -n -t py compose web", "", false},
		{"rg -n -t nosuch compose web", "", false},
		{"rg -n -T ts compose web", "", false},
		{"rg -n -T py compose web", "", true},
		{"rg -n -T nosuch compose web", "", false},
		{"rg -n -g '*.ts' -t py compose web", "", true},
		{"rg -n -g '!*.py' -t py compose web", "", false},
		{"rg -n --type-add 'x:*.ts' -t x compose web", "", false},
		{"rg -n -g '*.js' compose web/src/a.ts", "", true},
		{"rg -n compose -g '*.ts' web", "", true},
		{"rg -n -m 1 -g '*.ts' compose web", "", true},

		// Words a shell would change, or that two shells read differently.
		{"rg -n -g *.ts compose", "web/src", false},
		{"rg -n -g '*.ts' compose", "web/src", true},
		{`rg -n -g "$G" compose web`, "", false},
		{"rg -n -g *.ts,*.js compose web", "", false},
		{"rg -n -g {a,b}.ts compose web", "", false},
		{"rg -n -g '{a,b}.ts' compose web", "", true},
		{`rg -n -g 'it''s' compose web`, "", false},
		{"rg -n -g=*.ts compose web", "", false},

		// Windows and Unix paths.
		{`rg -n -g *.ts compose web\src`, "", true},
		{"rg -n -t ts compose " + abs, "", true},
		{"rg -n -t ts compose " + filepath.ToSlash(abs), "", true},
		{"grep -rn --include=*.ts compose " + abs, "", true},

		// Other searches keep abstaining on a filter.
		{"git grep -n compose -- '*.ts'", "", false},
		{"git grep -n --glob '*.ts' compose", "", false},
		{"Select-String -Include *.ts -Pattern compose -Path web", "", false},
	} {
		t.Run(tc.command+"@"+tc.cwd, func(t *testing.T) {
			tool := shell(tc.command, "web/src/a.ts:1:function compose() {", true)
			ev := f.event(contract.PostToolBatch, tool)
			ev.Cwd = filepath.Join(f.root, filepath.FromSlash(tc.cwd))
			got := StudySpans(ev, f.env())
			if (len(got) == 1) != tc.want {
				t.Fatalf("got %d spans, want delivery %t", len(got), tc.want)
			}
		})
	}
}

func spanFixture(t *testing.T) (*fixture, string) {
	f := rescueFixture(t)
	plantIndex(t, f, map[string][]plantedSymbol{"src/pool.ts": {{"makeWidget", "function", 1, 3}}})
	return f, indexedSource(t, f, "src/pool.ts", "function makeWidget() {\n return sharedPool;\n}\n")
}

func TestDefinitionPatternShapes(t *testing.T) {
	for pattern, want := range map[string]string{"makeWidget": "makeWidget", "func MakeWidget": "MakeWidget", "^class Widget": "Widget", "def make_widget(": "make_widget", "type Widget =": "Widget", "interface Widget": "Widget", "Widget =": "Widget", "export async function makeWidget(": "makeWidget", `\bmakeWidget\b`: "makeWidget", "make.*Widget": "", "class (Foo|Bar)": "", "foo bar": ""} {
		if got := DefinitionName(pattern); got != want {
			t.Fatalf("%q: %q want %q", pattern, got, want)
		}
	}
}

func TestSearchSpanFreshUniqueInlineAndAlreadyReturned(t *testing.T) {
	f, _ := spanFixture(t)
	ev := f.event(contract.PostToolBatch, grep("makeWidget", "src/pool.ts:1:function makeWidget() {"))
	spans := StudySpans(ev, f.env())
	if len(spans) != 1 || !strings.Contains(spans[0].Text, "return sharedPool") || len(spans[0].Text) > 600 {
		t.Fatal(spans)
	}
	ev.Batch[0].Output.Text = "src/pool.ts:1:function makeWidget() {\nsrc/pool.ts:2: return sharedPool;\nsrc/pool.ts:3:}"
	if got := StudySpans(ev, f.env()); len(got) != 0 {
		t.Fatal("already returned", got)
	}
	f.file("src/pool.ts", "changed")
	if got := StudySpans(ev, f.env()); len(got) != 0 {
		t.Fatal("stale", got)
	}
}

func TestSearchSpanCollisionsAndUsefulSignature(t *testing.T) {
	f, _ := spanFixture(t)
	indexedSource(t, f, "src/pool.ts", "function makeWidget() {\n"+strings.Repeat("x", 900)+"\n}\n")
	ev := f.event(contract.PostToolBatch, grep("makeWidget", "src/pool.ts"))
	got := StudySpans(ev, f.env())
	if len(got) != 1 || !got[0].SignatureOnly || strings.Contains(got[0].Text, strings.Repeat("x", 20)) {
		t.Fatal(got)
	}
	ev.Batch[0].Output.Text = "src/pool.ts:1:function makeWidget() {"
	if got := StudySpans(ev, f.env()); len(got) != 0 {
		t.Fatal("signature already returned", got)
	}
	g := rescueFixture(t)
	plantIndex(t, g, map[string][]plantedSymbol{"a.ts": {{"makeWidget", "function", 1, 1}}, "b.ts": {{"makeWidget", "function", 1, 1}}})
	indexedSource(t, g, "a.ts", "function makeWidget() {}")
	g.file("b.ts", "stale")
	if got := StudySpans(g.event(contract.PostToolBatch, grep("makeWidget", "a.ts")), g.env()); len(got) != 0 {
		t.Fatal("stale collision", got)
	}
}

func TestSearchSpanAdaptersTrialAndBatchDedupe(t *testing.T) {
	f, _ := spanFixture(t)
	ev := f.event(contract.PostTool, grep("makeWidget", "src/pool.ts:1:function makeWidget() {"))
	env := f.env()
	env.Surfaces = `{"search-span":"on"}`
	reply, err := Handle(ev, env)
	if err != nil || !strings.Contains(reply.Context, "return sharedPool;") {
		t.Fatal(reply, err)
	}
	batch := f.event(contract.PostToolBatch, *ev.Tool)
	reply, err = Handle(batch, env)
	if err != nil || reply.Context != "" {
		t.Fatal("duplicate", reply, err)
	}
	g, _ := spanFixture(t)
	ev = g.event(contract.PostToolBatch, grep("makeWidget", "src/pool.ts"))
	reply, err = Handle(ev, g.env())
	if err != nil || reply.Context != "" || record.SurfaceDefault("search-span") != "trial" {
		t.Fatal("trial", reply, err)
	}
	f.agent = "codex"
	ev = f.event(contract.PostTool, shell(`rg -n "function makeWidget" src`, "src/pool.ts:1:function makeWidget() {", true))
	if got := StudySpans(ev, f.env()); len(got) != 1 {
		t.Fatal("shell span", got)
	}
}

func TestSpanStudyIgnoresNonSearchShell(t *testing.T) {
	f, _ := spanFixture(t)
	for _, command := range []string{"npm test", "", "go build ./..."} {
		if got := StudySpans(f.event(contract.PostToolBatch, shell(command, "ok", true)), f.env()); len(got) != 0 {
			t.Fatal(got)
		}
	}
}

func TestSearchSpanShellOutputWithoutExitCode(t *testing.T) {
	f, _ := spanFixture(t)
	zero, one, two := 0, 1, 2
	const match = "src/pool.ts:1:function makeWidget() {"
	for _, tc := range []struct {
		name, agent, command, output string
		code                         *int
		card                         bool
	}{
		{"path and line", "codex", "rg -n makeWidget src", match + "\r\n", nil, true},
		{"path and text", "codex", "grep -r makeWidget src", "src/pool.ts:function makeWidget() {", nil, true},
		{"file list", "codex", "rg -il makeWidget src", "src/pool.ts\n", nil, true},
		{"drive letter", "codex", "rg -n makeWidget src", "C:\\repo\\src\\pool.ts:1:function makeWidget() {", nil, true},
		{"bare path without list flag", "codex", "rg makeWidget src", "src/pool.ts", nil, false},
		{"command not found", "codex", "rg makeWidget src", "bash: rg: command not found\n", nil, false},
		{"missing search path", "codex", "rg makeWidget src", match + "\nrg: src/other.ts: No such file or directory (os error 2)", nil, false},
		{"usage", "codex", "grep makeWidget src", "Usage: grep [OPTION]... PATTERNS [FILE]...", nil, false},
		{"search error", "codex", "rg makeWidget src", "error: unrecognized flag", nil, false},
		{"unlabelled output", "codex", "rg makeWidget src", "function makeWidget() {", nil, false},
		{"empty output", "codex", "rg makeWidget src", " \r\n", nil, false},
		{"exit zero", "codex", "rg makeWidget src", "function makeWidget() {", &zero, true},
		{"exit one", "codex", "rg makeWidget src", "", &one, true},
		{"exit two", "codex", "rg makeWidget src", match, &two, false},
		{"Claude Code shell output", "claude-code", "rg makeWidget src", "function makeWidget() {", nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.agent = tc.agent
			tool := shell(tc.command, tc.output, true)
			tool.Output.ExitCode = tc.code
			ev := f.event(contract.PostToolBatch, tool)
			spans := StudySpans(ev, f.env())
			if (len(spans) != 0) != tc.card {
				t.Fatalf("want card %t, got %v", tc.card, spans)
			}
			if tc.card && (len(spans) != 1 || !strings.Contains(spans[0].Text, "return sharedPool;")) {
				t.Fatalf("unexpected card: %v", spans)
			}
		})
	}
}

func TestSearchSpanAbstainsWhenDuplicateCheckExceedsBound(t *testing.T) {
	f, _ := spanFixture(t)
	ev := f.event(contract.PostToolBatch, grep("makeWidget", strings.Repeat("x", (1<<20)+1)))
	if got := StudySpans(ev, f.env()); len(got) != 0 {
		t.Fatal(got)
	}
}
