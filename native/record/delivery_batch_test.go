package record

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestDeliveryBatchClaimsEachFiringOnce(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()

	// Count attempted claims, including INSERT OR IGNORE conflicts.
	if _, err = h.db.Exec(`
		CREATE TEMP TABLE claims(id TEXT);
		CREATE TEMP TRIGGER count_claims BEFORE INSERT ON surface_firings
		BEGIN INSERT INTO claims VALUES(NEW.id); END`); err != nil {
		t.Fatal(err)
	}
	req := deliveryRequest()
	req.Budget = 3000
	base := req.Candidates[0]
	req.Candidates = nil
	for i := range 13 {
		c := base
		c.EntryID = fmt.Sprintf("mx_batch%d", i)
		c.RulePath = fmt.Sprintf("src/file%d.go", i)
		c.Target.Paths = []string{c.RulePath}
		c.EntryHash = c.EntryID
		if i%2 == 1 {
			c.Action = "replaced"
		}
		req.Candidates = append(req.Candidates, c)
	}
	for batch := range 2 {
		if batch == 1 {
			// The next transaction needs a fresh cursor, even after pruning.
			if _, err = h.db.Exec("INSERT INTO journal(session_id,ts,kind,text) VALUES('s','now','edit','src/file.go'); DELETE FROM journal"); err != nil {
				t.Fatal(err)
			}
			for i := range req.Candidates {
				req.Candidates[i].EntryID += "later"
			}
		}
		r, err := h.CheckAndMark(req)
		if err != nil || len(r.Receipts) != 13 {
			t.Fatalf("batch %d: %d receipts, %v", batch, len(r.Receipts), err)
		}
		for i, receipt := range r.Receipts {
			var detail AdviceContext
			if err := json.Unmarshal([]byte(receipt.Detail), &detail); err != nil || detail.RulePath != req.Candidates[i].RulePath || detail.RuleCursor == nil || *detail.RuleCursor != int64(batch) {
				t.Fatalf("batch %d receipt %d: %s, %v", batch, i, receipt.Detail, err)
			}
		}
		var windows, firings, receipts, tokens int
		if err := h.db.QueryRow("SELECT count(*) FROM surface_windows WHERE repeated=?", batch).Scan(&windows); err != nil || windows != 13 {
			t.Fatal(windows, err)
		}
		if err := h.db.QueryRow("SELECT firings,receipts,tokens FROM surface_stats WHERE repeated=? AND action='given'", batch).Scan(&firings, &receipts, &tokens); err != nil || firings != 1 || receipts != 13 || tokens != 1300 {
			t.Fatal(firings, receipts, tokens, err)
		}
	}
	var claims int
	if err := h.db.QueryRow("SELECT count(*) FROM claims").Scan(&claims); err != nil || claims != 2 {
		t.Fatalf("two firings required %d claims: %v", claims, err)
	}
}

func TestDeliveryBatchPendingWindowBound(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	req := deliveryRequest()
	c := req.Candidates[0]
	c.Target.Paths = []string{"src/a.go"}
	req.Candidates = []DeliveryCandidate{c}
	if _, err = h.CheckAndMark(req); err != nil {
		t.Fatal(err)
	}
	// Nine hundred ninety-nine pending windows, all in another checkout.
	if _, err = h.db.Exec(`
		WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<998)
		INSERT INTO deliveries(id,session_id,agent_id,epoch,ts,moment,entry_id,form,tokens,action)
		SELECT 'seed'||n,'s','',0,'now','read','seed'||n,'full',1,'given' FROM ids;
		INSERT INTO surface_windows(delivery_id,session_id,agent_id,epoch,project_id,checkout,expires,target,repeated,firing_id)
		SELECT id,'s','',0,'project','/repo',40,'{}',0,(SELECT id FROM surface_firings) FROM deliveries WHERE id LIKE 'seed%';
		UPDATE surface_firings SET pending=999`); err != nil {
		t.Fatal(err)
	}
	req.Session.Checkout = "/other"
	c.EntryID = "mx_last"
	d := c
	d.EntryID = "mx_extra"
	d.Mode = "shadow"
	d.Moment = "edit"
	req.Candidates = []DeliveryCandidate{c, d}
	if r, err := h.CheckAndMark(req); err == nil || !strings.Contains(err.Error(), "surface pending bound") || len(r.Receipts) != 0 {
		t.Fatal(r, err)
	}
	var count int
	if err := h.db.QueryRow("SELECT count(*) FROM surface_windows").Scan(&count); err != nil || count != 999 {
		t.Fatal("overflow did not roll back", count, err)
	}
	// A receipt without a target costs no slot.
	d.Target = SurfaceTarget{}
	req.Candidates = []DeliveryCandidate{c, d}
	if r, err := h.CheckAndMark(req); err != nil || len(r.Receipts) != 2 {
		t.Fatal(r, err)
	}
	if err := h.db.QueryRow("SELECT count(*) FROM surface_windows").Scan(&count); err != nil || count != 1000 {
		t.Fatal(count, err)
	}
	req.AgentID = "child"
	if r, err := h.CheckAndMark(req); err != nil || len(r.Receipts) != 2 {
		t.Fatal("independent agent", r, err)
	}
}
