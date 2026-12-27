package delivery

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

func TestCompactionKeepsWholePathsAndIDs(t *testing.T) {
	items := []keepItem{
		{"Edited file", "Makefile", true},
		{"Edited file", "src/compat.ts", true},
		{"Delivered entry ID", "mx_widget", true},
		{"User constraint", "Preserve protocol version 42", false},
	}
	missing, score := compareCompaction("Edited Makefile and src/compat.test.ts. Gave mx_widget_test. Preserve protocol version 43.", items)
	if !score.Estimated || score.Checked != 4 || score.Kept != 1 || len(missing) != 3 {
		t.Fatalf("score=%+v, missing=%+v", score, missing)
	}
}

func TestCompactionAllowsProseParaphrase(t *testing.T) {
	items := []keepItem{{"User constraint", "Preserve backward compatibility for registry imports.", false}}
	missing, score := compareCompaction("Maintain backward compatibility for registry imports.", items)
	if score.Checked != 1 || score.Kept != 1 || len(missing) != 0 {
		t.Fatalf("score=%+v, missing=%+v", score, missing)
	}
	missing, score = compareCompaction("Imports are available.", items)
	if score.Kept != 0 || len(missing) != 1 {
		t.Fatalf("weak overlap was accepted: score=%+v, missing=%+v", score, missing)
	}
}

func TestCompactionRecoveryIsBounded(t *testing.T) {
	f := newFixture(t)
	items := []keepItem{{"Last user request", "Preserve public API compatibility.", false}}
	for range 64 {
		items = append(items, keepItem{"Earlier user message", strings.Repeat("check one more path ", 38), false})
	}
	text := compactionBlock(f.event(contract.PostCompact), 1, items)
	mustHave(t, text, "Preserve public API compatibility.")
	if count := entries.EstimateTokens(text); count > checkedRecoveryBudget {
		t.Fatalf("recovery uses %d estimated tokens", count)
	}
}

func TestCompactionReservesRoomForDeliveredNotes(t *testing.T) {
	for _, late := range []bool{false, true} {
		t.Run(fmt.Sprintf("late=%t", late), func(t *testing.T) {
			f := newFixture(t)
			f.entry(spec{id: "mx_editpf", kind: "pitfall", scope: "src/edited.ts", oneLine: "Keep the edited file portable."})
			f.start("startup")
			file := f.file("src/edited.ts", "old")
			f.send(f.event(contract.PostToolBatch, read(file, "old"), edit(file, "new")))
			post := f.event(contract.PostCompact)
			var notes string
			if late {
				notes = f.start("compact")
			}
			mustBeEmpty(t, f.send(post))
			items := []keepItem{{"Last user request", "Maintain the stable endpoint.", false}}
			for range 20 {
				items = append(items, keepItem{"User constraint", strings.Repeat("Preserve old client compatibility. ", 5), false})
			}
			block := compactionBlock(post, 1, items)
			if err := capture.StageCompactionRecovery(post, capture.Env{RecordDirectory: f.dir, Now: f.now}, 1, block); err != nil {
				t.Fatal(err)
			}
			if late {
				prompt := f.event(contract.Prompt)
				prompt.Prompt = &contract.PromptIn{Text: "Continue", Typed: true}
				notes += "\n\n" + f.send(prompt)
			} else {
				notes = f.start("compact")
			}
			mustHave(t, notes, "Keep the edited file portable. (mx_editpf)", "Maintain the stable endpoint.")
			if count := entries.EstimateTokens(notes); count > recoveryBudget {
				t.Fatalf("both recovery blocks use %d estimated tokens", count)
			}
		})
	}
}

// deleteJournalThrough stands in for retention removing the oldest rows.
func deleteJournalThrough(path string, id int64) error {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.Exec(`DELETE FROM journal WHERE id <= ?`, id)
	return err
}

func TestCompactionUsesFilteredQuotesAndHandlesLateSummary(t *testing.T) {
	f := newFixture(t)
	f.start("startup")
	f.now = f.now.Add(time.Second)
	promptAt := f.now.UTC().Format(time.RFC3339Nano)
	hooks, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	session := record.Session{SessionID: f.session, Agent: f.agent, ProjectID: f.project, Checkout: f.root}
	err = hooks.AppendJournal(session, promptAt, []record.JournalRow{
		{Kind: "typed", Text: "Decide between SQLite and flat files."},
		{Kind: "typed", Text: "Keep the old endpoint. The rest of this message is just background."},
		{Kind: "typed", Text: "That earlier tangent was about cafeteria hours."},
		{Kind: "typed", Text: "Check whether the failover worker restarts."},
		{Kind: "typed", Text: "Finish the registry migration."},
	})
	hooks.Close()
	if err == nil {
		err = deleteJournalThrough(filepath.Join(f.dir, "hooks.db"), 1)
	}
	if err != nil {
		t.Fatal(err)
	}

	db, err := sql.Open("sqlite", filepath.Join(f.dir, "record.db"))
	if err != nil {
		t.Fatal(err)
	}
	const batch = `{"version":1,"phase":"complete","candidates":[
		{"kind":"rule","label":"lasting","quote":"Keep the old endpoint.","text":"Generated alternate.",
		 "source":{"session":"s1","row":2,"at":%s,"marks":""}},
		{"kind":"decision","label":"next-session","quote":"Decide between SQLite and flat files.",
		 "source":{"session":"s1","row":1,"at":%s,"marks":""}},
		{"kind":"rule","label":"lasting","quote":"Other session input.",
		 "source":{"session":"s2","row":4,"at":%s,"marks":""}}]}`
	_, err = db.Exec(`CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key))`)
	if err == nil {
		stamp := strconv.Quote(promptAt)
		_, err = db.Exec("INSERT INTO settings VALUES(?, ?, ?)", f.project, "filter.batch.test", fmt.Sprintf(batch, stamp, stamp, stamp))
	}
	if err == nil {
		_, err = db.Exec("INSERT INTO settings VALUES(?, ?, '3')", f.project, "filter.session."+record.ShortHash(f.session))
	}
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(time.Second)
	mustBeEmpty(t, f.start("compact"))
	post := f.event(contract.PostCompact)
	post.Summary = "Finish the registry migration."
	mustBeEmpty(t, f.send(post))
	prompt := f.event(contract.Prompt)
	prompt.Prompt = &contract.PromptIn{Text: "Continue", Typed: true}
	out := f.send(prompt)
	mustHave(t, out, "User constraint or correction", "Keep the old endpoint.", "Decide between SQLite and flat files.",
		"Check whether the failover worker restarts.")
	for _, excluded := range []string{"cafeteria hours", "just background", "Generated alternate", "Other session input"} {
		if strings.Contains(out, excluded) {
			t.Fatalf("unexpected %q in %s", excluded, out)
		}
	}
	mustBeEmpty(t, f.send(prompt))
	hookSQL, err := sqlOpen(f)
	if err != nil {
		t.Fatal(err)
	}
	defer hookSQL.Close()
	var detail string
	err = hookSQL.QueryRow("SELECT detail FROM deliveries WHERE moment='compaction-check'").Scan(&detail)
	if err != nil || detail != `{"kept":1,"checked":4,"estimated":true}` {
		t.Fatalf("compaction estimate %q, %v", detail, err)
	}
}

// recoverCompaction runs one session's journal through compaction and returns
// the block shown when the context restarts. fail, when set, is a snapshot
// failure the journal itself does not contain.
func recoverCompaction(t *testing.T, agent string, rows []record.JournalRow, fail *capture.Failure) string {
	t.Helper()
	f := newFixture(t)
	f.agent = agent
	if fail != nil {
		gitDir := filepath.Join(filepath.FromSlash(f.root), ".git")
		if err := os.MkdirAll(gitDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(gitDir, "HEAD"), []byte("ref: refs/heads/main\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	f.start("startup")
	f.now = f.now.Add(time.Second)
	stamp := f.now.UTC().Format(time.RFC3339Nano)
	hooks, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	err = hooks.AppendJournal(record.Session{SessionID: f.session, Agent: f.agent, ProjectID: f.project, Checkout: f.root}, stamp, rows)
	hooks.Close()
	if err != nil {
		t.Fatal(err)
	}
	if fail != nil {
		raw, err := json.Marshal(capture.Continuity{
			Version: 1, ProjectID: f.project, Checkout: f.root, Branch: "main",
			Session: f.session, Agent: f.agent, Updated: f.now.UTC().Format(time.RFC3339),
			LastFailure: fail, FailureAt: stamp,
		})
		if err != nil {
			t.Fatal(err)
		}
		path := capture.ContinuityPath(f.dir, f.root, "main")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	f.now = f.now.Add(time.Second)
	post := f.event(contract.PostCompact)
	post.Summary = "The notes were reorganized."
	if out := f.send(post); out != "" {
		t.Fatalf("post compact replied %q", out)
	}
	return f.start("compact")
}

func mustLack(t *testing.T, got string, banned ...string) {
	t.Helper()
	for _, s := range banned {
		if strings.Contains(got, s) {
			t.Fatalf("unexpected %q in %s", s, got)
		}
	}
}

// The last failing command is a test, check, build, or package script that a
// later command of the same kind has not already passed. A read is not one.
// A different command passing does not clear it.
func TestCompactionRepeatsOnlyAStandingFailure(t *testing.T) {
	const ask = "Keep the public parser stable."
	one, zero := 1, 0
	typed := record.JournalRow{Kind: "typed", Text: ask}
	cat := record.JournalRow{Kind: "command", Text: "cat CONTRIBUTING.md", ExitCode: &one}
	npm := record.JournalRow{Kind: "command", Text: "npm test", ExitCode: &one}
	run := record.JournalRow{Kind: "command", Text: "npm run test", ExitCode: &zero}
	status := record.JournalRow{Kind: "command", Text: "git status", ExitCode: &zero}
	chain := record.JournalRow{Kind: "command", Text: "git status && cat package.json", ExitCode: &one}
	cases := []struct {
		name string
		rows []record.JournalRow
		fail *capture.Failure
		want []string
		ban  []string
	}{
		{
			name: "exploration",
			rows: []record.JournalRow{typed, cat},
			want: []string{ask},
			ban:  []string{"Last failing command", "CONTRIBUTING", "passed"},
		},
		{
			name: "same-kind",
			rows: []record.JournalRow{typed, npm, run},
			want: []string{ask},
			ban:  []string{"Last failing command", "npm test", "npm run test", "passed"},
		},
		{
			name: "other-kind",
			rows: []record.JournalRow{typed, npm, status, cat},
			want: []string{ask, "Last failing command", "npm test"},
			ban:  []string{"CONTRIBUTING", "git status", "passed"},
		},
		{
			name: "unnamed-chain",
			rows: []record.JournalRow{typed, chain},
			want: []string{ask},
			ban:  []string{"Last failing command", "package.json", "passed"},
		},
		{
			name: "fallback-exploration",
			rows: []record.JournalRow{typed},
			fail: &capture.Failure{Command: "cat CONTRIBUTING.md", Exit: 1},
			want: []string{ask},
			ban:  []string{"Last failing command", "CONTRIBUTING", "passed"},
		},
		{
			name: "fallback-same-kind",
			rows: []record.JournalRow{typed, run},
			fail: &capture.Failure{Command: "npm test", Exit: 1},
			want: []string{ask},
			ban:  []string{"Last failing command", "npm test", "npm run test", "passed"},
		},
		{
			name: "fallback-other-kind",
			rows: []record.JournalRow{typed, status, cat},
			fail: &capture.Failure{Command: "npm test", Exit: 1},
			want: []string{ask, "Last failing command", "npm test"},
			ban:  []string{"CONTRIBUTING", "git status", "passed"},
		},
	}
	// Codex sends no summary, so it is not scored. That path is
	// TestCodexPostCompactStagesNothing.
	for _, agent := range []string{"claude-code"} {
		for _, tc := range cases {
			t.Run(agent+"/"+tc.name, func(t *testing.T) {
				out := recoverCompaction(t, agent, tc.rows, tc.fail)
				mustHave(t, out, tc.want...)
				mustLack(t, out, tc.ban...)
			})
		}
	}
}

// A Codex compact sends no summary. The same journal would name npm test
// for Claude Code. A summary on the event must not be scored or staged.
func TestCodexPostCompactStagesNothing(t *testing.T) {
	one, zero := 1, 0
	const ask = "Keep the public parser stable."
	rows := []record.JournalRow{
		{Kind: "typed", Text: ask},
		{Kind: "command", Text: "npm test", ExitCode: &one},
		{Kind: "command", Text: "git status", ExitCode: &zero},
		{Kind: "command", Text: "cat CONTRIBUTING.md", ExitCode: &one},
	}
	f := newFixture(t)
	f.agent = "codex"
	f.start("startup")
	f.now = f.now.Add(time.Second)
	stamp := f.now.UTC().Format(time.RFC3339Nano)
	hooks, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	err = hooks.AppendJournal(record.Session{SessionID: f.session, Agent: f.agent, ProjectID: f.project, Checkout: f.root}, stamp, rows)
	hooks.Close()
	if err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(time.Second)
	post := f.event(contract.PostCompact)
	post.Summary = "The notes were reorganized."
	mustBeEmpty(t, f.send(post))
	if capture.CompactionPending(post, f.dir) {
		t.Fatal("post compact staged a recovery file")
	}
	db, err := sqlOpen(f)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(`SELECT count(*) FROM deliveries WHERE moment='compaction-check'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("compaction was scored: %d %v", n, err)
	}
	out := f.start("compact")
	mustLack(t, out, "Last failing command", "Last user request", ask, "npm test", "The compaction summary may have missed", "passed", "CONTRIBUTING")
}

// A recovery file left for this session must stay unread. A Codex compact
// session start does not open that record, so it adds no recovery block.
func TestCodexCompactStartAddsNoRecoveryBlock(t *testing.T) {
	f := newFixture(t)
	f.agent = "codex"
	f.start("startup")
	post := f.event(contract.PostCompact)
	mustBeEmpty(t, f.send(post))
	// PostCompact opened epoch 1. The compact start stays on that epoch.
	block := compactionBlock(post, 1, []keepItem{{"Last failing command", "npm test", false}})
	if block == "" || !strings.Contains(block, "npm test") {
		t.Fatalf("planted block was empty: %q", block)
	}
	if err := capture.StageCompactionRecovery(post, capture.Env{RecordDirectory: f.dir, Now: f.now}, 1, block); err != nil {
		t.Fatal(err)
	}
	if !capture.CompactionPending(post, f.dir) {
		t.Fatal("planted recovery was not waiting")
	}
	out := f.start("compact")
	mustLack(t, out, "Last failing command", "npm test", "The compaction summary may have missed")
	if !capture.CompactionPending(post, f.dir) {
		t.Fatal("compact start read and cleared a waiting recovery file")
	}
}
