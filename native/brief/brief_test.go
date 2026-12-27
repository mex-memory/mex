package brief

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/internal/crossing"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/workset"
)

const project = "g-0123456789abcdef01234567"

func put(t *testing.T, root, file, text string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(file))
	if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
}

func entry(id, line, kind, scope, checks string) string {
	return "---\nmex:\n  id: " + id + "\n  kind: " + kind + "\n  scope: [\"" + scope + "\"]\n  source: {type: docs, ref: README.md}\n  evidence: docs\n  one_line: \"" + line + "\"\n  status: active\n  created: 2026-11-15\n  checks: " + checks + "\n---\n" + line + "\n"
}

func setup(t *testing.T) Options {
	t.Helper()
	return Options{Checkout: t.TempDir(), MexHome: t.TempDir(), ProjectID: project, Agent: "codex"}
}

func build(t *testing.T, opts Options) Result {
	t.Helper()
	r, err := Build(opts)
	if err != nil {
		t.Fatal(err)
	}
	if r.Tokens != TokenBound(r.Text) || r.Tokens > MaxTokens+MaxNoteTokens {
		t.Fatalf("budget: %+v", r)
	}
	return r
}

func TestBriefPriorityPersonalThenAtMostThreeAreaClaims(t *testing.T) {
	opts := setup(t)
	opts.Path = "apps/api/handler.ts"
	put(t, opts.Checkout, opts.Path, "")
	for _, id := range []string{"mx_rule01", "mx_rule02", "mx_rule03", "mx_rule04"} {
		put(t, opts.Checkout, ".mex/learned/"+id+".md", entry(id, "Small claim.", "rule", "apps/api/**", "[]"))
	}
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_note01.md", entry("mx_note01", "Small commits.", "rule", "**", "[]"))
	put(t, opts.Checkout, ".mex/learned/mx_other1.md", entry("mx_other1", "Other area.", "rule", "apps/web/**", "[]"))
	r := build(t, opts)
	if !strings.HasPrefix(r.Text, "[mex start-preview]\n"+Priority+"\n[personal, from docs] Small commits.") {
		t.Fatal(r.Text)
	}
	area := 0
	for _, item := range r.Items {
		if item.Level != "personal" {
			area++
		}
	}
	if area > 3 || strings.Contains(r.Text, "Other area") {
		t.Fatal(r.Text)
	}
	if again := build(t, opts); again.Text != r.Text {
		t.Fatal("same inputs changed the brief")
	}
}

// A session that starts on a busy machine can pass the deadline before the
// first entry is looked at. The person's own notes still go out; team
// entries are what waits for the moments.
func TestBriefKeepsThePersonsNotesPastTheDeadline(t *testing.T) {
	opts := setup(t)
	put(t, opts.Checkout, ".mex/learned/mx_rule01.md", entry("mx_rule01", "Team claim.", "rule", "**", "[]"))
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_note01.md", entry("mx_note01", "Small commits.", "rule", "**", "[]"))
	opts.Deadline = time.Now().Add(-time.Second)
	r := build(t, opts)
	if len(r.Items) != 1 || r.Items[0].ID != "mx_note01" || strings.Contains(r.Text, "Team claim") {
		t.Fatal(r.Text)
	}
	// Bounded: past the deadline at most maxLateNotes notes are checked. Notes
	// too long to fit use those checks up, so the short one after them waits.
	for i := 0; i < maxLateNotes+2; i++ {
		id := fmt.Sprintf("mx_long%02d", i)
		put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", entry(id, strings.Repeat("界", 300), "rule", "**", "[]"))
	}
	if r = build(t, opts); len(r.Items) != 0 {
		t.Fatal(r.Text)
	}
	opts.Deadline = time.Time{}
	if r = build(t, opts); len(r.Items) == 0 || r.Items[0].ID != "mx_note01" {
		t.Fatal(r.Text)
	}
}

// When time runs short, the notes cut are the least pressing ones, not the
// ones whose random ids sort last: rules and pitfalls go first, then the
// newest of the rest.
func TestBriefCutsTheLeastPressingNotesWhenTimeRunsShort(t *testing.T) {
	opts := setup(t)
	for i := 0; i < maxLateNotes+2; i++ {
		id := fmt.Sprintf("mx_fact%02d", i)
		put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", entry(id, fmt.Sprintf("Fact %d.", i), "fact", "**", "[]"))
	}
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_zrule1.md", entry("mx_zrule1", "Never push to main.", "rule", "**", "[]"))
	newer := strings.Replace(entry("mx_zfact9", "Newest fact.", "fact", "**", "[]"), "created: 2026-11-15", "created: 2026-12-01", 1)
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_zfact9.md", newer)
	opts.Deadline = time.Now().Add(-time.Second)
	r := build(t, opts)
	if len(r.Items) == 0 || r.Items[0].ID != "mx_zrule1" || r.Items[1].ID != "mx_zfact9" {
		t.Fatalf("a rule or the newest note was cut ahead of older facts: %s", r.Text)
	}
}

// The person's notes have their own budget (MaxNoteTokens) beside the one
// for team entries and commands (MaxTokens): notes never crowd out the team's
// lines, and team lines never crowd out the notes.
func TestBriefGivesThePersonsNotesTheirOwnRoom(t *testing.T) {
	opts := setup(t)
	for i := 0; i < 6; i++ {
		id := fmt.Sprintf("mx_note%02d", i)
		put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", entry(id, fmt.Sprintf("Note %d: deploys from the release branch only, after the QA sign-off.", i), "rule", "**", "[]"))
	}
	put(t, opts.Checkout, ".mex/learned/mx_team01.md", entry("mx_team01", "Team claim.", "rule", "**", "[]"))
	count := func(r Result) (notes, noteTokens int) {
		for _, item := range r.Items {
			if item.Level == "personal" {
				notes++
				noteTokens += item.Tokens
			}
		}
		return
	}
	r := build(t, opts)
	if notes, _ := count(r); notes != 6 || !strings.Contains(r.Text, "Team claim") {
		t.Fatal(r.Text)
	}
	// More notes than their budget holds: whole notes up to MaxNoteTokens,
	// and the team's line still goes out.
	for i := 6; i < 16; i++ {
		id := fmt.Sprintf("mx_note%02d", i)
		put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", entry(id, fmt.Sprintf("Note %d: deploys from the release branch only, after the QA sign-off.", i), "rule", "**", "[]"))
	}
	r = build(t, opts)
	notes, noteTokens := count(r)
	if notes < 6 || notes >= 16 || noteTokens > MaxNoteTokens || !strings.Contains(r.Text, "Team claim") {
		t.Fatalf("%d notes, %d tokens: %s", notes, noteTokens, r.Text)
	}
}

func TestBriefSelectsWholeClaimsWithinHardBoundIncludingUnicode(t *testing.T) {
	opts := setup(t)
	// A character outside ASCII counts as a whole token: 320 of them can't fit.
	put(t, opts.Checkout, ".mex/learned/mx_long01.md", entry("mx_long01", strings.Repeat("界", 320), "rule", "**", "[]"))
	for i, line := range []string{"First.", "Second.", "Third.", "Fourth."} {
		id := []string{"mx_short1", "mx_short2", "mx_short3", "mx_short4"}[i]
		put(t, opts.Checkout, ".mex/learned/"+id+".md", entry(id, line, "rule", "**", "[]"))
	}
	r := build(t, opts)
	if strings.Contains(r.Text, "界") || !strings.Contains(r.Text, "Third") || r.Tokens > MaxTokens {
		t.Fatal(r.Text)
	}
}

// The calibrated estimate: prose at 4 bytes a token, text in backticks at
// 2.3, and any character outside ASCII as a whole token.
func TestTokenBound(t *testing.T) {
	cases := []struct {
		text string
		want int
	}{
		{"", 0},
		{"abcd", 1},
		{"abcde", 2},
		{"Run `npm test` first.", 1 + 4 + 2}, // "Run " 4/4, "npm test" 8/2.3, " first." 7/4
		{strings.Repeat("界", 10), 10},
	}
	for _, c := range cases {
		if got := TokenBound(c.text); got != c.want {
			t.Errorf("%q: %d, want %d", c.text, got, c.want)
		}
	}
}

func TestBrokenAndChangedRecipesNeverEnterTheBrief(t *testing.T) {
	opts := setup(t)
	checks := "\n    - kind: key\n      role: complete\n      target: {file: package.json, pointer: /scripts/test}\n      saw: {value: old}\n      files: {}"
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"new"}}`)
	put(t, opts.Checkout, ".mex/learned/mx_broken.md", entry("mx_broken", "Never send the old command.", "recipe", "**", checks))
	put(t, opts.Checkout, ".mex/learned/mx_change.md", entry("mx_change", "Never send this changed recipe.", "recipe", "**", strings.Replace(checks, "complete", "supporting", 1)))
	put(t, opts.Checkout, ".mex/learned/mx_fact01.md", entry("mx_fact01", "A code fact belongs at an edit.", "fact", "**", "[]"))
	put(t, opts.Checkout, ".mex/learned/mx_hint01.md", entry("mx_hint01", "A hint belongs at a failure.", "hint", "**", "[]"))
	put(t, opts.Checkout, ".mex/learned/mx_held01.md", entry("mx_held01", "The current recipe.", "recipe", "**", strings.Replace(checks, "value: old", "value: new", 1)))
	r := build(t, opts)
	if len(r.Items) != 1 || r.Items[0].ID != "mx_held01" || r.Items[0].Verdict != check.Held {
		t.Fatal(r)
	}
	// Re-evaluate canonical checks, rather than trusting an old held cache.
	put(t, opts.Checkout, "package.json", `{"scripts":{}}`)
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatal(r)
	}
}

func TestSetupRecipesLeaveRoomForPersonalNotes(t *testing.T) {
	opts := setup(t)
	for _, id := range []string{"mx_setup0123456789abcdef01234567", "mx_setup1123456789abcdef01234567"} {
		body := strings.Replace(entry(id, "Build command.", "recipe", "**", "[]"), "type: docs, ref: README.md", "type: config, ref: package.json", 1)
		put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", body)
	}
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_person.md", entry("mx_person", "My tests.", "recipe", "**", "[]"))
	r := build(t, opts)
	if len(r.Items) != 1 || r.Items[0].ID != "mx_person" || strings.Contains(r.Text, "Build command") {
		t.Fatal(r.Text)
	}
	// A stale setup recipe already in native files still asks for a rebuild,
	// but its correction must not displace the person's note from the brief.
	id := "mx_setup0123456789abcdef01234567"
	checks := "\n    - kind: command\n      role: complete\n      target: {file: package.json, pointer: /scripts/build, run: npm run build}\n      saw: {exists: true}\n      files: {}"
	body := strings.Replace(entry(id, "Build command.", "recipe", "**", checks), "type: docs, ref: README.md", "type: config, ref: package.json", 1)
	put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", body)
	text := "<!-- mex:generated -->\n- Build command. <!-- mex:" + id + " -->\n"
	put(t, opts.Checkout, "AGENTS.md", text)
	manifest(t, opts.MexHome, "projects/"+project+"/native-local.json", "AGENTS.md", text)
	r = build(t, opts)
	if !r.NativeStale || len(r.Corrections) != 1 || r.Corrections[0].ID != id || len(r.Items) != 1 || r.Items[0].ID != "mx_person" {
		t.Fatalf("setup recipe consumed brief room: %+v", r)
	}
}

func manifest(t *testing.T, root, file, name, text string) {
	t.Helper()
	data, _ := json.Marshal(map[string]any{"version": 1, "files": map[string]string{name: hash([]byte(text))}})
	put(t, root, file, string(data))
}

func TestCoverageUsesActualGeneratedFilesAndScopes(t *testing.T) {
	opts := setup(t)
	opts.Path = "apps/api/main.ts"
	text := "<!-- mex:generated -->\n- Use narrow types. <!-- mx_rule01 -->\n"
	put(t, opts.Checkout, ".mex/learned/mx_rule01.md", entry("mx_rule01", "Use narrow types.", "rule", "apps/api/**", "[]"))
	put(t, opts.Checkout, "apps/api/AGENTS.md", text)
	manifest(t, opts.Checkout, ".mex/native.json", "apps/api/AGENTS.md", text)
	r := build(t, opts)
	if len(r.Items) != 0 || !r.Coverage.Covers("mx_rule01", "codex", opts.Path) || r.Coverage.Covers("mx_rule01", "codex", "apps/web/main.ts") {
		t.Fatal(r)
	}
	// Codex's native chain follows the host CWD, not a tool's target file.
	opts.NativeCwd = opts.Checkout
	if r := build(t, opts); len(r.Items) != 1 || r.Coverage.Covers("mx_rule01", "codex", opts.Path) {
		t.Fatal("a root session did not load the nested AGENTS file", r)
	}
	opts.NativeCwd = filepath.Join(opts.Checkout, "apps/api")
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatal("the API-area session already loads this file", r)
	}
	opts.NativeCwd = ""
	put(t, opts.Checkout, "AGENTS.md", strings.Repeat("x", 32<<10))
	if r := build(t, opts); len(r.Items) != 1 {
		t.Fatal("the ancestor instruction budget excludes this nested file", r)
	}
	if err := os.Remove(filepath.Join(opts.Checkout, "AGENTS.md")); err != nil {
		t.Fatal(err)
	}
	// A hand edit, missing file, or overriding instruction invalidates coverage.
	put(t, opts.Checkout, "apps/api/AGENTS.override.md", "Person's replacement.")
	if r := build(t, opts); len(r.Items) != 1 {
		t.Fatal(r)
	}
	if err := os.Remove(filepath.Join(opts.Checkout, "apps/api/AGENTS.override.md")); err != nil {
		t.Fatal(err)
	}
	put(t, opts.Checkout, "apps/api/AGENTS.md", text+"Person's edit.\n")
	if r := build(t, opts); len(r.Items) != 1 {
		t.Fatal(r)
	}
}

func TestClaudeRulesAndHiddenPersonalCoverage(t *testing.T) {
	opts := setup(t)
	opts.Agent, opts.Path = "claude-code", "apps/api/handler.ts"
	text := "---\npaths:\n  - apps/api/**\n---\n<!-- mex:generated -->\n- Small commits. <!-- mx_note01 -->\n"
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_note01.md", entry("mx_note01", "Small commits.", "rule", "**", "[]"))
	put(t, opts.Checkout, ".claude/rules/mex-local-api.md", text)
	manifest(t, opts.MexHome, "projects/"+project+"/native-local.json", ".claude/rules/mex-local-api.md", text)
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatal(r)
	}
	opts.Path = "apps/web/main.ts"
	if r := build(t, opts); len(r.Items) != 1 {
		t.Fatal(r)
	}
}

func TestCompanionsTravelTogetherOrWait(t *testing.T) {
	opts := setup(t)
	first := strings.Replace(entry("mx_first1", "First claim.", "rule", "**", "[]"), "  status:", "  companions: [mx_second]\n  status:", 1)
	put(t, opts.Checkout, ".mex/learned/mx_first1.md", first)
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatal(r)
	}
	put(t, opts.Checkout, ".mex/learned/mx_second.md", entry("mx_second", "Required companion.", "rule", "**", "[]"))
	if r := build(t, opts); len(r.Items) != 2 {
		t.Fatal(r)
	}
}

func TestDuplicateSourcesCannotChooseAnArbitraryBriefClaim(t *testing.T) {
	opts := setup(t)
	put(t, opts.Checkout, ".mex/learned/mx_rule01.md", entry("mx_rule01", "First claim.", "rule", "**", "[]"))
	put(t, opts.Checkout, ".mex/learned/rule/mx_rule01.md", entry("mx_rule01", "Different claim.", "rule", "**", "[]"))
	if _, err := Build(opts); err == nil {
		t.Fatal("duplicate canonical ids chose an arbitrary claim")
	}
}

func TestUnsafeAndOutsideStoresAreNeverRead(t *testing.T) {
	opts := setup(t)
	outside := t.TempDir()
	put(t, outside, "mx_secret.md", entry("mx_secret", "Outside content.", "rule", "**", "[]"))
	put(t, opts.Checkout, ".mex/keep", "")
	if err := os.Symlink(outside, filepath.Join(opts.Checkout, ".mex/learned")); err != nil {
		t.Skip(err)
	}
	if _, err := Build(opts); err == nil {
		t.Fatal("followed a linked store")
	}
	opts.Path = "../other"
	if _, err := Build(opts); err == nil {
		t.Fatal("accepted an outside path")
	}
}

func TestRuleCacheIsBoundToCurrentCheckoutAndRuleBytes(t *testing.T) {
	opts := setup(t)
	text := "# Style\n\nUse narrow types.\n"
	put(t, opts.Checkout, "CLAUDE.md", text)
	var cache map[string]any
	raw := `{"version":1,"files":[{"path":"CLAUDE.md","format":"claude","agents":["claude-code"],"scope":["**"]}],"entries":[{"path":"CLAUDE.md","entry":{"mex":{"id":"mx_import","kind":"rule","scope":["**"],"source":{"type":"rule-file","ref":"CLAUDE.md"},"evidence":"docs","one_line":"Use narrow types.","status":"active","created":"2026-11-15","checks":[]},"text":"Use narrow types."}}]}`
	if err := json.Unmarshal([]byte(raw), &cache); err != nil {
		t.Fatal(err)
	}
	cache["root"] = opts.Checkout
	cache["files"].([]any)[0].(map[string]any)["hash"] = hash([]byte(text))
	save := func() {
		data, _ := json.Marshal(cache)
		put(t, opts.MexHome, "projects/"+project+"/rule-files.json", string(data))
	}
	save()
	if r := build(t, opts); len(r.Items) != 1 {
		t.Fatal(r)
	}
	opts.Agent = "claude-code"
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatal(r)
	}
	opts.Agent = "codex"
	cache["review"] = []any{map[string]any{"paths": []string{"CLAUDE.md"}}}
	save()
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatal(r)
	}
	delete(cache, "review")
	cache["root"] = t.TempDir()
	save()
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatal(r)
	}
	cache["root"] = opts.Checkout
	save()
	put(t, opts.Checkout, "CLAUDE.md", "Changed since the scan.")
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatal(r)
	}
}

func TestBriefSkipsPreviouslyCachedRulesForOtherAgents(t *testing.T) {
	t.Setenv("MEX_EARLY_AGENTS", "")
	opts := setup(t)
	const file = ".github/copilot-instructions.md"
	const text = "Do not review this code."
	put(t, opts.Checkout, file, text)
	cache := map[string]any{
		"version": 1, "root": opts.Checkout,
		"files": []map[string]any{{"path": file, "format": "copilot", "hash": hash([]byte(text)), "agents": []string{"copilot"}, "scope": []string{"**"}}},
		"entries": []map[string]any{{"path": file, "entry": map[string]any{"text": text, "mex": map[string]any{
			"id": "mx_import", "kind": "rule", "scope": []string{"**"}, "source": map[string]string{"type": "rule-file", "ref": file},
			"evidence": "docs", "one_line": text, "status": "active", "created": "2026-11-15", "checks": []any{},
		}}}},
	}
	data, err := json.Marshal(cache)
	if err != nil {
		t.Fatal(err)
	}
	put(t, opts.MexHome, "projects/"+project+"/rule-files.json", string(data))
	for _, agent := range []string{"claude-code", "codex"} {
		opts.Agent = agent
		if r := build(t, opts); len(r.Items) != 0 || strings.Contains(r.Text, text) {
			t.Errorf("%s received an instruction for another agent: %+v", agent, r)
		}
	}
	t.Setenv("MEX_EARLY_AGENTS", "1")
	if r := build(t, opts); len(r.Items) != 1 {
		t.Fatal(r)
	}
}

func TestStaleNoteInMexRuleFilesIsRetractedAndRebuildAsked(t *testing.T) {
	opts := setup(t)
	opts.Agent = "claude-code"
	checks := "\n    - kind: key\n      role: complete\n      target: {file: package.json, pointer: /scripts/test}\n      saw: {value: vitest}\n      files: {}"
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_note02.md", entry("mx_note02", "Tests run with vitest.", "fact", "**", checks))
	text := "<!-- mex:generated -->\n- Tests run with vitest. <!-- mx_note02 -->\n"
	put(t, opts.Checkout, ".claude/rules/mex-local.md", text)
	manifest(t, opts.MexHome, "projects/"+project+"/native-local.json", ".claude/rules/mex-local.md", text)
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"vitest"}}`)
	if r := build(t, opts); len(r.Corrections) != 0 || r.NativeStale || len(r.Items) != 0 {
		t.Fatalf("a held note the agent already loads needs nothing: %+v", r)
	}
	// The code moved on: the agent loaded a note that no longer holds.
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"jest"}}`)
	r := build(t, opts)
	if !r.NativeStale || len(r.Corrections) != 1 || r.Corrections[0].ID != "mx_note02" || len(r.Items) != 0 {
		t.Fatalf("stale loaded note not retracted: %+v", r)
	}
	// The agent already has the old line: the correction quotes it so the
	// agent can tell which one to drop, and says what the code holds now.
	want := correctionHead + "\n- \"Tests run with vitest.\": the `test` script in `package.json` now runs `jest`."
	if !strings.Contains(r.Text, want) || strings.Count(r.Text, "vitest") != 1 || strings.Contains(r.Text, nativeSetAside) {
		t.Fatalf("correction must quote the stale line and give today's value: %q", r.Text)
	}
}

// The rule-file check has no clock: a loaded line is judged the same on a
// busy machine as on an idle one, and by the same file limit the stage uses.
// A held note whose file is past a hook's old read limit is not called stale.
func TestTheRuleFileCheckDoesNotDependOnTheClock(t *testing.T) {
	opts := setup(t)
	opts.Agent = "claude-code"
	checks := "\n    - kind: key\n      role: complete\n      target: {file: package.json, pointer: /scripts/test}\n      saw: {value: vitest}\n      files: {}"
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_note02.md", entry("mx_note02", "Tests run with vitest.", "fact", "**", checks))
	text := "<!-- mex:generated -->\n- Tests run with vitest. <!-- mx_note02 -->\n"
	put(t, opts.Checkout, ".claude/rules/mex-local.md", text)
	manifest(t, opts.MexHome, "projects/"+project+"/native-local.json", ".claude/rules/mex-local.md", text)
	// A large manifest, as a monorepo's can be.
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"vitest"},"pad":"`+strings.Repeat("x", 300<<10)+`"}`)
	// The start already ran past its budget, as on a loaded machine.
	opts.Deadline = time.Now().Add(-time.Hour)
	r := build(t, opts)
	if len(r.Corrections) != 0 || r.NativeStale {
		t.Fatalf("a held loaded note was put in doubt: %s", r.Text)
	}
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"jest"},"pad":"`+strings.Repeat("x", 300<<10)+`"}`)
	r = build(t, opts)
	if len(r.Corrections) != 1 || r.Corrections[0].ID != "mx_note02" || strings.Contains(r.Text, nativeSetAside) {
		t.Fatalf("a stale loaded note was not named on its own: %s", r.Text)
	}
}

func TestChangedPersonalFactIsNotRestatedInTheBrief(t *testing.T) {
	opts := setup(t)
	checks := "\n    - kind: key\n      role: supporting\n      target: {file: package.json, pointer: /scripts/test}\n      saw: {value: vitest}\n      files: {}"
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_note03.md", entry("mx_note03", "Tests run with vitest.", "fact", "**", checks))
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"vitest"}}`)
	if r := build(t, opts); len(r.Items) != 1 {
		t.Fatalf("a held personal fact is given: %+v", r)
	}
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"jest"}}`)
	if r := build(t, opts); len(r.Items) != 0 {
		t.Fatalf("a changed personal fact was restated: %+v", r)
	}
}

// A repo with its own AGENTS.md: MEX writes no rule file there, so the root
// command reaches Codex in the brief, after the person's note, while it holds.
func TestRootCommandReachesAnAgentWithNoRuleFileForIt(t *testing.T) {
	opts := setup(t)
	opts.Agent = "codex"
	put(t, opts.Checkout, "package.json", `{"scripts":{"lint":"eslint ."}}`)
	put(t, opts.Checkout, "AGENTS.md", "# Our own rules\n")
	id := "mx_setup2123456789abcdef01234567"
	checks := "\n    - kind: command\n      role: complete\n      target: {file: package.json, pointer: /scripts/lint, run: npm run lint}\n      saw: {exists: true}\n      files: {}"
	body := strings.Replace(entry(id, "Lint: `npm run lint`", "recipe", "**", checks), "type: docs, ref: README.md", "type: config, ref: package.json", 1)
	put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", body)
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_person.md", entry("mx_person", "My tests.", "rule", "**", "[]"))
	r := build(t, opts)
	if len(r.Items) != 2 || r.Items[0].ID != "mx_person" || r.Items[1].ID != id {
		t.Fatalf("root command missing or ahead of the person's note: %+v", r.Items)
	}
	// Gone from package.json: never sent.
	put(t, opts.Checkout, "package.json", `{"scripts":{}}`)
	if r := build(t, opts); len(r.Items) != 1 {
		t.Fatalf("a command whose script is gone was sent: %+v", r.Items)
	}
}

// verdictTable is the stored verdict table for one checkout.
type verdictTable map[string]localrecord.Verdict

func (v verdictTable) Verdicts(string, string) (map[string]localrecord.Verdict, error) { return v, nil }
func (v verdictTable) PutVerdicts(_, _ string, rows []localrecord.Verdict) error {
	for _, row := range rows {
		v[row.EntryID] = row
	}
	return nil
}
func (v verdictTable) DropVerdicts(string, string, []string) error { return nil }

// A learned line an older build left in a rule file was loaded before any
// check. It is judged by the stage's own verdict: never named wrong while it
// holds, named once it doesn't, and the file is rebuilt either way.
func TestLegacyLearnedFileLinesAreJudgedByTheStagesVerdict(t *testing.T) {
	opts := setup(t)
	opts.Deadline = time.Now().Add(time.Hour)
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"vitest"}}`)
	put(t, opts.Checkout, "src/app.ts", "export const ready = true\n")
	checks := "\n    - kind: key\n      role: supporting\n      target: {file: package.json, pointer: /scripts/test}\n      saw: {value: vitest}\n      files: {}"
	const wide, area = "Use the stable lane for releases.", "Keep src helpers small."
	put(t, opts.Checkout, ".mex/learned/mx_deepwide1.md", entry("mx_deepwide1", wide, "rule", "**", checks))
	put(t, opts.Checkout, ".mex/learned/mx_deeparea1.md", entry("mx_deeparea1", area, "rule", "src/**", checks))
	text := "<!-- mex:generated -->\n- " + wide + " <!-- mex:mx_deepwide1 -->\n- " + area + " <!-- mex:mx_deeparea1 -->\n"
	put(t, opts.Checkout, "AGENTS.md", text)
	manifest(t, opts.Checkout, ".mex/native.json", "AGENTS.md", text)
	table := verdictTable{}
	if _, err := check.RunStage(check.StageOptions{Checkout: opts.Checkout, ProjectID: opts.ProjectID, MexHome: opts.MexHome, Store: table}); err != nil {
		t.Fatal(err)
	}
	if table["mx_deepwide1"].Verdict != check.Held || table["mx_deeparea1"].Verdict != check.Held {
		t.Fatalf("fixture rules did not hold: %+v", table)
	}
	opts.Verdicts = table
	r := build(t, opts)
	if strings.Contains(r.Retractions(), wide) || strings.Contains(r.Retractions(), area) || strings.Contains(r.Retractions(), "Don't follow") {
		t.Fatalf("a held learned line was named wrong:\n%s", r.Retractions())
	}
	if !r.LegacyLearned {
		t.Fatalf("the rule file with learned lines was not marked for rebuild: %+v", r)
	}
	// The stage could not confirm one (its link lapsed, say): it is named,
	// without claiming the code changed.
	unsure := table["mx_deepwide1"]
	unsure.Verdict = check.Unknown
	table["mx_deepwide1"] = unsure
	r = build(t, opts)
	if !strings.Contains(r.Retractions(), wide) || !strings.Contains(r.Retractions(), "MEX can't confirm this learned rule now") || strings.Contains(r.Retractions(), area) {
		t.Fatalf("an unconfirmed learned line was not named, or a held one was:\n%s", r.Retractions())
	}
	// The script the rules rest on changes: their key no longer matches, and
	// the same evaluator the stage runs says changed.
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"jest"}}`)
	r = build(t, opts)
	for _, line := range []string{wide, area} {
		if !strings.Contains(r.Retractions(), line) {
			t.Fatalf("a changed learned line was not named:\n%s", r.Retractions())
		}
	}
}

func TestLearnedEntriesStayOutOfStartAndWorkingSetBriefs(t *testing.T) {
	opts := setup(t)
	put(t, opts.Checkout, ".mex/learned/mx_deepteam.md", entry("mx_deepteam", "Learned team process.", "rule", "**", "[]"))
	personal := entry("mx_review1", "Learned personal process.", "rule", "**", "[]")
	personal = strings.Replace(personal, "type: docs,", "type: docs, producer: learn-deeper,", 1)
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_review1.md", personal)
	note := entry("mx_note01", "Keep paths short.", "rule", "**", "[]")
	note = strings.Replace(note, "type: docs, ref: README.md", "type: person, ref: typed note, quote: Keep paths short.", 1)
	note = strings.Replace(note, "evidence: docs", "evidence: person", 1)
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_note01.md", note)
	for _, ws := range []*workset.Set{nil, {Seeds: []string{"src/example.ts"}}} {
		opts.WorkingSet = ws
		result := build(t, opts)
		if !strings.Contains(result.Text, "Keep paths short.") || strings.Contains(result.Text, "Learned") {
			t.Fatal(result.Text)
		}
		for _, item := range append(result.Folder, result.Lane...) {
			if item.ID == "mx_review1" || item.ID == "mx_deepteam" {
				t.Fatalf("learned entry selected: %+v", item)
			}
		}
	}
}
func TestBriefWithholdsUnsupportedNotesAfterWorktreeChanges(t *testing.T) {
	opts := setup(t)
	put(t, opts.Checkout, "src/generated/types.ts", "export const x = 1")
	put(t, opts.Checkout, "src/config.ts", "export const PORT = 3412")
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"vitest","test:unit":"vitest run"}}`)
	cases := []struct{ id, claim, kind, scope, check string }{
		{"mx_quick01", "Before pushing, run npm run test:unit.", "rule", "**", "\n    - kind: key\n      role: supporting\n      target: {file: package.json, pointer: '/scripts/test:unit'}\n      saw: {value: 'vitest run'}\n      files: {}"},
		{"mx_scoped1", "Generated types are read-only.", "pitfall", "src/generated/**", "[]"},
		{"mx_port01", "Use port 3412.", "fact", "**", "\n    - kind: value\n      role: complete\n      target: {file: src/config.ts, symbol: PORT}\n      saw: {value: 3412}\n      files: {}"},
	}
	for _, c := range cases {
		put(t, opts.MexHome, "projects/"+project+"/notes/"+c.id+".md", entry(c.id, c.claim, c.kind, c.scope, c.check))
	}
	if before := build(t, opts); len(before.Items) != len(cases) {
		t.Fatalf("missing fresh notes: %s", before.Text)
	}
	put(t, opts.Checkout, "package.json", `{"scripts":{"test:ci":"vitest"}}`)
	put(t, opts.Checkout, "src/config.ts", "export const PORT = 5100")
	if err := os.Rename(filepath.Join(opts.Checkout, "src/generated"), filepath.Join(opts.Checkout, "src/gen")); err != nil {
		t.Fatal(err)
	}
	after := build(t, opts)
	for _, c := range cases {
		if strings.Contains(after.Text, c.claim) {
			t.Fatalf("stale note %s reached brief: %s", c.id, after.Text)
		}
	}
}

func TestBriefRetractsGeneratedTextWhenEntryAlreadyUsesTheNewScript(t *testing.T) {
	opts := setup(t)
	const id = "mx_recipe1"
	const old = "Run the old quick tests."
	const fresh = "Run the new quick tests."
	checks := "\n    - kind: command\n      role: complete\n      target: {file: package.json, pointer: '/scripts/test:quick', run: npm run test:quick}\n      saw: {exists: true}\n      files: {}"
	put(t, opts.Checkout, "package.json", `{"scripts":{"test:quick":"vitest"}}`)
	put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", entry(id, fresh, "recipe", "**", checks))
	rules := func(line string) {
		text := "<!-- mex:generated -->\n- " + line + " <!-- mex:" + id + " -->\n"
		put(t, opts.Checkout, "AGENTS.md", text)
		manifest(t, opts.MexHome, "projects/"+project+"/native-local.json", "AGENTS.md", text)
	}
	rules(old)
	if result := build(t, opts); !result.NativeStale || !strings.Contains(result.Text, `- "`+old+`": it now reads "Run the new quick tests".`) || strings.Count(result.Text, old) != 1 {
		t.Fatalf("old generated version left unretracted: %s", result.Text)
	}
	rules(fresh)
	opts.Deadline = time.Now().Add(-time.Second)
	if result := build(t, opts); result.NativeStale || len(result.Corrections) > 0 {
		t.Fatalf("current generated version retracted: %s", result.Text)
	}
}

// The first session after a commit that renames both test scripts, changes
// the port and renames a folder: the agent has already loaded every old line
// from MEX's rule files. Each one is named, quoted, with what holds now; the
// scoped file that moved with its folder too. The general line is not used.
func TestEveryStaleRuleFileLineIsNamedAfterACommit(t *testing.T) {
	opts := setup(t)
	put(t, opts.Checkout, "package.json", `{"scripts":{"dev":"vite","test":"vitest run","test:unit":"vitest run --dir src"}}`)
	put(t, opts.Checkout, "src/config.ts", "export const PORT = 3412\n")
	put(t, opts.Checkout, "src/generated/types.ts", "export const x = 1\n")
	notes := []struct{ id, line, kind, scope, checks string }{
		{"mx_tests01", "Tests: `npm run test`", "recipe", "**", "\n    - kind: command\n      role: complete\n      target: {file: package.json, pointer: /scripts/test, run: npm run test}\n      saw: {exists: true}\n      files: {}"},
		{"mx_quick01", "Run npm run test:unit before pushing; the full npm test suite needs Docker and only runs in CI.", "recipe", "**",
			"\n    - kind: key\n      role: supporting\n      target: {file: package.json, pointer: '/scripts/test:unit'}\n      saw: {value: 'vitest run --dir src'}\n      files: {}" +
				"\n    - kind: key\n      role: supporting\n      target: {file: package.json, pointer: /scripts/test}\n      saw: {value: 'vitest run'}\n      files: {}"},
		{"mx_port01", "The dev server listens on port 3412 (PORT in src/config.ts).", "fact", "**", "\n    - kind: value\n      role: complete\n      target: {file: src/config.ts, symbol: PORT}\n      saw: {value: 3412}\n      files: {}"},
		{"mx_keep01", "Keep commits small.", "rule", "**", "[]"},
		{"mx_gen0001", "Files in src/generated are overwritten by codegen.", "pitfall", "src/generated/**", "[]"},
	}
	root, scoped := "<!-- mex:generated -->\n", "<!-- mex:generated -->\n"
	for _, n := range notes {
		put(t, opts.MexHome, "projects/"+project+"/notes/"+n.id+".md", entry(n.id, n.line, n.kind, n.scope, n.checks))
		if n.scope == "**" {
			root += "- " + n.line + " <!-- mex:" + n.id + " -->\n"
		} else {
			scoped += "- " + n.line + " <!-- mex:" + n.id + " -->\n"
		}
	}
	put(t, opts.Checkout, "AGENTS.md", root)
	put(t, opts.Checkout, "src/generated/AGENTS.md", scoped)
	data, _ := json.Marshal(map[string]any{"version": 1, "files": map[string]string{"AGENTS.md": hash([]byte(root)), "src/generated/AGENTS.md": hash([]byte(scoped))}})
	put(t, opts.MexHome, "projects/"+project+"/native-local.json", string(data))
	opts.Deadline = time.Now().Add(time.Hour)
	if r := build(t, opts); len(r.Corrections) != 0 {
		t.Fatalf("nothing is stale yet: %s", r.Text)
	}
	put(t, opts.Checkout, "package.json", `{"scripts":{"dev":"vite","test:ci":"vitest run","test:quick":"vitest run --dir src"}}`)
	put(t, opts.Checkout, "src/config.ts", "export const PORT = 5100\n")
	if err := os.Rename(filepath.Join(opts.Checkout, "src/generated"), filepath.Join(opts.Checkout, "src/gen")); err != nil {
		t.Fatal(err)
	}
	r := build(t, opts)
	scripts := "its scripts now: `dev`, `test:ci`, `test:quick`."
	for _, want := range []string{
		correctionHead,
		"- \"Tests: `npm run test`\": `package.json` has no `test` script now; " + scripts,
		"- \"Run npm run test:unit before pushing; the full npm test suite needs Docker and only runs in CI.\": `package.json` has no `test:unit` or `test` scripts now.",
		"- \"The dev server listens on port 3412 (PORT in src/config.ts).\": `PORT` in `src/config.ts` is now `5100`.",
		"- \"Files in src/generated are overwritten by codegen.\": `src/generated` no longer exists.",
	} {
		if !strings.Contains(r.Text, want) {
			t.Errorf("missing %q in:\n%s", want, r.Text)
		}
	}
	if !r.NativeStale || len(r.Corrections) != 4 || strings.Contains(r.Text, nativeSetAside) || strings.Contains(r.Text, nativeUnchecked) || strings.Contains(r.Text, "Keep commits small") {
		t.Fatalf("only the stale lines, each named, and nothing general:\n%s", r.Text)
	}
	// Claude Code reads no AGENTS.md under a CLAUDE.md, so the moved file
	// was never its own: it gets the root file's lines only.
	opts.Agent = "claude-code"
	put(t, opts.Checkout, "CLAUDE.md", "# Ours\n")
	if r := build(t, opts); len(r.Corrections) != 0 {
		t.Fatalf("an agent that loads none of these files got corrections:\n%s", r.Text)
	}
}

// More stale lines than the brief has room for: as many as fit are quoted,
// the rest are named by the id each carries in the file, and nothing puts
// the other lines in doubt.
func TestStaleRuleFileLinesPastTheirRoomAreNamedByID(t *testing.T) {
	opts := setup(t)
	opts.Agent = "claude-code"
	put(t, opts.Checkout, "package.json", `{"scripts":{}}`)
	text := "<!-- mex:generated -->\n- Keep commits small. <!-- mex:mx_keep0001 -->\n"
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_keep0001.md", entry("mx_keep0001", "Keep commits small.", "rule", "**", "[]"))
	for i := 0; i < 12; i++ {
		id := fmt.Sprintf("mx_gone%04d", i)
		line := fmt.Sprintf("Run npm run step%d before every release so the bundle is signed and the changelog is complete.", i)
		checks := fmt.Sprintf("\n    - kind: command\n      role: complete\n      target: {file: package.json, pointer: /scripts/step%d, run: npm run step%d}\n      saw: {exists: true}\n      files: {}", i, i)
		put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", entry(id, line, "recipe", "**", checks))
		text += "- " + line + " <!-- mex:" + id + " -->\n"
	}
	put(t, opts.Checkout, ".claude/rules/mex-local.md", text)
	manifest(t, opts.MexHome, "projects/"+project+"/native-local.json", ".claude/rules/mex-local.md", text)
	r := build(t, opts)
	named := 0
	for _, c := range r.Corrections {
		if c.ID != "" {
			named++
		}
	}
	rest := r.Corrections[len(r.Corrections)-1].Line
	if named < 2 || named == 12 || !strings.Contains(rest, fmt.Sprintf("%d more lines", 12-named)) {
		t.Fatalf("named %d of 12, then %q:\n%s", named, rest, r.Text)
	}
	if strings.Contains(r.Text, nativeSetAside) || strings.Contains(r.Text, nativeUnchecked) || strings.Contains(r.Retractions(), "mx_keep0001") || strings.Contains(r.Retractions(), "Keep commits small") {
		t.Fatalf("a held line was put in doubt:\n%s", r.Text)
	}
}

// Twelve rule files an older build wrote, each with learned lines, a held
// note and a default. Many learned lines no longer hold. Only those are
// named; a held learned line, a held note and the defaults never are.
func TestManyStaleLegacyLinesInTwelveFilesNameOnlyTheStaleOnes(t *testing.T) {
	opts := setup(t)
	opts.Agent = "claude-code"
	put(t, opts.Checkout, "package.json", `{"scripts":{"test":"vitest"}}`)
	held := "\n    - kind: key\n      role: complete\n      target: {file: package.json, pointer: /scripts/test}\n      saw: {value: vitest}\n      files: {}"
	gone := "\n    - kind: key\n      role: complete\n      target: {file: package.json, pointer: /scripts/test}\n      saw: {value: jest}\n      files: {}"
	const defaultLine = "- Run the project's tests before you hand work in."
	put(t, opts.MexHome, "projects/"+project+"/notes/mx_keep0001.md", entry("mx_keep0001", "Keep commits small.", "rule", "**", "[]"))
	files := map[string]string{}
	var stale []string
	for f := 0; f < 12; f++ {
		text := "<!-- mex:generated -->\n" + defaultLine + "\n- Keep commits small. <!-- mex:mx_keep0001 -->\n"
		id := fmt.Sprintf("mx_deep%032x", 1000+f)
		line := fmt.Sprintf("Keep area %d helpers typed.", f)
		put(t, opts.Checkout, ".mex/learned/"+id+".md", entry(id, line, "rule", "**", held))
		text += "- " + line + " <!-- mex:" + id + " -->\n"
		for i := 0; i < 3; i++ {
			id := fmt.Sprintf("mx_deep%032x", f*10+i)
			line := fmt.Sprintf("Run jest for area %d part %d before you push.", f, i)
			put(t, opts.Checkout, ".mex/learned/"+id+".md", entry(id, line, "rule", "**", gone))
			text += "- " + line + " <!-- mex:" + id + " -->\n"
			stale = append(stale, id)
		}
		name := fmt.Sprintf(".claude/rules/mex-area%d.md", f)
		put(t, opts.Checkout, name, text)
		files[name] = hash([]byte(text))
	}
	data, _ := json.Marshal(map[string]any{"version": 1, "files": files})
	put(t, opts.Checkout, ".mex/native.json", string(data))
	table := verdictTable{}
	if _, err := check.RunStage(check.StageOptions{Checkout: opts.Checkout, ProjectID: opts.ProjectID, MexHome: opts.MexHome, Store: table}); err != nil {
		t.Fatal(err)
	}
	opts.Verdicts = table
	r := build(t, opts)
	out := r.Retractions()
	if !r.LegacyLearned || strings.Contains(out, nativeSetAside) || strings.Contains(out, nativeUnchecked) {
		t.Fatalf("legacy files were put in doubt as a whole:\n%s", out)
	}
	for f := 0; f < 12; f++ {
		if id := fmt.Sprintf("mx_deep%032x", 1000+f); strings.Contains(out, id) || strings.Contains(out, fmt.Sprintf("area %d helpers", f)) {
			t.Fatalf("a held learned line was named:\n%s", out)
		}
	}
	if strings.Contains(out, "Keep commits small") || strings.Contains(out, "mx_keep0001") || strings.Contains(out, "tests before you hand") {
		t.Fatalf("a held note or a default was named:\n%s", out)
	}
	named := 0
	for _, c := range r.Corrections {
		if c.ID != "" {
			named++
		}
	}
	if named == 0 || !strings.Contains(out, fmt.Sprintf("%d more lines in MEX's rule files no longer match the code", len(stale)-named)) {
		t.Fatalf("the stale lines past the room were not counted:\n%s", out)
	}
}

func TestUncommittedCrossingDoesNotRetractALoadedRule(t *testing.T) {
	const id = "mx_layer1"
	const line = "Dates stay on date-fns."
	checks := "\n    - kind: pattern\n      role: complete\n      target: {scope: \"apps/api/dates.ts\", pattern: \"from 'moment'\", match: literal, expect: at-most}\n      saw: {count: 0}\n      files: {}"
	load := func(t *testing.T, opts Options) {
		t.Helper()
		text := "<!-- mex:generated -->\n- " + line + " <!-- " + id + " -->\n"
		put(t, opts.MexHome, "projects/"+project+"/notes/"+id+".md", entry(id, line, "rule", "apps/api/**", checks))
		put(t, opts.Checkout, ".claude/rules/mex-local.md", text)
		manifest(t, opts.MexHome, "projects/"+project+"/native-local.json", ".claude/rules/mex-local.md", text)
	}
	t.Run("a real change is retracted", func(t *testing.T) {
		opts := setup(t)
		opts.Agent = "claude-code"
		opts.RecordDirectory = t.TempDir()
		put(t, opts.Checkout, "apps/api/dates.ts", "import m from 'moment'\n")
		load(t, opts)
		r := build(t, opts)
		if !r.NativeStale || len(r.Corrections) != 1 || r.Corrections[0].ID != id {
			t.Fatalf("a failing rule was not retracted: %+v", r)
		}
	})
	t.Run("an uncommitted crossing is not", func(t *testing.T) {
		opts := setup(t)
		opts.Agent = "claude-code"
		opts.RecordDirectory = t.TempDir()
		put(t, opts.Checkout, "apps/api/dates.ts", "export {}\n")
		if err := crossing.Note(opts.RecordDirectory, opts.Checkout, id, "apps/api/dates.ts"); err != nil {
			t.Fatal(err)
		}
		put(t, opts.Checkout, "apps/api/dates.ts", "import m from 'moment'\n")
		load(t, opts)
		if !crossing.Open(opts.RecordDirectory, opts.Checkout).Keeps(id) {
			t.Fatal("crossing was not kept")
		}
		r := build(t, opts)
		if r.NativeStale || len(r.Corrections) != 0 || strings.Contains(r.Text, "no longer") {
			t.Fatalf("an uncommitted crossing was called stale: %+v\n%s", r, r.Text)
		}
	})
	t.Run("a deleted file is still retracted", func(t *testing.T) {
		opts := setup(t)
		opts.Agent = "claude-code"
		opts.RecordDirectory = t.TempDir()
		put(t, opts.Checkout, "apps/api/dates.ts", "export {}\n")
		if err := crossing.Note(opts.RecordDirectory, opts.Checkout, id, "apps/api/dates.ts"); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(filepath.Join(opts.Checkout, "apps", "api", "dates.ts")); err != nil {
			t.Fatal(err)
		}
		load(t, opts)
		r := build(t, opts)
		if !r.NativeStale || len(r.Corrections) != 1 || r.Corrections[0].ID != id {
			t.Fatalf("a deleted file kept the rule: %+v", r)
		}
	})
}
