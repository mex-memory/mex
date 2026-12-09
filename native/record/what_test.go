package record

import (
	"strings"
	"testing"
	"time"
)

func TestWhatReadsABetaRecordWithoutSessionActivity(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	req := deliveryRequest()
	req.Candidates[0].Title = "Use the pool"
	if _, err = h.CheckAndMark(req); err != nil {
		t.Fatal(err)
	}
	// A beta record stops at the journal; it has no session activity table.
	if _, err = h.db.Exec("DROP TABLE session_events; PRAGMA user_version=15"); err != nil {
		t.Fatal(err)
	}
	s, err := ReadWhat(h.pathForTest(t), "s", "project", "/repo")
	if err != nil || s.Gave != 1 || len(s.Events) != 0 || s.Items[0].Title != "Use the pool" || s.Items[0].Moment != "read" || s.Items[0].At == "" {
		t.Fatalf("%+v %v", s, err)
	}
}

func TestWhatRowsNameTitlesAndFitOneRow(t *testing.T) {
	var items []WhatItem
	for i := 0; i < 12; i++ {
		items = append(items, WhatItem{ID: "mx_x", Title: strings.Repeat("Keep the cache warm before deploys ", 1+i%3), Kind: "rule", Level: "team", Action: "given"})
	}
	items = append(items, WhatItem{ID: "mx_y", Title: "Run unit tests", Kind: "recipe", Action: "given"})
	s := WhatSummary{Items: items, Events: []WhatEvent{
		{Kind: "stop_send_back", Rule: "r", CheckKind: "lockfile", Files: []string{"package-lock.json"}, Outcome: "missed"},
		{Kind: "followup_asked", Rule: "r", CheckKind: "lockfile", Files: []string{"package-lock.json"}, Outcome: "missed"},
		{Kind: "followup_asked", Rule: "other", Title: "Check the migration", Epoch: 1},
	}}
	rows := s.Overview()
	want := []string{"Gave 13 (1 recipe, 12 team rules): Keep the cache warm before deploys, ",
		"Sent the agent back 1 time at Stop: fix package-lock.json (not done)",
		"Asked for 1 follow-up: follow up on Check the migration"}
	if len(rows) != 3 || !strings.HasPrefix(rows[0], want[0]) || !strings.HasSuffix(rows[0], "more") || rows[1] != want[1] || rows[2] != want[2] {
		t.Fatalf("%q", rows)
	}
	for _, row := range append(rows, s.Answer(WhatState{})...) {
		if len(row) >= 120 {
			t.Fatalf("%d bytes: %q", len(row), row)
		}
	}
	one := WhatSummary{Items: []WhatItem{{Title: strings.Repeat("é", 200), Kind: "fact", Action: "withheld"}}}
	if row := one.Overview()[0]; len(row) >= 120 || !strings.HasSuffix(row, "…") || !strings.HasPrefix(row, "Withheld 1 as out of date: é") {
		t.Fatalf("%q", row)
	}
	if got := (WhatSummary{Session: "s"}).Report(WhatState{}, time.Now()); len(got) != 2 || got[1] != "Nothing from MEX in this session yet." {
		t.Fatalf("%q", got)
	}
}
