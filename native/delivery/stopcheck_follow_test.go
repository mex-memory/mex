package delivery

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/scope"
	"github.com/mex-memory/mex/native/record"
)

func proseHash(text string) string {
	sum := sha256.Sum256([]byte(strings.Join(strings.Fields(text), " ")))
	return "sha256:" + hex.EncodeToString(sum[:])
}

func sourceCheck(file, body string) string {
	return fmt.Sprintf(`    - kind: source
      role: complete
      target: {file: %q}
      saw: {hash: %q}
      files: {}
`, file, proseHash(body))
}

func changesetFollow(f *fixture, withVerdict bool) {
	f.t.Helper()
	const body = "{\"ignore\":[]}\n"
	f.file(".changeset/config.json", body)
	f.file("packages/api/src/x.ts", "export {}\n")
	f.entry(spec{
		id: "mx_factcs01", kind: "procedure", scope: "packages/api/**", evidence: "mined",
		source: "config", ref: ".changeset/config.json", producer: "code-facts", label: "from .changeset/config.json",
		oneLine: "This repo adds a changeset for changes there",
		when:    []string{"file:.changeset/*.md"},
		checks:  []string{sourceCheck(".changeset/config.json", body)},
	})
	if withVerdict {
		f.verdict("mx_factcs01", held)
	}
}

func TestStopSendsBackWhenARequiredFileIsMissing(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			changesetFollow(f, true)
			f.start("startup")
			f.journal(editRow("packages/api/src/x.ts"))

			r := stopNow(f)
			if r.Decision != contract.Deny {
				t.Fatalf("missing changeset not sent back: %+v", r)
			}
			for _, want := range []string{"`packages/api/src/x.ts`", "This repo adds a changeset for changes there", "`.changeset/*.md`", "Add one now.", "(mx_factcs01)"} {
				if !strings.Contains(r.Reason, want) {
					t.Fatalf("reason lacks %q:\n%s", want, r.Reason)
				}
			}
			const ask = "asked the agent to add .changeset/*.md before finishing"
			if r.PersonLine != ask || strings.Contains(r.Reason, ask) {
				t.Fatalf("person line: %q\nreason: %s", r.PersonLine, r.Reason)
			}
			if _, err := os.Stat(monitorPath(f.dir, f.project)); !os.IsNotExist(err) {
				t.Fatalf("a file follow-up wrote to the pattern monitor: %v", err)
			}
			assertShownToPerson(t, r, ask, true)
			f.journal(editRow("packages/api/src/y.ts"))
			if r := stopNow(f); r.Decision != "" || r.PersonLine != "" {
				t.Fatalf("sent back twice: %+v", r)
			}
		})
	}
}

func TestStopStaysQuietWhenTheRequiredFileWasAdded(t *testing.T) {
	cases := []struct {
		name string
		part int
		stat bool
	}{
		{"edit tool", 0, false},
		{"patch", -2, false},
		{"shell write", 1, false},
		{"discovered write", -1, false},
		{"new file on disk", 0, true},
	}
	for _, agent := range []string{"claude-code", "codex"} {
		for _, tc := range cases {
			t.Run(agent+" "+tc.name, func(t *testing.T) {
				f := newFixture(t)
				f.agent = agent
				changesetFollow(f, true)
				f.start("startup")
				if tc.stat {
					f.journal(editRow("packages/api/src/x.ts"))
					f.file(".changeset/cool-name.md", "# change\n")
				} else {
					row := editRow(".changeset/cool-name.md")
					row.ShellPart = tc.part
					f.journal(editRow("packages/api/src/x.ts"), row)
				}
				if r := stopNow(f); r.Decision != "" {
					t.Fatalf("sent back after %s: %+v", tc.name, r)
				}
			})
		}
	}
}

func TestStopStaysQuietWhenTheRequiredFileDoesNotApply(t *testing.T) {
	cases := []struct {
		name string
		row  string
		held bool
		skip bool
	}{
		{"documentation only", "packages/api/README.md", true, false},
		{"tests only", "packages/api/src/x.test.ts", true, false},
		{"outside the scope", "packages/web/src/x.ts", true, false},
		{"the required file alone", ".changeset/cool.md", true, false},
		{"no held verdict", "packages/api/src/x.ts", false, false},
		{"no follow-up entry", "packages/api/src/x.ts", true, true},
	}
	for _, agent := range []string{"claude-code", "codex"} {
		for _, tc := range cases {
			t.Run(agent+" "+tc.name, func(t *testing.T) {
				f := newFixture(t)
				f.agent = agent
				if !tc.skip {
					changesetFollow(f, tc.held)
				}
				f.start("startup")
				f.journal(editRow(tc.row))
				if r := stopNow(f); r.Decision != "" {
					t.Fatalf("sent back: %+v", r)
				}
			})
		}
	}
}

func TestStopAnOlderRequiredFileDoesNotCount(t *testing.T) {
	f := newFixture(t)
	changesetFollow(f, true)
	p := f.file(".changeset/old.md", "# old\n")
	past := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(filepath.FromSlash(p), past, past); err != nil {
		t.Fatal(err)
	}
	f.start("startup")
	f.journal(editRow("packages/api/src/x.ts"))
	if r := stopNow(f); r.Decision != contract.Deny {
		t.Fatalf("an old changeset counted as this turn: %+v", r)
	}
}

func TestFileFollowUpChecksOnlyReachablePaths(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "changes", "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "bounded", "deep", "a", "b", "c", "d"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "empty"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "changes", "nested", "note.md"), []byte("# Note\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		pattern        string
		newer, checked bool
	}{
		{"empty/*.md", false, true},
		{"changes/*.md", false, true},
		{"changes/*/*.md", true, true},
		{"changes/**/*.md", true, true},
		{"bounded/*.md", false, true},
		{"bounded/**/*.md", false, false},
		{"**/note.md", false, false},
	} {
		t.Run(tc.pattern, func(t *testing.T) {
			re, err := scope.CompileGlob(tc.pattern)
			if err != nil {
				t.Fatal(err)
			}
			newer, checked := fileNewSince(root, tc.pattern, time.Now().Add(-time.Hour), re)
			if newer != tc.newer || checked != tc.checked {
				t.Fatalf("newer=%v checked=%v, want %v %v", newer, checked, tc.newer, tc.checked)
			}
		})
	}
	re, err := scope.CompileGlob("**/note.md")
	if err != nil {
		t.Fatal(err)
	}
	if !requiredTouched(contract.Event{Checkout: root}, stopTurn{}, followGlob{pattern: "**/note.md", re: re}, time.Now) {
		t.Fatal("an unfinished lookup would send the agent back")
	}
}

func TestStopTemplateChangelogFragments(t *testing.T) {
	for _, tc := range []struct {
		name, producer, edit string
		fragments, ask       bool
	}{
		{"cached template and docs edit", "code-facts", "docs/conf.py", true, false},
		{"cached template and source edit", "code-facts", "src/app.py", true, false},
		{"direct changelog workflow", "code-facts", "src/app.py", false, true},
		{"other producer", "", "src/app.py", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			const path = ".github/pull_request_template.md"
			const body = "- [ ] Changelogs have been updated\n"
			f.file(path, body)
			f.file(tc.edit, "# change\n")
			if tc.fragments {
				f.file(".changelog/123.fixed", "Fix\n")
			}
			f.entry(spec{
				id: "mx_factlog01", kind: "procedure", scope: "**", evidence: "mined",
				source: "docs", ref: path, producer: tc.producer,
				oneLine: "This pull request must update the changelog",
				when:    []string{"file:CHANGELOG.md"},
				checks:  []string{sourceCheck(path, body)},
			})
			f.verdict("mx_factlog01", held)
			f.start("startup")
			f.journal(editRow(tc.edit))
			if got := stopNow(f); (got.Decision == contract.Deny) != tc.ask {
				t.Fatalf("want send-back %t, got %+v", tc.ask, got)
			}
		})
	}
}

func TestStopNamesOnlyTheRequiredFileStillMissing(t *testing.T) {
	f := newFixture(t)
	const body = "{\"ignore\":[]}\n"
	f.file(".changeset/config.json", body)
	f.file("packages/api/src/x.ts", "export {}\n")
	f.entry(spec{
		id: "mx_factcs02", kind: "procedure", scope: "packages/api/**", evidence: "mined",
		source: "config", ref: ".changeset/config.json",
		oneLine: "This pull request must update the changelog",
		when:    []string{"file:CHANGELOG.md", "file:.changeset/*.md"},
		checks:  []string{sourceCheck(".changeset/config.json", body)},
	})
	f.verdict("mx_factcs02", held)
	f.start("startup")
	f.journal(editRow("packages/api/src/x.ts"), editRow("CHANGELOG.md"))
	r := stopNow(f)
	if r.Decision != contract.Deny {
		t.Fatalf("the other required file was not sent back: %+v", r)
	}
	if !strings.Contains(r.Reason, "`.changeset/*.md`") || strings.Contains(r.Reason, "`CHANGELOG.md`") {
		t.Fatalf("reason named the wrong file:\n%s", r.Reason)
	}
	if r.PersonLine != "asked the agent to add .changeset/*.md before finishing" {
		t.Fatalf("person line: %q", r.PersonLine)
	}
}

func TestStopPersonLineNamesMultipleRequiredFiles(t *testing.T) {
	found := []stopFinding{{checkKind: "follow", proof: []string{"CHANGELOG.md", ".changeset/*.md"}}}
	if got := stopPersonLine(found); got != "asked the agent to add CHANGELOG.md and .changeset/*.md before finishing" {
		t.Fatal(got)
	}
}

func TestStopLearnedFollowUpStaysOffUntilAsked(t *testing.T) {
	const body = "Keep the public types stable.\n"
	ready := func(t *testing.T, agent string) *fixture {
		t.Helper()
		f := newFixture(t)
		f.agent = agent
		f.file("docs/review.md", body)
		f.file("packages/api/src/x.ts", "export {}\n")
		f.entry(spec{
			id: "mx_deeprq01", kind: "rule", scope: "packages/api/**", evidence: "review",
			source: "review", ref: "docs/review.md", producer: "learn-deeper",
			oneLine: "Changes here need a changeset",
			when:    []string{"file:.changeset/*.md"},
			checks:  []string{sourceCheck("docs/review.md", body)},
		})
		f.verdict("mx_deeprq01", held)
		f.start("startup")
		f.journal(editRow("packages/api/src/x.ts"))
		return f
	}
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent+" off", func(t *testing.T) {
			if r := stopNow(ready(t, agent)); r.Decision != "" {
				t.Fatalf("learned follow-up fired while off: %+v", r)
			}
		})
		t.Run(agent+" on", func(t *testing.T) {
			t.Setenv("MEX_LEARNED_FOLLOWUPS", "1")
			r := stopNow(ready(t, agent))
			if r.Decision != contract.Deny {
				t.Fatalf("learned follow-up stayed quiet while on: %+v", r)
			}
			if !strings.Contains(r.Reason, "Changes here need a changeset") || !strings.Contains(r.Reason, "`.changeset/*.md`") {
				t.Fatalf("reason: %s", r.Reason)
			}
		})
	}
}

func TestStopFollowTiming(t *testing.T) {
	f := newFixture(t)
	changesetFollow(f, true)
	f.start("startup")
	rows := make([]record.JournalRow, 0, 64)
	for i := range 64 {
		rows = append(rows, editRow(fmt.Sprintf("packages/api/src/f%02d.ts", i)))
	}
	f.journal(rows...)
	ev, env := f.event(contract.Stop), f.env()
	cursor := stopCursorPath(f.dir, ev)
	budget := bumpStatePath(f.dir, ev)
	const runs = 40
	timings := make([]time.Duration, runs)
	for i := range timings {
		// The once-per-rule budget is the product behaviour. Clear it so each sample pays for the send-back.
		for _, path := range []string{cursor, budget} {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
		}
		start := time.Now()
		r := StopChecks(ev, env)
		timings[i] = time.Since(start)
		if r.Decision != contract.Deny {
			t.Fatalf("run %d: %+v", i+1, r)
		}
	}
	slices.Sort(timings)
	p50, p95 := timings[len(timings)/2], timings[len(timings)*95/100]
	slowest := timings[len(timings)-1]
	t.Logf("required-file stop p50 %s p95 %s slowest %s (%d runs)", p50, p95, slowest, runs)
	if p95 >= 250*time.Millisecond || slowest >= time.Second {
		t.Fatalf("required-file stop p95 %s slowest %s", p95, slowest)
	}
}

func TestFollowUpSettlesWhenTheFileAppears(t *testing.T) {
	root := t.TempDir()
	ev := contract.Event{Checkout: root}
	created := time.Now().Add(-time.Minute)
	e := record.SessionEvent{CheckKind: "follow", Proof: []string{".changeset/*.md"}, Created: created}
	if followSatisfied(ev, e, nil) {
		t.Fatal("settled with nothing")
	}
	rows := []record.JournalEntry{{Kind: "edit", Text: ".changeset/cool.md", TS: time.Now().UTC().Format(time.RFC3339Nano)}}
	if !followSatisfied(ev, e, rows) {
		t.Fatal("a later edit did not settle the send-back")
	}
	if followSatisfied(ev, e, []record.JournalEntry{{Kind: "edit", Text: "src/x.ts", TS: time.Now().UTC().Format(time.RFC3339Nano)}}) {
		t.Fatal("an unrelated edit settled the send-back")
	}
	wrote := filepath.Join(root, ".changeset")
	if err := os.MkdirAll(wrote, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wrote, "later.md"), []byte("# later\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !followSatisfied(ev, e, nil) {
		t.Fatal("a file newer than the send-back did not settle it")
	}
}
