package hook

import (
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
)

func TestStartupNudgeSkipsOnlyNewState(t *testing.T) {
	h, _ := fakeHome(t, true)
	prepareStore(t, h)
	enabled := false
	h.levers.enabled = &enabled
	dir := h.recordDirectory()
	db, err := sql.Open("sqlite", filepath.Join(dir, "hooks.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	now := time.Now().UTC()
	const data = `{"context":0,"topic":[1,2,3],"compact_nudged":true}`
	for _, agent := range []string{"claude-code", "codex"} {
		for _, row := range []struct {
			id  string
			age time.Duration
		}{{"stale", 8 * 24 * time.Hour}, {"active", time.Hour}} {
			if _, err = db.Exec("INSERT INTO compact_nudge_state VALUES(?,?,?,?,?)", agent, row.id, "", data, now.Add(-row.age).Format(time.RFC3339Nano)); err != nil {
				t.Fatal(err)
			}
		}
		ev := contract.Event{Kind: contract.SessionStart, Source: "startup", Agent: agent, SessionID: "new"}
		levers(ev, h, dir, now, true)
		ev.SessionID = "active"
		levers(ev, h, dir, now, true)
		var count int
		if err := db.QueryRow("SELECT count(*) FROM compact_nudge_state WHERE agent=?", agent).Scan(&count); err != nil || count != 1 {
			t.Errorf("%s: got %d nudge rows, want the live session alone: %v", agent, count, err)
		}
		var state, updated string
		if err := db.QueryRow("SELECT state,updated_at FROM compact_nudge_state WHERE agent=? AND session_id='active'", agent).Scan(&state, &updated); err != nil || state != data || updated != now.Format(time.RFC3339Nano) {
			t.Errorf("%s: existing nudge %q at %q: %v", agent, state, updated, err)
		}
	}
}
