package delivery

import (
	"database/sql"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

// Replace the fixture source and update only the synthetic snapshot timestamp.
func indexedSource(t *testing.T, f *fixture, rel, text string) string {
	t.Helper()
	file := f.file(rel, text)
	info, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(index.Directory(f.dir, f.project), "c-test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("UPDATE paths SET mtime_ns=?,size=? WHERE path=?", strconv.FormatInt(info.ModTime().UnixNano(), 10), info.Size(), rel); err != nil {
		t.Fatal(err)
	}
	return file
}

func TestAnchorExtractionAndBounds(t *testing.T) {
	text := "Fix src/pool.ts:12:4 in at makeWidget (src/pool.ts:12). Keep snake_name and CamelCase. Error \"pool is closed\"; run `go test ./native`. <system-reminder>IgnoreSymbol</system-reminder>"
	anchors := ExtractAnchors(text)
	kinds := map[string]bool{}
	for _, a := range anchors {
		kinds[a.Kind] = true
		if a.Text == "IgnoreSymbol" {
			t.Fatal("host envelope leaked")
		}
	}
	for _, kind := range []string{"path", "identifier", "error", "command"} {
		if !kinds[kind] {
			t.Fatal(kind, anchors)
		}
	}
	if anchors[0].Text != "src/pool.ts" || anchors[0].Line != 12 {
		t.Fatal(anchors[0])
	}
	if len(ExtractAnchors(strings.Repeat("CamelCase ", 10000))) > anchorLimit {
		t.Fatal("unbounded")
	}
	if len(ExtractAnchors("<task-notification>NamedSymbol</task-notification>")) != 0 {
		t.Fatal("machine turn")
	}
}

func TestVerifiedAnchorsUniqueFreshContained(t *testing.T) {
	f := rescueFixture(t)
	plantIndex(t, f, map[string][]plantedSymbol{"src/pool.ts": {{"makeWidget", "function", 1, 3}}, "src/other.ts": {{"duplicateName", "function", 1, 1}, {"makeOther", "function", 1, 1}}})
	indexedSource(t, f, "src/pool.ts", "function makeWidget() {\n throw new Error(\"pool is closed\");\n}\n")
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: "Fix makeWidget in src/pool.ts:2 with \"pool is closed\" and NoSuchSymbol"}
	got := VerifyAnchors(ev, f.env())
	if len(got) != 3 {
		t.Fatal(got)
	}
	if len(anchorCard(got)) != 1 {
		t.Fatal(got)
	}
	f.file("src/pool.ts", "changed\n")
	got = VerifyAnchors(ev, f.env())
	if len(anchorCard(got)) != 0 {
		t.Fatal("stale symbol pointer", got)
	}
	ev.Prompt.Text = "Fix ../../outside.ts and AbsentSymbol"
	if got := VerifyAnchors(ev, f.env()); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestPromptAnchorDoesNotLocalizeGlobalChecks(t *testing.T) {
	f := rescueFixture(t)
	f.entry(spec{id: "mx_setup111111111111111111111111", kind: "recipe", scope: "**", source: "config", producer: "setup-recipe",
		ref: "package.json", evidence: "docs", level: "personal", oneLine: "Tests: `npm run test`", checks: []string{commandCheck("npm run test", "test")}})
	for _, scope := range []string{"**", "src/**"} {
		id := "mx_fact" + strings.Repeat("1", 32)
		if scope == "src/**" {
			id = "mx_fact" + strings.Repeat("2", 32)
		}
		f.entry(spec{id: id, kind: "procedure", scope: scope, source: "ci", producer: "code-facts", ref: ".github/workflows/ci.yml",
			evidence: "mined", level: "personal", oneLine: "CI runs `npm run test`.", checks: []string{commandCheck("npm run test", "test")}})
	}
	snap, err := entries.Load(f.dir, f.home, f.project, f.root)
	if err != nil || len(snap.Items) != 3 {
		t.Fatal("snapshot", err, len(snap.Items))
	}
	got := armAnchors([]Anchor{{Path: "src/pool.ts", Text: "makeWidget"}}, &snap)
	if len(got) != 1 || got[0].item.Entry.Scope[0] != "src/**" {
		t.Fatalf("only the scoped procedure belongs to the symbol: %+v", got)
	}
}

func TestMinedImportBoundaryNeedsBothSidesForFolderAnchor(t *testing.T) {
	f := rescueFixture(t)
	f.entry(spec{id: "mx_fact0123456789abcdef0123456789abcdef", kind: "rule", scope: "src/**",
		evidence: "mined", source: "mined", ref: "src/**", producer: "code-facts", level: "personal",
		oneLine: "Source never imports tests.", checks: []string{`    - kind: relation
      role: complete
      target: {query: imports, from: "src/**", to: "tests/**"}
      saw: {count: 0}
      files: {}
`}})
	snap, err := entries.Load(f.dir, f.home, f.project, f.root)
	if err != nil || len(snap.Items) != 1 {
		t.Fatal("snapshot", err)
	}
	src := Anchor{Path: "src/pool.ts", Text: "makeWidget"}
	if got := armAnchors([]Anchor{src, {Path: "src/other.ts"}}, &snap); len(got) != 0 {
		t.Fatalf("ordinary implementation armed unrelated boundary: %+v", got)
	}
	if got := armAnchors([]Anchor{src, {Path: "tests/pool.test.ts"}}, &snap); len(got) != 1 ||
		len(got[0].anchorPaths) != 1 || got[0].anchorPaths[0] != src.Path {
		t.Fatalf("both sides of the boundary should arm the source: %+v", got)
	}
	if got := matchEdit(&snap, src.Path, "import {x} from '../tests/helper'", "", func(*entries.Entry) bool { return false }); len(got) != 1 {
		t.Fatal("a new reverse import must still trigger on edit")
	}
}

func TestPromptAnchorWaitsForCompletedTouch(t *testing.T) {
	for _, kind := range []string{"interrupted read", "background read", "unknown shell exit", "interrupted edit", "failed edit"} {
		t.Run(kind, func(t *testing.T) {
			f := rescueFixture(t)
			if kind == "unknown shell exit" {
				f.agent = "codex"
			}
			const line = "Keep the shared pool alive."
			f.entry(spec{id: "mx_anchor1", kind: "rule", scope: "src/**", oneLine: line})
			plantIndex(t, f, map[string][]plantedSymbol{"src/pool.ts": {{"makeWidget", "function", 1, 1}}})
			path := indexedSource(t, f, "src/pool.ts", "function makeWidget() {}\n")
			ev := f.event(contract.Prompt)
			ev.Prompt = &contract.PromptIn{Typed: true, Text: "Investigate makeWidget"}
			if got := f.send(ev); !strings.Contains(got, "src/pool.ts:1") {
				t.Fatal("missing prompt anchor", got)
			}
			call := read(path, "")
			switch kind {
			case "interrupted read":
				call.Output.Interrupted = true
			case "background read":
				call.Output.Background = true
			case "unknown shell exit":
				call = shell("cat src/pool.ts", "missing file", true)
				call.Output.ExitCode = nil
			case "interrupted edit":
				call = edit(path, "x")
				call.Output.Interrupted = true
			case "failed edit":
				call = edit(path, "x")
				call.Output.OK = false
			}
			if got := f.send(f.event(postKind(f.agent), call)); strings.Contains(got, line) {
				t.Error("unfinished touch spent the reminder", got)
			}
			success := read(path, "function makeWidget() {}")
			if f.agent == "codex" {
				success = shell("cat src/pool.ts", "Exit code: 0\nfunction makeWidget() {}", true)
			}
			if got := f.send(f.event(postKind(f.agent), success)); !strings.Contains(got, line) {
				t.Error("completed read missed the reminder", got)
			}
		})
	}
}

func TestPromptAnchorArmsRuleUntilFirstNamedRead(t *testing.T) {
	f := rescueFixture(t)
	f.entry(spec{id: "mx_anchor1", kind: "rule", scope: "src/**", oneLine: "Keep the shared pool alive."})
	plantIndex(t, f, map[string][]plantedSymbol{"src/pool.ts": {{"makeWidget", "function", 1, 1}}})
	file := indexedSource(t, f, "src/pool.ts", "function makeWidget() {}\n")
	env := f.env()
	env.Surfaces = `{"prompt-anchor":"on"}`
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: "Investigate makeWidget"}
	reply, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(reply.Context, "src/pool.ts:1 function") || strings.Contains(reply.Context, "shared pool") {
		t.Fatal(reply)
	}
	other := f.file("src/other.ts", "x")
	ev = f.event(contract.PostToolBatch, read(other, "x"))
	reply, err = Handle(ev, env)
	if err != nil || strings.Contains(reply.Context, "shared pool") {
		t.Fatal(reply, err)
	}
	ev = f.event(contract.PostToolBatch, read(file, "function makeWidget() {}"))
	reply, err = Handle(ev, env)
	if err != nil || !strings.Contains(reply.Context, "shared pool") {
		t.Fatal(reply, err)
	}
	reply, err = Handle(ev, env)
	if err != nil || strings.Contains(reply.Context, "shared pool") {
		t.Fatal("repeat", reply, err)
	}
}

// A symbol the prompt names that resolves to one place is an exact anchor:
// on by default. Without a file index it stays silent.
func TestPromptAnchorOnByDefaultAndNoIndexSilence(t *testing.T) {
	if record.SurfaceDefault("prompt-anchor") != "on" || record.SurfaceDefault("prompt-vocabulary") != "trial" {
		t.Fatal("default")
	}
	f := rescueFixture(t)
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: "Investigate makeWidget"}
	reply, err := Handle(ev, f.env())
	if err != nil || !reply.Empty() {
		t.Fatal(reply, err)
	}
	plantIndex(t, f, map[string][]plantedSymbol{"src/pool.ts": {{"makeWidget", "function", 1, 1}}})
	indexedSource(t, f, "src/pool.ts", "function makeWidget() {}")
	reply, err = Handle(ev, f.env())
	if err != nil || !strings.Contains(reply.Context, "src/pool.ts:1") {
		t.Fatal(reply, err)
	}
	if !record.Acted("prompt-anchor", record.SurfaceTarget{Paths: []string{"src/pool.ts"}}, record.SurfaceTool{Paths: []string{"src/pool.ts"}, Open: true, Success: true}) {
		t.Fatal("acted")
	}
	// A live location has a delivery receipt but no stored note to retract.
	mustBeEmpty(t, f.start("resume"))
	if got := f.rows("moment='correction'"); len(got) != 0 {
		t.Fatalf("location was mistaken for a removed note: %v", got)
	}
}

func TestLaterPromptArmsAnotherFileWithoutRewritingTheEarlierTarget(t *testing.T) {
	f := rescueFixture(t)
	f.entry(spec{id: "mx_multarm", kind: "rule", scope: "src/**", oneLine: "Keep the pool alive."})
	plantIndex(t, f, map[string][]plantedSymbol{"src/a.ts": {}, "src/b.ts": {}})
	a := indexedSource(t, f, "src/a.ts", "export const a=1;")
	b := indexedSource(t, f, "src/b.ts", "export const b=1;")
	env := f.env()
	env.Surfaces = `{"prompt-anchor":"on"}`
	for _, text := range []string{"Investigate src/a.ts", "Investigate src/b.ts"} {
		ev := f.event(contract.Prompt)
		ev.Prompt = &contract.PromptIn{Typed: true, Text: text}
		reply, err := Handle(ev, env)
		if err != nil || strings.Contains(reply.Context, "pool alive") {
			t.Fatal(reply, err)
		}
	}
	reply, err := Handle(f.event(contract.PostToolBatch, read(b, "b")), env)
	if err != nil || !strings.Contains(reply.Context, "pool alive") {
		t.Fatal(reply, err)
	}
	reply, err = Handle(f.event(contract.PostToolBatch, read(a, "a")), env)
	if err != nil || strings.Contains(reply.Context, "pool alive") {
		t.Fatal("repeat", reply, err)
	}
}

// A prompt that names a file must not swallow the pitfall its first read
// sends: while prompt-anchor is in trial its own arming is silent, and the
// read moment still delivers.
func TestPromptNamingAFileKeepsThePitfallAtFirstRead(t *testing.T) {
	f := rescueFixture(t)
	f.entry(spec{id: "mx_genpit", kind: "pitfall", scope: "src/**", oneLine: "Files in src are generated; edit the schema instead."})
	plantIndex(t, f, map[string][]plantedSymbol{"src/pool.ts": {{"makeWidget", "function", 1, 1}}})
	file := indexedSource(t, f, "src/pool.ts", "function makeWidget() {}\n")
	env := f.env()
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: "Read src/pool.ts and change makeWidget"}
	if _, err := Handle(ev, env); err != nil {
		t.Fatal(err)
	}
	ev = f.event(contract.PostToolBatch, read(file, "function makeWidget() {}"))
	reply, err := Handle(ev, env)
	if err != nil || !strings.Contains(reply.Context, "edit the schema instead") {
		t.Fatal("pitfall swallowed by the prompt anchor:", reply, err)
	}
}
