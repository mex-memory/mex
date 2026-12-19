package check

import (
	"bytes"
	"regexp"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
)

// The background stage and Check now also see uncommitted source edits.
// A zero count from an older snapshot is not evidence of a clean boundary.
// No scan is needed for unrelated files or for a person's policy.
type layerStage struct {
	budget   index.LayerBudget
	deadline time.Time
	stale    map[string]bool
}

func (ev *Evaluator) unindexedLayer(e *Entry, c Check) bool {
	if ev.layers == nil || e.Kind != "rule" || e.Source.Type != "mined" ||
		(e.Source.Producer != "code-facts" && !strings.HasPrefix(e.ID, "mx_fact")) {
		return false
	}
	from := e.Source.Ref
	if !(c.Kind == "relation" && c.Target["query"] == "imports" && c.Target["from"] == from ||
		c.Kind == "pattern" && c.Target["scope"] == from && exactPatternFile(c.Target) == "") {
		return false
	}
	ix, ok := ev.index.(*index.Reader)
	if !ok {
		return false
	}
	if ev.layers.stale == nil {
		ev.layers.stale = make(map[string]bool)
		ev.layers.budget = index.BackgroundLayerBudget()
	}
	if stale, ok := ev.layers.stale[from]; ok {
		return stale
	}
	deadline := time.Now().Add(2 * time.Second)
	if !ev.layers.deadline.IsZero() && ev.layers.deadline.Before(deadline) {
		deadline = ev.layers.deadline
	}
	stale := ev.indexBehindHead() || !ix.LayerCurrent(from, &ev.layers.budget, deadline)
	ev.layers.stale[from] = stale
	return stale
}

func (e *Entry) headerCheck() bool {
	if e.Kind != "pitfall" || len(e.Checks) != 1 {
		return false
	}
	return SetupHeader(&entries.Entry{ID: e.ID, Kind: e.Kind, Source: e.Source, Checks: []entries.Check{entries.Check(e.Checks[0])}})
}

// SetupLayer distinguishes a measured dependency boundary from a person's
// policy. Only the former claims the current count is zero.
func SetupLayer(e *entries.Entry) bool {
	if e.Kind != "rule" || !minedSetup(e) {
		return false
	}
	for _, c := range e.Checks {
		if c.Kind == "relation" && c.Target["query"] == "imports" || c.Kind == "pattern" && exactPatternFile(c.Target) == "" {
			return true
		}
	}
	return false
}

func minedSetup(e *entries.Entry) bool {
	return e.Source.Type == "mined" && (e.Source.Producer == "code-facts" || strings.HasPrefix(e.ID, "mx_fact"))
}

// SetupLayerHolds may reuse the stage's exact zero only while both its
// snapshot and all source-side inputs are current. The no-index evaluator
// alone returns unknown for an imports relation.
func (ev *Evaluator) SetupLayerHolds(item *entries.Item, key, rel string, ix *index.Reader, budget *index.LayerBudget) bool {
	if ix == nil || ev.overdue() || ev.deliveryScopes == nil || ix.AsOf() == "" {
		return false
	}
	e := item.Entry
	entry := &Entry{ID: e.ID, Kind: e.Kind, OneLine: e.OneLine, Source: e.Source, Scope: e.Scope, When: e.When, Status: e.Status}
	for _, c := range e.Checks {
		check := Check(c)
		if count, ok := savedCount(check.Saw); !ok || count != 0 || c.Role != Complete || len(c.Files) != 0 {
			return false
		}
		switch c.Kind {
		case "relation":
			if c.Target["query"] != "imports" || c.Target["from"] != e.Source.Ref {
				return false
			}
		case "pattern":
			if c.Target["scope"] != e.Source.Ref {
				return false
			}
		default:
			return false
		}
		entry.Checks = append(entry.Checks, check)
	}
	local := *ev
	local.index = ix
	local.behind = 0
	if local.indexBehindHead() || StoredKey(local.inputsHash(Loaded{Entry: entry, Hash: item.Hash}, ix.AsOf())) != key {
		return false
	}
	// For the file actually in play, even restoring both the timestamp
	// and size must not hide an edit. Reuse this hook's bounded byte cache.
	if rel != "" && strings.HasPrefix(rel, strings.TrimSuffix(e.Source.Ref, "**")) {
		if _, ok := ev.files.cache[rel]; !ok && len(ev.files.cache) >= deliveryFiles {
			return false
		}
		file := ev.files.read(rel)
		if file.err != nil || !ix.ParsedHashMatches(rel, strings.TrimPrefix(file.hash, "sha256:")[:32]) {
			return false
		}
	}
	return ix.LayerCurrent(e.Source.Ref, budget, ev.deadline) && !ev.overdue()
}

// SetupHeader identifies the exact-file header checks emitted by
// repo-start/history/entries.ts. Attribute and history evidence are separate.
func SetupHeader(e *entries.Entry) bool {
	if e.Kind != "pitfall" || !minedSetup(e) || len(e.Checks) != 1 {
		return false
	}
	c := Check(e.Checks[0])
	file := exactPatternFile(c.Target)
	return c.Kind == "pattern" && c.Role == Complete && file != "" && file != ".gitattributes" && file == e.Source.Ref
}

// HeaderHolds checks the marker where Setup found it. A string or a comment
// later in the file cannot replace a removed generated-file notice.
func (ev *Evaluator) HeaderHolds(e *entries.Entry) bool {
	if ev.overdue() || !SetupHeader(e) {
		return false
	}
	return ev.headerMatches(e.Source.Ref, Check(e.Checks[0]))
}

func (ev *Evaluator) headerMatches(file string, c Check) bool {
	marker := str(c.Target, "pattern")
	count, ok := savedCount(c.Saw)
	if !ok || marker == "" || count < 1 {
		return false
	}
	f := ev.files.read(file)
	if f.err != nil || bytes.Count(f.data, []byte(marker)) != int(count) {
		return false
	}
	head := f.data[:min(1024, len(f.data))]
	return markerInHeader(head, marker) && !ev.overdue()
}

// Keep the first five comment lines and ignore quoted examples, as in
// generatedMarker in src/repo-start/history/mine.ts.
var headerQuote = regexp.MustCompile("\"[^\"\\n]*\"|'[^'\\n]*'|\x60[^\x60\\n]*\x60")

func markerInHeader(head []byte, marker string) bool {
	closer := ""
	lines := bytes.SplitN(head, []byte("\n"), 6)
	for _, raw := range lines[:min(len(lines), 5)] {
		line := strings.TrimSpace(string(raw))
		if closer == "" {
			for _, pair := range [][2]string{{"/*", "*/"}, {"<!--", "-->"}, {`"""`, `"""`}, {"'''", "'''"}, {"{-", "-}"}, {"(*", "*)"}} {
				if strings.HasPrefix(line, pair[0]) {
					line, closer = strings.TrimPrefix(line, pair[0]), pair[1]
					break
				}
			}
			if closer == "" && !(strings.HasPrefix(line, "//") || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "--") || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "%")) {
				continue
			}
		}
		if closer != "" {
			if body, _, found := strings.Cut(line, closer); found {
				line, closer = body, ""
			}
		}
		if strings.Contains(headerQuote.ReplaceAllString(line, " "), marker) {
			return true
		}
	}
	return false
}
