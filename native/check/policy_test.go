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

func TestPolicyTouchedReviewDependencies(t *testing.T) {
	const ci = "Keep randomized test runs in CI opt-in."
	const property = "When a DTO has a `Buffer` property, annotate it with `@Exclude()`."
	const once = "Perform the session-origin lookup once, not for existing conversations."
	for _, tt := range []struct {
		claim, scope, source, path string
		want                       bool
	}{
		{ci, "tests/**", "review", ".github/workflows/test.yml", true},
		{ci, "tests/**", "review", ".github/workflows/test.yaml", true},
		{ci, "tests/**", "review", ".github/dependabot.yml", false},
		{ci, "tests/**", "review", "docs/test.yml", false},
		{ci, "tests/**", "docs", ".github/workflows/test.yml", false},
		{ci, "tests/**", "person", ".github/workflows/test.yml", false},
		{"Keep each test small.", "tests/**", "review", ".github/workflows/test.yml", false},
		{property, "src/**", "review", "src/account/account.dto.ts", true},
		{property, "src/**", "review", "src/account/account.service.ts", false},
		{property, "src/**", "review", "src/account/account.dto.md", false},
		{property, "src/**", "review", "lib/account/account.dto.ts", false},
		{property, "src/**", "person", "src/account/account.dto.ts", false},
		{once, "src/chat.ts", "review", "src/session-origin.ts", true},
		{once, "src/chat.ts", "review", "lib/origin/session-origin.service.ts", true},
		{once, "src/chat.ts", "review", "src/session.ts", false},
		{once, "src/chat.ts", "review", "docs/session-origin.md", false},
		{once, "src/chat.ts", "person", "src/session-origin.ts", false},
		{"Keep handlers small.", "src/chat.ts", "review", "src/session-origin.ts", false},
	} {
		e := &Entry{OneLine: tt.claim, Source: entries.Source{Type: tt.source, Producer: "learn-deeper"},
			Checks: []Check{{Kind: "scope", Role: Complete, Target: map[string]any{"glob": tt.scope}}}}
		if got := policyTouched(e, map[string]bool{"unrelated.txt": true, tt.path: true}); got != tt.want {
			t.Errorf("%s (%s) after %s: %v", tt.claim, tt.source, tt.path, got)
		}
	}
}

const delegatingCaller = `import { resolveOrigin } from './session-origin'
export function handle(request, existingConversation) {
  encode(request);
  return resolveOrigin(request, existingConversation);
}
`

const onceOnlyModule = `export async function resolveOrigin(request, existingConversation) {
  if (existingConversation) return existingConversation.origin;
  return lookup(request);
}
`

const repeatingModule = `export async function resolveOrigin(request, existingConversation) {
  // Re-check the origin on each later turn.
  if (existingConversation && existingConversation.origin) return existingConversation.origin;
  return lookup(request);
}
`

func TestReviewConflictPrecedence(t *testing.T) {
	const line = "Call `encode()` and perform the session-origin lookup once, not for existing conversations."
	for _, tt := range []struct {
		name, source     string
		withdrawn, calls bool
		want             string
	}{
		{"instructions come first", "review", true, false, "CONTRIBUTING.md"},
		{"then the reviewed operation", "review", false, false, "src/chat.ts"},
		{"then a deliberate exception", "review", false, true, "src/session-origin.ts"},
		{"documentation is not a review", "docs", false, true, ""},
		{"a person decides", "person", true, false, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			caller := delegatingCaller
			if !tt.calls {
				caller = strings.Replace(caller, "  encode(request);\n", "", 1)
			}
			write(t, root, "src/chat.ts", caller)
			write(t, root, "src/session-origin.ts", repeatingModule)
			if tt.withdrawn {
				write(t, root, "CONTRIBUTING.md", "- Withdrawn rule: "+line+"\n")
			}
			e := &Entry{OneLine: line, Source: entries.Source{Type: tt.source, Producer: "learn-deeper", Quote: "Please call `encode()` here"},
				Checks: []Check{{Kind: "scope", Role: Complete, Target: map[string]any{"glob": "src/chat.ts"}}}}
			if got := evaluator(t, root).conflict(e); got.file != tt.want || (got.reason != "") != (tt.want != "") {
				t.Fatalf("want %q: %+v", tt.want, got)
			}
		})
	}
}

// The delegated module is no target of the entry's checks. An edit to it must
// still replace a stored verdict, including when the entry comes from cache.
func TestDelegatedExceptionInvalidatesStoredVerdict(t *testing.T) {
	root := t.TempDir()
	const id = "mx_deepfedcba9876543210fedcba9876543210"
	const module = "src/session-origin.ts"
	write(t, root, "package.json", pkg)
	write(t, root, "src/chat.ts", delegatingCaller)
	write(t, root, module, onceOnlyModule)
	teamEntry(t, root, id, record(t, root, "key", Complete, map[string]any{"file": "package.json", "pointer": "/scripts/test"}))
	file := ".mex/learned/" + id + ".md"
	data, err := os.ReadFile(root + "/" + file)
	if err != nil {
		t.Fatal(err)
	}
	write(t, root, file, strings.NewReplacer("one_line: x", "one_line: 'Perform the session-origin lookup once, not for existing conversations.'",
		"type: config", "type: review, producer: learn-deeper, quote: 'One lookup is enough'",
		"  checks:\n", "  checks:\n    - {kind: scope, role: complete, target: {glob: src/chat.ts}, saw: {count: 1}, files: {}}\n").Replace(string(data)))
	old := time.Now().Add(-time.Minute)
	if err := os.Chtimes(root+"/"+file, old, old); err != nil {
		t.Fatal(err)
	}
	opts := StageOptions{Checkout: root, RecordDirectory: t.TempDir(), ProjectID: "p", Store: &memoryStore{rows: map[string]localrecord.Verdict{}}}
	run := func(want string, reused int) {
		t.Helper()
		r, err := RunStage(opts)
		if err != nil || len(r.Items) != 1 || r.Items[0].Verdict != want || r.Reused != reused || (r.Items[0].Conflict != "") != (want == Changed) {
			t.Fatalf("want %s, reused %d: %+v %v", want, reused, r, err)
		}
	}
	// Without a file index, the scope alone is unknown.
	run(Unknown, 0)
	run(Unknown, 1)
	opts.Paths = []string{"src/unrelated.ts"}
	if ReadTouchesEntries(opts) {
		t.Fatal("an unrelated file rechecks the entry")
	}
	opts.Paths = []string{module}
	if !ReadTouchesEntries(opts) {
		t.Fatal("the delegated module was skipped")
	}
	write(t, root, module, repeatingModule)
	run(Changed, 0)
	run(Changed, 1)
	write(t, root, module, onceOnlyModule)
	run(Unknown, 0)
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
