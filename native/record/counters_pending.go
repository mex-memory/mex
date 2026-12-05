package record

import (
	"bufio"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Opening hooks.db costs several milliseconds on macOS and Windows, too much to
// pay on every hook call. A call appends its counts to a small file beside
// hooks.db instead. Session start, and the call that fills the file to
// counterFlushBytes (about 50 calls), write everything to hooks.db in one
// transaction within 10 ms; when that misses its deadline, the counts go back
// to the file for the next one. The file holds only counter names and numbers,
// never a path, payload or session.

// PendingCountersName is the file of counts not yet in hooks.db.
const PendingCountersName = "counters-pending"

// maxPendingBytes bounds the file: past it, counts are dropped, so a disk that
// never recovers can't grow it without limit.
const maxPendingBytes = 64 << 10

// counterFlushBytes is when an ordinary call writes the file to hooks.db.
const counterFlushBytes = 4 << 10

// counterWriteTimeout is the hook's budget for one counter write.
const counterWriteTimeout = 10 * time.Millisecond

// RecordHookUsageOrDefer adds one hook call to the counters. Most calls only
// append to the pending file; session start and a full file write it all to
// hooks.db. When that write misses its deadline, everything it carried goes
// back to the pending file. A call that can't append writes directly.
func RecordHookUsageOrDefer(location Location, day, agent string, sessionStart, failed bool, elapsedMS int64) error {
	names, err := usageNames(day, agent, sessionStart, failed, elapsedMS)
	if err != nil {
		return err
	}
	counts := map[counterKey]int{}
	for _, name := range names {
		counts[counterKey{day, name}]++
	}
	if !sessionStart {
		if size, ok := deferCounts(location, counts); ok {
			if size < counterFlushBytes {
				return nil
			}
			// This call's counts are in the file the flush claims below.
			counts = map[counterKey]int{}
		}
	}
	for key, n := range claimPendingCounts(location) {
		counts[key] += n
	}
	if len(counts) == 0 {
		return nil // another call claimed the file and writes it
	}
	hooks, err := OpenHookCounters(location)
	if err == nil {
		err = hooks.addCounts(counts, counterWriteTimeout)
		_ = hooks.Close()
	}
	if err != nil {
		deferCounts(location, counts)
	}
	return err
}

func pendingCountersPath(location Location) string {
	return filepath.Join(location.Directory, PendingCountersName)
}

// deferCounts appends counts to the pending file in one write and reports the
// file's size after it. It never creates the record directory, and skips a
// file that isn't a plain file or is already full; ok is false when nothing
// was kept.
func deferCounts(location Location, counts map[counterKey]int) (size int64, ok bool) {
	path := pendingCountersPath(location)
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() || info.Size() >= maxPendingBytes {
			return 0, false
		}
		size = info.Size()
	}
	var b bytes.Buffer
	for key, n := range counts {
		if n > 0 && validCounter(key) {
			b.WriteString(key.day + "\t" + key.name + "\t" + strconv.Itoa(n) + "\n")
		}
	}
	if b.Len() == 0 {
		return size, true
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return 0, false
	}
	written, err := file.Write(b.Bytes())
	_ = file.Close()
	if written == 0 && err != nil {
		return 0, false
	}
	return size + int64(written), true
}

// claimPendingCounts takes the pending file for this call: it renames it
// first, so two hooks never add the same counts, then reads and removes it.
// If the process dies before its write lands, those counts are lost, never
// counted twice.
func claimPendingCounts(location Location) map[counterKey]int {
	path := pendingCountersPath(location)
	claim := path + "." + strconv.Itoa(os.Getpid()) + ".claim"
	if os.Rename(path, claim) != nil {
		return nil
	}
	defer os.Remove(claim)
	info, err := os.Lstat(claim)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	file, err := os.Open(claim)
	if err != nil {
		return nil
	}
	defer file.Close()
	return parsePendingCounts(io.LimitReader(file, maxPendingBytes+4096))
}

// parsePendingCounts reads "day<TAB>name<TAB>n" lines. Anything that isn't a
// counter a hook writes is ignored.
func parsePendingCounts(r io.Reader) map[counterKey]int {
	counts := map[counterKey]int{}
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		parts := strings.Split(scanner.Text(), "\t")
		if len(parts) != 3 {
			continue
		}
		key := counterKey{parts[0], parts[1]}
		n, err := strconv.Atoi(parts[2])
		if err != nil || n < 1 || n > 1_000_000 || !validCounter(key) {
			continue
		}
		counts[key] += n
	}
	return counts
}

// validCounter accepts only the rows usageNames produces.
func validCounter(key counterKey) bool {
	if _, err := time.Parse("2006-01-02", key.day); err != nil {
		return false
	}
	rest, ok := strings.CutPrefix(key.name, "agent:")
	if !ok {
		return false
	}
	agent, name, ok := strings.Cut(rest, ":")
	if !ok || !telemetryAgent(agent) {
		return false
	}
	switch name {
	case "hook.calls", "sessions", "hook.errors", "hook.ms.0", "hook.ms.1", "hook.ms.2", "hook.ms.3", "hook.ms.4", "hook.ms.5":
		return true
	}
	return false
}
