package record

import "testing"

func TestDeliveryInitializesEachSurfaceOncePerTransaction(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	// BEFORE INSERT counts attempts even when the surface row already exists.
	if _, err = h.db.Exec("CREATE TEMP TABLE attempts(name TEXT); CREATE TEMP TRIGGER count_attempts BEFORE INSERT ON surface_gates BEGIN INSERT INTO attempts VALUES(NEW.surface); END;"); err != nil {
		t.Fatal(err)
	}
	req := deliveryRequest()
	second := req.Candidates[0]
	second.EntryID = "mx_second"
	second.Mode = "shadow"
	third := second
	third.EntryID = "mx_third01"
	third.Moment = "edit"
	third.Mode = "on"
	req.Candidates = append(req.Candidates, second, third)
	r, err := h.CheckAndMark(req)
	if err != nil || len(r.Receipts) != 3 || r.Receipts[0].Action != "given" || r.Receipts[1].Action != "shadow" || r.Receipts[2].Action != "given" {
		t.Fatalf("first batch: %+v %v", r, err)
	}
	var attempts int
	if err = h.db.QueryRow("SELECT count(*) FROM attempts").Scan(&attempts); err != nil || attempts != 2 {
		t.Errorf("initialization attempts %d for two surfaces: %v", attempts, err)
	}
	if _, err = h.db.Exec("UPDATE surface_gates SET state='off' WHERE surface='read-pitfall'"); err != nil {
		t.Fatal(err)
	}
	req.Session.SessionID = "next"
	r, err = h.CheckAndMark(req)
	if err != nil || len(r.Receipts) != 1 || r.Receipts[0].EntryID != third.EntryID {
		t.Fatalf("gate change lost: %+v %v", r, err)
	}
}
