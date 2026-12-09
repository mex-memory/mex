package record

import (
	"fmt"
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
		{Kind: "stop_send_back", Rule: "r", CheckKind: "command", Files: []string{"src/a.ts"}, Proof: []string{"npm test"}, Outcome: "skipped"},
		{Kind: "followup_asked", Rule: "r", CheckKind: "command", Files: []string{"src/a.ts"}, Proof: []string{"npm test"}, Outcome: "skipped"},
		{Kind: "followup_asked", Rule: "other", Title: "Check the migration", Epoch: 1},
	}}
	rows := s.Overview()
	want := []string{"Gave 13 (1 recipe, 12 team rules): Keep the cache warm before deploys, ",
		"Sent the agent back 1 time at Stop: run npm test (skipped)",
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

func TestWhatSendBacksShowWhetherEachWasDone(t *testing.T) {
	send := func(check string, proof []string, outcome string) WhatEvent {
		return WhatEvent{Kind: "stop_send_back", Rule: "mx_" + check + outcome, CheckKind: check, Proof: proof, Outcome: outcome, Epoch: 1}
	}
	rowOf := func(events ...WhatEvent) string {
		for _, row := range (WhatSummary{Session: "s", Events: events}).Overview() {
			if strings.HasPrefix(row, "Sent the agent back") {
				return row
			}
		}
		return ""
	}
	if got := rowOf(send("command", []string{"npm run test"}, "followed"), send("follow", []string{".changeset/*.md"}, "followed")); got !=
		"Sent the agent back 2 times at Stop: run npm run test (done), add .changeset/*.md (done)" {
		t.Fatal(got)
	}
	long := "npx vitest run --maxWorkers=1 src/hooks/shim/__tests__/binary.test.ts src/telemetry/__tests__/background.test.ts"
	f, s := "follow", ".changeset/*.md"
	cases := []struct {
		head   string
		events []WhatEvent
	}{
		{"(both done)", []WhatEvent{send("command", []string{long}, "followed"), send(f, []string{s}, "followed")}},
		{"(1 done, 1 skipped)", []WhatEvent{send("command", []string{long}, "followed"), send(f, []string{s}, "skipped")}},
		{"(both skipped)", []WhatEvent{send("command", []string{long}, "skipped"), send(f, []string{s}, "skipped")}},
		{"(1 done, 0 skipped, 1 not checked yet)", []WhatEvent{send("command", []string{long}, "followed"), send(f, []string{s}, "")}},
		{"(all 3 skipped)", []WhatEvent{send("command", []string{long}, "skipped"), send(f, []string{s}, "skipped"), send("tests", []string{"src/a.test.ts"}, "skipped")}},
	}
	for _, c := range cases {
		head := fmt.Sprintf("Sent the agent back %d times at Stop %s: ", len(c.events), c.head)
		if got := rowOf(c.events...); !strings.HasPrefix(got, head) || len(got) > whatRow || strings.Contains(got, "(done)") {
			t.Errorf("%q", got)
		}
	}
}
