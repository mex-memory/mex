package delivery

import (
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

// A held fixture needs a check whose inputs still support the entry when the
// candidate is delivered. Use the same cache key as the hook's free stage.
func (f *fixture) heldLearned(s spec) {
	f.t.Helper()
	f.file("policy.json", `{"active":true}`)
	s.checks = append(s.checks, `    - kind: key
      role: complete
      target: {file: policy.json, pointer: /active}
      saw: {value: true}
      files: {}
`)
	f.entry(s)
	h, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		f.t.Fatal(err)
	}
	defer h.Close()
	result, err := check.RunStage(check.StageOptions{Checkout: f.root, ProjectID: f.project, MexHome: f.home, RecordDirectory: f.dir})
	if err != nil {
		f.t.Fatal(err)
	}
	for _, item := range result.Results {
		if item.EntryID == s.id && item.Verdict == check.Held {
			err := h.PutVerdicts(f.project, f.root, []record.Verdict{{EntryID: s.id, Verdict: item.Verdict, InputsHash: check.StoredKey(item.EvaluationHash)}})
			if err != nil {
				f.t.Fatal(err)
			}
			return
		}
	}
	f.t.Fatalf("entry did not evaluate to held: %s, %+v", s.id, result)
}

func TestGoScopeLearnedDeliveryUsesIndexedCoverage(t *testing.T) {
	for _, tc := range []struct {
		name, scope       string
		goFiles, webFiles int
		broad             bool
	}{
		{"no index", "**/*.go", 0, 0, true},
		{"Go-heavy", "**/*.go", 6, 14, true},
		{"Go-light", "**/*.go", 5, 15, false},
		{"exact file", "src/a.go", 1, 2, false},
	} {
		for _, tool := range []string{"read", "edit"} {
			t.Run(tc.name+"/"+tool, func(t *testing.T) {
				f := rescueFixture(t)
				if tc.goFiles > 0 {
					paths := map[string][]plantedSymbol{"src/a.go": nil, "README.md": nil}
					for i := 1; i < tc.goFiles; i++ {
						paths[fmt.Sprintf("src/file%d.go", i)] = nil
					}
					for i := range tc.webFiles {
						paths[fmt.Sprintf("web/file%d.ts", i)] = nil
					}
					plantIndex(t, f, paths)
				}
				f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: tc.scope, source: "review", evidence: "review",
					producer: "learn-deeper", oneLine: "Keep adapter errors structured."})
				f.heldLearned(spec{id: "mx_pattern", kind: "rule", scope: "**/*.go", source: "review", evidence: "review",
					producer: "learn-deeper", oneLine: "Use the structured accessor.", when: []string{"anti:oldAccessor()"}})
				f.entry(spec{id: "mx_mined01", kind: "pitfall", scope: "**/*.go", source: "mined", producer: "code-facts",
					evidence: "mined", oneLine: "Do not edit generated files."})
				f.verdict("mx_mined01", held)
				f.start("startup")
				p := f.file("src/a.go", "package src")
				call := read(p, "package src")
				if tool == "edit" {
					call = edit(p, "newAccessor()")
				}
				got := f.send(f.event(contract.PostToolBatch, call))
				// Nothing learned loads at session start, so a rule that covers
				// most of the code comes at the first touch like any other.
				if !strings.Contains(got, "Keep adapter errors structured.") {
					t.Fatalf("broad=%v, not shown at the first touch: %q", tc.broad, got)
				}
				if tool == "read" {
					mustHave(t, got, "Do not edit generated files.")
				}
				if reply := preEdit(f, edited(f, "src/a.go", "", "oldAccessor()")); reply.Decision != contract.Deny {
					t.Fatalf("matching pattern edit was not stopped: %+v", reply)
				} else {
					mustHave(t, reply.Reason, "Use the structured accessor.")
				}
				t.Logf("broad=%v, prose delivered=true, matching edit stopped=true", tc.broad)
			})
		}
	}
}

func TestSuppressedLearnedBumpDeliversScopedProse(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "src/**", source: "review", evidence: "review",
		producer: "learn-deeper", oneLine: "Use the stable accessor.", when: []string{"anti:oldAccessor()"}, level: "personal"})
	f.start("startup")
	db, err := sql.Open("sqlite", filepath.Join(f.dir, "record.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec(`CREATE TABLE settings (scope TEXT,key TEXT,value TEXT); INSERT INTO settings VALUES ('project','learning.noise.mx_review1','{"stops":20,"ignored":3,"at":"2026-11-23T00:00:00Z"}')`)
	if err != nil {
		t.Fatal(err)
	}
	call := edited(f, "src/example.ts", "", "oldAccessor()")
	if reply := preEdit(f, call); reply.Decision != "" {
		t.Fatalf("suppressed rule stopped an edit: %+v", reply)
	}
	mustHave(t, f.send(f.event(contract.PostToolBatch, read(f.file("src/example.ts", ""), ""))), "Use the stable accessor.")
	if _, err := db.Exec("DELETE FROM settings"); err != nil {
		t.Fatal(err)
	}
	if reply := preEdit(f, call); reply.Decision != contract.Deny {
		t.Fatalf("restored rule did not stop the edit: %+v", reply)
	}
}

func TestLearnedBumpShowsFixAndRecordsTheOverride(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "src/**", source: "review", evidence: "review",
		producer: "learn-deeper", label: "from 2 PRs, 3 maintainers", oneLine: "Use the stable accessor.",
		when: []string{"anti:oldAccessor()"}, fix: "  const value = stableAccessor()\n  return value", level: "personal"})
	f.start("startup")
	call := edited(f, "src/example.ts", "", "oldAccessor()")
	reply := preEdit(f, call)
	if reply.Decision != contract.Deny {
		t.Fatalf("first edit was not stopped: %+v", reply)
	}
	mustHave(t, reply.Reason, "Do this instead (from `src/example.ts`):", "```\n  const value = stableAccessor()\n  return value\n```",
		"Learned from 2 PR reviews · `mex recall mx_review1`")
	if reply := preEdit(f, call); reply.Decision != "" {
		t.Fatalf("the same edit was stopped again: %+v", reply)
	}
	got := f.rows("entry_id='mx_review1' AND moment='bump'")
	if len(got) != 2 || !strings.Contains(got[0], ":given:bump:") || !strings.Contains(got[1], ":control:bump:") {
		t.Fatal(got)
	}
	t.Log(reply.Reason)
}

func TestLearnedBumpCountsCodeOccurrences(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "src/**", source: "review", evidence: "review",
		producer: "learn-deeper", oneLine: "Use the stable accessor.", when: []string{"anti:oldAccessor("}, level: "personal"})
	f.start("startup")
	for _, code := range []string{"// oldAccessor(x)", "\"oldAccessor(x)\"", "notoldAccessor(x)"} {
		if reply := preEdit(f, edited(f, "src/example.ts", "", code)); reply.Decision != "" {
			t.Fatalf("non-code or partial token stopped the edit %q: %+v", code, reply)
		}
	}
	if reply := preEdit(f, edited(f, "src/example.ts", "// oldAccessor(x)", "oldAccessor(x)")); reply.Decision != contract.Deny {
		t.Fatalf("turning a comment into a real call did not stop the edit: %+v", reply)
	}
}

func TestLearnedBumpLeavesExistingUsesAlone(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "src/**", source: "review", evidence: "review",
		producer: "learn-deeper", label: "Learned from 1 PR · new uses only", oneLine: "Use the stable accessor.",
		when: []string{"anti:oldAccessor("}, level: "personal"})
	f.start("startup")
	const rel = "src/example.ts"
	const legacy = "oldAccessor(value)"
	allows := func(call contract.Tool) {
		if reply := preEdit(f, call); reply.Decision != "" {
			t.Fatalf("existing use stopped the edit: %+v", reply)
		}
	}
	allows(edited(f, rel, "keepOtherCode()", "keepOtherCode(newValue)"))
	allows(edited(f, rel, legacy, legacy+" // existing call"))
	allows(edited(f, rel, strings.Repeat("\n", 32768)+legacy, legacy))
	allows(write(f.file(rel, strings.Repeat("\n", bumpOldBytes)+legacy), legacy, ""))
	path := f.file(rel, legacy+"\nkeepOtherCode()\n")
	if reply := preEdit(f, write(path, legacy+"\n"+legacy+"\nkeepOtherCode()\n", "")); reply.Decision != contract.Deny {
		t.Fatalf("added use passed: %+v", reply)
	}
}

func TestLearnedDirectiveBumpStopsNewUsesInScope(t *testing.T) {
	f := newFixture(t)
	const rel = "tsc/testdata/tests/cases/compiler/iteratorZip.ts"
	const call = "Iterator.zip(0);"
	const use = "// @ts-expect-error the input must be iterable\n" + call
	const prose = "// we used to need ts-expect-error here\n" + call
	f.heldLearned(spec{id: "mx_directive", kind: "rule", scope: "tsc/testdata/tests/cases/**", source: "review", evidence: "review",
		producer: "learn-deeper", oneLine: "Do not use ts-expect-error in test cases.",
		when: []string{"anti:@ts-expect-error"}, level: "personal"})
	f.start("startup")
	for _, tool := range []contract.Tool{
		edited(f, rel, call, prose),
		edited(f, rel, call, "// we used to need @ts-expect-error here\n"+call),
		edited(f, rel, use, strings.Replace(use, "must be iterable", "must be an iterable", 1)),
		edited(f, "tsc/iteratorZip.ts", call, use),
	} {
		if reply := preEdit(f, tool); reply.Decision != "" {
			t.Fatalf("unexpected stop: %+v", reply)
		}
	}
	if reply := preEdit(f, edited(f, rel, prose, use)); reply.Decision != contract.Deny {
		t.Fatalf("adding a directive was not stopped: %+v", reply)
	}
}

func TestLearnedBumpTrimsWholeLinesAcrossThreeReasons(t *testing.T) {
	f := newFixture(t)
	var patterns, firstLines, lastLines []string
	for i := 1; i <= 3; i++ {
		id := fmt.Sprintf("mx_review%d", i)
		pattern := fmt.Sprintf("oldAccessor%d()", i)
		first := fmt.Sprintf("%d%s", i, strings.Repeat("\u754c", 120))
		last := fmt.Sprintf("omitted-%d%s", i, strings.Repeat("\u754c", 600))
		f.heldLearned(spec{id: id, kind: "rule", scope: "src/**", source: "review", evidence: "review",
			producer: "learn-deeper", label: "Learned from 3 reviews", oneLine: "Replace " + pattern,
			when: []string{"anti:" + pattern}, text: strings.Repeat("Long reason. ", 600), fix: first + "\n" + last})
		patterns, firstLines, lastLines = append(patterns, pattern), append(firstLines, first), append(lastLines, last)
	}
	f.start("startup")
	call := edited(f, "src/example.ts", "", strings.Join(patterns, "\n"))
	reply := preEdit(f, call)
	if reply.Decision != contract.Deny || len(reply.Reason) > bumpReplyBytes || !utf8.ValidString(reply.Reason) ||
		strings.Count(reply.Reason, "(trimmed)") != 3 {
		t.Fatalf("reply has %d bytes and %d trim notices: %.200s", len(reply.Reason), strings.Count(reply.Reason, "(trimmed)"), reply.Reason)
	}
	for i, first := range firstLines {
		mustHave(t, reply.Reason, "```\n"+first+"\n```", patterns[i])
		if strings.Contains(reply.Reason, lastLines[i][:9]) {
			t.Fatal("a partial code line was shown")
		}
	}
	if reply := preEdit(f, call); reply.Decision != "" {
		t.Fatal("the same edit did not pass")
	}
}

func TestLearnedAnchorTouchAtEitherLevel(t *testing.T) {
	for _, level := range []string{"personal", "team"} {
		for _, kind := range []string{"rule", "decision", "pitfall", "procedure"} {
			for _, tool := range []string{"read", "edit"} {
				t.Run(level+"/"+kind+"/"+tool, func(t *testing.T) {
					f := newFixture(t)
					f.heldLearned(spec{id: "mx_review1", level: level, kind: kind, scope: "src/**", producer: "learn-deeper",
						source: "review", evidence: "review", oneLine: "Keep one canonical key."})
					f.start("startup")
					touch := func(rel string) string {
						p := f.file(rel, "export {}")
						call := read(p, "")
						if tool == "edit" {
							call = edit(p, "export const key = 1")
						}
						return f.send(f.event(contract.PostToolBatch, call))
					}
					mustBeEmpty(t, touch("outside/key.ts"))
					mustHave(t, touch("src/key.ts"), "Keep one canonical key.", "mx_review1")
					mustBeEmpty(t, touch("src/another.ts"))
					if got := f.rows("entry_id='mx_review1' AND action='given'"); len(got) != 1 || !strings.Contains(got[0], ":anchor-touch:") {
						t.Fatal(got)
					}
				})
			}
		}
	}
}

func TestLearnedAnchorTouchRecognizesOnlyLoadedRuleFile(t *testing.T) {
	for _, scope := range []string{"src/**", "other/**"} {
		t.Run(scope, func(t *testing.T) {
			f := newFixture(t)
			f.heldLearned(spec{id: "mx_review1", kind: "decision", scope: "src/**", producer: "learn-deeper",
				source: "review", evidence: "review", oneLine: "Keep one canonical key."})
			f.file(".claude/rules/keys.md", "---\npaths:\n  - "+scope+"\n---\nKeep one canonical key. <!-- mex:mx_review1 -->\n")
			f.start("startup")
			got := f.send(f.event(contract.PostToolBatch, read(f.file("src/key.ts", ""), "")))
			if scope == "src/**" {
				mustBeEmpty(t, got)
				if rows := f.rows("entry_id='mx_review1' AND moment='rule-file' AND action='given'"); len(rows) != 1 {
					t.Fatal(rows)
				}
			} else {
				mustHave(t, got, "Keep one canonical key.")
			}
		})
	}
}

func TestLearnedEntriesStayOutOfSubagentAndRecoveryBriefs(t *testing.T) {
	f := newFixture(t)
	f.entry(spec{id: "mx_review1", level: "personal", kind: "rule", producer: "learn-deeper",
		source: "review", evidence: "review", oneLine: "Learned personal process."})
	f.entry(spec{id: "mx_deepteam", kind: "rule", source: "review", evidence: "review", oneLine: "Learned team process."})
	f.entry(spec{id: "mx_person1", level: "personal", kind: "rule", oneLine: "Person's note."})
	f.start("startup")
	h, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	ev := f.event(contract.SessionStart)
	req := baseRequest(ev, f.env(), f.project, f.root)
	for _, id := range []string{"mx_review1", "mx_deepteam", "mx_person1"} {
		req.Candidates = append(req.Candidates, record.DeliveryCandidate{
			EntryID: id, Moment: "anchor-touch", Form: "one-line", Action: "given", Exempt: true,
		})
	}
	if _, err := h.CheckAndMark(req); err != nil {
		t.Fatal(err)
	}
	sub := f.event(contract.SubagentStart)
	sub.AgentID, sub.AgentType = "editor", "general-purpose"
	got := f.send(sub)
	mustHave(t, got, "Person's note.")
	if strings.Contains(got, "Learned") || strings.Contains(got, "mx_review1") || strings.Contains(got, "mx_deepteam") {
		t.Fatal(got)
	}
	got = f.start("compact")
	if strings.Contains(got, "Learned") || strings.Contains(got, "mx_review1") || strings.Contains(got, "mx_deepteam") {
		t.Fatal(got)
	}
}
