// Package delivery owns context admission: one controller per context epoch
// decides what the agent gets and when. It is silent by default; a note goes
// out only when its moment comes, every hard gate passes and its verdict
// allows it, and the ledger records it in the same transaction that admits it.
package delivery

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/brief"
	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/delivery/rank"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/crossing"
	"github.com/mex-memory/mex/native/internal/gitstate"
	"github.com/mex-memory/mex/native/internal/safefile"
	"github.com/mex-memory/mex/native/record"
)

type Environment struct {
	// StartBudget replaces the start brief's budget for its optional part.
	// Zero is the production budget. Tests that check what a brief holds,
	// not how fast it is, set it so a busy machine can't change the answer.
	StartBudget           time.Duration
	BudgetPercent         int // explicit offline replay only; ordinary hooks leave zero
	fileIndexes           *fileIndexCache
	policy                *policyCache
	Home, RecordDirectory string
	Now                   time.Time
	AgentHome             string
	MeasureActivity       func() time.Duration
	Scorer                string // environment override, resolved without I/O
	Surfaces              string // all-surface state or JSON map, test override
	Offline               bool
	CaptureDisabled       bool
	Notices               bool // adapter supports person-facing output on this event
	SurfaceNotice         func(string)
	SessionActivity       func(epoch int, events []record.SessionEvent, personText string)
	// NoContext: the agent's profile has no channel to the model for this
	// event, so moments must not be sent or recorded as given.
	NoContext bool
	// CanDeny is set when this host's pre-tool hook can stop the call.
	// Hand-in uses it to stop a commit once. Stop never does. A host that
	// cannot deny still gets the reminder as context.
	CanDeny     bool
	Aids        string // MEX_DELIVERY_ALIASES override: on or off, no I/O
	Trace       func(string, time.Duration)
	KeepSession func(agent, sessionID string) bool
	// Resolve finds the registered checkout of a touched path; nil means
	// every tool uses the event's own checkout.
	Resolve Resolver
	// Changed holds session edits for signature and test cards.
	Changed        ChangedLines
	StopEdits      []StopEdit
	StopCaptureGap time.Time
	// HostExit looks up a command's exit code in the host's own transcript,
	// by the call id its hook gave and the time its row was journaled. Codex
	// hooks don't carry the code. It is asked only for a command a check
	// needs; false means unknown.
	HostExit func(callID, at string) (int, bool)
	// SubagentRows are the session's subagents' commands and edits. They
	// never enter the journal; the main agent's Stop checks them as its own.
	SubagentRows []SubagentRow
	// KeepStopRecord transfers the checks' connection to the Stop outbox.
	KeepStopRecord     func(*record.Hooks)
	ShellMtimes        map[string]int64
	RecordShellChanges func(ChangedLines, map[string]int64)
	// Worktree is the hook's one git snapshot, shared with capture.
	// Nil reads on its own. Tests leave it nil and stub snapshotWorktree.
	Worktree *capture.Share
	// Fail records an error from a feature that still lets the agent continue.
	Fail         func(feature string, err error)
	shellChanges ChangedLines
	shellHunks   map[string]shellHunk
}

// EpochBudget uses conservative window anchors. An absent or unknown model
// gets the 200k default; an explicit 1m model variant gets the larger anchor.
// Keep model/window selection isolated for future profile capability tables.
func EpochBudget(model string, subagent bool) int {
	if subagent {
		return 600
	}
	if strings.Contains(strings.ToLower(model), "[1m]") {
		return 3000
	}
	return 2000
}

// FeatureFault is nil except in tests. A non-nil error makes the speed bump
// or the stop checks record it and do nothing, which is how a real failure
// inside them already behaves.
var FeatureFault func(feature string) error

func (env Environment) fail(feature string, err error) {
	if err != nil && env.Fail != nil {
		env.Fail(feature, err)
	}
}

func (env Environment) fault(feature string) bool {
	if FeatureFault == nil {
		return false
	}
	err := FeatureFault(feature)
	if err == nil {
		return false
	}
	env.fail(feature, err)
	return true
}

func replayBudget(ev contract.Event, env Environment) int {
	budget := EpochBudget(ev.Model, ev.AgentID != "")
	if env.BudgetPercent > 0 && env.BudgetPercent <= 100 {
		budget = budget * env.BudgetPercent / 100
	}
	return budget
}

// lifecycle maps an event to the epoch change it causes, if any.
func lifecycle(ev contract.Event) (reason string, signal int, ok bool) {
	switch ev.Kind {
	case contract.SessionStart:
		switch ev.Source {
		case "", "startup":
			return "startup", 0, true
		case "resume", "clear", "fork":
			return ev.Source, 0, true
		case "compact":
			return "compact", 1, true
		}
	case contract.PostCompact:
		return "compact", 2, true
	case contract.SubagentStart:
		if ev.AgentID != "" {
			return "subagent", 0, true
		}
	}
	return "", 0, false
}

// momentKind reports whether an event can carry a moment. Claude Code sends
// PostToolUse per call and PostToolBatch once per batch of parallel calls:
// moments go out once per batch, so its PostToolUse delivers nothing (it
// stays for output trimming). Failures arrive on their own event everywhere.
func momentKind(ev contract.Event) bool {
	switch ev.Kind {
	case contract.PostToolBatch, contract.PostToolFailure:
		return true
	case contract.PostTool:
		return ev.Agent != "claude-code"
	case contract.Prompt:
		return ev.Prompt != nil && ev.Prompt.Typed && strings.TrimSpace(ev.Prompt.Text) != "" && !rank.Machine(ev.Prompt.Text)
	}
	return false
}

type group struct {
	project, checkout string
	snap              *entries.Snapshot
	broadLearned      func(*entries.Entry) bool
	cands             []candidate
	firstRel          string
	ranked            []rank.Result
	text              string     // bounded prompt text
	views             []toolView // references only; scoring text is assembled after hard gates
	edits             []string   // files edited in this call that some entry covers
	cards             []answerCard
	cardsConsumed     bool
	reservedUsed      int             // correction tokens already sent in this moment
	deliberate        map[string]bool // rules the agent went past a speed bump for this epoch
	shellEdits        []string        // files a shell command changed against a strong rule or in a procedure's area
}

// maxPromptPointers bounds what a prompt brings: pointers, never full text,
// because text injected mid-session is paid again on every later turn.
const maxPromptPointers = 2

// Handle must be called after checkout, consent and pause resolution. Events
// with no moment, lifecycle or correction work return before SQLite. A bounded
// advisory hint and an existing ledger allow follow-ups without a new candidate.
// With no candidate, covered edit, pending observation, rescue, history notice
// or lifecycle work, the event returns before SQLite.
// PartialError: recording failed, but the reply still carries what the agent
// should get. The hook logs the error and sends the reply.
type PartialError struct{ Err error }

func (e *PartialError) Error() string { return e.Err.Error() }
func (e *PartialError) Unwrap() error { return e.Err }

func Handle(ev contract.Event, env Environment) (reply contract.Reply, hookErr error) {
	// What the start brief's own transaction gave, once it ran.
	var startDecided bool
	var startGiven string
	if ev.Prompt != nil {
		prompt := *ev.Prompt
		prompt.Text = rank.PromptText(prompt.Text)
		ev.Prompt = &prompt
	}
	reason, signal, isLifecycle := lifecycle(ev)
	isMoment := momentKind(ev)
	lateRecovery := ev.Kind == contract.Prompt && ev.Agent == "claude-code" && ev.ProjectID != "" &&
		env.RecordDirectory != "" && capture.CompactionPending(ev, env.RecordDirectory)
	isEnd := ev.Kind == contract.SessionEnd
	if isLifecycle || isEnd || ev.Kind == contract.Prompt && !isMoment {
		rememberFocus(ev, env, nil)
	}
	isSearch := searchEvent(ev)
	isTestRun := len(env.Changed) > 0 && fullTestRun(ev)
	var adviceIDs []string
	if isMoment || ev.Kind == contract.SessionStart || ev.Kind == contract.SubagentStart || (ev.Kind == contract.Stop && ev.Agent == "claude-code") {
		adviceIDs = record.AdviceIDs(env.RecordDirectory, ev.Checkout)
	}
	if isEnd {
		if _, err := os.Stat(filepath.Join(env.RecordDirectory, "hooks.db")); err != nil {
			return contract.Reply{}, nil
		}
	}
	if !isLifecycle && !isMoment && !isSearch && !isTestRun && !isEnd && !lateRecovery && len(adviceIDs) == 0 {
		return contract.Reply{}, nil
	}
	if ev.SessionID == "" || env.RecordDirectory == "" {
		return contract.Reply{}, nil
	}
	if env.Now.IsZero() {
		env.Now = time.Now()
	}
	if isLifecycle && (ev.ProjectID == "" || ev.Checkout == "") {
		isLifecycle = false
	}
	var start brief.Result
	var carries <-chan []capture.Carry
	carryDeadline := time.Now().Add(carryWait)
	if isLifecycle && (reason == "startup" || reason == "clear") {
		carries = startCarries(ev, env)
	}
	if isLifecycle && (reason == "startup" || reason == "clear" || reason == "fork" || reason == "resume") {
		finish := phase(env.Trace, "start-prepare")
		start = prepareStart(ev, env)
		finish()
		// The brief is decided from files before SQLite opens. Recording it is
		// best effort: when hooks.db is busy, out of time or damaged, the
		// person's notes still go out, unrecorded, and so are not claimed as
		// given. Once its own transaction has run, what it gave goes out even
		// if a later step fails. Already loaded native instructions need their
		// retraction in every case.
		newStart := reason != "resume"
		defer func() {
			if hookErr == nil {
				return
			}
			text := ""
			if newStart && record.Unavailable(hookErr) {
				text = startGiven
				if !startDecided && !errors.Is(hookErr, record.ErrOncePresent) {
					text = unrecordedStart(ev, env, start)
				}
			}
			if text != "" {
				reply, hookErr = contract.Reply{Context: text}, &PartialError{Err: hookErr}
			} else if start.NativeStale {
				reply, hookErr = contract.Reply{Context: contract.MarkAs("correction", start.Retractions())}, nil
			}
		}()
	}
	var indexes fileIndexCache
	env.fileIndexes = &indexes
	defer indexes.close()
	var policies policyCache
	env.policy = &policies
	if isMoment && !env.Offline && ev.Kind != contract.Prompt {
		// An unfinished scan records nothing. An edit tool's note in the same
		// batch still goes out: its callers do use the definition, and at worst
		// it lists one the command already updated.
		changes, mtimes, hunks, _ := shellEdits(ev, env)
		env.shellChanges = changes
		env.shellHunks = hunks
		if len(mtimes) > 0 {
			updates := shellLineChanges(ev.Checkout, changes)
			if env.Changed == nil {
				env.Changed = ChangedLines{}
			}
			env.Changed.RecordWorktreeDiff(updates)
			isTestRun = len(env.Changed) > 0 && fullTestRun(ev)
			if env.RecordShellChanges != nil {
				env.RecordShellChanges(updates, mtimes)
			}
		}
	}
	var groups []*group
	var anchors []Anchor
	retirements := entries.Retirements{Directory: env.RecordDirectory}
	defer retirements.Close()
	cards := searchCards(ev, env)
	if isMoment {
		cards = append(cards, graphCards(ev, env)...)
	}
	if isTestRun {
		cards = append(cards, testRunCards(ev, env)...)
	}
	if isMoment {
		if ev.Kind == contract.Prompt && surfaceSetting(env, ev.ProjectID, "prompt-anchor") != "off" {
			anchors = VerifyAnchors(ev, env)
			cards = anchorCard(anchors)
		}
		var vocabulary []answerCard
		var vocabularyOut *[]answerCard
		if ev.Kind == contract.Prompt && surfaceSetting(env, ev.ProjectID, "prompt-vocabulary") != "off" {
			vocabularyOut = &vocabulary
		}
		groups = collect(ev, env, anchors, vocabularyOut, &retirements)
		if ev.Kind == contract.Prompt {
			var kept []*group
			for _, g := range groups {
				var prose []candidate
				for _, c := range g.cands {
					if c.moment == "prompt-arm" {
						if !retirements.Allows(g.project, g.checkout, c.item) {
							continue
						}
						arm := c
						cards = append(cards, answerCard{surface: "prompt-anchor", id: c.item.Entry.ID, arm: &arm})
					} else {
						prose = append(prose, c)
					}
				}
				g.cands = prose
				if len(g.cands) > 0 {
					kept = append(kept, g)
				}
			}
			groups = kept
			cards = append(cards, vocabulary...)
		}
	}
	pending := isMoment && ev.Kind != contract.Prompt && record.SurfacePending(env.RecordDirectory, ev.SessionID, ev.AgentID)
	var stuck *rescue
	var history []historyNotice
	if isMoment && ev.Kind != contract.Prompt {
		stuck = findRescue(ev, env)
		history = findHistory(ev, env)
	}
	// The agent's profile says text on this event can't reach the model
	// (Cursor's and Copilot's prompt hooks, Antigravity's and Kiro's tool
	// results). Nothing is sent, so nothing is recorded as given, and each
	// entry stays due for a moment the agent can receive. Edits are still
	// noted, and a prompt still arms entries for the first read of the files
	// it names: an armed entry is held back now, not given.
	if env.NoContext && !isLifecycle {
		stuck, history = nil, nil
		var armed []answerCard
		for _, c := range cards {
			if c.arm != nil {
				armed = append(armed, c)
			}
		}
		cards = armed
		for _, g := range groups {
			g.cands = nil
		}
	}
	if !isLifecycle && !isEnd && !lateRecovery && len(groups) == 0 && len(cards) == 0 && len(adviceIDs) == 0 && !pending && stuck == nil && len(history) == 0 {
		return contract.Reply{}, nil
	}
	// A call that delivers nothing only adds evidence to open acted windows:
	// log it and leave SQLite closed. The next transaction settles the log.
	if pending && !isLifecycle && !isEnd && len(groups) == 0 && len(cards) == 0 && len(adviceIDs) == 0 && stuck == nil && len(history) == 0 && !env.Offline {
		if err := record.AppendSurfaceObservations(env.RecordDirectory, ev.SessionID, ev.AgentID, surfaceTools(ev, env)); err == nil {
			return contract.Reply{}, nil
		}
	}
	// Any transaction settles logged calls first, in order, before this
	// event's own, so lifecycle changes and deliveries see them.
	hintDir := (isMoment && ev.Kind != contract.Prompt) || isLifecycle || isEnd
	var logged []record.SurfaceTool
	restoreLog := func() {}
	if hintDir && record.SurfacePending(env.RecordDirectory, ev.SessionID, ev.AgentID) {
		logged, restoreLog = record.TakeSurfaceObservations(env.RecordDirectory, ev.SessionID, ev.AgentID)
	}

	for _, name := range []string{"hooks.db", "hooks.db-wal", "hooks.db-shm"} {
		if !safefile.Regular(filepath.Join(env.RecordDirectory, name)) {
			restoreLog()
			return contract.Reply{}, errors.New("redirected hooks database")
		}
	}
	finish := phase(env.Trace, "record-open")
	h, err := record.OpenHooks(record.Location{Directory: env.RecordDirectory, Hooks: filepath.Join(env.RecordDirectory, "hooks.db")})
	finish()
	if err != nil {
		restoreLog()
		return contract.Reply{}, fmt.Errorf("record-open: %w", err)
	}
	h.Trace = env.Trace
	defer h.Close()
	var notices []string
	collectNotices := func(items []string) {
		if env.SurfaceNotice == nil {
			notices = append(notices, items...)
			return
		}
		for _, id := range items {
			env.SurfaceNotice(id)
		}
	}
	// A start may first settle earlier observations or refresh the
	// working-set gate. Even a failure there must honor the prior brief.
	once := ""
	if reason == "startup" && start.Text != "" {
		once = startMarker
	}
	if pending || len(logged) > 0 {
		req := baseRequest(ev, env, ev.ProjectID, ev.Checkout)
		req.OnceEntry = once
		req.SurfaceTools = logged
		if pending {
			req.SurfaceTools = append(req.SurfaceTools, surfaceTools(ev, env)...)
		}
		req.Notify = env.Notices
		req.DeferNotice = env.SurfaceNotice != nil
		res, observeErr := h.CheckAndMark(req)
		if observeErr != nil {
			restoreLog()
			err = observeErr
			return contract.Reply{}, err
		}
		collectNotices(res.Notices)
	}

	var blocks []string
	if isLifecycle || isEnd {
		req := baseRequest(ev, env, ev.ProjectID, ev.Checkout)
		req.Reason, req.CompactSignal = reason, signal
		req.OnceEntry = once
		req.EndEpoch = isEnd
		req.Notify = env.Notices
		req.DeferNotice = env.SurfaceNotice != nil
		req.Budget = replayBudget(ev, env)
		if ev.Model == "" && ev.AgentID == "" && env.BudgetPercent == 0 {
			req.Budget = 0 // keep the known window across signals without model metadata
		}
		// Commit an ordinary start and its brief together. With two brief
		// choices, let the lifecycle commit republish any missing gate
		// markers before startArms chooses the working set or the folder.
		var renderStart func([]record.Receipt) string
		if once != "" && start.Folder == nil {
			renderStart = attachStart(&req, ev, env, start)
		}
		res, err := h.CheckAndMark(req)
		if err != nil {
			return contract.Reply{}, err
		}
		collectNotices(res.Notices)
		if isEnd {
			if env.SurfaceNotice != nil {
				return contract.Reply{}, nil
			}
			return contract.Reply{PersonLine: strings.Join(res.Notices, " ")}, nil
		}
		if ev.Agent == "claude-code" && ev.Kind == contract.PostCompact {
			checkCompaction(h, ev, env, res.Epoch.Number)
		}
		finishBlock := phase(env.Trace, "lifecycle-block")
		var text string
		if renderStart != nil {
			text = renderStart(res.Receipts)
		} else {
			text, err = lifecycleBlock(h, ev, env, reason, signal, res.Epoch, start)
		}
		finishBlock()
		if err != nil {
			return contract.Reply{}, err
		}
		if reason == "startup" || reason == "clear" || reason == "fork" {
			startDecided, startGiven = true, text
		}
		if reason == "resume" && start.NativeStale {
			blocks = append(blocks, start.Retractions())
		}
		if text != "" {
			blocks = append(blocks, text)
		}
		// A new session, not a resume, a fork or a compaction.
		if reason == "startup" || reason == "clear" {
			finishCarry := phase(env.Trace, "start-carries")
			blocks = append(blocks, carryBlocks(h, ev, env, carries, carryDeadline)...)
			finishCarry()
		}
	}
	if lateRecovery {
		if epoch, ok, err := h.CurrentEpoch(ev.SessionID, ev.AgentID); err == nil && ok {
			if text := checkedRecovery(h, ev, env, epoch.Number); text != "" {
				blocks = append(blocks, text)
			}
		}
	}

	if isMoment && ev.Kind != contract.Prompt {
		cards = attachSymbolCards(groups, ev.Checkout, cards)
	}
	adviceHandled := false
	for _, g := range groups {
		if g.snap == nil {
			if err := noteCompactionEdits(h, ev, g); err != nil {
				return contract.Reply{}, err
			}
			continue
		}
		if ev.Kind == contract.Prompt && g.project == ev.ProjectID && g.checkout == ev.Checkout {
			g.cards = cards
		}
		finish := phase(env.Trace, "record-observations")
		obs, err := holdbackObservations(h, ev, g)
		if err != nil {
			return contract.Reply{}, fmt.Errorf("record-holdbacks: %w", err)
		}
		previous, err := h.Intent(ev.SessionID, ev.AgentID)
		if err != nil {
			return contract.Reply{}, fmt.Errorf("record-intent: %w", err)
		}
		probes, touches, err := deliveredObservations(h, ev, g)
		if err != nil {
			return contract.Reply{}, fmt.Errorf("record-probes: %w", err)
		}
		commands, failed := commandObservations(g)
		if hasEdit(g.views) {
			if e, _, err := h.CurrentEpoch(ev.SessionID, ev.AgentID); err == nil {
				g.deliberate = Deliberate(env.RecordDirectory, ev, e.Number)
			}
		}
		if len(commands) > 0 || len(obs) > 0 || len(probes) > 0 || len(touches) > 0 || observeIntent(previous, ev, g) != previous {
			req := baseRequest(ev, env, g.project, g.checkout)
			req.Observations = obs
			req.Probes, req.Touches = probes, touches
			req.Intent = observeIntent(previous, ev, g)
			req.Commands, req.FailedCommand = commands, failed
			if _, err = h.CheckAndMark(req); err != nil {
				return contract.Reply{}, err
			}
		}
		if err := noteCompactionEdits(h, ev, g); err != nil {
			return contract.Reply{}, err
		}
		if err := releaseHeldRules(h, ev, g); err != nil {
			return contract.Reply{}, fmt.Errorf("record-holdbacks: %w", err)
		}
		finish()
		if len(adviceIDs) > 0 && !adviceHandled && g.checkout == ev.Checkout {
			adviceHandled = true
			block, err := adviceBlock(h, ev, env, adviceIDs)
			if err != nil {
				return contract.Reply{}, err
			}
			g.reservedUsed = block.tokens
			if block.text != "" {
				blocks = append(blocks, block.text)
			}
		}
		if len(g.cands) == 0 {
			continue
		}
		text, err := deliver(h, ev, env, g, &retirements)
		if g.cardsConsumed {
			cards = withoutCards(cards, g.cards)
		}
		if err != nil {
			return contract.Reply{}, err
		}
		if text != "" {
			blocks = append(blocks, text)
		}
	}
	if text, err := deliverCards(h, ev, env, cards); err != nil {
		return contract.Reply{}, err
	} else if text != "" {
		blocks = append(blocks, text)
	}
	if len(adviceIDs) > 0 && !adviceHandled {
		block, err := adviceBlock(h, ev, env, adviceIDs)
		if err != nil {
			return contract.Reply{}, err
		}
		if block.text != "" {
			blocks = append(blocks, block.text)
		}
	}
	if stuck != nil {
		text, err := deliverRescue(h, ev, env, stuck)
		if err != nil {
			return contract.Reply{}, err
		}
		if text != "" {
			blocks = append(blocks, text)
		}
	}
	if len(history) > 0 {
		text, err := deliverHistory(h, ev, env, history)
		if err != nil {
			return contract.Reply{}, err
		}
		if text != "" {
			blocks = append(blocks, text)
		}
	}
	return contract.Reply{Context: strings.Join(blocks, "\n\n"), PersonLine: strings.Join(notices, " ")}, nil
}

func noteCompactionEdits(h *record.Hooks, ev contract.Event, g *group) error {
	if len(g.edits) == 0 {
		return nil
	}
	session := record.Session{SessionID: ev.SessionID, Agent: ev.Agent, ProjectID: g.project, Checkout: g.checkout}
	return h.NoteEdits(session, ev.AgentID, g.edits)
}

func baseRequest(ev contract.Event, env Environment, project, checkout string) record.DeliveryRequest {
	at, ref, _ := gitstate.ReadWithRef(checkout)
	req := record.DeliveryRequest{
		Lanes:   true,
		Session: record.Session{SessionID: ev.SessionID, Agent: ev.Agent, ProjectID: project, Checkout: checkout},
		AgentID: ev.AgentID,
		Branch:  at.Branch, Head: at.Head,
		Now:         env.Now,
		KeepSession: env.KeepSession,
		SurfaceMode: func(surface string) string { return surfaceSetting(env, project, surface) },
		Offline:     env.Offline,
	}
	if project == ev.ProjectID && checkout == ev.Checkout {
		if ev.Kind == contract.SessionStart && ev.AgentID == "" && env.AgentHome != "" {
			req.Profile = &record.SessionProfile{Branch: strings.TrimPrefix(ref, "refs/heads/"), AgentHome: env.AgentHome}
		}
		req.MeasureActivity = env.MeasureActivity
	}
	return req
}

// collect finds candidates per checkout. Snapshots load once per checkout per
// call, and the hint policy opens the record only when a listed hint matches.
func collect(ev contract.Event, env Environment, anchors []Anchor, vocabulary *[]answerCard, retirements *entries.Retirements) []*group {
	hintExpiry := hintPolicy{directory: env.RecordDirectory}
	defer hintExpiry.close()
	byCheckout := map[string]*group{}
	var order []*group
	get := func(project, checkout string) *group {
		if project == "" || checkout == "" {
			return nil
		}
		key := project + "\n" + checkout
		if g, ok := byCheckout[key]; ok {
			return g
		}
		g := &group{project: project, checkout: checkout}
		finish := phase(env.Trace, "snapshot-load")
		if snap, err := entries.LoadLight(env.RecordDirectory, env.Home, project, checkout); err == nil && len(snap.Items) > 0 {
			g.snap = &snap
			g.broadLearned = entries.CheckoutBroadLearned(env.RecordDirectory, project, checkout)
		}
		finish()
		byCheckout[key] = g
		order = append(order, g)
		return g
	}
	var focus readFocus
	loadedFocus := false
	if ev.Kind == contract.Prompt {
		g := get(ev.ProjectID, ev.Checkout)
		if g != nil {
			rememberFocus(ev, env, g.snap, anchors...)
		}
		if g != nil && g.snap != nil {
			gate := hintGate(&hintExpiry, g.project, ev.Agent, env.Now)
			finish := phase(env.Trace, "prompt-index")
			ix, snapshot, err := entries.PromptIndex(env.RecordDirectory, env.Home, g.project, g.checkout, *g.snap, aidsSetting(env))
			finish()
			if err == nil {
				g.snap = &snapshot
				g.cands = promptMoments(ev.Prompt.Text, g.snap)
				byID := map[string]*entries.Item{}
				for i := range g.snap.Items {
					it := &g.snap.Items[i]
					if it.NeedsHintGate && !gate(it) {
						continue
					}
					byID[it.Entry.ID] = it
				}
				finish = phase(env.Trace, "prompt-rank")
				g.ranked = ix.Rank(boundedText(ev.Prompt.Text, 65536))
				finish()
				possible := false
				for i := range g.ranked {
					if len(rank.Select(g.ranked[i:], rank.DefaultGate())) > 0 {
						possible = true
						break
					}
				}
				if possible {
					for _, r := range g.ranked {
						if it := byID[r.ID]; it != nil && !it.Entry.Learned() {
							g.cands = append(g.cands, candidate{item: it, moment: momentPrompt, tier: tierPrompt, pointer: true})
						}
					}
				}
			}
			g.text = boundedText(ev.Prompt.Text, 64*1024)
			g.cands = append(g.cands, armAnchors(anchors, g.snap)...)
			if vocabulary != nil {
				// Vocabulary pointers bypass the delivery packer, so check their
				// source entries before handing the cards to the renderer.
				pointers := vocabularyPointers(ev, env, g.snap, gate)
				for _, p := range pointers {
					for i := range g.snap.Items {
						it := &g.snap.Items[i]
						if it.Entry.ID == p.entry && retirements.Allows(g.project, g.checkout, it) {
							*vocabulary = append(*vocabulary, p.card)
							break
						}
					}
				}
			}
		}
	} else {
		hintGates := map[string]func(*entries.Item) bool{}
		noise := noiseReader{directory: env.RecordDirectory}
		defer noise.close()
		var editClock time.Time
		if !env.CaptureDisabled {
			editClock = env.Now
		}
		vs := viewsAt(ev, env.Resolve, editClock)
		vs = append(vs, shellDiffViews(ev, env, vs)...)
		for _, v := range vs {
			if v.blind {
				if h, ok := env.shellHunks[v.rel]; ok {
					v.added, v.removed = h.added, h.removed
				}
			}
			g := get(v.project, v.checkout)
			if g == nil {
				continue
			}
			if isEdit(v) && ((ev.Agent == "claude-code" && ev.Kind == contract.PostToolBatch &&
				v.output != nil && v.output.OK) || (g.snap != nil && covered(g.snap, v.rel))) {
				g.edits = append(g.edits, v.rel)
			}
			if g.snap == nil {
				continue
			}
			gate := hintGates[g.project]
			if gate == nil {
				gate = hintGate(&hintExpiry, g.project, ev.Agent, env.Now)
				hintGates[g.project] = gate
			}
			if v.name == contract.ToolRead && v.checkout == ev.Checkout && v.project == ev.ProjectID && !v.subagent {
				if ev.Agent == "codex" && ev.Kind == contract.PostTool && v.unconfirmedShell && confirmedTrialRead(v, g.snap) {
					v.unconfirmedShell = false
				}
				if !loadedFocus {
					focus = loadFocus(ev, env, g.snap)
					loadedFocus = true
				}
				v.focus = focus
			}
			g.views = append(g.views, v)
			found := moments(v, g.snap, gate, noise.suppressed, g.broadLearned)
			if len(found) > 0 && g.firstRel == "" {
				g.firstRel = v.rel
			}
			g.cands = append(g.cands, found...)
			if caught := shellCaught(v, env, g.snap); len(caught) > 0 {
				g.cands = append(g.cands, caught...)
				for _, c := range caught {
					g.shellEdits = append(g.shellEdits, c.rel)
				}
			}
			if procs := shellProcedures(v, env, g.snap, g.broadLearned); len(procs) > 0 {
				g.cands = append(g.cands, procs...)
				for _, c := range procs {
					g.shellEdits = append(g.shellEdits, c.rel)
				}
			}
			// The new bytes were not in the command, so the speed bump could
			// not see them. The diff of what the file now contains is checked
			// once, with the same rule as an edit.
			if v.blind && v.added != "" && v.output != nil && v.output.OK {
				broad := g.broadLearned
				if broad == nil {
					broad = func(*entries.Entry) bool { return false }
				}
				seen := map[string]bool{}
				for _, c := range g.cands {
					seen[c.item.Entry.ID] = true
				}
				for _, m := range matchEdit(g.snap, v.rel, v.added, v.removed, broad) {
					if seen[m.item.Entry.ID] {
						continue
					}
					seen[m.item.Entry.ID] = true
					g.cands = append(g.cands, candidate{item: m.item, moment: momentEdit, tier: tierPattern, exempt: true, rel: v.rel})
					g.shellEdits = append(g.shellEdits, v.rel)
					// The speed bump never saw this text, so this is not a
					// knowing cross. The hold uses the pre-image saved before
					// the command. No pre-image, no note: the new bytes are
					// not a baseline.
					if v.command != "" && ev.SessionID != "" && m.item != nil && m.item.Entry != nil {
						_ = crossing.NoteFromBaseline(env.RecordDirectory, v.checkout, ev.SessionID, v.command, m.item.Entry.ID, v.rel)
					}
				}
			}
		}
	}
	for _, g := range order {
		monitorGroup(env, g)
	}
	// Before the surface filter, so an ordinary rule still follows the same off switch.
	noteVerifiedScopedReads(ev, env, order, focus, loadedFocus)
	var out []*group
	_, ledgerErr := os.Stat(filepath.Join(env.RecordDirectory, "hooks.db"))
	for _, g := range order {
		if len(g.cands) > 0 {
			kept := g.cands[:0]
			edited := hasEdit(g.views)
			done := map[string]bool{}
			for _, c := range g.cands {
				if c.noticeDone {
					done[c.item.Entry.ID] = true
				}
			}
			for _, c := range g.cands {
				if !c.noticeDone && c.item.Entry.PackageNotice() && (edited || done[c.item.Entry.ID]) {
					continue
				}
				if surfaceSetting(env, g.project, record.SurfaceForMoment(c.moment)) != "off" {
					kept = append(kept, c)
				}
			}
			g.cands = kept
		}
		if len(g.cands) > 0 || len(g.edits) > 0 || (ledgerErr == nil && g.snap != nil && len(g.views) > 0 && (hasAdviceEffects(g.views) || anchorRead(g.views, ev, env))) {
			out = append(out, g)
		}
	}
	return out
}

func hasEdit(vs []toolView) bool {
	for _, v := range vs {
		if isEdit(v) {
			return true
		}
	}
	return false
}

func isEdit(v toolView) bool {
	return v.rel != "" && (v.name == contract.ToolEdit || v.name == contract.ToolWrite || v.name == contract.ToolPatch) && (v.output == nil || v.output.OK)
}

// covered reports whether any entry's scope covers a path: only such edits
// matter to the recovery block, so only they are written down.
func covered(snap *entries.Snapshot, rel string) bool {
	for i := range snap.Items {
		if inScope(&snap.Items[i], rel) {
			return true
		}
	}
	return false
}

// deliver runs the hard gates that need storage, the verdict table, packing
// and the ledger for one checkout, and renders what the ledger gave.
func deliver(h *record.Hooks, ev contract.Event, env Environment, g *group, retirements *entries.Retirements) (string, error) {
	verdicts := map[string]string{}
	verdictOf := func(id string) string {
		if v, ok := verdicts[id]; ok {
			return v
		}
		v, ok, err := h.VerdictOf(g.project, g.checkout, id)
		out := unknown
		if err == nil && ok {
			out = v.Verdict
		}
		verdicts[id] = out
		return out
	}
	// Dedupe before the cut: what this epoch already has never takes a slot,
	// and a repeat moment never loads text. Broken entries stay so they can
	// bring their correction.
	present, err := h.Presence(ev.SessionID, ev.AgentID, g.project, g.checkout)
	if err != nil {
		return "", fmt.Errorf("record-presence: %w", err)
	}
	corrected := map[string]bool{}
	if len(present) > 0 {
		epoch, found, err := h.CurrentEpoch(ev.SessionID, ev.AgentID)
		if err != nil {
			return "", err
		}
		if found {
			corrected, err = h.CorrectedAdvice(ev.SessionID, ev.AgentID, g.project, g.checkout, epoch.Number)
			if err != nil {
				return "", err
			}
		}
	}
	finishState := phase(env.Trace, "selection-state")
	fresh := g.cands[:0:0]
	var onBranch blockState
	for _, c := range g.cands {
		if c.tier != tierPrompt && !retirements.Allows(g.project, g.checkout, c.item) {
			continue
		}
		id := c.item.Entry.ID
		carried := present[id]
		if c.item.Entry.RecentDecision() && (len(carried) != 0 || ev.AgentID != "") {
			continue
		}
		if len(carried) == 0 || verdictOf(id) == broken {
			fresh = append(fresh, c)
			continue
		}
		// Claude Code: a rewind can drop the block that carried it.
		if ev.Agent == "claude-code" && ev.Transcript != "" {
			if onBranch == nil {
				onBranch = transcriptBlocks(env.RecordDirectory, ev.Transcript)
			}
			gone := true
			for _, b := range carried {
				if active, known := onBranch(b); !known || active {
					gone = false
					break
				}
			}
			if gone {
				c.resend = true
				fresh = append(fresh, c)
				continue
			}
		}
		c.control = true
		fresh = append(fresh, c)
	}
	finishState()
	g.cands = fresh
	if len(g.cands) == 0 {
		if env.Trace != nil {
			env.Trace("selection-empty", 0)
		}
		return "", nil
	}
	opts := brief.Options{Checkout: g.checkout, MexHome: env.Home, ProjectID: g.project, Agent: ev.Agent, RecordDirectory: env.RecordDirectory, SessionID: ev.SessionID, AgentID: ev.AgentID, NativeCwd: ev.Cwd, Verdicts: h}
	finishCoverage := phase(env.Trace, "selection-coverage")
	cov := loadCoverage(ev.Agent, g.checkout, g.firstRel, opts)
	pathCoverage := map[string]coverage{g.firstRel: cov}
	var ruleFiles []record.DeliveryCandidate
	coveredIDs := map[string]bool{}
	senv := &shapeEnv{recordDirectory: env.RecordDirectory, project: g.project, checkout: g.checkout, hooks: h, views: g.views}
	defer senv.close()
	// Strongest moment per entry, then the verdict decides the form.
	best := map[string]candidate{}
	var ids []string
	for _, c := range g.cands {
		id := c.item.Entry.ID
		if c.moment == momentAnchor && c.item.Entry.Learned() {
			byPath, ok := pathCoverage[c.rel]
			if !ok {
				byPath = loadCoverage(ev.Agent, g.checkout, c.rel, opts)
				pathCoverage[c.rel] = byPath
			}
			if byPath.covers(c.item) {
				if !coveredIDs[id] {
					ruleFiles = append(ruleFiles, ruleFileReceipt(id, c.item.Entry.Kind, c.item.Level))
					coveredIDs[id] = true
				}
				continue
			}
		} else if cov.covers(c.item) {
			continue
		}
		old, ok := best[id]
		if !ok {
			ids = append(ids, id)
		}
		if !ok || c.tier < old.tier || (c.reserve && !old.reserve) {
			best[id] = c
		}
	}
	finishCoverage()
	if len(ruleFiles) > 0 {
		req := baseRequest(ev, env, g.project, g.checkout)
		req.Candidates = ruleFiles
		_, _ = h.CheckAndMark(req)
	}
	if len(ids) == 0 {
		return "", nil
	}
	// Rank unseen, natively uncovered items. IDF is over the gated snapshot;
	// an item already carried never consumes the gate's two available slots.
	if ev.Kind == contract.Prompt {
		ranked := g.ranked
		filtered := make([]rank.Result, 0, len(ranked))
		for _, r := range ranked {
			if _, ok := best[r.ID]; ok {
				filtered = append(filtered, r)
			}
		}
		allowed := map[string]bool{}
		for _, r := range rank.Select(filtered, rank.DefaultGate()) {
			allowed[r.ID] = true
		}
		var kept []string
		for _, id := range ids {
			c := best[id]
			// Word overlap filters; only an exact anchor sends.
			if c.tier != tierPrompt || (allowed[id] && promptAnchored(c.item, g.text) && retirements.Allows(g.project, g.checkout, c.item)) {
				kept = append(kept, id)
			}
		}
		// At most two pointers per prompt, the most exact first.
		sort.SliceStable(kept, func(i, j int) bool { return best[kept[i]].tier < best[kept[j]].tier })
		if len(kept) > maxPromptPointers {
			kept = kept[:maxPromptPointers]
		}
		ids = kept
		if len(ids) == 0 {
			return "", nil
		}
	}
	if g.snap.Light {
		finish := phase(env.Trace, "selected-load")
		wanted := map[string]bool{}
		for _, id := range ids {
			wanted[id] = true
		}
		for id := range present {
			if len(wanted) >= 1000 {
				return "", errors.New("prompt presence bound")
			}
			wanted[id] = true
		}
		full, err := entries.Selected(env.Home, g.project, g.checkout, *g.snap, wanted)
		finish()
		if err != nil {
			return "", err
		}
		byID := map[string]*entries.Item{}
		for i := range full.Items {
			byID[full.Items[i].Entry.ID] = &full.Items[i]
		}
		var kept []string
		for _, id := range ids {
			if it := byID[id]; it != nil {
				c := best[id]
				c.item = it
				best[id] = c
				kept = append(kept, id)
			}
		}
		ids = kept
		g.snap = &full
	}
	intent, err := h.Intent(ev.SessionID, ev.AgentID)
	if err != nil {
		return "", err
	}
	var items []shaped
	var corrections []planned
	correctionTokens := 0
	for _, id := range ids {
		s := shape(best[id], verdictOf(id), senv)
		if s.pointer && s.action == "given" && s.oneLine != "" {
			s.full, s.fullTok = s.oneLine, s.lineTok
		}
		if s.action == "given" && s.moment == "prompt-arm" {
			s.action, s.detail = "held-back", "prompt-anchor"
		}
		if s.action == "given" && s.item.Entry.Kind == "rule" && intent == "investigating" && !s.anchorRelease {
			s.action, s.detail = "held-back", "investigating"
		}
		if s.action == "given" && s.item.Entry.Kind == "rule" && intent == "changing" {
			for _, v := range g.views {
				if isEdit(v) && inScope(s.item, v.rel) && g.snap.Patterns().InEdit(v.removed, s.item, "anti") && !g.snap.Patterns().InEdit(v.added, s.item, "anti") {
					s.full = "Current convention: " + s.oneLine
					s.oneLine = s.full
					s.fullTok = entries.EstimateTokens(s.full)
					s.lineTok = s.fullTok
					break
				}
			}
		}
		items = append(items, s)
		if s.action == "withheld" && s.verdict == broken && len(present[id]) > 0 && !corrected[id] {
			// Sent only if this entry was given earlier in the epoch; the
			// ledger decides under its lock.
			text, err := currentCorrection(h, ev, g, id)
			if err != nil {
				return "", err
			}
			cost := entries.EstimateTokens(text) + 8
			if correctionTokens+cost <= reservedLane-g.reservedUsed {
				corrections = append(corrections, planned{shaped: s, text: text, form: "one-line", tokens: cost, correction: true})
				correctionTokens += cost
			}
		}
	}
	byID := map[string]*entries.Item{}
	for i := range g.snap.Items {
		byID[g.snap.Items[i].Entry.ID] = &g.snap.Items[i]
	}
	companion := func(id string) *shaped {
		it := byID[id]
		if it == nil || it.Entry.Learned() || cov.covers(it) || !retirements.Allows(g.project, g.checkout, it) {
			return nil
		}
		s := shape(candidate{item: it, moment: "companion", tier: tierFolder}, verdictOf(id), senv)
		return &s
	}
	name := scorerSetting(env, g.project)
	var missed map[string]int
	needsMisses := false
	for _, s := range items {
		if len(triggers(s.item, "anti")) > 0 {
			needsMisses = true
			break
		}
	}
	if name == "risk" && needsMisses {
		var err error
		missed, err = h.MissedCounts(g.project, g.checkout)
		if err != nil {
			return "", err
		}
	}
	query := g.text
	if name == "bm25" || name == "risk" {
		if name == "risk" {
			query = ""
		}
		for _, v := range g.views {
			if name == "risk" && (v.name != contract.ToolRead || v.output == nil) {
				continue
			}
			if len(query) >= 65536 {
				break
			}
			text := viewText(v)
			if name == "risk" {
				text = boundedText(v.output.Text, 65536)
			}
			query += boundedText(" "+text, 65536-len(query))
		}
	}
	var scorer Scorer
	if name == "bm25" && ev.Kind == contract.Prompt {
		// The prompt ranker already scored these entries with field-weighted
		// BM25 over persisted statistics; reuse it instead of loading every
		// entry's text to rebuild a plain index.
		scores := make(map[string]float64, len(g.ranked))
		for _, r := range g.ranked {
			scores[r.ID] = r.Score
		}
		scorer = bm25Scorer{scores}
	} else {
		scorer = newScorer(name, query, g.snap, items, missed)
	}
	items, conflicts := resolveConflicts(items)
	var known []record.GivenRow
	if len(present) > 0 {
		known, _, err = h.EpochSelected(ev.SessionID, ev.AgentID, g.project, g.checkout, -1, true)
		if err != nil {
			return "", err
		}
	}
	validPrior := func(row record.GivenRow) *entries.Item {
		it := byID[row.EntryID]
		if it == nil {
			return nil
		}
		if !matchesGiven(it, it.Full, row.ContentHash) && !matchesGiven(it, it.OneLine, row.ContentHash) {
			return nil
		}
		return it
	}
	for i := range items {
		if items[i].action == "given" && !items[i].resend {
			duplicate := nativeSimilar(entryClaim(items[i].item.Entry), cov.texts)
			for _, row := range known {
				if it := validPrior(row); it != nil && itemSimilar(items[i].item, it) {
					duplicate = true
					break
				}
			}
			if duplicate {
				items[i].action, items[i].detail = "withheld", "similar"
			}
		}
	}
	budget := replayBudget(ev, env)
	if epoch, ok, err := h.CurrentEpoch(ev.SessionID, ev.AgentID); err == nil && ok {
		budget = epoch.Budget
	}
	plan := append(corrections, packInto(items, companion, reservedLane-g.reservedUsed-correctionTokens, scorer, budget)...)
	req := baseRequest(ev, env, g.project, g.checkout)
	req.Candidates = requestCandidates(plan)
	surfaceTargets(plan, g.views, req.Candidates)
	for i, p := range plan {
		if p.control {
			req.Candidates[i].Action = "control"
		}
	}
	req.Conflicts = conflicts
	comparisons := 0
	req.Similar = func(c record.DeliveryCandidate, rows []record.GivenRow) string {
		it := byID[c.EntryID]
		if it == nil || c.Resend || c.Action == "replaced" {
			return ""
		}
		for _, row := range rows {
			if row.EntryID == c.EntryID {
				continue
			}
			comparisons++
			if comparisons > 10000 {
				return "similar-bound"
			}
			if prior := validPrior(row); prior != nil && itemSimilar(it, prior) {
				return "similar"
			}
		}
		return ""
	}
	admission := admit(plan, scorer)
	req.Admit = func(epoch record.Epoch, c record.DeliveryCandidate) bool {
		for _, card := range g.cards {
			if card.id == c.EntryID {
				return true
			}
		}
		return admission(epoch, c)
	}
	for _, card := range g.cards {
		req.Candidates = append(req.Candidates, cardCandidate(card))
	}
	res, err := h.CheckAndMark(req)
	if err != nil {
		return "", err
	}
	g.cardsConsumed = true
	if len(res.Receipts) == 0 {
		return "", nil
	}
	// Cards first: a card about a symbol carries the notes about it.
	lines, folded := mergedCards(g.cards, plan, res.Receipts)
	rest := plan[:0:0]
	for _, p := range plan {
		if !folded[p.item.Entry.ID] {
			rest = append(rest, p)
		}
	}
	text := render(res.Receipts[0].BlockID, rest, res.Receipts)
	if lines != "" {
		head := "[mex " + res.Receipts[0].BlockID + "]"
		text = head + "\n" + lines + strings.TrimPrefix(text, head)
	}
	return text, nil
}

// releaseHeldRules offers again, at an edit, the rules this epoch held back
// while the agent was only investigating: a rule waits for edit risk, and an
// edit inside its scope is that risk. The rule keeps its exact-match exemption.
func releaseHeldRules(h *record.Hooks, ev contract.Event, g *group) error {
	if len(g.edits) == 0 && len(g.views) == 0 {
		return nil
	}
	rows, err := h.HoldbackEntries(ev.SessionID, ev.AgentID, g.project, g.checkout)
	if err != nil {
		return err
	}
	held := map[string]bool{}
	armed := map[string][]string{}
	armedHashes := map[string]string{}
	observed := map[string]string{}
	for _, r := range rows {
		if r.Detail == noticeObserved {
			observed[r.EntryID] = r.ContentHash
		}
		if r.Detail == "prompt-anchor" {
			armedHashes[r.EntryID] = r.ContentHash
			armed[r.EntryID] = append(armed[r.EntryID], r.Paths...)
		}
		if r.Detail == "investigating" {
			held[r.EntryID] = true
		}
	}
	// An opened notice or an edit ends this opportunity for the same
	// agent, context epoch and entry revision. No source text is recorded.
	if len(observed) > 0 {
		kept := g.cands[:0]
		for _, c := range g.cands {
			if hash := observed[c.item.Entry.ID]; hash == "" || hash != contentHash(c.item.Hash+"\n") {
				kept = append(kept, c)
			}
		}
		g.cands = kept
	}
	if len(held) == 0 && len(armed) == 0 {
		return nil
	}
	offered := map[string]bool{}
	for _, c := range g.cands {
		offered[c.item.Entry.ID] = true
	}
	var bare armedBareRead
	for i := range g.snap.Items {
		it := &g.snap.Items[i]
		for _, v := range g.views {
			// A note this call already offers through its own moment (a pitfall at
			// first read) goes out there; the prompt anchor's arming only adds a
			// moment for notes nothing else would send.
			if offered[it.Entry.ID] {
				break
			}
			if contains(armed[it.Entry.ID], v.rel) && armedHashes[it.Entry.ID] == contentHash(it.Hash+"\n") &&
				(completedTouch(v) || armedExactOrdinaryRule(it, v.rel) && bare.sees(ev, g, v)) {
				g.cands = append(g.cands, candidate{item: it, moment: "anchor-touch", tier: tierFile, rel: v.rel, anchorRelease: true, anchorPaths: []string{v.rel}})
				break
			}
		}
		if !held[it.Entry.ID] || offered[it.Entry.ID] || it.Entry.Kind != "rule" {
			continue
		}
		for _, rel := range g.edits {
			if inScope(it, rel) {
				g.cands = append(g.cands, candidate{item: it, moment: momentEdit, tier: tierPattern, exempt: true, rel: rel})
				offered[it.Entry.ID] = true
				break
			}
		}
	}
	return nil
}
