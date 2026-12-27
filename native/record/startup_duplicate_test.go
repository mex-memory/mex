package record

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestStartupRepeatedDeliveryAvoidsUnchangedEpochWrites(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	if _, err := h.db.Exec("CREATE TEMP TABLE updates(n INTEGER); CREATE TEMP TRIGGER count_updates BEFORE UPDATE ON epochs BEGIN INSERT INTO updates VALUES(1); END"); err != nil {
		t.Fatal(err)
	}
	req := deliveryRequest()
	req.Reason, req.OnceEntry = "startup", "mex:start-brief"
	req.Candidates = []DeliveryCandidate{{EntryID: req.OnceEntry, Moment: "start-brief", Form: "one-line", Action: "given", Tokens: 75}}
	for i := 0; i < 3; i++ {
		want := 0
		if i == 0 {
			want = 1
		}
		if res, err := h.CheckAndMark(req); err != nil || res.Epoch.TokensSent != 75 || len(res.Receipts) != want {
			t.Fatalf("start %d: %+v, %v", i, res, err)
		}
	}
	req.Reason, req.OnceEntry, req.Candidates = "", "", nil
	req.Commands = []string{strings.Repeat("a", 64)}
	if _, err := h.CheckAndMark(req); err != nil {
		t.Fatal(err)
	}
	var writes int
	if err := h.db.QueryRow("SELECT count(*) FROM updates").Scan(&writes); err != nil || writes != 1 {
		t.Fatalf("%d epoch updates for one start, two repeats and a successful command: %v", writes, err)
	}
}

// The original marker cannot confirm the duplicate's COMMIT. Its receipt
// proves only that another brief was already sent in this epoch.
func TestStartupDuplicateLateCommitDoesNotConfirmNewWork(t *testing.T) {
	h, db := hooksWithLateDeadline(t, "COMMIT")
	initial := &Hooks{directory: h.directory, db: db, budget: testBudget}
	req := deliveryRequest()
	req.Reason, req.OnceEntry = "startup", "mex:start-brief"
	req.Candidates = []DeliveryCandidate{{EntryID: req.OnceEntry, Moment: "start-brief", Form: "one-line", Action: "given", Tokens: 75}}
	if got, err := initial.CheckAndMark(req); err != nil || len(got.Receipts) != 1 {
		t.Fatalf("seed: %+v, %v", got, err)
	}
	if _, err := db.Exec("INSERT INTO surface_gates(project_id,surface,state) VALUES(?,?,'off')", req.Session.ProjectID, "read-risk"); err != nil {
		t.Fatal(err)
	}
	req.Notify, req.DeferNotice = true, true
	got, err := h.CheckAndMark(req)
	if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, ErrOncePresent) || len(got.Receipts) != 0 || len(got.Notices) != 0 {
		t.Fatalf("duplicate late commit: %+v, %v", got, err)
	}
	if retry, err := h.CheckAndMark(req); err != nil || len(retry.Receipts) != 0 || len(retry.Notices) != 1 || retry.Notices[0] != "read-risk" {
		t.Fatalf("deferred notice lost: %+v, %v", retry, err)
	}
}

// The fallback check cannot use a marker from a previous context or
// another agent, project, checkout, or session.
func TestStartupMarkerIsBoundToTheLatestContext(t *testing.T) {
	h, err := openHooks(testLocation(t), testBudget)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	req := deliveryRequest()
	req.Reason, req.OnceEntry = "startup", "mex:start-brief"
	req.Candidates = []DeliveryCandidate{{EntryID: req.OnceEntry, Moment: "start-brief", Form: "one-line", Action: "given", Tokens: 75}}
	if _, err := h.CheckAndMark(req); err != nil {
		t.Fatal(err)
	}
	seen := func(r DeliveryRequest) bool {
		t.Helper()
		c, err := h.db.Conn(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		return priorMarker(t.Context(), c, r)
	}
	if !seen(req) {
		t.Fatal("missing marker")
	}
	for name, change := range map[string]func(*DeliveryRequest){
		"project":  func(r *DeliveryRequest) { r.Session.ProjectID = "other" },
		"checkout": func(r *DeliveryRequest) { r.Session.Checkout = "/other" },
		"session":  func(r *DeliveryRequest) { r.Session.SessionID = "other" },
		"agent":    func(r *DeliveryRequest) { r.Session.Agent = "other" },
		"subagent": func(r *DeliveryRequest) { r.AgentID = "other" },
		"entry":    func(r *DeliveryRequest) { r.OnceEntry = "other" },
	} {
		other := req
		change(&other)
		if seen(other) {
			t.Errorf("marker leaked across %s", name)
		}
	}
	advance := req
	advance.Reason, advance.CompactSignal, advance.OnceEntry, advance.Candidates = "compact", 1, "", nil
	if _, err := h.CheckAndMark(advance); err != nil {
		t.Fatal(err)
	}
	if seen(req) {
		t.Fatal("marker leaked across compaction")
	}
}
