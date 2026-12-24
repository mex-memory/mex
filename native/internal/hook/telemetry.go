package hook

import (
	"time"

	"github.com/mex-memory/mex/native/internal/meters"
	"github.com/mex-memory/mex/native/internal/startup"
	localrecord "github.com/mex-memory/mex/native/record"
)

// hookUsageLocation applies telemetry policy before resolving the shared record
// location. The checkout gate can reuse this validated, read-only result.
func hookUsageLocation(h home, getenv Env) (localrecord.Location, bool) {
	return startup.UsageLocation(h.mex, getenv)
}

// Hooks only count. They never create an analytics identity, send, start a model
// or wait for the background process. Every storage error is ignored.
func recordHookUsage(location localrecord.Location, agent string, sessionStart, failed bool, elapsed time.Duration) {
	_ = localrecord.ResumeUsage(location, meters.Observe(location, agent, sessionStart, failed, elapsed))
}
