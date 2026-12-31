package check

import (
	"database/sql"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	localrecord "github.com/mex-memory/mex/native/record"
)

// linkRecord writes one weekly link observation the way the network pass does.
func linkRecord(t *testing.T, db *sql.DB, project, url, hash, state string, at time.Time) {
	t.Helper()
	key := "learning.deep.url." + strings.TrimPrefix(hashBytes([]byte(url+"\n"+hash)), "sha256:")
	value, _ := json.Marshal(map[string]string{"state": state, "at": at.UTC().Format(time.RFC3339Nano)})
	if _, err := db.Exec("INSERT INTO settings VALUES(?,?,?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value", project, key, string(value)); err != nil {
		t.Fatal(err)
	}
}

// The stored verdict's key carries the link's freshness class. A verdict
// decided while the link had lapsed is not reused once a weekly pass renews
// it, and a held verdict does not outlive the link lapsing.
func TestStageReChecksWhenALinkLapsesOrRecovers(t *testing.T) {
	root, directory := t.TempDir(), t.TempDir()
	write(t, root, "policy.json", `{"mode":"on"}`)
	const url = "https://github.com/example/repo/pull/7#discussion_r1"
	hash := hashBytes([]byte("review text"))
	key := record(t, root, "key", Complete, map[string]any{"file": "policy.json", "pointer": "/mode"})
	source := Check{Kind: "source", Role: Supporting, Target: map[string]any{"url": url}, Saw: map[string]any{"hash": hash}, Files: map[string]string{}}
	teamEntry(t, root, "mx_link01", key, source)
	db, err := sql.Open("sqlite", filepath.Join(directory, "record.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(`CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key)); PRAGMA user_version=5`); err != nil {
		t.Fatal(err)
	}
	store := &memoryStore{rows: map[string]localrecord.Verdict{}}
	opts := StageOptions{Checkout: root, ProjectID: "p1", RecordDirectory: directory, Store: store}
	run := func(want string) StageReport {
		t.Helper()
		report, err := RunStage(opts)
		if err != nil {
			t.Fatal(err)
		}
		if got := store.rows["mx_link01"].Verdict; got != want {
			t.Fatalf("stored %q, want %q: %+v", got, want, report)
		}
		return report
	}

	linkRecord(t, db, "p1", url, hash, "same", time.Now().Add(-61*24*time.Hour))
	run(Unknown)
	// The weekly pass reads the source again: no manual step.
	linkRecord(t, db, "p1", url, hash, "same", time.Now())
	if report := run(Held); report.Evaluated != 1 {
		t.Fatalf("a renewed link reused the lapsed verdict: %+v", report)
	}
	// Fifteen days later nothing changed that matters: the verdict is reused.
	linkRecord(t, db, "p1", url, hash, "same", time.Now().Add(-15*24*time.Hour))
	if report := run(Held); report.Reused != 1 {
		t.Fatalf("a current link re-evaluated: %+v", report)
	}
	linkRecord(t, db, "p1", url, hash, "same", time.Now().Add(-61*24*time.Hour))
	if report := run(Unknown); report.Evaluated != 1 {
		t.Fatalf("a held verdict outlived its link lapsing: %+v", report)
	}
}

// A verdict stored by an older evaluator is checked again once, even when
// none of its inputs changed: the rules that decided it may have.
func TestStageReChecksVerdictsAnOlderEvaluatorStored(t *testing.T) {
	root := t.TempDir()
	write(t, root, "policy.json", `{"mode":"on"}`)
	teamEntry(t, root, "mx_old001", record(t, root, "key", Complete, map[string]any{"file": "policy.json", "pointer": "/mode"}))
	store := &memoryStore{rows: map[string]localrecord.Verdict{}}
	opts := StageOptions{Checkout: root, ProjectID: "p1", Store: store}
	first, err := RunStage(opts)
	if err != nil || len(first.Results) != 1 {
		t.Fatalf("%+v %v", first, err)
	}
	// What an older build stored: the bare evaluation hash, and a verdict
	// its rules reached.
	store.rows["mx_old001"] = localrecord.Verdict{EntryID: "mx_old001", Verdict: Unknown, InputsHash: first.Results[0].EvaluationHash}
	report, err := RunStage(opts)
	if err != nil || report.Evaluated != 1 || store.rows["mx_old001"].Verdict != Held {
		t.Fatalf("an older evaluator's verdict was reused: %+v %v", report, err)
	}
}
