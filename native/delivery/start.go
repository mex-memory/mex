package delivery

import (
	"path/filepath"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/brief"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
	"github.com/mex-memory/mex/native/workset"
)

// Outside the canonical mx_ namespace, so a real entry cannot collide with it.
const startMarker = "mex:start-brief"

func ruleFileReceipt(id, kind, level string) record.DeliveryCandidate {
	return record.DeliveryCandidate{EntryID: id, Moment: "rule-file", Form: "one-line", Action: "given",
		Kind: kind, Level: level, Mode: "on", Exempt: true}
}

// storedVerdicts opens the verdict table only when a rule file still has a
// learned line to judge, which no file written by this build has.
type storedVerdicts struct{ directory string }

func (s storedVerdicts) Verdicts(projectID, checkout string) (map[string]record.Verdict, error) {
	if s.directory == "" {
		return nil, nil
	}
	h, err := record.OpenHooks(record.Location{Directory: s.directory, Hooks: filepath.Join(s.directory, "hooks.db")})
	if err != nil {
		return nil, err
	}
	defer h.Close()
	return h.Verdicts(projectID, checkout)
}

func prepareStart(ev contract.Event, env Environment) brief.Result {
	if ev.AgentID != "" {
		return brief.Result{}
	}
	cwd, err := place.RealPath(ev.Cwd)
	if err != nil {
		return brief.Result{} // unavailable source cannot authorize a brief
	}
	area := ""
	if filepath.Clean(cwd) != filepath.Clean(ev.Checkout) {
		var ok bool
		area, ok = place.RelativeToCheckout(ev.Checkout, cwd)
		if !ok {
			return brief.Result{}
		}
	}
	// The working-set choice is itself on trial: each session gets it or the
	// starting-folder choice by a stable hash, and the choice not sent is
	// recorded in shadow under its own surface, so the ledger compares two
	// randomized arms. `on` or `off` forces a choice; `shadow` sends the
	// folder choice and records the working-set one.
	mode := surfaceSetting(env, ev.ProjectID, workingSetSurface)
	var ws *workset.Set
	if mode != "off" {
		finish := phase(env.Trace, "start-working-set")
		ws = workingSet(ev, env)
		finish()
	}
	finish := phase(env.Trace, "start-hint-gate")
	hintExpiry := hintPolicy{directory: env.RecordDirectory}
	defer hintExpiry.close()
	hints := hintGate(&hintExpiry, ev.ProjectID, ev.Agent, env.Now)
	finish()
	finish = phase(env.Trace, "start-brief")
	result, _ := brief.Build(brief.Options{Checkout: ev.Checkout, MexHome: env.Home, ProjectID: ev.ProjectID, Agent: ev.Agent, Path: area, RecordDirectory: env.RecordDirectory, SessionID: ev.SessionID, AgentID: ev.AgentID, NativeCwd: ev.Cwd, Deadline: time.Now().Add(env.startBudget()),
		IncludeCodexFallback: true, WorkingSet: ws, HintAllowed: func(id string) bool { return hints(&entries.Item{Entry: &entries.Entry{ID: id}}) },
		Verdicts: storedVerdicts{directory: env.RecordDirectory}, Trace: env.Trace})
	finish()
	if result.NativeStale || result.LegacyLearned {
		// Best effort: the background process rebuilds MEX's rule files
		// before the next session. The corrections cover this one.
		_ = RequestNativeRebuild(env.RecordDirectory, ev.ProjectID, ev.Checkout)
	}
	// Best effort: new commands, rule-file sections and agent memory reach
	// the agents from the next session, without anyone running mex again.
	finish = phase(env.Trace, "start-setup-refresh")
	_ = RequestSetupRefresh(env.RecordDirectory, ev.ProjectID, ev.Checkout, env.Now)
	finish()
	return result
}

// Record after the lifecycle commit when it advances the epoch or
// refreshes the gate that decides between two brief choices.
func startBlock(h *record.Hooks, ev contract.Event, env Environment, result brief.Result) (string, error) {
	if result.Text == "" {
		return result.Retractions(), nil
	}
	req := baseRequest(ev, env, ev.ProjectID, ev.Checkout)
	render := attachStart(&req, ev, env, result)
	res, err := h.CheckAndMark(req)
	if err != nil {
		return "", err
	}
	return render(res.Receipts), nil
}

// attachStart adds the brief to one ledger transaction. Only its committed
// receipts can authorize the text, including on duplicate or parallel starts.
func attachStart(req *record.DeliveryRequest, ev contract.Event, env Environment, result brief.Result) func([]record.Receipt) string {
	req.OnceEntry = startMarker
	req.Candidates = []record.DeliveryCandidate{{EntryID: startMarker, Moment: "start-brief", Form: "one-line", Action: "given", Tokens: brief.TokenBound(brief.Priority) + 32, ContentHash: contentHash(brief.Priority)}}
	for _, item := range result.NativeLoaded {
		req.Candidates = append(req.Candidates, ruleFileReceipt(item.ID, "", item.Level))
	}
	candidate := func(item brief.Item, surface string) record.DeliveryCandidate {
		// The person's own notes reach the brief only when no rule file this
		// agent loads carries them, and the brief already bounds them
		// (brief.MaxNoteTokens). The start lane is shared with the carry block,
		// so without the exemption it let one note through.
		return record.DeliveryCandidate{EntryID: item.ID, EntryHash: item.Hash, Moment: "start-brief", Surface: surface, Form: "one-line", Action: "given", Tokens: item.Tokens, ContentHash: contentHash(item.Hash + "\n" + item.Line), Target: record.SurfaceTarget{Scopes: item.Scopes}, Title: item.Title, Kind: item.Kind, Level: item.Level, Exempt: item.Level == "personal" || item.AlwaysOn}
	}
	sent, lane, other, sentSurface, otherSurface := startArms(ev, env, result)
	// The arm is already chosen; the folder choice keeps its own setting.
	sendMode := ""
	if sentSurface == workingSetSurface {
		sendMode = "on"
	}
	for _, item := range sent {
		c := candidate(item, sentSurface)
		c.Mode = sendMode
		req.Candidates = append(req.Candidates, c)
	}
	for i, item := range lane {
		c := candidate(item, sentSurface)
		c.Mode = sendMode
		if i == 0 {
			// The lane heading is part of what the first lane line costs.
			c.Tokens += brief.TokenBound("\n" + brief.LaneHeading)
		}
		req.Candidates = append(req.Candidates, c)
	}
	inSent := map[string]bool{}
	for _, item := range append(append([]brief.Item{}, sent...), lane...) {
		inSent[item.ID] = true
	}
	for _, item := range other {
		if !inSent[item.ID] {
			c := candidate(item, otherSurface)
			c.Mode = "shadow"
			req.Candidates = append(req.Candidates, c)
		}
	}
	return func(receipts []record.Receipt) string {
		var ids []string
		block := ""
		for _, r := range receipts {
			if r.Action != "given" {
				continue
			}
			if r.EntryID == startMarker {
				block = r.BlockID
			} else {
				ids = append(ids, r.EntryID)
			}
		}
		if block == "" {
			return ""
		}
		return startText(block, result, sent, lane, ids)
	}
}

// startArms picks what this session is sent. Without a working set there is
// only the folder choice; it is sent as before and nothing is compared.
func startArms(ev contract.Event, env Environment, result brief.Result) (sent, lane, other []brief.Item, sentSurface, otherSurface string) {
	sent, lane = result.Items, result.Lane
	sentSurface, otherSurface = "start-brief", workingSetSurface
	if result.Folder != nil {
		mode := surfaceSetting(env, ev.ProjectID, workingSetSurface)
		useWorkingSet := mode == "on" || (mode == "trial" && record.TrialArm(ev.SessionID, ev.AgentID, workingSetSurface) == "on")
		if useWorkingSet {
			other = result.Folder
			sentSurface, otherSurface = workingSetSurface, "start-brief"
		} else {
			sent, other = result.Folder, append(append([]brief.Item{}, result.Items...), result.Lane...)
			lane = nil
		}
	}
	return
}

// startText renders the brief, restricted to ids, under one block marker.
func startText(block string, result brief.Result, sent, lane []brief.Item, ids []string) string {
	shown := result
	shown.Items, shown.Lane = sent, lane
	text := shown.Render(ids)
	_, body, _ := strings.Cut(text, "\n")
	if result.CodexFallback != "" {
		body += "\n\n" + strings.TrimSuffix(result.CodexFallback, "\n")
	}
	// A fixed line, outside the knowledge budget: how something the person
	// wants kept reaches later sessions and the other agents.
	return "[mex " + block + "]\n" + body + "\n" + brief.SaveLine
}

// unrecordedBlock marks a start brief sent without receipts.
const unrecordedBlock = "start-unrecorded"

// unrecordedStart is the start brief when hooks.db can't take its receipts
// (busy, out of time, damaged). The brief comes from files, so the person's
// notes still reach the agent. Nothing is recorded as given, so `mex what`
// doesn't claim them, and a later moment may give one again.
func unrecordedStart(ev contract.Event, env Environment, result brief.Result) string {
	if result.Text == "" {
		return contract.MarkAs("correction", result.Retractions())
	}
	sent, lane, _, _, _ := startArms(ev, env, result)
	var ids []string
	for _, item := range append(append([]brief.Item{}, sent...), lane...) {
		if !item.Recent {
			ids = append(ids, item.ID)
		}
	}
	return startText(unrecordedBlock, result, sent, lane, ids)
}

// startBriefBudget bounds the optional part of a start brief: team entries,
// commands and hints. The person's own notes are checked after it too. A
// behavior-test build lifts it (behavior_budget.go).
var startBriefBudget = 100 * time.Millisecond

func (env Environment) startBudget() time.Duration {
	if env.StartBudget != 0 {
		return env.StartBudget
	}
	return startBriefBudget
}

// workingSetSurface is the start brief chosen by the working set; plain
// `start-brief` is the starting-folder choice.
const workingSetSurface = "start-brief-working-set"

// workingSet reads the checkout's cached working set and, when it is missing
// or behind, asks the background process for a new one. It never waits and
// never runs git: a set computed at an older commit of the same branch is
// still close, and one from another branch is not used at all.
func workingSet(ev contract.Event, env Environment) *workset.Set {
	ws := workset.Read(env.RecordDirectory, ev.ProjectID, ev.Checkout)
	branch, commit := workset.Head(ev.Checkout)
	if ws.Stale(branch, commit, env.Now) {
		_ = workset.Request(env.RecordDirectory, ev.ProjectID, ev.Checkout)
	}
	if !ws.Usable(branch) {
		return nil
	}
	return ws
}
