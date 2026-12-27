package record

import (
	"bufio"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/meters"
)

// Opening hooks.db costs several milliseconds on macOS and Windows, too much to
// pay on every hook call. A call appends its counts to a small file beside
// hooks.db instead. Session start, and the call that fills the file to
// counterFlushBytes (about 50 calls), write everything to hooks.db in one
// transaction within 10 ms; when that misses its deadline, the counts go back
// to the file for the next one. The file holds only counter names and numbers,
// never a path, payload or session.

// PendingCountersName identifies the counts awaiting their next flush.
const PendingCountersName = meters.PendingCountersName
const maxPendingBytes = meters.Max
const counterFlushBytes = meters.Flush

// counterWriteTimeout is the hook's budget for one counter write.
const counterWriteTimeout = 10 * time.Millisecond

// RecordHookUsageOrDefer adds one hook call to the counters. Most calls only
// append to the pending file; session start and a full file write it all to
// hooks.db. When that write misses its deadline, everything it carried goes
// back to the pending file. A call that can't append writes directly.
func RecordHookUsageOrDefer(location Location, day, agent string, sessionStart, failed bool, elapsedMS int64) error {
	counts, err := meters.Start(location, day, agent, sessionStart, failed, elapsedMS)
	if err != nil {
		return err
	}
	return ResumeUsage(location, counts)
}

// ResumeUsage completes the handoff from meters.Start exactly once.
// A nil map needs no work. Otherwise claim any pending counts and add
// only the supplied direct counts before attempting the bounded write.
func ResumeUsage(location Location, queued map[meters.Key]int) error {
	if queued == nil {
		return nil
	}
	counts := make(map[counterKey]int, len(queued))
	for k, v := range queued {
		counts[counterKey(k)] = v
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
func deferCounts(location Location, counts map[counterKey]int) (int64, bool) {
	q := make(map[meters.Key]int, len(counts))
	for k, v := range counts {
		q[meters.Key(k)] = v
	}
	return meters.Retry(location, q)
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
		key := counterKey{Day: parts[0], Name: parts[1]}
		n, err := strconv.Atoi(parts[2])
		if err != nil || n < 1 || n > 1_000_000 || !validCounter(key) {
			continue
		}
		counts[key] += n
	}
	return counts
}

func validCounter(k counterKey) bool { return meters.Valid(meters.Key(k)) }
