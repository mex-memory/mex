package check

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/graph"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/crossing"
	"github.com/mex-memory/mex/native/internal/judgement"
	"github.com/mex-memory/mex/native/internal/rulechange"
	pathscope "github.com/mex-memory/mex/native/internal/scope"
	localrecord "github.com/mex-memory/mex/native/record"
)

// VerdictStore is the verdict cache: hooks.db's verdicts table.
type VerdictStore interface {
	Verdicts(projectID, checkout string) (map[string]localrecord.Verdict, error)
	PutVerdicts(projectID, checkout string, verdicts []localrecord.Verdict) error
	DropVerdicts(projectID, checkout string, keep []string) error
}

// StageOptions say what the free stage looks at.
type StageOptions struct {
	// Explicit is a check someone asked for, not a live hook: it waits longer for
	// the record, and fails rather than call evidence it couldn't read absent.
	Explicit        bool
	Checkout        string
	ProjectID       string
	MexHome         string
	RecordDirectory string // where the file index lives; "" for none
	Store           VerdictStore
	// Paths limits the run to entries that read these checkout-relative
	// files ('/' separators), or whose own file is one of them. Nil means
	// every entry.
	Paths []string
	// Force evaluates every entry, even when its inputs are unchanged.
	Force bool
	// TeamOnly skips personal notes and hints (CI has no MEX home).
	TeamOnly bool
	// Deadline stops the run between entries; Unfinished then says so.
	Deadline time.Time
	Now      time.Time
}

// StageReport is what one run did.
type StageReport struct {
	Entries    int            `json:"entries"`
	Evaluated  int            `json:"evaluated"`
	Reused     int            `json:"reused"`
	Invalid    int            `json:"invalid"`
	Counts     map[string]int `json:"counts"`
	Unfinished bool           `json:"unfinished"`
	// Results holds what this run evaluated.
	Results []Result `json:"results"`
	// Items lists every valid entry with its current verdict.
	Items []StageItem `json:"items"`
	// Problems lists entry files that aren't valid entries.
	Problems []StageProblem `json:"problems"`
	// Flipped lists entries whose stored verdict went from held to not held,
	// or back, in this run: rule files that carry them must be rebuilt.
	Flipped []string `json:"flipped,omitempty"`
}

// StageItem is one entry as the run left it.
type StageItem struct {
	Conflict string `json:"conflict,omitempty"`
	ID       string `json:"id"`
	Level    string `json:"level"`
	Path     string `json:"path"`
	Kind     string `json:"kind"`
	Status   string `json:"status"`
	Verdict  string `json:"verdict"`
	// EntryHash binds a consumer to the exact entry this evaluator parsed.
	EntryHash           string   `json:"entry_hash"`
	RuleEvidence        []string `json:"rule_evidence,omitempty"`
	RuleEvidencePending bool     `json:"rule_evidence_pending,omitempty"`
	Label               string   `json:"label,omitempty"`
	Learned             bool     `json:"learned,omitempty"`
}

// StageProblem is an entry file that couldn't be read as an entry.
type StageProblem struct {
	Level string `json:"level"`
	Path  string `json:"path"`
	Error string `json:"error"`
}

// RunStage is stage one of keeping knowledge true: free, local, no model. It
// re-runs the checks of entries whose inputs changed since their cached
// verdict and stores the new verdicts. Entries whose inputs are the same keep
// theirs, so a formatting-only change is recorded once and then reused.
func RunStage(opts StageOptions) (StageReport, error) {
	report := StageReport{Counts: map[string]int{}}
	home, project := opts.MexHome, opts.ProjectID
	if opts.TeamOnly {
		home, project = "", ""
	}
	var cache *entryCache
	if opts.RecordDirectory != "" && opts.Store != nil {
		cache = openEntryCache(EntryCachePath(opts.RecordDirectory, opts.Checkout))
	}
	loaded, err := loadAll(opts.Checkout, home, project, cache)
	if err != nil {
		return report, err
	}
	defer cache.save(time.Now())
	ev, err := NewEvaluator(opts.Checkout)
	if err != nil {
		return report, err
	}
	defer ev.Close()
	ev.setupChecks = make(map[*Entry]setupFinding)
	closeRecords, urlFailed := ev.useURLRecords(opts.RecordDirectory, opts.ProjectID, opts.Explicit)
	defer closeRecords()
	asOf := ""
	if opts.RecordDirectory != "" && opts.ProjectID != "" {
		if ix, err := index.Open(opts.RecordDirectory, opts.ProjectID, opts.Checkout); err == nil {
			defer ix.Close()
			ev.UseIndex(ix)
			ev.layers = &layerStage{deadline: opts.Deadline}
			asOf = ix.AsOf()
		}
		// Calls relations read the code graph when the checkout has one.
		if g, err := graph.OpenStore(opts.RecordDirectory, opts.ProjectID, opts.Checkout, nil); err == nil {
			defer g.Close()
			ev.UseGraph(g)
		}
	}
	cached := map[string]localrecord.Verdict{}
	if opts.Store != nil {
		if found, err := opts.Store.Verdicts(opts.ProjectID, opts.Checkout); err == nil {
			cached = found
		}
	}
	wanted := map[string]bool{}
	for _, p := range opts.Paths {
		wanted[p] = true
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	checkedAt := now.UTC().Format(time.RFC3339)
	var ruleChanges *rulechange.Snapshot
	if opts.Explicit {
		if ruleChanges, err = rulechange.ReadForEvaluation(opts.RecordDirectory, opts.ProjectID, opts.Checkout); err != nil {
			return report, fmt.Errorf("read rule-change evidence: %w", err)
		}
	} else {
		ruleChanges = rulechange.Read(opts.RecordDirectory, opts.ProjectID, opts.Checkout)
	}
	var judged *judgement.Reader
	judgedTried := opts.TeamOnly
	defer func() { judged.Close() }()

	var fresh []localrecord.Verdict
	var valid []string
	crossed := checkoutCrossings{directory: opts.RecordDirectory, checkout: opts.Checkout}
	for _, l := range loaded {
		if l.Err != nil {
			report.Invalid++
			report.Problems = append(report.Problems, StageProblem{Level: l.Level, Path: l.Path, Error: l.Err.Error()})
			continue
		}
		report.Entries++
		valid = append(valid, l.Entry.ID)
		item := StageItem{ID: l.Entry.ID, Level: l.Level, Path: l.Path, Kind: l.Entry.Kind, Status: l.Entry.Status, EntryHash: l.Hash,
			Learned: l.Entry.Source.Learned(l.Entry.ID)}
		keep := func() {
			if v, ok := cached[l.Entry.ID]; ok {
				item.Verdict = v.Verdict
				report.Counts[v.Verdict]++
			}
			report.Items = append(report.Items, item)
		}
		if opts.Paths != nil && !touches(l, opts.Checkout, wanted) && !judgement.ModelKey(cached[l.Entry.ID].InputsHash) {
			keep()
			continue
		}
		if report.Unfinished || (!opts.Deadline.IsZero() && time.Now().After(opts.Deadline)) {
			report.Unfinished = true
			// An unverified model hold must not survive a partial/deadline run.
			if v, ok := cached[l.Entry.ID]; ok && judgement.ModelKey(v.InputsHash) {
				v.Verdict = Unknown
				v.InputsHash = "unverified"
				v.CheckedAt = checkedAt
				cached[l.Entry.ID] = v
				fresh = append(fresh, v)
			}
			keep()
			continue
		}
		inputs := ev.inputsHash(l, asOf)
		item.Conflict = ev.conflict(l.Entry).reason
		if _, reason := ev.setupProblem(l.Entry); reason != "" {
			// A repeat model read cannot make an invalid Setup claim true.
			item.Conflict = reason
		}
		var signal *rulechange.Signal
		learned := item.Learned
		if l.Level != Hint {
			signal = ruleChanges.For(l.Entry.ID, l.Hash)
			if signal != nil {
				item.RuleEvidence = signal.Reasons
				item.RuleEvidencePending = signal.Pending
			}
		}
		evaluationHash := withRuleSignal(inputs, signal)
		if judgeEligible(l.Entry, learned) && !judgedTried {
			judgedTried = true
			if opts.Explicit {
				if judged, err = judgement.OpenForEvaluation(opts.RecordDirectory, opts.ProjectID, opts.Checkout); err != nil {
					return report, fmt.Errorf("read judge confirmations: %w", err)
				}
			} else {
				judged = judgement.Open(opts.RecordDirectory, opts.ProjectID, opts.Checkout)
			}
		}
		inputs, modelHeld := verdictKey(l, learned, evaluationHash, judged)
		if v, ok := cached[l.Entry.ID]; ok && v.InputsHash == inputs && !opts.Force {
			if modelHeld && v.Verdict == Held {
				item.Label = "checked by model"
			}
			report.Reused++
			keep()
			continue
		}
		res := ev.Evaluate(l.Entry)
		res.EvaluationHash = evaluationHash
		settle(&res, signal, learned, modelHeld)
		item.Label = res.Label
		// A deliberate crossing is not stored as broken while the edit is
		// still uncommitted. Holding it under this inputs hash would also
		// survive the commit of these same bytes, so the old row is left
		// as it was, or pointed off the dirty hash.
		if crossed.keeps(l.Entry, learned, res, signal) {
			if v, ok := cached[l.Entry.ID]; ok && v.Verdict == Held {
				keep()
				continue
			}
			item.Verdict = Held
			report.Counts[Held]++
			report.Items = append(report.Items, item)
			if v, ok := cached[l.Entry.ID]; ok {
				v.Verdict = Held
				v.InputsHash = uncommittedCrossing
				v.CheckedAt = checkedAt
				fresh = append(fresh, v)
			}
			continue
		}
		report.Evaluated++
		report.Counts[res.Verdict]++
		report.Results = append(report.Results, res)
		item.Verdict = res.Verdict
		report.Items = append(report.Items, item)
		fresh = append(fresh, localrecord.Verdict{EntryID: l.Entry.ID, Verdict: res.Verdict, InputsHash: inputs, CheckedAt: checkedAt})
		if v, ok := cached[l.Entry.ID]; ok && (v.Verdict == Held) != (res.Verdict == Held) {
			report.Flipped = append(report.Flipped, l.Entry.ID)
		}
	}
	if err := urlFailed(); err != nil {
		return report, fmt.Errorf("read linked-source observations: %w", err)
	}
	if opts.Store == nil {
		return report, nil
	}
	if len(fresh) > 0 {
		if err := opts.Store.PutVerdicts(opts.ProjectID, opts.Checkout, fresh); err != nil {
			return report, err
		}
	}
	if opts.Paths == nil && !report.Unfinished {
		if err := opts.Store.DropVerdicts(opts.ProjectID, opts.Checkout, valid); err != nil {
			return report, err
		}
	}
	return report, nil
}

func policySignal(kind, level string, learned bool) bool {
	policy := kind == "rule" || kind == "decision" || kind == "pitfall"
	return level == Team && policy || learned && level != Hint && (policy || kind == "procedure")
}

// uncommittedCrossing keys a held row the person crossed deliberately and
// has not committed yet; no evaluation reproduces it.
const uncommittedCrossing = "uncommitted-crossing"

type checkoutCrossings struct {
	directory, checkout string
	set                 *crossing.Set
}

// A repeated edit can explain a failed code pattern in that file. It
// cannot vouch for a source, a fixture, another file, or an unresolved
// rule change. Both the stage and live delivery use the original results
// here, including the link observations that a file-only recheck lacks.
func (x *checkoutCrossings) keeps(e *Entry, learned bool, res Result, signal *rulechange.Signal) bool {
	if res.Conflict != "" || x.directory == "" || signal != nil || (res.Verdict != Broken && res.Verdict != Changed) || res.CompleteGone() {
		return false
	}
	var files []string
	if learned {
		if e.Status != "active" {
			return false
		}
		for _, c := range res.Checks {
			if c.Status == Pass {
				continue
			}
			if c.Kind != "pattern" || c.Status != Fail {
				return false
			}
			target := e.Checks[c.Index].Target
			file, expect := exactPatternFile(target), str(target, "expect")
			if file == "" || (expect != "at-most" && expect != "present") {
				return false
			}
			files = append(files, file)
		}
		if len(files) == 0 {
			return false
		}
	}
	if x.set == nil {
		x.set = crossing.Open(x.directory, x.checkout)
	}
	return x.set.Keeps(e.ID, files...)
}

// judgeEligible says whether a model confirmation can hold this entry.
func judgeEligible(e *Entry, learned bool) bool {
	if (e.Kind != "fact" && !learned) || e.Status != "active" {
		return false
	}
	for _, c := range e.Checks {
		if c.Kind == "legacy-grounding" {
			return false
		}
	}
	return true
}

// verdictKey is the key a stage stores with an entry's verdict, from its
// evaluation hash. Delivery computes the same key to know whether the
// stored verdict is still the current one.
func verdictKey(l Loaded, learned bool, evaluation string, judged *judgement.Reader) (key string, modelHeld bool) {
	if judgeEligible(l.Entry, learned) {
		if key, held := judged.CacheKey(l.Entry.ID, l.Hash, evaluation); held {
			return key, true
		}
	}
	return StoredKey(evaluation), false
}

// settle applies what the free checks can't see to an evaluation: a pending
// rule-change report, and a model confirmation bound to these inputs.
func settle(res *Result, signal *rulechange.Signal, learned, modelHeld bool) {
	if signal != nil {
		if res.Verdict != Broken {
			res.Verdict = Changed
		}
		if !signal.Pending {
			for _, input := range signal.Files {
				res.Inputs[input.Path] = input.Hash
			}
		}
	}
	readable := true
	for _, c := range res.Checks {
		if c.MissingDirectCall || c.Status == Floor || c.Status == Gone || (learned && c.Kind == "source" && c.Status == Fail && c.Now == nil) {
			readable = false
		}
	}
	if modelHeld && readable && res.Conflict == "" && res.Verdict == Changed && !(signal != nil && signal.Pending) {
		res.Verdict = Held
		res.Label = "checked by model"
	}
}

// StoredKey is the verdict key for an evaluation hash: the hash and the
// evaluator's version. A model hold has its own key (judgement.CacheKey).
func StoredKey(evaluation string) string {
	return hashBytes([]byte(evaluation + "\n" + judgement.KeyVersion))
}

func withRuleSignal(inputs string, signal *rulechange.Signal) string {
	if signal == nil {
		return inputs
	}
	raw, _ := json.Marshal(signal)
	if signal.Pending {
		raw = append(raw, []byte(" pending")...)
	}
	return hashBytes(append([]byte(inputs), raw...))
}

// targetFiles lists the repository files a check reads.
func targetFiles(c Check) []string {
	if c.Kind == "fixture" {
		return nil
	}
	files := make([]string, 0, len(c.Files)+1)
	for p := range c.Files {
		files = append(files, p)
	}
	if f := str(c.Target, "file"); f != "" {
		files = append(files, f)
	}
	if c.Kind == "pattern" {
		if file := exactPatternFile(c.Target); file != "" {
			for _, known := range files {
				if known == file {
					return files
				}
			}
			files = append(files, file)
		}
	}
	return files
}

// ReadTouchesEntries reports whether any entry is one of these
// checkout-relative files, or names one in its checks. A read that touches
// no entry has nothing to re-check, so the hook skips the stage for it. It
// reads only the entry cache; on any doubt it answers true.
func ReadTouchesEntries(opts StageOptions) bool {
	home, project := opts.MexHome, opts.ProjectID
	if opts.TeamOnly {
		home, project = "", ""
	}
	var cache *entryCache
	if opts.RecordDirectory != "" {
		cache = openEntryCache(EntryCachePath(opts.RecordDirectory, opts.Checkout))
	}
	loaded, err := loadAll(opts.Checkout, home, project, cache)
	if err != nil {
		return true
	}
	defer cache.save(time.Now())
	wanted := map[string]bool{}
	for _, p := range opts.Paths {
		wanted[p] = true
	}
	for _, l := range loaded {
		if l.Err != nil {
			continue
		}
		if policyTouched(l.Entry, wanted) {
			return true
		}
		if rel, err := filepath.Rel(opts.Checkout, l.Path); err == nil && wanted[filepath.ToSlash(rel)] {
			return true
		}
		for _, c := range l.Entry.Checks {
			for _, f := range targetFiles(c) {
				if wanted[f] {
					return true
				}
			}
			if c.Kind == "scope" && wanted[str(c.Target, "glob")] {
				return true
			}
			if c.Kind == "pattern" {
				for p := range wanted {
					if matchScope(str(c.Target, "scope"), p) {
						return true
					}
				}
			}
		}
	}
	return false
}

// touches says whether an entry reads one of the changed paths, or is one.
func touches(l Loaded, checkout string, changed map[string]bool) bool {
	if policyTouched(l.Entry, changed) {
		return true
	}
	if rel, err := filepath.Rel(checkout, l.Path); err == nil && changed[filepath.ToSlash(rel)] {
		return true
	}
	for _, c := range l.Entry.Checks {
		if c.Kind == "relation" && c.Target["query"] == "imports" {
			for p := range changed {
				if matchScope(str(c.Target, "from"), p) {
					return true
				}
			}
		}
		if c.Kind == "pattern" || c.Kind == "symbol" || c.Kind == "scope" {
			// A pattern's scope or a moved symbol can involve any file.
			scope := str(c.Target, "scope")
			if c.Kind == "scope" {
				scope = str(c.Target, "glob")
			}
			for p := range changed {
				if c.Kind == "symbol" || matchScope(scope, p) {
					return true
				}
			}
		}
		for _, f := range targetFiles(c) {
			if changed[f] {
				return true
			}
		}
	}
	return false
}

// matchScope is a cheap prefix test for "does this edit fall in scope".
func matchScope(scope, path string) bool {
	return strings.HasPrefix(path, pathscope.Prefix(scope))
}

// A supporting symbol resolved in its original file depends on the current
// bytes and the local parser result. A timestamp would revoke a judgement
// even on an identical rebuild. Keep the snapshot dependency when resolution
// could depend on other files (including a rename or a relink).
func (ev *Evaluator) symbolInput(c Check, asOf string) string {
	fallback := "index " + asOf
	if ev.index == nil || c.Role != Supporting {
		return fallback
	}
	file, symbol := str(c.Target, "file"), str(c.Target, "symbol")
	if matches, _ := ev.indexAgreement(file); !matches || ev.files.read(file).err != nil {
		return fallback
	}
	o, miss := ev.index.Outline(file)
	if miss != nil || o.Dropped != 0 {
		return fallback
	}
	path := strings.Split(symbol, ".")
	at := findSymbol(o.Symbols, path, true)
	if at < 0 || at != findSymbol(o.Symbols, path, false) {
		return fallback
	}
	// Include all names, kinds, parent links and spans (including overloads)
	// and bind the result to its file even in entries with multiple checks.
	raw, err := json.Marshal(o.Symbols)
	if err != nil {
		return fallback
	}
	return "symbol outline v1 " + file + " " + hashBytes(raw)
}

// Exact scope checks beside a file-backed check (common in Deep entries)
// observe one indexed path. Its bytes are already inputs. Do not tie that
// observation to a global build timestamp. For a learned symbol with
// companion files, check whether we can bind the complete scope instead.
func (ev *Evaluator) scopeInput(e *Entry, glob, asOf string) string {
	fallback := "index " + asOf
	if ev.literalScopeState(glob) != Pass || ev.indexBehindHead() {
		return ev.symbolScopeInput(e, glob, fallback)
	}
	ix, ok := ev.index.(interface {
		PathsMatching(string, int) ([]string, bool, error)
	})
	if !ok {
		return fallback
	}
	for _, other := range e.Checks {
		if other.Kind == "scope" {
			continue
		}
		for _, file := range targetFiles(other) {
			if file != glob || ev.files.read(file).err != nil {
				continue
			}
			paths, more, err := ix.PathsMatching(glob, 1)
			if err == nil && !more && len(paths) == 1 && paths[0] == glob {
				return "indexed file v1 " + glob
			}
			return fallback
		}
	}
	return ev.symbolScopeInput(e, glob, fallback)
}

// inputsHash fingerprints everything an entry's verdict depends on: its own
// file, the current state of every file its checks read, and the file
// index's snapshot when a check reads the index.
func (ev *Evaluator) inputsHash(l Loaded, asOf string) string {
	lines := []string{"entry " + l.Hash}
	// Only the conflict changes the key. Unrelated prose edits cannot
	// invalidate every learned verdict or trigger a new paid confirmation.
	if conflict := ev.conflict(l.Entry); conflict.reason != "" {
		lines = append(lines, "counterevidence v1 "+conflict.file+" "+conflict.hash)
	}
	if l.Entry.directCall() != "" {
		// Do not reuse a confirmation made before direct calls were checked.
		lines = append(lines, "direct call evidence v1")
	}
	if l.Entry.headerCheck() {
		lines = append(lines, "generated header v1")
	}
	for _, c := range l.Entry.Checks {
		if ev.unindexedLayer(l.Entry, c) {
			lines = append(lines, "unverified import scope "+l.Entry.Source.Ref)
			break
		}
		if legacyScript(l.Entry, c) {
			lines = append(lines, "legacy manifest v1")
			break
		}
	}
	// Previous builds rejected a notice on any final-newline change.
	// Re-evaluate those entries on upgrade without flushing other verdicts.
	if l.Entry.Kind == "rule" && l.Entry.Source.PackageNotice(l.Entry.ID) {
		lines = append(lines, "package notice proof v2")
	}
	if workflowClaims(l.Entry) != nil {
		lines = append(lines, "workflow invocation context v2")
	}
	// The outcome is the input: it also covers a folder, a mypy.ini or an
	// index path that no check names. Holds and model confirmations from
	// before the guard stop matching; entries without a problem keep theirs.
	if _, reason := ev.setupProblem(l.Entry); reason != "" {
		lines = append(lines, "setup guard v1 "+reason)
	}
	// Invalidate pre-upgrade holds even when the changed selector, workflow
	// or moved declaration was already present during the last evaluation.
	for _, c := range l.Entry.Checks {
		if c.Kind == "command" || c.Kind == "symbol" && l.Entry.pinsSymbols() || c.Kind == "key" && workflowWithoutSteps(l.Entry) {
			lines = append(lines, "command and learned symbol proof v2")
			break
		}
	}
	for _, c := range l.Entry.Checks {
		for _, f := range targetFiles(c) {
			lines = append(lines, "file "+f+" "+inputState(ev.files.read(f)))
		}
		switch c.Kind {
		case "symbol":
			lines = append(lines, ev.symbolInput(c, asOf))
		case "scope":
			lines = append(lines, ev.scopeInput(l.Entry, str(c.Target, "glob"), asOf))
		case "pattern":
			if c.Role == Supporting && c.Target["expect"] == "exact" && c.Target["match"] == "literal" && exactPatternFile(c.Target) != "" && str(c.Target, "pattern") != "" {
				lines = append(lines, "live supporting literal v2")
			} else {
				lines = append(lines, "index "+asOf)
			}
		case "relation":
			lines = append(lines, "index "+asOf)
		}
		if c.Kind == "relation" && str(c.Target, "query") == "calls" && ev.graph != nil {
			lines = append(lines, "graph "+ev.graph.AsOf())
		}
		// A folder count read while the index is behind HEAD is re-read once it catches up.
		if c.Kind == "pattern" && exactPatternFile(c.Target) == "" && ev.indexBehindHead() {
			lines = append(lines, "index behind HEAD")
		}
		if c.Kind == "scope" {
			glob := str(c.Target, "glob")
			if status := ev.literalScopeState(glob); status != "" {
				lines = append(lines, "scope "+glob+" "+string(status))
			}
			if ev.indexBehindHead() {
				lines = append(lines, "index behind HEAD")
			}
		}
		if url := str(c.Target, "url"); c.Kind == "source" && url != "" && ev.urlSource != nil {
			captured := str(c.Saw, "hash")
			row, _ := ev.urlSource(url, captured)
			lines = append(lines, "url "+url+" "+captured+" "+row.State)
			if row.State == "edited" {
				// Another observation may be a different edit to the same baseline.
				lines = append(lines, "url observed "+row.At+" "+row.Hash)
				if !row.currentEdit(captured) {
					lines = append(lines, "url edit unavailable "+url+" "+captured)
				}
			}
			// The freshness class, not the time: a lapsed observation and a
			// renewed one give different keys, so neither verdict outlives
			// the other. A current one adds nothing, which keeps the
			// evaluation hash that judge confirmations are bound to.
			if row.State == "same" && linkLapsed(row.At) {
				lines = append(lines, "url lapsed "+url+" "+captured)
			}
		}
	}
	sort.Strings(lines)
	sum := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	return "sha256:" + hex.EncodeToString(sum[:])
}
