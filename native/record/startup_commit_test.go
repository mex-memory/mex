package record

import "testing"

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
