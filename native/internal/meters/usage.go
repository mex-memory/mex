// Package meters validates hook counter keys and handles the bounded
// pending file without importing the SQLite driver.
package meters

import (
	"bytes"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/safefile"
	"github.com/mex-memory/mex/native/record/place"
)

// Location is the record directory and its database paths.
type Location = place.Location

// PendingCountersName is the file of counts not yet in hooks.db.
const PendingCountersName = "counters-pending"

// maxPendingBytes bounds the file: past it, counts are dropped, so a disk that
// never recovers can't grow it without limit.
const maxPendingBytes = 64 << 10

// counterFlushBytes is when an ordinary call writes the file to hooks.db.
const counterFlushBytes = 4 << 10

// Agent lists the agents with a hook profile, as named in the usage
// report's agent catalog (src/telemetry/report-schema.ts).
func Agent(agent string) bool {
	switch agent {
	case "claude-code", "codex", "copilot", "cursor", "opencode", "antigravity", "gemini", "devin", "kiro":
		return true
	}
	return false
}

// Key is one row of counters_go.
type Key struct{ Day, Name string }

// Names lists the counters one hook call adds to.
func Names(day, agent string, sessionStart, failed bool, elapsedMS int64) ([]string, error) {
	if _, err := time.Parse("2006-01-02", day); err != nil {
		return nil, err
	}
	if !Agent(agent) {
		return nil, fmt.Errorf("unknown telemetry agent")
	}
	if elapsedMS < 0 {
		return nil, fmt.Errorf("negative hook duration")
	}
	bucket := 5
	for i, upper := range []int64{0, 1, 5, 20, 100} {
		if elapsedMS <= upper {
			bucket = i
			break
		}
	}
	short := []string{"hook.calls", fmt.Sprintf("hook.ms.%d", bucket)}
	if sessionStart {
		short = append(short, "sessions")
	}
	if failed {
		short = append(short, "hook.errors")
	}
	names := make([]string, len(short))
	for i, name := range short {
		names[i] = "agent:" + agent + ":" + name
	}
	return names, nil
}

func pendingCountersPath(location Location) string {
	return filepath.Join(location.Directory, PendingCountersName)
}

// deferCounts appends counts to the pending file in one write and reports the
// file's size after it. It never creates the record directory, and skips a
// file that isn't a plain file or is already full; ok is false when nothing
// was kept.
func deferCounts(location Location, counts map[Key]int) (size int64, ok bool) {
	path := pendingCountersPath(location)
	var b bytes.Buffer
	for key, n := range counts {
		if n > 0 && Valid(key) {
			b.WriteString(key.Day + "\t" + key.Name + "\t" + strconv.Itoa(n) + "\n")
		}
	}
	return appendPending(path, b.Bytes())
}

// Valid accepts only the rows Names produces.
func Valid(key Key) bool {
	if _, err := time.Parse("2006-01-02", key.Day); err != nil {
		return false
	}
	rest, ok := strings.CutPrefix(key.Name, "agent:")
	if !ok {
		return false
	}
	agent, name, ok := strings.Cut(rest, ":")
	if !ok || !Agent(agent) {
		return false
	}
	switch name {
	case "hook.calls", "sessions", "hook.errors", "hook.ms.0", "hook.ms.1", "hook.ms.2", "hook.ms.3", "hook.ms.4", "hook.ms.5":
		return true
	}
	return false
}

// Safe checks the hooks database and both of its SQLite sidecars.
func Safe(location Location) bool {
	for _, file := range []string{location.Hooks, location.Hooks + "-wal", location.Hooks + "-shm"} {
		if !safefile.Regular(file) {
			return false
		}
	}
	return true
}

// Observe checks file policy before counting a hook invocation.
func Observe(location Location, agent string, start, failed bool, elapsed time.Duration) map[Key]int {
	if !Safe(location) {
		return nil
	}
	counts, _ := Start(location, time.Now().UTC().Format("2006-01-02"), agent, start, failed, elapsed.Milliseconds())
	return counts
}

// Start accepts a validated location. On success a nil map ends this call.
// An empty non-nil map transfers a pending-file flush to the backend.
// A populated map transfers counts that still need a direct write.
func Start(location Location, day, agent string, sessionStart, failed bool, elapsedMS int64) (map[Key]int, error) {
	names, err := Names(day, agent, sessionStart, failed, elapsedMS)
	if err != nil {
		return nil, err
	}
	counts := map[Key]int{}
	for _, name := range names {
		counts[Key{day, name}]++
	}
	if !sessionStart {
		if size, ok := deferCounts(location, counts); ok {
			if size < counterFlushBytes {
				return nil, nil
			}
			// This call's counts are in the file the backend will claim.
			counts = map[Key]int{}
		}
	}

	return counts, nil
}

// Append writes to the bounded pending file and reports its resulting size.
func Append(path string, data []byte) (int64, bool) { return appendPending(path, data) }

// Retry returns uncommitted counts to the pending file.
func Retry(location Location, counts map[Key]int) (int64, bool) { return deferCounts(location, counts) }

// Max is the upper bound used when admitting a pending-file append.
const Max = maxPendingBytes

// Flush is the pending file size that requests a database write.
const Flush = counterFlushBytes
