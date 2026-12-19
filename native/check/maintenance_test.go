package check

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	localrecord "github.com/mex-memory/mex/native/record"
	"go.yaml.in/yaml/v3"
)

func TestDirectCallRequiresTheReceiverInsideTheChangedDefinition(t *testing.T) {
	root := t.TempDir()
	for _, tc := range []struct {
		file, claim, body string
		missing           bool
	}{
		{"a.py", "send invokes client.send directly when ready.", "def send():\n    \"\"\"client.send()\n    \"\"\"\n    backend.send() # client.send()\nclient.send()\n", true},
		{"a.py", "send directly invokes client.send.", "def send():\n    client . send (1)\n", false},
		{"a.ts", "send calls `client.send` directly.", "function send() { other.client.send(); /* client.send() */ }", true},
		{"a.ts", "send calls `client.send` directly.", "function send() { client.send(1) }", false},
		{"a.ts", "send does not call client.send directly.", "function send() { other.send() }", false},
		{"a.ts", "send calls client.send.", "function send() { other.send() }", false},
	} {
		write(t, root, tc.file, tc.body)
		ix := &fakeIndex{outlines: map[string][]index.Symbol{tc.file: {{Name: "send", Kind: "function", Start: 1, End: 4}}}, infos: map[string]*index.FileInfoAnswer{tc.file: {Hash: strings.TrimPrefix(hashBytes([]byte(tc.body)), "sha256:")}}}
		ev := indexed(t, root, ix)
		c := Check{Kind: "symbol", Role: Supporting, Target: map[string]any{"file": tc.file, "symbol": "send"}, Saw: map[string]any{"fingerprint": "old"}}
		e := &Entry{Kind: "fact", Status: "active", Checks: []Check{c}, OneLine: tc.claim}
		res := ev.Evaluate(e)
		if len(res.Checks) != 1 || res.Checks[0].MissingDirectCall != tc.missing || res.Verdict != Changed {
			t.Fatalf("%s: %+v", tc.claim, res)
		}
		settle(&res, nil, false, true)
		if (res.Verdict == Held) == tc.missing {
			t.Fatalf("wrong result after confirmation for %q: %+v", tc.claim, res)
		}
		e.Kind = "rule"
		if e.directCall() != "" {
			t.Fatal("a policy was treated as a direct implementation claim")
		}
	}
}

func TestSupportingSymbolInputsSurviveOnlyEquivalentReindex(t *testing.T) {
	root := t.TempDir()
	const file, body = "a.ts", "function run() { return 1 }\n"
	write(t, root, file, body)
	info := &index.FileInfoAnswer{Hash: strings.TrimPrefix(hashBytes([]byte(body)), "sha256:")}
	ix := &fakeIndex{
		outlines: map[string][]index.Symbol{file: {{Name: "run", Kind: "function", Start: 1, End: 1}}},
		infos:    map[string]*index.FileInfoAnswer{file: info},
		dropped:  map[string]int{},
	}
	c := Check{Kind: "symbol", Role: Supporting, Target: map[string]any{"file": file, "symbol": "run"}}
	e := &Entry{Kind: "fact", Checks: []Check{c}}
	key := func(snapshot string) string {
		return indexed(t, root, ix).inputsHash(Loaded{Hash: "unchanged", Entry: e}, snapshot)
	}
	original := key("1")
	if key("2") != original {
		t.Fatal("an identical rebuild expired the confirmation")
	}
	ix.outlines[file][0].End++
	if key("2") == original {
		t.Fatal("parser span change hidden")
	}
	ix.outlines[file][0].End--
	requireSnapshot := func(reason string) {
		t.Helper()
		if key("1") == original || key("1") == key("2") {
			t.Fatalf("lost index dependency on %s", reason)
		}
	}
	e.Checks = append(e.Checks, Check{Kind: "scope", Target: map[string]any{"glob": "src/**"}})
	requireSnapshot("additional scope")
	e.Checks = e.Checks[:1]
	ix.dropped[file] = 1
	requireSnapshot("incomplete outline")
	ix.dropped[file] = 0
	ix.outlines[file][0].Name = "renamed"
	requireSnapshot("possible relink")
	ix.outlines[file][0].Name = "run"
	write(t, root, file, body+"// changed\n")
	requireSnapshot("stale index")
	info.Hash = strings.TrimPrefix(hashBytes([]byte(body+"// changed\n")), "sha256:")
	if key("2") == original {
		t.Fatal("changed file bytes hidden after reindex")
	}
}

func TestReindexWithExactScopeAndLiveLiteral(t *testing.T) {
	root := t.TempDir()
	const file = "a.ts"
	write(t, root, file, "import '@signal'")
	ix := &testScopeIndex{fakeIndex: &fakeIndex{}, paths: []string{file}}
	scope := Check{Kind: "scope", Role: Supporting, Target: map[string]any{"glob": file}}
	literal := Check{Kind: "pattern", Role: Supporting, Target: map[string]any{"scope": file, "match": "literal", "pattern": "@signal", "expect": "exact"}}
	e := &Entry{Kind: "rule", Checks: []Check{scope, literal}}
	key := func(snapshot string) string {
		ev := evaluator(t, root)
		ev.UseIndex(ix)
		return ev.inputsHash(Loaded{Hash: "unchanged", Entry: e}, snapshot)
	}
	original := key("1")
	if key("2") != original {
		t.Fatal("identical indexed path and live literal expired")
	}
	ix.paths = nil
	if key("1") == original {
		t.Fatal("missing indexed path still held")
	}
	ix.paths = []string{file}
	write(t, root, file, "import '@other'")
	if key("2") == original {
		t.Fatal("literal change hidden")
	}
	e.Checks = []Check{scope}
	if key("1") == key("2") {
		t.Fatal("unbacked scope lost snapshot requirement")
	}
}

func TestScriptHashPinsOnlyTheExactValue(t *testing.T) {
	root := t.TempDir()
	target := map[string]any{"file": "package.json", "pointer": "/scripts/test", "run": "npm run test", "checkScript": true}
	write(t, root, "package.json", pkg)
	c := record(t, root, "command", Complete, target)
	if c.Saw["hash"] != hashBytes([]byte("tsc && vitest")) || len(c.Saw) != 2 {
		t.Fatalf("expected the script digest and existence only, got %+v", c.Saw)
	}
	for _, tc := range []struct{ body, want string }{
		{`{"scripts":{"test":"tsc && vitest"},"version":"2"}`, Held},
		{`{"scripts":{"test":"echo not-testing"}}`, Broken},
		{`{"scripts":{"test":"tsc  && vitest"}}`, Broken},
		{`{"scripts":{"test":true}}`, Broken},
		{`{"scripts":{"test":" "}}`, Broken},
	} {
		write(t, root, "package.json", tc.body)
		if got := verdict(t, root, c); got.Verdict != tc.want {
			t.Errorf("%s: %+v", tc.body, got)
		}
	}
	if _, err := evaluator(t, root).Record("command", Complete, target); err == nil {
		t.Fatal("recorded an empty script")
	}
}

func TestLegacyWorkspaceCommands(t *testing.T) {
	root := t.TempDir()
	const file = "packages/web/package.json"
	for _, run := range []string{"pnpm --filter @acme/web run test", "yarn workspace @acme/web run test", "bun run --filter @acme/web test", "npm run test --workspace packages/web"} {
		t.Run(run, func(t *testing.T) {
			write(t, root, file, `{"name":"@acme/web","scripts":{"test":"vitest"}}`)
			c := record(t, root, "command", Complete, map[string]any{"file": file, "run": run, "pointer": "/scripts/test"})
			write(t, root, file, `{"name":"@acme/web","version":2,"scripts":{"test":"vitest"}}`)
			if got := verdict(t, root, c); got.Verdict != Held {
				t.Fatalf("unrelated change: %+v", got)
			}
			write(t, root, file, `{"name":"@acme/ui","scripts":{"test":"vitest"}}`)
			want := Broken
			if strings.HasPrefix(run, "npm ") {
				want = Held
			}
			if got := verdict(t, root, c); got.Verdict != want {
				t.Fatalf("renamed package: %+v", got)
			}
		})
	}
}

func TestWorkflowDriftRechecksCachedAndLiveProcedures(t *testing.T) {
	root := t.TempDir()
	const file = ".github/workflows/ci.yml"
	const workflow = "on: push\njobs:\n  ci:\n    steps:\n      - run: npm run test\n"
	write(t, root, file, workflow)
	write(t, root, "package.json", pkg)
	key := record(t, root, "key", Complete, map[string]any{"file": file, "pointer": "/on"})
	cmd := record(t, root, "command", Supporting, map[string]any{"run": "npm run test", "file": "package.json", "pointer": "/scripts/test"})
	step := record(t, root, "command", Supporting, map[string]any{"run": "npm run test", "file": file, "pointer": "/jobs/ci/steps/0/run", "checkScript": true})
	if step.Saw["hash"] != hashBytes([]byte("npm run test")) {
		t.Fatalf("workflow digest: %+v", step)
	}
	e := Entry{ID: "mx_factci01", Kind: "procedure", Status: "active", Source: entries.Source{Type: "ci", Ref: file}, Checks: []Check{key, cmd}}
	raw, err := yaml.Marshal(map[string]Entry{"mex": e})
	if err != nil {
		t.Fatal(err)
	}
	write(t, root, ".mex/learned/"+e.ID+".md", "---\n"+string(raw)+"---\nCI runs the test.\n")
	store := &memoryStore{rows: map[string]localrecord.Verdict{}}
	opts := StageOptions{Checkout: root, ProjectID: "p1", Store: store}
	run := func(want string, reused int) {
		t.Helper()
		report, err := RunStage(opts)
		if err != nil || report.Counts[want] != 1 || report.Reused != reused {
			t.Fatalf("stage want %s reused %d, got %+v, %v", want, reused, report, err)
		}
	}
	run(Held, 0)
	run(Held, 1)
	opts.Paths = []string{file}
	write(t, root, file, strings.Replace(workflow, "npm run test", "echo skipped", 1))
	run(Changed, 0)
	run(Changed, 1)
	e.Checks = append(e.Checks, step)
	if got := evaluator(t, root).Evaluate(&e); got.Verdict != Changed || got.Checks[2].Status != Fail {
		t.Fatalf("changed CI invocation: %+v", got)
	}
	write(t, root, file, "name: renamed\n"+workflow)
	if got := evaluator(t, root).Evaluate(&e); got.Verdict != Held {
		t.Fatalf("unrelated workflow edit: %+v", got)
	}
	write(t, root, file, workflow)
	run(Held, 0)
}

func TestLiteralScopeDeletionInvalidatesTheStageBeforeReindex(t *testing.T) {
	root := t.TempDir()
	const file = "loader.ts"
	write(t, root, file, "export {}")
	e := &Entry{Status: "active", Checks: []Check{{Kind: "scope", Role: Complete, Target: map[string]any{"glob": file}}}}
	verify := func(want string) string {
		t.Helper()
		ev := evaluator(t, root)
		ev.UseIndex(testScopeIndex{fakeIndex: &fakeIndex{}, paths: []string{file}})
		key := ev.inputsHash(Loaded{Hash: "same", Entry: e}, "same-index")
		if r := ev.Evaluate(e); r.Verdict != want {
			t.Fatalf("want %s, got %+v", want, r)
		}
		return key
	}
	before := verify(Held)
	write(t, root, file, "export const value = 2")
	if verify(Held) != before {
		t.Fatal("scope should identify presence only")
	}
	if err := os.Remove(filepath.Join(root, file)); err != nil {
		t.Fatal(err)
	}
	if verify(Broken) == before {
		t.Fatal("deletion reused the live scope key")
	}
}

func TestDeliverySymbolProofPreservesOtherFailuresAndDeadlines(t *testing.T) {
	root := t.TempDir()
	const file = "src/router.ts"
	write(t, root, file, router)
	write(t, root, "config.json", `{"enabled":true}`)
	ix := routerIndex(file, 5, 8)
	c, err := indexed(t, root, ix).Record("symbol", Supporting, map[string]any{"file": file, "symbol": "Router.match"})
	if err != nil {
		t.Fatal(err)
	}
	key := record(t, root, "key", Supporting, map[string]any{"file": "config.json", "pointer": "/enabled"})
	e := &entries.Entry{ID: "mx_router", Kind: "fact", Status: "active", Checks: []entries.Check{entries.Check(c), entries.Check(key)}}
	src := router + "\nconst other = 1\n"
	write(t, root, file, src)
	ix.infos = map[string]*index.FileInfoAnswer{file: {Hash: strings.TrimPrefix(hashBytes([]byte(src)), "sha256:")[:32]}}
	verify := func(want bool) {
		t.Helper()
		ev := evaluator(t, root)
		ev.LimitDelivery(time.Now().Add(time.Second))
		res := ev.EvaluateItem(e)
		if res.Verdict != Changed || ev.DeliverySymbolsHold(e, res, ix) != want {
			t.Fatalf("expected file fallback, resolved=%v: %+v", want, res)
		}
		if ev.DeliverySymbolsHold(e, res, nil) {
			t.Fatal("missing index held")
		}
		ev.LimitDelivery(time.Now().Add(-time.Second))
		if ev.DeliverySymbolsHold(e, res, ix) {
			t.Fatal("expired deadline held")
		}
	}
	verify(true)
	ix.outlines[file][0].Name = "NewRouter"
	verify(false)
	ix.outlines[file][0].Name = "Router"
	write(t, root, "config.json", `{"enabled":false}`)
	verify(false)
}

func TestLearnedSymbolsRequireCurrentNamedDeclaration(t *testing.T) {
	root := t.TempDir()
	const file = "src/router.ts"
	ix := routerIndex(file, 5, 8)
	update := func(text string) {
		write(t, root, file, text)
		ix.infos = map[string]*index.FileInfoAnswer{file: {Hash: strings.TrimPrefix(hashBytes([]byte(text)), "sha256:")[:32]}}
	}
	update(router)
	c, err := indexed(t, root, ix).Record("symbol", Supporting, map[string]any{"file": file, "symbol": "Router.match"})
	if err != nil {
		t.Fatal(err)
	}
	e := Entry{ID: "mx_deep" + strings.Repeat("a", 32), Kind: "rule", Status: "active", Checks: []Check{c}}
	test := func(want string, status Status) {
		t.Helper()
		r := indexed(t, root, ix).Evaluate(&e)
		if r.Verdict != want || r.Checks[0].Status != status || r.Checks[0].Relink != nil {
			t.Fatalf("want %s/%s without a relink, got %+v", want, status, r)
		}
	}
	test(Held, Pass)
	update(strings.Replace(router, "[0];", "[0]", 1))
	test(Held, Pass)
	update(strings.Replace(router, "b.score - a.score", "a.score - b.score", 1))
	test(Changed, Fail)
	// The old span and first line look identical but the index lacks this file revision.
	write(t, root, file, router+"\n// not indexed\n")
	test(Changed, Floor)
	if _, err := indexed(t, root, ix).Record("symbol", Supporting, c.Target); err == nil {
		t.Fatal("recorded a new baseline from a stale index")
	}
	update(strings.Replace(router, "match(method", "find(method", 1))
	ix.outlines[file][1].Name = "find"
	test(Changed, Gone)
}

func TestLearnedRuleOnlyRepairsUniqueUnchangedFileMovesInBackground(t *testing.T) {
	root := t.TempDir()
	const from, to = "api/router.ts", "api/moved.ts"
	write(t, root, from, router)
	ix := routerIndex(from, 5, 8)
	info := &index.FileInfoAnswer{Hash: strings.TrimPrefix(hashBytes([]byte(router)), "sha256:")[:32]}
	ix.infos = map[string]*index.FileInfoAnswer{from: info}
	symbol, err := indexed(t, root, ix).Record("symbol", Supporting, map[string]any{"file": from, "symbol": "Router.match"})
	if err != nil {
		t.Fatal(err)
	}
	scope := Check{Kind: "scope", Role: Complete, Target: map[string]any{"glob": from}}
	e := Entry{ID: "mx_deep" + strings.Repeat("a", 32), Kind: "rule", Status: "active", Scope: []string{from}, Checks: []Check{symbol, scope}}
	if err := os.Rename(filepath.Join(root, from), filepath.Join(root, to)); err != nil {
		t.Fatal(err)
	}
	ix = routerIndex(to, 5, 8)
	ix.infos = map[string]*index.FileInfoAnswer{to: info}
	got := indexed(t, root, ix).Evaluate(&e)
	move := got.Checks[0].Relink
	if got.Verdict != Broken || got.Checks[0].Status != Pass || move == nil || move.File != to || move.Symbol != "Router.match" ||
		got.Inputs[to] != symbol.Files[from] || got.Inputs[from] != "missing" {
		t.Fatalf("only the symbol should be repairable until the scope is updated: %+v", got)
	}
	reject := func(reason string, ev *Evaluator) {
		t.Helper()
		if r := ev.Evaluate(&e); r.Verdict == Held || r.Checks[0].Relink != nil || r.Checks[0].Status == Pass {
			t.Fatalf("%s: %+v", reason, r)
		}
	}
	delivery := indexed(t, root, ix)
	delivery.LimitDelivery(time.Now().Add(time.Second))
	reject("delivery cannot repair", delivery)
	e.OneLine = "Add the handler in " + from
	reject("guidance names old path", indexed(t, root, ix))
	e.OneLine = ""
	e.Checks = []Check{symbol}
	reject("unscoped dependency", indexed(t, root, ix))
	e.Checks = []Check{symbol, scope}
	write(t, root, "copy.ts", router)
	ix.outlines["copy.ts"], ix.infos["copy.ts"] = ix.outlines[to], info
	reject("ambiguous copy", indexed(t, root, ix))
	delete(ix.outlines, "copy.ts")
	ix.outlines[to][0].Name = "Different"
	reject("different parent", indexed(t, root, ix))
	ix.outlines[to][0].Name = "Router"
	write(t, root, to, router+"\n// changed elsewhere\n")
	reject("changed bytes outside the symbol", indexed(t, root, ix))
}

func TestSupportingLiteralCountsLiveBeforeAnIndexRefresh(t *testing.T) {
	root := t.TempDir()
	const file = "src/build.ts"
	target := map[string]any{"scope": file, "match": "literal", "pattern": "@skip-transform", "expect": "exact"}
	write(t, root, file, "export const version = 1")
	c := record(t, root, "pattern", Supporting, target)
	if c.Saw["count"] != 0 || c.Files[file] == "" {
		t.Fatalf("missing zero baseline: %+v", c)
	}
	write(t, root, file, "export const version = 2")
	if got := verdict(t, root, c); got.Verdict != Held {
		t.Fatalf("unrelated edit: %+v", got)
	}
	write(t, root, file, "// @skip-transform\nexport const version = 2")
	if got := verdict(t, root, c); got.Verdict != Changed || got.Checks[0].Status != Fail {
		t.Fatalf("new directive: %+v", got)
	}
	if err := os.Remove(filepath.Join(root, file)); err != nil {
		t.Fatal(err)
	}
	if got := verdict(t, root, c); got.Verdict == Held {
		t.Fatalf("missing target passed: %+v", got)
	}
}

func TestMissingScopeAcrossBatches(t *testing.T) {
	root := t.TempDir()
	var scopes []string
	for _, name := range strings.Split("abcdefghijklmnopqrst", "") {
		write(t, root, name+"/source.ts", "export {}")
		scopes = append(scopes, name+"/**")
	}
	for _, pos := range []int{0, 2, 7, 8, 15, 19} {
		ev := evaluator(t, root)
		withMissing := append([]string(nil), scopes...)
		withMissing[pos] = "absent/*.ts"
		if !ev.MissingScope(withMissing) || !ev.MissingScope(withMissing) {
			t.Fatalf("missed absent folder at %d", pos)
		}
		if ev.MissingScope(scopes) || ev.MissingScope(append(scopes, "a/source.ts", "*.ts", "**/*", "a/source.ts")) {
			t.Fatal("a previous miss hid a complete scope")
		}
		if !ev.MissingScope([]string{"a/source.ts", "a/source.ts/**"}) || ev.MissingScope([]string{"a/source.ts"}) {
			t.Fatal("a file is not a directory")
		}
		if !ev.MissingScope([]string{"a/**", "a/**", "b/missing.ts"}) || ev.MissingScope(nil) {
			t.Fatal("duplicate or empty scopes changed the result")
		}
	}
}
