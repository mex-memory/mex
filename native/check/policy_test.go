package check

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	localrecord "github.com/mex-memory/mex/native/record"
)

func TestCounterevidenceInvalidatesActualHolds(t *testing.T) {
	root := t.TempDir()
	id := "mx_deepabcdef0123456789abcdef0123456789"
	file := ".mex/learned/" + id + ".md"
	write(t, root, "package.json", pkg)
	teamEntry(t, root, id, record(t, root, "key", Complete, map[string]any{"file": "package.json", "pointer": "/scripts/test"}))
	const line = "For release tags, publish the signed archive."
	path := root + "/" + file
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	write(t, root, file, strings.NewReplacer("one_line: x", "one_line: "+line, "type: config", "type: review, producer: learn-deeper").Replace(string(data)))
	store := &memoryStore{rows: map[string]localrecord.Verdict{}}
	opts := StageOptions{Checkout: root, ProjectID: "p", Store: store}
	run := func(want string, reused int) {
		t.Helper()
		r, err := RunStage(opts)
		if err != nil || len(r.Items) != 1 || r.Items[0].Verdict != want || r.Reused != reused || (r.Items[0].Conflict != "") != (want == Changed) {
			t.Fatalf("%+v %v", r, err)
		}
	}
	run(Held, 0)
	const guide = "docs/contributing.rst"
	opts.Paths = []string{guide}
	if !ReadTouchesEntries(opts) {
		t.Fatal("policy update skipped")
	}
	write(t, root, guide, "Release notes\n")
	run(Held, 1)
	write(t, root, guide, "- Withdrawn rule: "+line+"\n")
	run(Changed, 0)
	run(Changed, 1)
	write(t, root, guide, "Release notes\n")
	run(Held, 0)
}

func TestPolicyChallenges(t *testing.T) {
	const line = "Always publish signed archives for release tags."
	for _, tt := range []struct {
		text    string
		changed bool
	}{
		{"This replaces the old policy. Release tags may no longer publish signed archives.", true},
		{"- Revoked policy: " + line, true},
		{"Release tags: this replaces the instructions for cleaning temp files.", false},
		{"Release tags must publish signed archives.", false},
		{"If this replaces the policy, publish signed archives for release tags.", false},
		{"> Withdrawn rule: " + line, false},
		{"<!--\nWithdrawn rule: " + line + "\n-->", false},
		{"    Withdrawn rule: " + line, false},
		{"```markdown\nWithdrawn rule: " + line + "\n```", false},
		{"Revoked policy: " + line + " Only on internal branches.", false},
	} {
		root := t.TempDir()
		write(t, root, "AGENTS.md", tt.text)
		write(t, root, "package.json", pkg)
		e := &Entry{Kind: "rule", ID: "mx_test", Source: entries.Source{Type: "review", Producer: "learn-deeper"}, OneLine: line,
			Checks: []Check{record(t, root, "key", Complete, map[string]any{"file": "package.json", "pointer": "/scripts/test"})}}
		ev, err := NewEvaluator(root)
		if err != nil {
			t.Fatal(err)
		}
		r := ev.Evaluate(e)
		settle(&r, nil, true, true)
		if (r.Verdict == Changed) != tt.changed || (r.Conflict != "") != tt.changed {
			t.Errorf("%s: %+v", tt.text, r)
		}
		manual := *e
		manual.Source = entries.Source{Type: "person"}
		if got := ev.Evaluate(&manual); got.Verdict != Held {
			t.Errorf("personal override: %+v", got)
		}
		ev.Close()
	}
}

func TestReviewedImplementationCounterevidence(t *testing.T) {
	const line = "When saving a response, call `encode()` first."
	const quoted = "Please call `encode()` before writing"
	const positive = "When dynamically importing package `runtime:adapter`, assign the name to a variable."
	const module = "Use a variable for `'runtime:adapter'`."
	for _, tt := range []struct {
		claim, quote, body string
		missing            bool
	}{
		{line, quoted, "// encode()\nconst demo='encode()'", true},
		{line, quoted, "payload.encode ()", false},
		{"Avoid calling `encode()`.", quoted, "other()", false},
		{"Do not call `encode()`.", quoted, "other()", false},
		{"When adding new hooks call `encode()`.", quoted, "other()", false},
		{line, "Call a helper", "other()", false},
		{positive, module, "// 'runtime:adapter'", true},
		{positive, module, "const runtime='runtime:adapter'; import(runtime)", false},
		{"Do not add `@tool-ignore`.", "Avoid `@tool-ignore`.", "other()", false},
	} {
		root := t.TempDir()
		write(t, root, "lib/worker.ts", tt.body)
		write(t, root, "lib/worker.test.ts", "encode(); import('runtime:adapter')")
		ev, err := NewEvaluator(root)
		if err != nil {
			t.Fatal(err)
		}
		e := &Entry{OneLine: tt.claim, Source: entries.Source{Type: "review", Producer: "learn-deeper", Quote: tt.quote}, Checks: []Check{{Kind: "scope", Role: Complete, Target: map[string]any{"glob": "lib/**"}}}}
		ev.deliveryScopes = map[string]bool{"lib/**": true}
		got := ev.Evaluate(e)
		if (got.Verdict == Changed) != tt.missing || (got.Conflict != "") != tt.missing {
			t.Errorf("%s %s: %+v", tt.claim, tt.body, got)
		}
		ev.Close()
	}
}

func TestLegacyScriptBeforeUpgrade(t *testing.T) {
	root := t.TempDir()
	write(t, root, "package.json", `{"scripts":{"build":"compiler"}}`)
	c := record(t, root, "command", Complete, map[string]any{"file": "package.json", "pointer": "/scripts/build", "run": "npm run build"})
	e := &Entry{Kind: "recipe", Source: entries.Source{Producer: "setup-recipe"}, Checks: []Check{c}}
	for _, want := range []string{Held, Changed} {
		ev, err := NewEvaluator(root)
		if err != nil {
			t.Fatal(err)
		}
		r := ev.Evaluate(e)
		settle(&r, nil, false, true)
		if r.Verdict != want {
			t.Errorf("want %s: %+v", want, r)
		}
		ev.Close()
		write(t, root, "package.json", `{"scripts":{"build":"echo disabled"}}`)
	}
}

func TestReviewCacheKeepsCorroborationWithoutReviewText(t *testing.T) {
	root := t.TempDir()
	const id = "mx_deep0123456789abcdef0123456789abcdef"
	write(t, root, "lib/save.ts", "store()")
	write(t, root, "package.json", pkg)
	teamEntry(t, root, id, record(t, root, "key", Complete, map[string]any{"file": "package.json", "pointer": "/scripts/test"}))
	file := ".mex/learned/" + id + ".md"
	data, err := os.ReadFile(root + "/" + file)
	if err != nil {
		t.Fatal(err)
	}
	write(t, root, file, strings.NewReplacer("one_line: x", "one_line: 'When saving, call `encode()` first.'",
		"type: config", "type: review, producer: learn-deeper, quote: 'private discussion about `encode()`'",
		"  checks:\n", "  checks:\n    - {kind: scope, role: complete, target: {glob: lib/save.ts}, saw: {count: 1}, files: {}}\n").Replace(string(data)))
	old := time.Now().Add(-time.Minute)
	if err := os.Chtimes(root+"/"+file, old, old); err != nil {
		t.Fatal(err)
	}
	opts := StageOptions{Checkout: root, RecordDirectory: t.TempDir(), ProjectID: "p", Store: &memoryStore{rows: map[string]localrecord.Verdict{}}, Force: true}
	for i := 0; i < 2; i++ {
		r, err := RunStage(opts)
		if err != nil || len(r.Items) != 1 || r.Items[0].Conflict == "" || r.Items[0].Verdict != Changed {
			t.Fatalf("pass %d: %+v %v", i, r, err)
		}
		cache, err := os.ReadFile(EntryCachePath(opts.RecordDirectory, root))
		if err != nil || strings.Contains(string(cache), "private discussion") || !strings.Contains(string(cache), "review_call") {
			t.Fatalf("cache projection failed: %v", err)
		}
	}
}
