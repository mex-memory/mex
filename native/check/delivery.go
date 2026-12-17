package check

import (
	"strings"
)

const (
	deliveryFiles     = 16
	deliveryFileBytes = 256 << 10
	deliveryWitnesses = 8
)

// liveIndexedPath proves a broad scope when no matched or named file did:
// one of a few indexed paths that is still a file on disk.
func (ev *Evaluator) liveIndexedPath(glob string) bool {
	ix, ok := ev.index.(interface {
		PathsMatching(string, int) ([]string, bool, error)
	})
	if !ok {
		return false
	}
	paths, _, err := ix.PathsMatching(glob, deliveryWitnesses)
	if err != nil {
		return false
	}
	for _, p := range paths {
		if ev.liveFile(p) {
			return true
		}
	}
	return false
}

func (ev *Evaluator) liveFile(path string) bool {
	if !safeRelative(path) {
		return false
	}
	info, err := ev.files.root.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

// Old exact literal counts use the indexer's raw, non-overlapping semantics.
func (ev *Evaluator) liveLiteralCount(file, literal string) (int, CheckResult, bool) {
	data, res, ok := ev.readTarget(file)
	if !ok {
		return 0, res, false
	}
	return strings.Count(string(data), literal), CheckResult{}, true
}
