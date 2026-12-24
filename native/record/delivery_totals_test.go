package record

import (
	"fmt"
	"strings"
	"testing"
)

func deliveryTotalsRequest(n int) DeliveryRequest {
	req := deliveryRequest()
	req.Session.Agent = "claude-code"
	base := req.Candidates[0]
	req.Candidates = nil
	for i := range n {
		c := base
		c.EntryID = fmt.Sprintf("mx_totals%d", i)
		c.RulePath = fmt.Sprintf("src/file%d.go", i)
		c.EntryHash = c.EntryID
		c.Target.Paths = []string{c.RulePath}
		c.Tokens = 100 + i
		req.Candidates = append(req.Candidates, c)
	}
	return req
}

func TestDeliveryBatchRollupWrites(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	// BEFORE INSERT sees each upsert attempt, including conflicts.
	if _, err = h.db.Exec(`
 CREATE TEMP TABLE writes (k TEXT);
 CREATE TEMP TRIGGER firing_update BEFORE UPDATE ON surface_firings BEGIN INSERT INTO writes VALUES('firing'); END;
 CREATE TEMP TRIGGER stats_insert BEFORE INSERT ON surface_stats BEGIN INSERT INTO writes VALUES('stats'); END;
 CREATE TEMP TRIGGER delivered_insert BEFORE INSERT ON counters_go WHEN NEW.name='agent:claude-code:knowledge.delivered'
 BEGIN INSERT INTO writes VALUES('delivered'); END;
 `); err != nil {
		t.Fatal(err)
	}
	req := deliveryTotalsRequest(13)
	req.Candidates[3].Action = "replaced"
	r, err := h.CheckAndMark(req)
	if err != nil || len(r.Receipts) != 13 {
		t.Fatal(len(r.Receipts), err)
	}
	var updates, stats, delivered int
	if err = h.db.QueryRow("SELECT sum(k='firing'),sum(k='stats'),sum(k='delivered') FROM writes").Scan(&updates, &stats, &delivered); err != nil || updates != 1 || stats != 1 || delivered != 1 {
		t.Fatalf("firing updates %d, stats writes %d, delivered writes %d, err %v", updates, stats, delivered, err)
	}
	var pending, tokens, receipts, value int
	if err = h.db.QueryRow(`SELECT f.pending,f.tokens,s.receipts,c.value FROM surface_firings f JOIN surface_stats s ON f.action=s.action AND s.tokens=f.tokens JOIN counters_go c ON c.name='agent:claude-code:knowledge.delivered' WHERE s.firings=1`).Scan(&pending, &tokens, &receipts, &value); err != nil || pending != 13 || tokens != 1378 || receipts != 13 || value != 13 {
		t.Fatal(pending, tokens, receipts, value, err)
	}
}

func TestDeliveryBatchMixedRollups(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	req := deliveryTotalsRequest(10)
	req.Candidates[1].Mode = "shadow"
	req.Candidates[2].Action = "held-back"
	req.Candidates[3].Action = "control"
	req.Candidates[4].Action = "replaced"
	req.Candidates[5].Surface = "edit"
	req.Candidates[6].Mode = "shadow"
	req.Candidates[7].Action = "held-back"
	req.Candidates[8].Action = "control"
	req.Candidates[9].Target = SurfaceTarget{}
	if _, err = h.db.Exec("INSERT INTO counters_go VALUES('2026-11-14','agent:claude-code:knowledge.delivered',2147483645)"); err != nil {
		t.Fatal(err)
	}
	r, err := h.CheckAndMark(req)
	if err != nil || len(r.Receipts) != 10 {
		t.Fatal(len(r.Receipts), err)
	}
	var delivered int
	if err = h.db.QueryRow("SELECT value FROM counters_go WHERE name='agent:claude-code:knowledge.delivered'").Scan(&delivered); err != nil || delivered != 2147483647 {
		t.Fatal(delivered, err)
	}
	var order string
	if err = h.db.QueryRow(`SELECT group_concat(surface||':'||action||':'||receipts||':'||tokens,'/' ORDER BY rowid) FROM surface_stats`).Scan(&order); err != nil || order != "read-pitfall:given:2:204/read-pitfall:shadow:2:207/read-pitfall:held-back:2:209/read-pitfall:control:2:211/edit:given:1:105" {
		t.Fatal(order, err)
	}
	var matches int
	if err = h.db.QueryRow(`SELECT count(*) FROM surface_firings f JOIN surface_stats s USING(surface,action,repeated) WHERE f.pending=s.receipts AND f.tokens=s.tokens AND s.firings=1`).Scan(&matches); err != nil || matches != 5 {
		t.Fatal(matches, err)
	}
	for i, receipt := range r.Receipts[:9] {
		var delivery, target string
		if err = h.db.QueryRow("SELECT delivery_id,target FROM surface_windows ORDER BY rowid LIMIT 1 OFFSET ?", i).Scan(&delivery, &target); err != nil || delivery != receipt.ID || !strings.Contains(target, req.Candidates[i].RulePath) {
			t.Fatal(i, delivery, target, err)
		}
	}
	// A fresh day exposes the exact increment without saturation. The
	// receipt without a target still counts, unlike shadows and controls.
	req.Session.SessionID = "next"
	req.Now = req.Now.AddDate(0, 0, 1)
	if _, err = h.CheckAndMark(req); err != nil {
		t.Fatal(err)
	}
	if err = h.db.QueryRow("SELECT value FROM counters_go WHERE day='2026-11-15' AND name='agent:claude-code:knowledge.delivered'").Scan(&delivered); err != nil || delivered != 4 {
		t.Fatal(delivered, err)
	}
}

func TestDeliveryBatchRollupRollback(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	if _, err = h.db.Exec(`CREATE TEMP TRIGGER fail_counter BEFORE INSERT ON counters_go WHEN NEW.name='agent:claude-code:knowledge.delivered' BEGIN SELECT RAISE(ABORT,'counter failed'); END;`); err != nil {
		t.Fatal(err)
	}
	req := deliveryTotalsRequest(13)
	if r, err := h.CheckAndMark(req); err == nil || !strings.Contains(err.Error(), "counter failed") || len(r.Receipts) != 0 {
		t.Fatal(len(r.Receipts), err)
	}
	for _, table := range []string{"sessions", "epochs", "deliveries", "surface_windows", "surface_firings", "surface_stats", "surface_session_first", "counters_go"} {
		var count int
		if err = h.db.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil || count != 0 {
			t.Fatal(table, count, err)
		}
	}
}
