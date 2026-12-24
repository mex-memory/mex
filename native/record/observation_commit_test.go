package record

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestObservationCommitCommandWithoutPendingWindows(t *testing.T) {
	// A Codex shell read records command and intent before advisory selection.
	// Neither the tool count nor the intent need change.
	for _, veto := range []bool{false, true} {
		h, db := hooksWithDeadline(t, "COMMIT", veto)
		initial := &Hooks{directory: h.directory, db: db, budget: testBudget}
		req := deliveryRequest()
		req.Candidates = nil
		req.Session.Agent = "codex"
		if _, err := initial.CheckAndMark(req); err != nil {
			t.Fatal(err)
		}
		req.Intent = "investigating"
		req.Commands = []string{strings.Repeat("a", 64)}
		res, err := h.CheckAndMark(req)
		if veto {
			if !errors.Is(err, context.DeadlineExceeded) || res.Epoch != (Epoch{}) {
				t.Fatalf("vetoed command observed: %+v %v", res, err)
			}
		} else if err != nil || res.Epoch.Intent != req.Intent || res.Epoch.ToolCalls != 0 {
			t.Fatalf("late command failed: %+v %v", res, err)
		}
	}
}

func TestObservationCommitDeadline(t *testing.T) {
	for _, tc := range []struct {
		name           string
		read, veto     bool
		calls, settled int
	}{
		{"late read before first edit", true, false, 1, 0},
		{"late edit retiring window", false, false, 1, 1},
		{"read rolled back after commit hook", true, true, 0, 0},
		{"edit rolled back after commit hook", false, true, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, db := hooksWithDeadline(t, "COMMIT", tc.veto)
			initial := &Hooks{directory: h.directory, db: db, budget: testBudget}
			req := deliveryRequest()
			if tc.read {
				req.Candidates[0].Moment = "prompt"
			}
			req.Candidates[0].Target = SurfaceTarget{Scopes: []string{"src/**"}, Paths: []string{"src/a.go"}}
			if res, err := initial.CheckAndMark(req); err != nil || len(res.Receipts) != 1 {
				t.Fatalf("seed: %+v, %v", res, err)
			}
			if !SurfacePending(h.directory, req.Session.SessionID, req.AgentID) {
				t.Fatal("expected a pending observation")
			}
			req.Candidates = nil
			req.SurfaceTools = []SurfaceTool{{Open: tc.read, Edit: !tc.read, Paths: []string{"src/a.go"}, Success: true}}
			res, err := h.CheckAndMark(req)
			if tc.veto {
				if !errors.Is(err, context.DeadlineExceeded) || res.Epoch != (Epoch{}) || len(res.Notices)+len(res.Receipts) != 0 {
					t.Fatalf("rollback was accepted: %+v, %v", res, err)
				}
			} else if err != nil || res.Epoch.ToolCalls != 1 || len(res.Receipts) != 0 {
				t.Fatalf("committed observation rejected: %+v, %v", res, err)
			}
			// Read the real WAL from a second connection, never the writer's snapshot.
			var calls, acted, settled int
			if err := db.QueryRow("SELECT tool_calls,acted,settled FROM epochs CROSS JOIN surface_windows").Scan(&calls, &acted, &settled); err != nil || calls != tc.calls || acted != tc.calls || settled != tc.settled {
				t.Fatalf("durable tools=%d acted=%d settled=%d: %v", calls, acted, settled, err)
			}
			if pending := SurfacePending(h.directory, req.Session.SessionID, req.AgentID); pending != (tc.settled == 0) {
				t.Fatalf("pending=%v after veto=%v", pending, tc.veto)
			}
			if tc.veto {
				if _, err := h.db.Exec("BEGIN IMMEDIATE; COMMIT"); err != nil {
					t.Fatalf("veto escaped onto a pooled connection: %v", err)
				}
				return
			}
			next := deliveryRequest()
			next.Candidates[0].EntryID = "mx_second"
			next.Admit = func(e Epoch, c DeliveryCandidate) bool { return e.ToolCalls == 1 }
			advice, err := h.CheckAndMark(next)
			if err != nil || len(advice.Receipts) != 1 || advice.Receipts[0].Action != "given" {
				t.Fatalf("advice after confirmed observation: %+v, %v", advice, err)
			}
			var count int
			if err := db.QueryRow("SELECT count(*) FROM deliveries WHERE id=? AND entry_id='mx_second'", advice.Receipts[0].ID).Scan(&count); err != nil || count != 1 {
				t.Fatalf("missing durable advice: count=%d %v", count, err)
			}
		})
	}
}

func TestObservationCommitProofRequiresFinishedTransaction(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	c, err := h.db.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := c.ExecContext(t.Context(), "BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	defer c.ExecContext(context.Background(), "ROLLBACK")
	if confirmedDelivery(c, nil, observationCommit{started: true}, context.DeadlineExceeded) {
		t.Fatal("an open transaction cannot prove a commit")
	}
	if _, err := c.ExecContext(t.Context(), "ROLLBACK"); err != nil {
		t.Fatal(err)
	}
	if confirmedDelivery(c, nil, observationCommit{started: true}, errors.New("write failed")) {
		t.Fatal("non-deadline error accepted")
	}
	if confirmedDelivery(c, nil, observationCommit{}, context.DeadlineExceeded) {
		t.Fatal("missing callback accepted")
	}
}
