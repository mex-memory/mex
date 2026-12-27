package check

import (
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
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

// SymbolFilesChanged reports a file fallback that warrants opening the
// index. Never retry unrelated failures or supersede a conflicting check.
func (r Result) SymbolFilesChanged() bool {
	if r.Verdict != Changed {
		return false
	}
	found := false
	for _, c := range r.Checks {
		if c.Status == Pass {
			continue
		}
		if c.Kind != "symbol" || c.Status != Floor || len(c.FilesChanged) != 1 {
			return false
		}
		found = true
	}
	return found
}

// DeliverySymbolsHold resolves a file-only fallback without widening the
// live evaluator's other checks. An edit to a sibling declaration is safe
// only if the index describes the bytes just read, the original qualified
// symbol still matches, and no other evidence is in doubt.
func (ev *Evaluator) DeliverySymbolsHold(e *entries.Entry, res Result, ix Index) bool {
	if ev.deliveryScopes == nil || ix == nil || res.Verdict != Changed || len(e.Checks) != len(res.Checks) {
		return false
	}
	local := *ev
	local.index = ix
	verified := false
	for i, r := range res.Checks {
		if r.Status == Pass {
			continue
		}
		c := Check(e.Checks[i])
		if c.Kind != "symbol" || r.Status != Floor || len(r.FilesChanged) != 1 || r.FilesChanged[0] != str(c.Target, "file") {
			return false
		}
		if local.overdue() || len(local.files.read(r.FilesChanged[0]).data) > deliveryFileBytes ||
			local.symbolCheck(c, true).Status != Pass {
			return false
		}
		verified = true
	}
	return verified && !local.overdue()
}

// Old exact literal counts use the indexer's raw, non-overlapping semantics.
func (ev *Evaluator) liveLiteralCount(file, literal string) (int, CheckResult, bool) {
	data, res, ok := ev.readTarget(file)
	if !ok {
		return 0, res, false
	}
	return strings.Count(string(data), literal), CheckResult{}, true
}
