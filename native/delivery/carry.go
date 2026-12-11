package delivery

import (
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

// carryWait bounds how long a new session waits for its carry blocks,
// counted from the start of the call. Building them runs git several times;
// on a busy machine that took seconds. A block not ready in time is not
// marked shown, so it comes with the next new session instead.
var carryWait = 1500 * time.Millisecond

// UseBehaviorTestBudget is for test binaries that check what a hook delivers,
// not how fast: a loaded test machine can take seconds over the git calls.
// Production never calls it.
func UseBehaviorTestBudget() {
	carryWait = 30 * time.Second
	shellDiffBudget = 30 * time.Second
}

// gatherCarries reads what the person's earlier work left. The handoff and
// the person's own continuity each run git, so they run side by side.
// Continuity also reads that session's recorded commands. A variable so
// tests can stand in a slow one.
var gatherCarries = func(ev contract.Event, env Environment) []capture.Carry {
	handoff := make(chan []capture.Carry, 1)
	go func() {
		defer func() {
			if recover() != nil {
				handoff <- nil
			}
		}()
		if c, ok := capture.HandoffCarry(ev); ok {
			handoff <- []capture.Carry{c}
			return
		}
		handoff <- nil
	}()
	var own []capture.Carry
	if c, ok := capture.ContinuityCarry(ev, capture.Env{RecordDirectory: env.RecordDirectory, Now: env.Now}); ok {
		own = append(own, c)
	}
	own = append(own, capture.LearnedContinuityCarries(ev, capture.Env{RecordDirectory: env.RecordDirectory, Now: env.Now})...)
	return append(<-handoff, own...)
}

// startCarries begins gathering at once, beside the brief and the record
// work, so its git calls rarely add to the session's start.
func startCarries(ev contract.Event, env Environment) <-chan []capture.Carry {
	if ev.AgentID != "" {
		return nil
	}
	out := make(chan []capture.Carry, 1)
	go func() {
		// A panic here would end the hook process: it must stay fail-open.
		defer func() {
			if recover() != nil {
				out <- nil
			}
		}()
		out <- gatherCarries(ev, env)
	}()
	return out
}

// carryBlocks are what the person's earlier work leaves for a new session on
// the branch: a teammate's handoff, then 'where we left off'. Each is shown
// once per machine (notices_shown) and never on a resume, and each carries
// its own delivery receipt like any other block.
func carryBlocks(h *record.Hooks, ev contract.Event, env Environment, pending <-chan []capture.Carry, deadline time.Time) []string {
	if pending == nil {
		return nil
	}
	var carries []capture.Carry
	wait := time.NewTimer(time.Until(deadline))
	defer wait.Stop()
	select {
	case carries = <-pending:
	case <-wait.C:
		return nil
	}
	var out []string
	session := record.Session{SessionID: ev.SessionID, Agent: ev.Agent, ProjectID: ev.ProjectID, Checkout: ev.Checkout}
	for _, c := range carries {
		first, err := h.ShowOnce(session, c.NoticeID, env.Now.UTC().Format(time.RFC3339Nano))
		if err != nil || !first {
			continue
		}
		req := baseRequest(ev, env, ev.ProjectID, ev.Checkout)
		req.Candidates = []record.DeliveryCandidate{{EntryID: c.EntryID, Moment: "carry", Form: "full", Action: "given", Tokens: c.Tokens, ContentHash: contentHash(c.Text)}}
		res, err := h.CheckAndMark(req)
		if err != nil {
			continue
		}
		for _, r := range res.Receipts {
			if r.EntryID == c.EntryID && r.Action == "given" && r.BlockID != "" {
				out = append(out, "[mex "+r.BlockID+"]\n"+c.Text)
				break
			}
		}
	}
	return out
}
