package check

import (
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
)

// Roles.
const (
	Complete   = "complete"
	Supporting = "supporting"
)

// Verdicts, as stored in hooks.db.
const (
	Held    = "held"
	Changed = "changed"
	Broken  = "broken"
	Unknown = "unknown"
)

// Status is the outcome of one check.
type Status string

const (
	// Pass: the check read its target and saw what it saw when written.
	Pass Status = "pass"
	// Fail: the target is there and says something else.
	Fail Status = "fail"
	// Gone: the file, key, script or section the check names no longer exists.
	Gone Status = "gone"
	// Floor: the check can't be evaluated here (unreadable input, a kind not
	// built yet, a URL); its recorded file hashes decide.
	Floor Status = "floor"
)

// CheckResult explains one check's outcome.
type CheckResult struct {
	Index  int    `json:"index"`
	Kind   string `json:"kind"`
	Role   string `json:"role"`
	Status Status `json:"status"`
	// MissingDirectCall vetoes a model confirmation, never a proposed rewrite.
	MissingDirectCall bool `json:"missing_direct_call,omitempty"`
	// Reason is a short plain sentence for people, "" on a pass.
	Reason string `json:"reason,omitempty"`
	// Now is what the check reads today, when it could read it.
	Now any `json:"now,omitempty"`
	// FilesChanged lists recorded files whose hash differs today, or that
	// are missing.
	FilesChanged []string      `json:"files_changed,omitempty"`
	Relink       *SymbolRelink `json:"relink,omitempty"`
}

// CompleteGone reports a complete check whose target no longer exists.
// The file left; an edit that still has the file is not this. A generated
// claim that was never true counts too: no uncommitted edit explains it.
func (r Result) CompleteGone() bool {
	if r.setup {
		return true
	}
	for _, c := range r.Checks {
		if c.Role == Complete && c.Status == Gone {
			return true
		}
	}
	return false
}

// Result is one entry's verdict and why.
type Result struct {
	Conflict string        `json:"conflict,omitempty"`
	EntryID  string        `json:"entry_id"`
	Verdict  string        `json:"verdict"`
	Checks   []CheckResult `json:"checks"`
	// Inputs maps every file the evaluation read to its hash today
	// ("missing" or "unreadable" when it couldn't be read).
	Inputs         map[string]string `json:"inputs"`
	EvaluationHash string            `json:"evaluation_hash,omitempty"`
	Label          string            `json:"label,omitempty"`
	// setup: a saved Setup claim contradicts its own evidence (setup_guard.go).
	setup bool
}

// Evaluator evaluates entries against one checkout. It reads each file once.
type Evaluator struct {
	layers       *layerStage
	policies     []policyText
	conflicts    map[*Entry]counterEvidence
	files        *files
	scopeMissing map[string]bool
	scopeFiles   map[string]Status
	deadline     time.Time
	index        Index
	graph        Graph
	// behind caches whether the index predates the checkout's HEAD: 0 unread, 1 no, 2 yes.
	behind    int
	urlSource func(url, capturedHash string) (urlObservation, bool)
	// A delivery check proves scope membership on disk and uses only exact
	// symbol spans. It cannot wait for an index refresh or search for moves.
	deliveryScopes map[string]bool
	// owners caches whether a CODEOWNERS pattern names a file or a folder.
	owners      map[string]string
	setupChecks map[*Entry]setupFinding
}

// NewEvaluator opens a checkout for reading. Reads never leave it.
func NewEvaluator(checkout string) (*Evaluator, error) {
	f, err := openFiles(checkout)
	if err != nil {
		return nil, err
	}
	return &Evaluator{files: f}, nil
}

// LimitDelivery bounds synchronous candidate verification apart from the
// background evaluator, which can inspect larger evidence files.
func (ev *Evaluator) LimitDelivery(deadline time.Time) {
	ev.deadline = deadline
	ev.files.maxBytes = deliveryFileBytes
	ev.deliveryScopes = map[string]bool{}
}

func (ev *Evaluator) overdue() bool {
	return !ev.deadline.IsZero() && !time.Now().Before(ev.deadline)
}

// MissingScope checks concrete paths without walking the checkout. Globs
// without a fixed prefix have no path to disprove this way. A workflow can
// depend on many different packages, so overlap a bounded batch of cold
// metadata reads. The caller alone reads and writes the per-evaluator cache.
func (ev *Evaluator) MissingScope(scopes []string) bool {
	type lookup struct {
		scope, prefix string
		missing       bool
	}
	const batchSize = 8
	for len(scopes) > 0 {
		var batch [batchSize]lookup
		n := 0
		for len(scopes) > 0 && n < batchSize {
			scope := scopes[0]
			scopes = scopes[1:]
			if missing, seen := ev.scopeMissing[scope]; seen {
				if missing {
					return true
				}
				continue
			}
			prefix := scope
			if i := strings.IndexAny(prefix, "*?[]{}"); i >= 0 {
				slash := strings.LastIndex(prefix[:i], "/")
				if slash < 0 {
					continue
				}
				prefix = prefix[:slash]
			}
			if safeRelative(prefix) {
				batch[n] = lookup{scope: scope, prefix: prefix}
				n++
			}
		}
		if n == 0 {
			break
		}
		if ev.scopeMissing == nil {
			ev.scopeMissing = map[string]bool{}
		}
		read := func(p *lookup) {
			info, err := ev.files.root.Stat(p.prefix)
			p.missing = err != nil || p.prefix != p.scope && !info.IsDir()
		}
		if n < 3 {
			for i := range n {
				read(&batch[i])
			}
		} else {
			var wg sync.WaitGroup
			for i := 1; i < n; i++ {
				wg.Go(func() { read(&batch[i]) })
			}
			read(&batch[0])
			wg.Wait()
		}
		for _, p := range batch[:n] {
			ev.scopeMissing[p.scope] = p.missing
			if p.missing {
				return true
			}
		}
	}
	return false
}

// Close releases the checkout.
func (ev *Evaluator) Close() error { return ev.files.Close() }

// EvaluateItem projects the delivery codec onto the evaluator, preserving
// trigger-dependent checks as well as the ordinary file checks.
func (ev *Evaluator) EvaluateItem(e *entries.Entry) Result {
	entry := Entry{OneLine: e.OneLine, ID: e.ID, Kind: e.Kind, Status: e.Status, When: e.When, Source: e.Source}
	for _, c := range e.Checks {
		entry.Checks = append(entry.Checks, Check(c))
	}
	return ev.Evaluate(&entry)
}

// Evaluate gives one entry its verdict.
//
//   - A retired entry, or a complete check that fails or whose target is
//     gone, is broken.
//   - A supporting check that fails or is gone makes it changed: the judge
//     decides.
//   - A check that can't be evaluated falls back to its file hashes: any
//     recorded file that differs or is missing makes it changed; with no
//     recorded files it is unknown.
//   - Passing checks hold, even if their files changed around them.
//   - An entry with no checks is unknown: nothing tests it.
func (ev *Evaluator) Evaluate(e *Entry) Result {
	res := Result{EntryID: e.ID, Checks: make([]CheckResult, 0, len(e.Checks)), Inputs: map[string]string{}}
	verdict := Held
	raise := func(v string) {
		if rank(v) > rank(verdict) {
			verdict = v
		}
	}
	if e.Status == "retired" {
		raise(Broken)
	}
	if len(e.Checks) == 0 {
		raise(Unknown)
	}
	// Every script the entry names is gone: nothing is left for it to be
	// about, so no judgment is needed and it is broken however the checks
	// were weighted.
	scriptsGone := len(e.Checks) > 0
	legacyWorkflow := workflowWithoutSteps(e)
	claims := workflowClaims(e)
	unsupportedCI := claims != nil && !ev.supportsWorkflowClaims(e, claims)
	if unsupportedCI {
		if shifted := ev.shiftedWorkflow(e, claims); shifted != e && ev.supportsWorkflowClaims(shifted, claims) {
			e, unsupportedCI = shifted, false
		} else {
			raise(Changed)
		}
	}
	learned := e.pinsSymbols()
	for i, c := range e.Checks {
		if ev.overdue() {
			res.Verdict = Unknown
			return res
		}
		var r CheckResult
		if e.headerCheck() {
			if ev.headerMatches(e.Source.Ref, c) {
				r = CheckResult{Status: Pass, Now: c.Saw["count"]}
			} else if _, miss, ok := ev.readTarget(e.Source.Ref); !ok {
				r = miss
			} else {
				r = CheckResult{Status: Fail, Reason: "the generated file marker no longer matches the header"}
			}
		} else if c.Kind == "symbol" && learned {
			// A matching implementation under another name cannot vouch
			// for prose naming this particular declaration.
			r = ev.symbolCheck(c, true)
			if r.Status == Gone && ev.deliveryScopes == nil {
				r = ev.learnedMove(e, c, r)
			}
		} else {
			r = ev.runWithTriggers(c, e.When)
		}
		if r.Status == Pass && ev.unindexedLayer(e, c) {
			r = CheckResult{Status: Floor, Reason: "the file index has not verified the current source directory"}
			raise(Unknown)
		}
		r.Index, r.Kind, r.Role = i, c.Kind, c.Role
		if c.Kind == "symbol" && r.Status == Fail {
			if target := e.directCall(); target != "" && !ev.hasDirectCall(c, target) {
				r.MissingDirectCall = true
				r.Reason = "the changed definition no longer shows the stated direct call to " + target
			}
		}
		if c.Kind != "legacy-grounding" && c.Kind != "fixture" {
			r.FilesChanged = ev.floor(c, res.Inputs)
		}
		if r.Status == Pass && legacyScript(e, c) && (c.Files[str(c.Target, "file")] == "" || len(r.FilesChanged) > 0) {
			r.Status, r.Reason = Floor, "the manifest changed before the original script could be verified"
			raise(Changed)
		}
		// Older CI procedures only recorded the trigger and a local
		// script. A changed workflow might have dropped the invocation.
		// We cannot reconstruct the old steps from a file digest alone.
		if legacyWorkflow && c.Kind == "key" && str(c.Target, "file") == e.Source.Ref && r.Status == Pass && len(r.FilesChanged) > 0 {
			r.Status, r.Reason = Floor, "workflow changed since its commands were observed"
		}
		if unsupportedCI && r.Status == Pass && str(c.Target, "file") == e.Source.Ref && (c.Kind == "key" || legacyWorkflow) {
			r.Status, r.Reason = Floor, "the workflow no longer confirms the stated command or when and where it runs"
		}
		// A moved line range is stale even if the words still match. A
		// learned locator must pass the same exact check during recall.
		if e.Kind == "rule" && e.Source.PackageNotice(e.ID) && c.Kind == "source" && r.Status == Pass {
			doc := str(c.Target, "file")
			if c.Files[doc] == "" || len(r.FilesChanged) > 0 &&
				(len(r.FilesChanged) != 1 || r.FilesChanged[0] != doc || !ev.files.read(doc).samePackageDocument(c.Files[doc])) {
				r.Status, r.Reason = Fail, "package guidance needs a fresh location"
			}
		}
		if r.Relink != nil {
			res.Inputs[r.Relink.File] = inputState(ev.files.read(r.Relink.File))
		}
		switch r.Status {
		case Fail, Gone:
			// A relocated but edited quote needs interpretation even if it
			// is the entire evidence. A missing complete quote still breaks.
			if c.Role == Complete && !(c.Kind == "quote" && r.Status == Fail) {
				raise(Broken)
			} else {
				raise(Changed)
			}
		case Floor:
			switch {
			case len(r.FilesChanged) > 0:
				raise(Changed)
			case c.Kind == "legacy-grounding" || len(c.Files) == 0:
				raise(Unknown)
			}
		}
		scriptsGone = scriptsGone && r.Status == Gone && namesScript(c)
		res.Checks = append(res.Checks, r)
	}
	if scriptsGone {
		raise(Broken)
	}
	// Matching hashes prove the evidence is unchanged, not that an earlier
	// Setup build read it correctly.
	if i, reason := ev.setupProblem(e); reason != "" {
		res.setup = true
		res.Conflict = reason
		if c := &res.Checks[i]; c.Status == Pass || c.Status == Floor {
			c.Status, c.Reason = Fail, reason
		}
		raise(Broken)
	}
	if evidence := ev.conflict(e); evidence.reason != "" {
		res.Conflict = evidence.reason
		raise(Changed)
	}
	res.Verdict = verdict
	if ev.overdue() {
		res.Verdict = Unknown
	}
	return res
}

// namesScript reports a check that only asks whether a named script or
// target exists, so its absence says the claim has nothing left to stand on.
func namesScript(c Check) bool {
	if c.Kind == "command" {
		return true
	}
	_, member := c.Target["member"]
	return c.Kind == "key" && !member && strings.HasPrefix(str(c.Target, "pointer"), "/scripts/")
}

func rank(v string) int {
	switch v {
	case Broken:
		return 3
	case Changed:
		return 2
	case Unknown:
		return 1
	}
	return 0
}

// floor compares a check's recorded file hashes with today's, and notes
// every file read in inputs.
func (ev *Evaluator) floor(c Check, inputs map[string]string) []string {
	var changed []string
	for path, want := range c.Files {
		if ev.overdue() {
			break
		}
		r := ev.files.read(path)
		inputs[path] = inputState(r)
		if !r.same(want) {
			changed = append(changed, path)
		}
	}
	// An authored check may omit a target from its recorded floor. The result
	// still names every explicit target read, without changing floor semantics.
	if file := str(c.Target, "file"); file != "" {
		inputs[file] = inputState(ev.files.read(file))
	}
	if c.Kind == "pattern" {
		if file := exactPatternFile(c.Target); file != "" {
			inputs[file] = inputState(ev.files.read(file))
		}
	}
	sort.Strings(changed)
	return changed
}

func inputState(r fileRead) string {
	switch {
	case errors.Is(r.err, errMissing):
		return "missing"
	case r.err != nil:
		return "unreadable"
	}
	return r.hash
}

func (ev *Evaluator) run(c Check) CheckResult { return ev.runWithTriggers(c, nil) }

func (ev *Evaluator) runWithTriggers(c Check, when []entries.Trigger) CheckResult {
	switch c.Kind {
	case "key":
		return ev.key(c)
	case "command":
		return ev.command(c)
	case "section":
		return ev.section(c)
	case "source":
		return ev.source(c)
	case "value":
		return ev.valueCheck(c)
	case "symbol":
		return ev.symbolCheck(c, false)
	case "legacy-grounding":
		return CheckResult{Status: Floor, Reason: "legacy grounding needs review"}
	case "pattern":
		return ev.patternCheck(c)
	case "relation":
		return ev.relationCheck(c)
	case "fixture":
		return fixtureCheck(c, when)
	case "scope":
		return ev.scopeCheck(c)
	case "quote":
		return ev.quoteCheck(c)
	case "until":
		return ev.untilCheck(c)
	}
	return CheckResult{Status: Floor, Reason: fmt.Sprintf("%s checks are not evaluated yet", c.Kind)}
}

func str(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

// readTarget reads the check's target file, mapping read problems to a
// result. ok is false when the caller should return res.
func (ev *Evaluator) readTarget(file string) (data []byte, res CheckResult, ok bool) {
	r := ev.files.read(file)
	switch {
	case errors.Is(r.err, errMissing):
		return nil, CheckResult{Status: Gone, Reason: file + " no longer exists"}, false
	case r.err != nil:
		return nil, CheckResult{Status: Floor, Reason: file + " can't be read"}, false
	}
	return r.data, CheckResult{}, true
}

// key: the value at a JSON Pointer in a JSON or YAML file.
func (ev *Evaluator) key(c Check) CheckResult {
	file, pointer := str(c.Target, "file"), str(c.Target, "pointer")
	data, res, ok := ev.readTarget(file)
	if !ok {
		return res
	}
	doc, err := parseConfig(file, data)
	if err != nil {
		return CheckResult{Status: Floor, Reason: file + " can't be parsed"}
	}
	now, found := resolvePointer(doc, pointer)
	if raw, member := c.Target["member"]; member {
		name, valid := memberName(raw)
		if !valid || c.Saw["value"] != true {
			return CheckResult{Status: Floor, Reason: "invalid membership check"}
		}
		if !found {
			return CheckResult{Status: Fail, Reason: "declared dependency is absent", Now: false}
		}
		present, err := dependencyMember(now, name)
		if err != nil {
			return CheckResult{Status: Floor, Reason: "dependency container can't be interpreted"}
		}
		if !present {
			return CheckResult{Status: Fail, Reason: "declared dependency is absent", Now: false}
		}
		return CheckResult{Status: Pass, Now: true}
	}
	if !found {
		return CheckResult{Status: Gone, Reason: fmt.Sprintf("%s has no %s", file, pointer)}
	}
	if !equalValues(now, c.Saw["value"]) {
		return CheckResult{Status: Fail, Reason: fmt.Sprintf("%s %s changed", file, pointer), Now: now}
	}
	return CheckResult{Status: Pass, Now: now}
}

func (e *Entry) pinsSymbols() bool {
	return e.Source.Learned(e.ID) || entries.LearnedID(e.ID)
}

// An existence-only Setup check predates script hashes. It can be
// upgraded only from the original bytes. A changed manifest cannot be
// the source of both the new baseline and the proof that nothing changed.
func legacyScript(e *Entry, c Check) bool {
	if c.Kind != "command" || c.Target["checkScript"] != nil {
		return false
	}
	setup := e.Kind == "recipe" && e.Source.Producer == "setup-recipe"
	ci := e.Kind == "procedure" && e.Source.Type == "ci" && (e.Source.Producer == "code-facts" ||
		(e.Source.Producer == "" && strings.HasPrefix(e.ID, "mx_fact") && c.Files[str(c.Target, "file")] != ""))
	file, pointer := str(c.Target, "file"), str(c.Target, "pointer")
	return (setup || ci) && (path.Base(file) == "package.json" && strings.HasPrefix(pointer, "/scripts/") ||
		file == "tox.ini" && strings.HasSuffix(pointer, "/commands"))
}

// workflowWithoutSteps detects the legacy trigger-only workflow check.
// An exact hash of the invocation permits unrelated workflow edits.
func workflowWithoutSteps(e *Entry) bool {
	if e.Kind != "procedure" || e.Source.Type != "ci" {
		return false
	}
	for _, c := range e.Checks {
		if c.Kind == "command" && c.Target["checkScript"] == true && str(c.Target, "file") == e.Source.Ref {
			return false
		}
	}
	return true
}

// command: the script, target or step a command runs still exists.
func (ev *Evaluator) command(c Check) CheckResult {
	file, pointer := str(c.Target, "file"), str(c.Target, "pointer")
	data, res, ok := ev.readTarget(file)
	if !ok {
		return res
	}
	_, pinned := c.Target["checkScript"]
	_, hashed := c.Saw["hash"]
	if pinned != hashed || pinned && (c.Target["checkScript"] != true || c.Saw["exists"] != true || pointer == "" || !hashPattern().MatchString(str(c.Saw, "hash"))) {
		return CheckResult{Status: Fail, Reason: "invalid script proof"}
	}
	exists := false
	if isMakefile(file) && !pinned {
		exists = makeTargets(data)[strings.TrimPrefix(strings.ReplaceAll(strings.ReplaceAll(pointer, "~1", "/"), "~0", "~"), "/")]
	} else {
		doc, err := parseConfig(file, data)
		if err != nil {
			// A script file (a finish line's `scripts/check.mjs`, a Rakefile) is not a
			// config document. The command check only asks that the file is still there
			// and not empty. An edit that leaves it non-empty keeps the check: the
			// command the person runs is unchanged, the same way a make target stays
			// held while its recipe changes. A real pointer on a parsed file still has to resolve.
			if !pinned && errors.Is(err, errUnsupported) && (pointer == "" || pointer == "/") {
				exists = len(strings.TrimSpace(string(data))) > 0
			} else {
				return CheckResult{Status: Floor, Reason: file + " can't be parsed"}
			}
		} else {
			value, found := resolvePointer(doc, pointer)
			body, text := value.(string)
			script := path.Base(file) == "package.json" && strings.HasPrefix(pointer, "/scripts/")
			exists = found && (text && strings.TrimSpace(body) != "" || !text && !script && !pinned)
			if exists && script {
				if selector := workspaceSelector(str(c.Target, "run")); selector != "" {
					name, _ := resolvePointer(doc, "/name")
					if name != selector {
						return CheckResult{Status: Fail, Reason: file + " no longer names the selected workspace"}
					}
				}
			}
			if exists && pinned && hashBytes([]byte(body)) != str(c.Saw, "hash") {
				return CheckResult{Status: Fail, Reason: file + " script text changed", Now: true}
			}
		}
	}
	want, _ := c.Saw["exists"].(bool)
	switch {
	case exists == want:
		return CheckResult{Status: Pass, Now: exists}
	case !exists:
		return CheckResult{Status: Gone, Reason: fmt.Sprintf("%s no longer defines %s", file, pointer), Now: false}
	}
	return CheckResult{Status: Fail, Reason: fmt.Sprintf("%s now defines %s", file, pointer), Now: true}
}

// Match only name selectors emitted by setup. npm's workspace selector
// names a directory, so a package rename does not invalidate it.
func workspaceSelector(run string) string {
	w := strings.Fields(run)
	if len(w) != 5 {
		return ""
	}
	switch {
	case w[0] == "pnpm" && w[1] == "--filter" && w[3] == "run",
		w[0] == "yarn" && w[1] == "workspace" && w[3] == "run":
		return w[2]
	case w[0] == "bun" && w[1] == "run" && w[2] == "--filter":
		return w[3]
	}
	return ""
}

// section: a Markdown section's text, ignoring whitespace.
func (ev *Evaluator) section(c Check) CheckResult {
	file, title := str(c.Target, "file"), str(c.Target, "heading")
	data, res, ok := ev.readTarget(file)
	if !ok {
		return res
	}
	body, found := section(data, title)
	if !found {
		return CheckResult{Status: Gone, Reason: fmt.Sprintf("%s has no section %q", file, title)}
	}
	now := textHash(body)
	if now != str(c.Saw, "hash") {
		return CheckResult{Status: Fail, Reason: fmt.Sprintf("section %q of %s was edited", title, file), Now: now}
	}
	return CheckResult{Status: Pass, Now: now}
}

// source: the file a rule came from, unedited apart from whitespace. URL
// sources need the network, which the free stage never uses.
func (ev *Evaluator) source(c Check) CheckResult {
	file := str(c.Target, "file")
	if file == "" {
		return ev.urlCheck(c)
	}
	data, res, ok := ev.readTarget(file)
	if !ok {
		return res
	}
	now := textHash(string(data))
	if now != str(c.Saw, "hash") {
		return CheckResult{Status: Fail, Reason: file + " was edited", Now: now}
	}
	return CheckResult{Status: Pass, Now: now}
}
