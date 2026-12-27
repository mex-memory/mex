package record

import (
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

func TestMigrateBetaSessionActivityAndRetainJournal(t *testing.T) {
	dir := t.TempDir()
	loc := Location{Directory: dir, Hooks: filepath.Join(dir, "hooks.db")}
	db, err := sql.Open("sqlite", loc.Hooks)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range hookMigrationFiles[:15] {
		step, err := schemas.ReadFile("schema/hooks/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = db.Exec(string(step)); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UTC()
	aged := now.Add(-JournalMaxAge - time.Hour)
	if _, err = db.Exec(`PRAGMA user_version=15;
		INSERT INTO sessions VALUES('s','claude-code','project','checkout','before','before',0);
		INSERT INTO journal(session_id,ts,kind,text) VALUES('s',?,'command','npm test')`, now.Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	if events, lines, err := ReadSessionActivity(loc.Hooks, "claude-code", "s", "checkout"); err != nil || len(events)+len(lines) != 0 {
		t.Fatalf("beta reader: events=%v lines=%v err=%v", events, lines, err)
	}
	h, err := OpenHooksUnhurried(loc)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	var version int
	if err = h.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != SchemaVersion {
		t.Fatalf("migration: version=%d err=%v", version, err)
	}
	rows, err := h.JournalRows("s", 8)
	if err != nil || len(rows) != 1 || rows[0].Text != "npm test" {
		t.Fatalf("journal: %v %v", rows, err)
	}
	session := Session{Agent: "claude-code", SessionID: "s", ProjectID: "project", Checkout: "checkout"}
	old := SessionEvent{Epoch: 1, Kind: "edit_stop", RuleID: "old", Title: "Old rule"}
	fresh := SessionEvent{Epoch: 1, Kind: "stop_send_back", RuleID: "rule", CheckKind: "command", Title: "Run tests", Files: []string{"src/app.ts"}}
	for _, batch := range []struct {
		at  time.Time
		e   SessionEvent
		key string
	}{
		{aged, old, "old"}, {now, fresh, "fresh"}, {now, fresh, "fresh"},
	} {
		line := SessionLine{Key: batch.key, Kind: "event", Text: "asked to run npm test"}
		if err = h.SaveSessionActivity(session, batch.at, []SessionEvent{batch.e}, []SessionLine{line}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = h.TrimJournal(now); err != nil {
		t.Fatal(err)
	}
	events, lines, err := ReadSessionActivity(loc.Hooks, session.Agent, session.SessionID, session.Checkout)
	if err != nil || len(events) != 1 || len(lines) != 1 || events[0].RuleID != "rule" || lines[0].Key != "fresh" || lines[0].ShownAt != "" {
		t.Fatalf("session reader after retention: events=%v lines=%v err=%v", events, lines, err)
	}
	if err = h.CompleteSessionLines(session, lines, "MEX · Run tests · mex what", "stop", now); err != nil {
		t.Fatal(err)
	}
	if err = h.SettleSessionEvents(map[int64]string{events[0].ID: "followed"}); err != nil {
		t.Fatal(err)
	}
	events, lines, err = ReadSessionActivity(loc.Hooks, session.Agent, session.SessionID, session.Checkout)
	if err != nil || len(events) != 1 || len(lines) != 1 || events[0].Outcome != "followed" || lines[0].Moment != "stop" {
		t.Fatalf("session reader after receipt: events=%v lines=%v err=%v", events, lines, err)
	}
}

// Migration 16 added only journal columns; the session tables came in 17.
// A record a reader finds at 16 has no activity yet, not an error.
func TestReadSessionActivityOnARecordBeforeTheSessionTables(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "hooks.db")
	db, err := sql.Open("sqlite", file)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range hookMigrationFiles[:16] {
		step, err := schemas.ReadFile("schema/hooks/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = db.Exec(string(step)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = db.Exec(`PRAGMA user_version=16`); err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	if events, lines, err := ReadSessionActivity(file, "codex", "s", "checkout"); err != nil || len(events)+len(lines) != 0 {
		t.Fatalf("events=%v lines=%v err=%v", events, lines, err)
	}
}
