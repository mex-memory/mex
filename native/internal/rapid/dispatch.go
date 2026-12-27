package rapid

import (
	"os"
	"path/filepath"
	"time"

	"github.com/mex-memory/mex/native/internal/adapter"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/meters"
	"github.com/mex-memory/mex/native/internal/startup"
)

// Context belongs to one request. The worker publishes the fields from
// Handled onward by sending its snapshot. Readers must await that send.
// The buffered Reporter supplies the backend deadline callback on handoff.
type Context struct {
	Guard    *Guard
	Slow     chan struct{}
	Reporter chan Note
	Handled  bool
	Late     bool
	Delegate chan struct{}
	Failure  any
	Reply    []byte
	Flush    map[meters.Key]int
}

// Begin arms the same deadline for an already available request as main
// would arm for synchronous input. Only one guard may own its reply.
func Begin(agent, event string, started time.Time, profile adapter.Profile) *Context {
	a := &Context{Delegate: make(chan struct{}), Slow: make(chan struct{}), Reporter: make(chan Note, 1)}
	resolver := func() string {
		mex := startup.Home(os.Getenv)
		if st, err := os.Stat(mex); err != nil || !st.IsDir() {
			return ""
		}
		return startup.Directory(mex, func() (meters.Location, bool) { return startup.UsageLocation(mex, os.Getenv) })
	}
	a.Guard = Arm(Config{Slow: a.Slow, Note: func(d, agent, event, step string, activity *Activity) {
		(<-a.Reporter)(d, agent, event, step, activity)
	}, Exit: os.Exit, Budget: hookGiveUp(agent, event), SlowMark: SlowHookMarkAfter}, agent, event, started, os.Stdout, profile.EmptyReply(event), resolver, nil)
	a.Guard.at("read")
	return a
}

// Process completes only a main-session read intent with no applicable
// guidance, capture rows or post-reply work. Other requests retain their
// snapshot for the normal handler. A non-nil Flush resumes accounting in
// that handler without repeating the heartbeat or the append.
func (a *Context) Process(profile adapter.Profile, p startup.Snapshot, started time.Time, now func() time.Time) {
	defer func() { a.Failure = recover() }()
	if !p.OK || !p.Ready || !p.Consent || !p.Capture || p.Paused || !p.HasControls || p.Global.Off || p.Global.LedgerHoldout != "" || Enabled(p.Global, os.Getenv) {
		return
	}
	ev := p.Parsed
	if !a.Eligible(ev) {
		return
	}
	select {
	case <-a.Slow:
		return
	default:
	}
	t := now()
	if p.Directory == "" || p.Checkout.Where(t) != startup.SwitchedOn || p.Checkout.State != "on" {
		return
	}
	ev.ProjectID, ev.Checkout = p.Checkout.ProjectID, p.Checkout.Root
	g := a.Guard
	g.at("controls")
	g.at("parse")
	g.at("checkout")
	g.setDirectory(p.Directory)
	home := startup.Home(os.Getenv)
	// Validation has no side effects. Overlap it with the heartbeat only
	// after every participation and capture control has passed.
	type validation struct {
		safe    bool
		failure any
	}
	var approved chan validation
	if p.Track {
		approved = make(chan validation, 1)
		go func() {
			ok := false
			defer func() { approved <- validation{ok, recover()} }()
			ok = meters.Safe(p.Usage)
		}()
	}
	Beat(filepath.Join(home, "heartbeats", SafeName(ev.Agent)), ev.Agent, ev.SessionID, ev.Cwd, false, t, nil)
	// This early route is limited to main-session pre-read intent. Capture
	// rows, filtering, continuity and pairing consume completed reads instead.
	g.at("capture")
	g.at("changes")
	g.at("delivery")
	out, _ := profile.Render(ev, contract.Reply{})
	a.Handled = true
	a.Reply = out
	a.Late = time.Since(started) >= g.cfg.Budget
	if p.Track {
		elapsed := time.Since(started)
		checked := <-approved
		if checked.failure != nil {
			panic(checked.failure)
		}
		if checked.safe {
			a.Flush, _ = meters.Start(p.Usage, time.Now().UTC().Format("2006-01-02"), ev.Agent, false, false, elapsed.Milliseconds())
		}
	}
	if a.Late {
		return
	}
	if a.Flush == nil {
		g.at("reply")
		g.reply(os.Stdout, out)
	}
}

// Eligible checks event shape only. Process still checks participation,
// capture, levers, holdouts, the deadline and the checkout before effects.
func (a *Context) Eligible(ev contract.Event) bool {
	if ev.Kind != contract.PreTool || ev.Tool == nil || ev.Tool.Name != contract.ToolRead || ev.Tool.Output != nil || ev.Tool.Input.Path == "" || len(ev.Batch) != 0 || ev.Prompt != nil || ev.AgentID != "" || ev.SessionID == "" || ev.Agent != "claude-code" || os.Getenv("MEX_HOOK_RECORD") != "" {
		return false
	}
	return true
}

// Parsed releases engine initialization as soon as the event needs it.
func (a *Context) Parsed(ev contract.Event) {
	if !a.Eligible(ev) {
		close(a.Delegate)
	}
}
