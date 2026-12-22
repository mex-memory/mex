package record

import (
	"context"
	"errors"
	"testing"
	"time"
)

// A start with no brief has no receipt. The hook records even a zero-token
// startup after successful output, but a delivery error skips that accounting.
func TestEmptyStartCommitDeadline(t *testing.T) {
	for _, tc := range []struct {
		reason               string
		veto                 bool
		wantSeen, wantStarts int
	}{
		{"startup", false, 1, 1}, {"startup", true, 0, 0},
		{"resume", false, 1, 0}, {"resume", true, 0, 0},
	} {
		outcome := "committed"
		if tc.veto {
			outcome = "rolled-back"
		}
		t.Run(tc.reason+"/"+outcome, func(t *testing.T) {
			h, reader := hooksWithDeadline(t, "COMMIT", tc.veto)
			req := deliveryRequest()
			req.Session.Agent, req.Candidates, req.Reason = "codex", nil, tc.reason
			if tc.reason == "resume" {
				initial := &Hooks{directory: h.directory, db: reader, budget: testBudget}
				start := req
				start.Reason = "startup"
				if _, err := initial.CheckAndMark(start); err != nil {
					t.Fatal(err)
				}
				req.Now = req.Now.Add(time.Minute)
			}
			got, err := h.CheckAndMark(req)
			if tc.veto {
				if !errors.Is(err, context.DeadlineExceeded) || got.Epoch != (Epoch{}) || len(got.Receipts)+len(got.Notices) != 0 {
					t.Fatalf("rollback accepted: %+v, %v", got, err)
				}
			} else {
				if err != nil || got.Epoch.Reason != "startup" || got.Epoch.Number != 0 || len(got.Receipts) != 0 {
					t.Fatalf("committed lifecycle rejected: %+v, %v", got, err)
				}
				if tc.reason == "startup" {
					if err := h.RecordLedgerContext(req.Session, req.Now, 0, true); err != nil {
						t.Fatal(err)
					}
				}
			}
			// Check durability using a separate connection. An existing session
			// alone cannot prove a later resume committed.
			var seen, starts int
			err = reader.QueryRow(`SELECT
				(SELECT COUNT(*) FROM sessions JOIN epochs USING(session_id) WHERE last_seen_at=? AND epoch=0),
				(SELECT COUNT(*) FROM ledger_context WHERE at_start=1 AND tokens=0)`, req.Now.Format(time.RFC3339Nano)).Scan(&seen, &starts)
			if err != nil || seen != tc.wantSeen || starts != tc.wantStarts {
				t.Fatalf("durable lifecycle=%d zero-token starts=%d: %v", seen, starts, err)
			}
		})
	}
}

func TestStartupReceiptProvesLateCommit(t *testing.T) {
	h, db := hooksWithLateDeadline(t, "COMMIT")
	req := deliveryRequest()
	req.Reason, req.OnceEntry, req.Lanes = "startup", "mex:start-brief", true
	req.Candidates = []DeliveryCandidate{{EntryID: req.OnceEntry, Moment: "start-brief", Form: "one-line", Action: "given", Tokens: 75, ContentHash: "marker"}}
	got, err := h.CheckAndMark(req)
	if err != nil || len(got.Receipts) != 1 || got.Receipts[0].Action != "given" {
		t.Fatalf("late commit: %+v, %v", got, err)
	}
	var block string
	if err = db.QueryRow(`SELECT block_id FROM deliveries JOIN epochs USING(session_id,agent_id,epoch) WHERE reason='startup' AND entry_id=?`, req.OnceEntry).Scan(&block); err != nil || block != got.Receipts[0].BlockID {
		t.Fatalf("durable block %q: %v", block, err)
	}
	if again, err := h.CheckAndMark(req); err != nil || len(again.Receipts) != 0 {
		t.Fatalf("duplicate after late commit: %+v, %v", again, err)
	}
}
