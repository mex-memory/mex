package check

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
)

func TestReviewAssumptionScope(t *testing.T) {
	const gate = "Follow the path behind `ENABLE_NEW_MODE`."
	for _, tt := range []struct {
		claim, body string
		want        bool
	}{
		{"Keep exports off until `APP-123` lands.", "", true},
		{"Wait until #42 is merged.", "", true},
		{"Keep checking until a response lands.", "", false},
		{"Do not assume this mode is enabled by default.", "", true},
		{"Use `default: false` for new tools.", "", true},
		{"Use the default settings.", "", false},
		{gate, "// ENABLE_NEW_MODE", true},
		{gate, "const feature = flags.ENABLE_NEW_MODE", false},
		{gate, "const feature = flag('ENABLE_NEW_MODE')", false},
		{"Keep it behind a flag.", "", false},
	} {
		root := t.TempDir()
		write(t, root, "code.ts", tt.body)
		write(t, root, ".env.ts", "ENABLE_NEW_MODE=1")
		ev, err := NewEvaluator(root)
		if err != nil {
			t.Fatal(err)
		}
		e := Entry{OneLine: tt.claim, Source: entries.Source{Type: "review", Producer: "learn-deeper"}, Checks: []Check{
			{Kind: "scope", Target: map[string]any{"glob": "code.ts"}},
			{Kind: "scope", Target: map[string]any{"glob": ".env.ts"}},
		}}
		got := ev.conflict(&e)
		if (got.reason != "") != tt.want {
			t.Errorf("%s in %q: %+v", tt.claim, tt.body, got)
		}
		if _, read := ev.files.cache[".env.ts"]; read {
			t.Fatal("environment file opened")
		}
		manual := e
		manual.Source = entries.Source{Type: "person"}
		if ev.conflict(&manual).reason != "" {
			t.Fatal("personal guidance was overridden")
		}
		ev.Close()
	}
}

func TestRelativeTargetDuringMajorPreview(t *testing.T) {
	const advice = "For the next major release, target `development`."
	for _, tc := range []struct {
		version, line string
		hold          bool
	}{
		{"5.3.1", advice, false},
		{"6.0.0", advice, false},
		{"6.0.0-alpha.2", advice, true},
		{"12.0.0-rc.1+build", advice, true},
		{"6.1.0-alpha.2", advice, false},
		{"6.0.0-alpha.2", "For the next minor, target `development`.", false},
		{"6.0.0-alpha.2", "Document breaking changes in the next major.", false},
	} {
		root := t.TempDir()
		write(t, root, "package.json", `{"version":"`+tc.version+`"}`)
		ev := evaluator(t, root)
		e := Entry{OneLine: tc.line, Source: entries.Source{Type: "review", Producer: "learn-deeper"}, Checks: []Check{{Kind: "scope", Target: map[string]any{"glob": "**"}}, {Kind: "source"}}}
		got := ev.reviewAssumptions(&e)
		if (got.reason != "") != tc.hold {
			t.Errorf("%q on %s: %+v", tc.line, tc.version, got)
		}
		if tc.hold && (!policyTouched(&e, map[string]bool{"package.json": true}) || got.file != "package.json" || got.hash == "") {
			t.Fatal("missing manifest dependency")
		}
		e.Checks = append(e.Checks, Check{Kind: "quote"})
		if ev.reviewAssumptions(&e).reason != "" {
			t.Fatal("an independent check must decide")
		}
	}
}

func TestReviewNeedsSupportForTheClaim(t *testing.T) {
	for _, tc := range []struct {
		line, quote string
		weak        bool
	}{
		{"Convert dates to timestamps.", "**A regression in this PR**", true},
		{"Convert dates to timestamps.", "## Incompatible output", true},
		{"Convert dates to timestamps.", "**Preserve dates**", false},
		{"Convert dates to timestamps.", "**A regression**\nUse epoch seconds.", false},
		{"Convert dates to timestamps.", "The previous conversion still works.", false},
		{"Keep new helpers private until approved.", "Keep these helpers private until approved.", true},
		{"Keep these helpers private until approved.", "Keep these helpers private until approved.", false},
		{"Keep new helpers private until approved.", "Keep all helpers private until approved.", false},
		{"Keep helpers private.", "Keep those helpers private.", false},
	} {
		ev := evaluator(t, t.TempDir())
		e := Entry{OneLine: tc.line, Source: entries.Source{Type: "review", Producer: "learn-deeper", Quote: tc.quote}, Checks: []Check{{Kind: "source"}, {Kind: "scope"}}}
		if got := ev.reviewAssumptions(&e); (got.reason != "") != tc.weak {
			t.Errorf("%q against %q: %+v", tc.line, tc.quote, got)
		}
		e.Checks = append(e.Checks, Check{Kind: "quote"})
		if got := ev.reviewAssumptions(&e); got.reason != "" {
			t.Errorf("independent check ignored: %+v", got)
		}
	}
}

func TestReviewedAssumptionInsideOneCurrentDefinition(t *testing.T) {
	const field = "When reading a result, treat `status` as present."
	const flag = "When the rollout flag is unset, treat it as enabled."
	const fallback = "return input.status ?? 'ready'"
	const disabled = "return flag({defaultValue: false})"
	const file = "router.ts"
	for _, tt := range []struct {
		claim, body string
		want        bool
	}{
		{field, fallback, true},
		{field, "return input.status // input.status ?? fallback", false},
		{field, "return input.other ?? 'status'", false},
		{field, "return 'input.status ?? fallback'", false},
		{"Do not treat `status` as present.", fallback, false},
		{flag, disabled, true},
		{flag, "return flag({defaultValue: true})", false},
		{flag, "return flag({defaultValue: false || config})", false},
		{flag, "return flag({defaultValue: false}) || flag({defaultValue: true})", false},
		{"When the rollout flag is missing, treat it as disabled.", "return flag({default: true})", true},
	} {
		root := t.TempDir()
		src := "class Router {\nmatch(input) {\n" + tt.body + "\n}\nother(input) { " + fallback + " }\nflag() { " + disabled + " }\n}"
		write(t, root, file, src)
		ix := routerIndex(file, 2, 4)
		ix.infos = map[string]*index.FileInfoAnswer{file: {Hash: strings.TrimPrefix(hashBytes([]byte(src)), "sha256:")[:32]}}
		ev := indexed(t, root, ix)
		c, err := ev.Record("symbol", Supporting, map[string]any{"file": file, "symbol": "Router.match"})
		if err != nil {
			t.Fatal(err)
		}
		e := Entry{OneLine: tt.claim, Kind: "rule", Source: entries.Source{Type: "review", Producer: "learn-deeper"}, Checks: []Check{c}}
		res := ev.Evaluate(&e)
		settle(&res, nil, true, true)
		if (res.Verdict == Changed) != tt.want || (res.Conflict != "") != tt.want {
			t.Errorf("%s in %s: %+v", tt.claim, tt.body, res)
		}
	}
}

func TestOptionalInstallerRequiresRootEnforcement(t *testing.T) {
	const gate = `{"scripts":{"preinstall":"npx only-allow yarn"}}`
	const optional = "Use yarn when installing dependencies; it is otherwise optional."
	for _, tt := range []struct {
		claim, doc, glob string
		want             bool
	}{
		{optional, gate, "**", true},
		{"Yarn is optional.", gate, "**", true},
		{"npm is optional.", gate, "**", false},
		{"yarn is optional for editors.", gate, "**", false},
		{optional, gate, "examples/**", false},
		{optional, `{"packageManager":"yarn@4"}`, "**", false},
		{optional, `{"scripts":{"preinstall":"echo npx only-allow yarn"}}`, "**", false},
		{optional, `{"scripts":{"preinstall":"npx only-allow yarn || true"}}`, "**", false},
	} {
		root := t.TempDir()
		write(t, root, "package.json", tt.doc)
		ev, err := NewEvaluator(root)
		if err != nil {
			t.Fatal(err)
		}
		e := Entry{OneLine: tt.claim, Source: entries.Source{Type: "docs", Producer: "learn-deeper"}, Checks: []Check{{Kind: "scope", Target: map[string]any{"glob": tt.glob}}}}
		if got := ev.conflict(&e); (got.reason != "") != tt.want {
			t.Errorf("%s in %s: %+v", tt.claim, tt.doc, got)
		}
		if tt.want && !policyTouched(&e, map[string]bool{"package.json": true}) {
			t.Fatal("installer update skipped")
		}
		ev.Close()
	}
}

func TestCurrentDeprecationBlocksRemovalEvenAfterConfirmation(t *testing.T) {
	const was = "`Client.fetch` is removed. Use the request helper for all new queries."
	for _, tt := range []struct {
		doc   string
		block bool
	}{
		{was, false},
		{"{meth}`Client.fetch` is deprecated and will be removed in the next release. Use the request helper for all new queries.", true},
		{"`Client.fetch` will be removed in version two.", true},
		{"`Client.fetch` is still available.", true},
		{"`Other.fetch` is deprecated.", false},
		{"`Client.fetch` was deprecated and is now removed.", false},
		{"`Client.fetch` is removed.\n## Old releases\n`Client.fetch` is deprecated.", false},
	} {
		root := t.TempDir()
		write(t, root, "guide.md", "## Requests\n"+tt.doc)
		ev := evaluator(t, root)
		e := Entry{Kind: "rule", Source: entries.Source{Type: "docs", Producer: "learn-deeper"}, OneLine: "Use a request helper instead of the removed `Client.fetch`.", Checks: []Check{{Kind: "quote", Role: Complete, Target: map[string]any{"file": "guide.md", "heading": "Requests", "exact": was}}}}
		res := ev.Evaluate(&e)
		settle(&res, nil, true, true)
		if (res.Conflict != "") != tt.block || (tt.block && res.Verdict == Held) {
			t.Fatalf("%s: %+v", tt.doc, res)
		}
	}
}
