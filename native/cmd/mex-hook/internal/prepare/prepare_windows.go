// Package prepare coordinates optional hook preparation for the executable.
package prepare

import (
	"os"

	"github.com/mex-memory/mex/native/cmd/mex-hook/internal/pipe"
	"github.com/mex-memory/mex/native/internal/adapter"
	_ "github.com/mex-memory/mex/native/internal/adapter/antigravity" // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/claude"      // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/codex"       // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/copilot"     // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/cursor"      // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/devin"       // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/gemini"      // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/kiro"        // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/opencode"    // registers the profile
	"github.com/mex-memory/mex/native/internal/rapid"
	"github.com/mex-memory/mex/native/internal/startup"
)

// Pending publishes one snapshot when this command started reading early.
var Pending <-chan startup.Snapshot

// Began preserves the start of the bounded read for the deadline guard.
var Began = pipe.Began

// Active transfers a guard and any remaining work to the normal command.
var Active *rapid.Context

// Never wait here for an open stdin. Only an already completed request
// may take the early path, with a guard that releases initialization if slow.
func init() {
	if pipe.Pending == nil {
		return
	}
	c := make(chan startup.Snapshot, 1)
	Pending = c
	run := func(req pipe.Request) startup.Snapshot {
		return startup.Prepare(req.Body, req.OK, os.Args[1], os.Args[2], os.Getenv)
	}
	select {
	case req := <-pipe.Pending:
		profile, known := adapter.Lookup(os.Args[1])
		if os.Args[1] != "claude-code" || !req.OK || !known || os.Getenv("MEX_HOOK_RECORD") != "" {
			go func() { c <- run(req) }()
			return
		}
		a := rapid.Begin(os.Args[1], os.Args[2], Began, profile)
		Active = a
		go func() {
			p := startup.PrepareFor(req.Body, req.OK, os.Args[1], os.Args[2], os.Getenv, a.Parsed)
			a.Process(profile, p, Began, rapid.EventNow)
			c <- p
		}()
		select {
		case <-a.Delegate:
			return
		case <-a.Slow:
			return
		case p := <-c:
			// Only the executable's initializing thread may exit, after completed
			// output, receipts, worker handoff and disarming the usual deadline guard.
			if a.Handled && !a.Late && a.Failure == nil && a.Flush == nil {
				a.Guard.Finish()
				os.Exit(0)
			}
			c <- p
		}
	default:
		go func() { c <- run(<-pipe.Pending) }()
	}
}
