package record

import (
	"database/sql"
	"testing"
	"time"
)

func TestActivityMigrationKeepsOldSessionsAndCountsByBucket(t *testing.T) {
	location := testLocation(t)
	db, err := sql.Open("sqlite", location.Hooks)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range hookMigrationFiles[:18] {
		sql, err := schemas.ReadFile("schema/hooks/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = db.Exec(string(sql)); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UTC()
	stamp := now.Format(time.RFC3339Nano)
	if _, err = db.Exec(`PRAGMA user_version=18; INSERT INTO sessions VALUES('old','codex','repo','/repo',?,?,0)`, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	db.Close()
	h, err := openHooks(location, testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	req := DeliveryRequest{
		Session: Session{SessionID: "old", Agent: "codex", ProjectID: "repo", Checkout: "/repo"},
		Now:     now.Add(time.Minute), Profile: &SessionProfile{Branch: "main", AgentHome: "/settings/codex"},
		MeasureActivity: func() time.Duration { return 3*time.Millisecond + time.Microsecond },
	}
	for _, id := range []string{"old", "new", "new"} {
		req.Session.SessionID = id
		if _, err = h.CheckAndMark(req); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err = h.db.QueryRow("SELECT count(*) FROM session_profiles WHERE session_id='new' AND branch='main' AND agent_home='/settings/codex'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("new profile: %d, %v", count, err)
	}
	if err = h.db.QueryRow("SELECT count(*) FROM session_profiles WHERE session_id='old'").Scan(&count); err != nil || count != 0 {
		t.Fatalf("old profile: %d, %v", count, err)
	}
	if err = h.db.QueryRow("SELECT calls FROM hook_speed WHERE upper_ms=4").Scan(&count); err != nil || count != 3 {
		t.Fatalf("histogram: %d, %v", count, err)
	}
	req.Now = req.Now.Add(35 * 24 * time.Hour)
	if _, err = h.CheckAndMark(req); err != nil {
		t.Fatal(err)
	}
	if err = h.db.QueryRow("SELECT calls FROM hook_speed WHERE upper_ms=4").Scan(&count); err != nil || count != 1 {
		t.Fatalf("reused bucket: %d, %v", count, err)
	}
}

func TestActivityMigrationFromBothVersion19Layouts(t *testing.T) {
	for _, dashboard := range []bool{false, true} {
		name := "rule use"
		if dashboard {
			name = "dashboard preview"
		}
		t.Run(name, func(t *testing.T) {
			location := testLocation(t)
			db, err := sql.Open("sqlite", location.Hooks)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			last := "0019_rule_use.sql"
			seed := "INSERT INTO rule_use_ends VALUES('existing','2026-12-01T00:00:00Z')"
			check := "SELECT count(*) FROM rule_use_ends WHERE session_id='existing'"
			if dashboard {
				last = "0020_activity_projection.sql"
				seed = "INSERT INTO session_profiles VALUES('existing','codex','main','/settings')"
				check = "SELECT count(*) FROM session_profiles WHERE session_id='existing' AND branch='main'"
			}
			for _, file := range append(hookMigrationFiles[:18:18], last) {
				body, err := schemas.ReadFile("schema/hooks/" + file)
				if err != nil {
					t.Fatal(err)
				}
				if _, err = db.Exec(string(body)); err != nil {
					t.Fatal(err)
				}
			}
			stamp := time.Now().UTC().Format(time.RFC3339Nano)
			if _, err = db.Exec("PRAGMA user_version=19; INSERT INTO sessions VALUES('existing','codex','repo','/repo',?,?,0); "+seed, stamp, stamp); err != nil {
				t.Fatal(err)
			}
			db.Close()
			h, err := openHooks(location, testBudget)
			if err != nil {
				t.Fatal(err)
			}
			defer h.Close()
			var count int
			if err = h.db.QueryRow(check).Scan(&count); err != nil || count != 1 {
				t.Fatalf("existing data: %v count %d", err, count)
			}
			if _, err = h.db.Exec("SELECT edit_key,rule_root_command FROM journal; SELECT * FROM session_delivery_counts; SELECT * FROM rule_use_ends; SELECT * FROM hook_speed"); err != nil {
				t.Fatal(err)
			}
		})
	}
}
