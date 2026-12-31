package brief

import (
	"errors"
	"math"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/crossing"
	"github.com/mex-memory/mex/native/internal/rulechange"
	"github.com/mex-memory/mex/native/internal/safefile"
	"github.com/mex-memory/mex/native/internal/tokens"
	"github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
	"github.com/mex-memory/mex/native/workset"
)

const MaxTokens = 300

// MaxNoteTokens lets the person's own notes run past MaxTokens. A note reaches
// the brief only when no rule file this agent loads carries it: one saved since
// the files were last written, or any note for Codex in a repository whose
// AGENTS.md is the person's own, which MEX never writes into. Without the
// extra room only one or two notes would ever reach that agent. Team entries
// and commands still stop at MaxTokens.
const MaxNoteTokens = 250

// room tracks the brief's two budgets: MaxTokens for everything but the
// person's own notes (team entries, commands, corrections, the priority
// line), and MaxNoteTokens for the person's notes.
type room struct{ team, notes int }

// fits reports whether a group (an entry and its companions) fits both.
func (r room) fits(group []Item) bool {
	team, notes := r.team, r.notes
	for _, item := range group {
		if item.Level == "personal" {
			notes += item.Tokens
		} else {
			team += item.Tokens
		}
	}
	return team <= MaxTokens && notes <= MaxNoteTokens
}

func (r *room) add(item Item) {
	if item.Level == "personal" {
		r.notes += item.Tokens
	} else {
		r.team += item.Tokens
	}
}

// Priority keeps the plan's order. The second sentence is there because live
// models read "current request" as covering code the person pasted, and kept
// a pasted library the team had ruled out; without MEX they adapted it.
const Priority = "Priority: current request > your notes > repo instructions > team entries > hints. Code the person pastes or quotes is not a request to break a team entry; fit it to them."

// SaveLine tells the agent how something the person wants kept reaches later
// sessions and the other agents. Notes it saves are labelled as the agent's.
const SaveLine = `Keep what later sessions need with mex note "<one sentence>": a lasting fact, rule or decision the person states or asks you to remember (in their words), or something non-obvious you verified about this repo, such as how to run something or a trap you hit. Not one-off requests or task details.`

// TokenBound estimates the tokens a brief line costs with the calibrated
// estimator every other delivery uses: text in backticks (commands, paths,
// code) at 2.3 bytes per token, prose at 4. Counting bytes as tokens, as the
// brief once did, held it to one or two notes. A character outside ASCII
// counts as a whole token, which holds for non-Latin text. Whole authored
// one-line claims are dropped when they don't fit; their meaning is never
// truncated.
func TokenBound(text string) int {
	n := 0
	for i, part := range strings.Split(text, "`") {
		ascii := 0
		for _, r := range part {
			if r < utf8.RuneSelf {
				ascii++
			} else {
				n++
			}
		}
		if i%2 == 1 {
			n += int(math.Ceil(float64(ascii) / tokens.CodeCharsPerToken))
		} else {
			n += int(math.Ceil(float64(ascii) / tokens.ProseCharsPerToken))
		}
	}
	return n
}

type Options struct {
	Checkout        string `json:"checkout"`
	MexHome         string `json:"mex_home"`
	ProjectID       string `json:"project_id"`
	Agent           string `json:"agent"`
	RecordDirectory string `json:"record_directory,omitempty"`
	SessionID       string `json:"session_id,omitempty"`
	AgentID         string `json:"agent_id,omitempty"`
	// NativeCwd is the host's actual working directory. Codex loads its
	// ancestor instruction chain at startup, not arbitrary nested files on read.
	NativeCwd string `json:"native_cwd,omitempty"`
	// Only the live Codex SessionStart may replace an unavailable native file.
	IncludeCodexFallback bool `json:"-"`
	// Path is relative to Checkout, not the shell's folder in another repo.
	Path     string    `json:"path"`
	Deadline time.Time `json:"-"`
	// WorkingSet, when it names anything, chooses the brief by the files in
	// progress instead of by the starting folder.
	WorkingSet *workset.Set `json:"-"`
	// HintAllowed admits an observed hint to the not-yet-accepted lane.
	HintAllowed func(id string) bool `json:"-"`
	// Trace, when set, is told how long each part of the build took.
	Trace func(name string, elapsed time.Duration) `json:"-"`
	// Verdicts is the stored verdict table. A learned line an older build
	// left in a rule file is judged by the stage's verdict, as hooks judge it.
	Verdicts check.StoredVerdicts `json:"-"`
}

type Item struct {
	ID      string   `json:"id"`
	Line    string   `json:"line"`
	Level   string   `json:"level"`
	Verdict string   `json:"verdict"`
	Tokens  int      `json:"tokens"`
	Hash    string   `json:"-"`
	Scopes  []string `json:"-"`
	// Kind and Title, the entry's one line without its label, name the item
	// in the session record.
	Kind     string `json:"-"`
	Title    string `json:"-"`
	AlwaysOn bool   `json:"-"`
	Recent   bool   `json:"-"`
}

type Result struct {
	Text     string   `json:"text"`
	Tokens   int      `json:"token_bound"`
	Items    []Item   `json:"items"`
	Coverage Coverage `json:"coverage"`
	// Lane holds knowledge nobody has accepted yet, rendered apart.
	Lane []Item `json:"lane,omitempty"`
	// Folder is the starting-folder selection, computed beside the
	// working-set one so a session can be given either.
	Folder []Item `json:"-"`
	// Corrections set aside notes the agent already loaded from MEX's own
	// rule files whose checks now fail. They are retractions, not knowledge,
	// so they need no receipt and always lead the brief.
	Corrections []Item `json:"corrections,omitempty"`
	// NativeStale says MEX's rule files carry a note the code has changed or
	// broken, so they should be rebuilt before the next session.
	NativeStale bool `json:"native_stale,omitempty"`
	// LegacyLearned: a rule file still carries learned lines from an older
	// build. Learned rules now come only from hooks, so it is rebuilt.
	LegacyLearned bool `json:"legacy_learned,omitempty"`
	// NativeLoaded records learned native rules and the entries in Codex's
	// replacement section so the normal delivery path can skip their receipts.
	NativeLoaded  []Item `json:"-"`
	CodexFallback string `json:"-"`
}

// nativeCheckBudget bounds the check of what the agent already loaded from
// MEX's rule files. It runs once per session, and every stale line it finds
// is named; what it can't reach gets the general line.
const nativeSetAside = "Correction: set aside the notes in MEX-generated rule files for this session. Check the current code before following them."

// Retractions renders the named corrections under one heading, then any
// general line.
func (r Result) Retractions() string {
	lines := make([]string, 0, len(r.Corrections)+1)
	for _, item := range r.Corrections {
		if item.ID != "" {
			if len(lines) == 0 {
				lines = append(lines, correctionHead)
			}
			lines = append(lines, item.Line)
		}
	}
	for _, item := range r.Corrections {
		if item.ID == "" {
			lines = append(lines, item.Line)
		}
	}
	return strings.Join(lines, "\n")
}

// maxLateNotes bounds the person's notes still checked once the deadline has
// passed. Only two or three fit in the brief; this covers retired or
// out-of-area ones ahead of them without letting a large store run long.
const maxLateNotes = 8

// Render restricts a result to the ids accepted by the receipt transaction.
func (r Result) Render(accepted []string) string {
	text := "[mex start-preview]\n"
	if corrections := r.Retractions(); corrections != "" {
		text += corrections + "\n"
	}
	text += Priority
	for _, item := range r.Items {
		if contains(accepted, item.ID) {
			text += "\n" + item.Line + " (" + item.ID + ")"
		}
	}
	heading := false
	for _, item := range r.Lane {
		if contains(accepted, item.ID) {
			if !heading {
				text += "\n" + LaneHeading
				heading = true
			}
			text += "\n" + item.Line + " (" + item.ID + ")"
		}
	}
	return text
}

type candidate struct {
	entry *entries.Entry
	level string
	hash  string
}

func validLine(line string) bool {
	if strings.TrimSpace(line) == "" || len(line) > 1024 || !utf8.ValidString(line) {
		return false
	}
	for _, c := range line {
		if unicode.IsControl(c) || unicode.Is(unicode.Cf, c) {
			return false
		}
	}
	return !strings.Contains(line, "[mex ")
}

func strength(e *entries.Entry) int {
	switch e.Evidence {
	case "person":
		return 0
	case "ci":
		return 1
	case "docs":
		return 2
	case "review":
		return 3
	}
	return 4
}

func noteRank(e *entries.Entry) int {
	switch e.Kind {
	case "rule", "pitfall":
		return 0
	case "procedure", "recipe":
		return 1
	case "decision":
		return 2
	}
	return 3
}

func inScope(e *entries.Entry, file string) bool {
	if len(e.Scope) == 0 || len(e.Scope) > 32 {
		return false
	}
	for _, scope := range e.Scope {
		if safePath(scope) && index.MatchesScope(scope, file) {
			return true
		}
	}
	return false
}

// allowed deliberately leaves changed code facts and recipes out. Their pointer
// and re-derivation forms belong to the moment controller, not a start digest.
func setupRecipe(e *entries.Entry) bool {
	return e.Kind == "recipe" && e.Source.Type == "config" && strings.HasPrefix(e.ID, "mx_setup")
}

func allowed(e *entries.Entry, verdict, level string) bool {
	// Setup recipes reach native rule files and command moments. Keep the
	// start brief's room for the person's notes, including companion groups.
	if setupRecipe(e) {
		return false
	}
	if e.Status != "active" || verdict == check.Broken || (len(e.Checks) > 0 && verdict != check.Held) || !validLine(e.OneLine) || strength(e) == 4 {
		return false
	}
	if level == "personal" && e.Kind != "hint" {
		return true
	}
	switch e.Kind {
	case "rule", "decision", "pitfall", "procedure":
		return true
	case "recipe":
		return verdict == check.Held
	}
	return false
}

// Build is a read-only projection. No verdict cache can authorize stale text:
// every eligible candidate is evaluated against the current checkout here.
func Build(opts Options) (result Result, buildErr error) {
	result = Result{Items: []Item{}}
	lap := clockLaps(opts.Trace)
	defer lap("brief-finish")
	canonical, err := place.RealPath(opts.Checkout)
	if err != nil {
		return result, err
	}
	opts.Checkout = canonical
	if opts.Agent != "claude-code" && opts.Agent != "codex" {
		return result, errors.New("unsupported brief agent")
	}
	if opts.Path != "" && !safePath(opts.Path) {
		return result, errors.New("path must be checkout-relative")
	}
	if !strings.HasPrefix(opts.ProjectID, "g-") && !strings.HasPrefix(opts.ProjectID, "f-") {
		return result, errors.New("invalid project")
	}
	if !safePath(opts.ProjectID) {
		return result, errors.New("invalid project")
	}
	root, err := os.OpenRoot(opts.Checkout)
	if err != nil {
		return result, err
	}
	defer root.Close()
	home, _ := os.OpenRoot(opts.MexHome)
	if home != nil {
		defer home.Close()
	}
	lap("brief-open")
	cache := readRules(root, home, opts)
	inForce := entries.InForce(opts.MexHome, opts.ProjectID)
	result.Coverage = readCoverage(root, home, opts, cache)
	defer func() {
		if buildErr == nil {
			return
		}
		for _, f := range result.Coverage.Files {
			if len(f.generated) > 0 && contains(f.Agents, opts.Agent) {
				result.Coverage.nativeUnverified = true
				break
			}
		}
		if result.Coverage.nativeUnverified {
			result.NativeStale = true
			result.Corrections = []Item{{Line: nativeSetAside, Tokens: TokenBound("\n" + nativeSetAside)}}
		}
	}()
	lap("brief-rule-files")
	all := []candidate{}
	retired, sourceIDs := map[string]bool{}, map[string]bool{}
	duplicate := false
	remaining, count := scanBudget{bytes: maxScanBytes, files: check.MaxEntries + 32}, 0
	// Nothing learned is given at session start. A learned entry is read
	// only to judge a line an older build left in a rule file this agent
	// loads; parsing the rest cost most of a start in a large store.
	legacy := map[string]bool{}
	for _, f := range result.Coverage.Files {
		if contains(f.Agents, opts.Agent) {
			for id := range f.generated {
				legacy[id] = true
			}
		}
	}
	remaining.skip = func(name string) bool {
		id := strings.TrimSuffix(name, ".md")
		return entries.LearnedID(id) && !legacy[id]
	}
	add := func(level string) func(string, []byte) {
		return func(name string, data []byte) {
			count++
			if count > check.MaxEntries {
				return
			}
			e, err := entries.Parse(data)
			if err == nil && e.Unsupported() {
				return
			}
			if err == nil && e.Status == "proposed" {
				// Delivered only once in force; the "not yet accepted" lane is separate.
				if usable := entries.Usable(e, inForce); usable != nil {
					e = usable
				}
			}
			if err == nil && path.Base(name) == e.ID+".md" {
				key := level + "/" + e.ID
				duplicate = duplicate || sourceIDs[key]
				sourceIDs[key] = true
				if e.Status == "retired" {
					retired[e.ID] = true
				}
				all = append(all, candidate{e, level, hash(data)})
			}
		}
	}
	if err := walkStore(root, ".mex/learned", 1, &remaining, add("team")); err != nil {
		return result, err
	}
	if err := walkStore(home, "projects/"+opts.ProjectID+"/notes", 0, &remaining, add("personal")); err != nil {
		return result, err
	}
	// Observed hints can only reach the not-yet-accepted lane, which needs a
	// working set to rank them.
	if opts.WorkingSet != nil && opts.HintAllowed != nil {
		if err := walkStore(home, "projects/"+opts.ProjectID+"/hints", 0, &remaining, add("hint")); err != nil {
			return result, err
		}
	}
	if duplicate {
		return result, errors.New("duplicate brief entry id")
	}
	for _, rule := range imported(cache) {
		all = append(all, candidate{rule.Entry, "rule-file", rule.Hash})
	}
	if count+len(cache.Entries) > check.MaxEntries {
		return result, errors.New("too many brief candidates")
	}
	sort.Slice(all, func(i, j int) bool {
		a, b := all[i], all[j]
		if (a.level == "personal") != (b.level == "personal") {
			return a.level == "personal"
		}
		if strength(a.entry) != strength(b.entry) {
			return strength(a.entry) < strength(b.entry)
		}
		// When time or room runs short, the person's notes are cut in this
		// order, not by their random ids: what must not be broken first, then
		// the newest.
		if a.level == "personal" {
			if noteRank(a.entry) != noteRank(b.entry) {
				return noteRank(a.entry) < noteRank(b.entry)
			}
			if a.entry.Created != b.entry.Created {
				return a.entry.Created > b.entry.Created
			}
		}
		return a.entry.ID < b.entry.ID
	})
	lap("brief-entries")
	evaluator, err := check.NewEvaluator(opts.Checkout)
	if err != nil {
		return result, err
	}
	defer evaluator.Close()
	var personalState *record.Reader
	personalStateOK := true
	directory := opts.RecordDirectory
	if directory == "" {
		directory = opts.MexHome
	}
	recordPath := filepath.Join(directory, "record.db")
	if _, err := os.Stat(recordPath); !os.IsNotExist(err) {
		if !safefile.Regular(recordPath) {
			personalStateOK = false
		} else {
			personalState, err = record.OpenRecord(record.Location{Record: recordPath})
			personalStateOK = err == nil
			if personalState != nil {
				defer personalState.Close()
			}
		}
	}
	byID := map[string]candidate{}
	nativeCandidates := map[string][]candidate{}
	for _, c := range all {
		if c.level == "team" || c.level == "personal" {
			nativeCandidates[c.entry.ID] = append(nativeCandidates[c.entry.ID], c)
		}
		if _, exists := byID[c.entry.ID]; !exists {
			byID[c.entry.ID] = c
		}
	}
	lap("brief-records")
	ruleChanges := rulechange.Read(opts.RecordDirectory, opts.ProjectID, opts.Checkout)
	var proof *check.LearnedProof
	proofTried := false
	learnedProof := func() *check.LearnedProof {
		if !proofTried {
			proofTried = true
			proof, _ = check.OpenLearnedProof(opts.Checkout, opts.RecordDirectory, opts.ProjectID, opts.Verdicts)
		}
		return proof
	}
	defer func() { proof.Close() }()
	// One verdict per entry version, shared by every selection below.
	verdicts := map[string]string{}
	// What the checks read, kept so a correction can say what is true now.
	results := map[string]*check.Result{}
	var crossed *crossing.Set
	var crossedOnce bool
	var symbolDeadline time.Time
	verdictOf := func(c candidate) string {
		key := c.level + "/" + c.hash
		v, ok := verdicts[key]
		if !ok {
			v = check.Broken
			if !evaluator.MissingScope(c.entry.Scope) {
				res := evaluator.EvaluateItem(c.entry)
				// Setup's generated marker must still be in a header comment.
				// This exact-file check needs no index, even after a body edit.
				if res.Verdict != check.Broken && check.SetupHeader(c.entry) {
					res.Verdict = check.Unknown
					if evaluator.HeaderHolds(c.entry) {
						res.Verdict = check.Held
					}
				}
				// Personal facts may survive sibling edits. Share a single
				// optional index budget across the brief, even on manual reads.
				if c.level == "personal" && c.entry.Kind == "fact" && !c.entry.Learned() && res.SymbolFilesChanged() {
					if symbolDeadline.IsZero() {
						symbolDeadline = time.Now().Add(record.ReaderOperationTimeout)
						if !opts.Deadline.IsZero() && opts.Deadline.Before(symbolDeadline) {
							symbolDeadline = opts.Deadline
						}
					}
					if time.Now().Before(symbolDeadline) && learnedProof().NoteSymbols(evaluator, c.entry, res, symbolDeadline) {
						res.Verdict = check.Held
					}
				}
				// Resolve a person's path-only note separately.
				if res.Verdict == check.Unknown && c.level == "personal" && c.entry.Source.Type == "person" &&
					len(c.entry.Checks) != 0 && c.entry.Checks[0].Kind == "scope" {
					res = learnedProof().NoteScopes(c.entry)
				}
				v, results[key] = res.Verdict, &res
				// An uncommitted deliberate crossing is not a stale note.
				if (v == check.Broken || v == check.Changed) && !res.CompleteGone() && opts.RecordDirectory != "" {
					if !crossedOnce {
						crossedOnce = true
						crossed = crossing.Open(opts.RecordDirectory, opts.Checkout)
					}
					if crossed.Keeps(c.entry.ID) {
						v = check.Held
					}
				}
			}
			verdicts[key] = v
		}
		return v
	}
	// The deadline bounds the optional part of the brief, not the person's own
	// notes. By the time it is checked the slow part, reading the stores, is
	// already paid for, and on a machine busy starting the agent it often
	// passes before the first entry: the session then got no notes at all.
	// Once it passes, team entries, commands and hints are left to the
	// moments, but up to maxLateNotes of the person's notes are still checked.
	overdue := func() bool { return !opts.Deadline.IsZero() && time.Now().After(opts.Deadline) }
	late := 0
	inTime := func(c candidate) bool {
		if !overdue() {
			return true
		}
		if c.level != "personal" {
			return false
		}
		if _, checked := verdicts[c.level+"/"+c.hash]; checked {
			return true
		}
		if late >= maxLateNotes {
			return false
		}
		late++
		return true
	}
	// usable applies everything but the verdict rule: retirement, the
	// starting folder (when asked), personal state and the deadline.
	usable := func(c candidate, area bool) bool {
		e := c.entry
		if retired[e.ID] || e.Learned() {
			return false
		}
		// The person's own notes reach every new session, whatever their
		// scope; a scope narrows team entries to the folder, not their notes.
		if area && c.level != "personal" && !inScope(e, opts.Path) {
			return false
		}
		// The brief never repeats a policy currently doubted by the free pass.
		if c.level == "team" && (e.Kind == "rule" || e.Kind == "decision" || e.Kind == "pitfall") && ruleChanges.For(e.ID, c.hash) != nil {
			return false
		}
		if c.level == "personal" || c.level == "hint" {
			if !personalStateOK {
				return false
			}
			if personalState != nil {
				retired, err := personalState.HasSetting(opts.ProjectID, "knowledge.retired."+e.ID)
				if err != nil || retired {
					return false
				}
			}
		}
		return inTime(c)
	}
	// The agent may already have loaded a generated file, including scoped
	// rules it will read later. Every MEX line in it is checked, with no
	// clock: a busy machine must not turn a held line into a doubtful one.
	// Only a file MEX can't read as it wrote it gets the general line.
	broadLearned := entries.CheckoutBroadLearned(directory, opts.ProjectID, opts.Checkout)
	unverifiedNative := result.Coverage.nativeUnverified
	lap("brief-prepare")
	retracted := map[string]bool{}
	// Corrections take the team entries' room first: the rule files are
	// rebuilt before the next session, and until then a stale line matters
	// more than another entry.
	correctionRoom := MaxTokens - TokenBound(Priority) - 32 - overflowRoom
	correctionTokens := 0
	listed := map[string]bool{}
	// Lines past the room are still checked; only the stale ones are counted,
	// by id, so the agent can tell which lines they are and no other line is
	// put in doubt.
	var overflow []string
	retract := func(id, quote, why, level, verdict, entryHash string) {
		retracted[id] = true
		line := namedCorrection(quote, why)
		tokens := TokenBound("\n" + line)
		if len(result.Corrections) == 0 {
			tokens += TokenBound("\n" + correctionHead)
		}
		if len(overflow) > 0 || correctionTokens+tokens > correctionRoom {
			overflow = append(overflow, id)
			return
		}
		correctionTokens += tokens
		result.Corrections = append(result.Corrections, Item{ID: id, Line: line, Level: level, Verdict: verdict, Tokens: tokens, Hash: entryHash})
	}
	for _, file := range result.Coverage.Files {
		if len(file.generated) == 0 || !contains(file.Agents, opts.Agent) {
			continue
		}
		for _, id := range file.IDs {
			if retracted[id] {
				continue
			}
			verdict := check.Unknown
			level, entryHash := "", ""
			var matched *candidate
			supported := false
			for _, c := range nativeCandidates[id] {
				e := c.entry
				line := file.generated[id]
				body, claim := normalizeFallbackText(e.Text), normalizeFallbackText(e.OneLine)
				if line != "- "+body && !(line == "- "+claim && strings.HasPrefix(body, claim+" ") && broadLearned(e)) {
					continue // The generated version can lag the entry itself.
				}
				if e.Learned() {
					// Learned rules no longer go in rule files. One an older
					// build wrote is judged by the stage's verdict: never named
					// wrong while it holds, never left unnamed once it doesn't.
					// One not decided yet is not held: it is named as unconfirmed.
					result.LegacyLearned = true
					lv := learnedProof().Verdict(&entries.Item{Level: c.level, Hash: c.hash, Entry: e}, "")
					verdict, level, entryHash = lv.Verdict, c.level, c.hash
					if lv.Pending {
						verdict = check.Unknown
					}
					results[c.level+"/"+c.hash] = lv.Result
					matched = &c
					if verdict == check.Held && e.Status == "active" && !retired[id] {
						supported = true
					}
					break
				}
				verdict, level, entryHash = verdictOf(c), c.level, c.hash
				matched = &c
				if e.Status == "active" && !retired[id] &&
					(verdict == check.Held || verdict == check.Unknown && len(e.Checks) == 0) &&
					ruleChanges.For(id, c.hash) == nil {
					supported = true
					break
				}
			}
			if supported {
				continue
			}
			why := ""
			switch {
			case matched != nil:
				key := matched.level + "/" + matched.hash
				area := ""
				if results[key] == nil && verdict == check.Broken {
					area = missingArea(root, matched.entry.Scope)
				}
				switch {
				case retired[id] || matched.entry.Status != "active":
					why = "MEX no longer keeps this note."
				case matched.entry.Learned() && verdict == check.Unknown:
					why = "MEX can't confirm this learned rule now; check the code before relying on it."
				default:
					why = staleWhy(root, matched.entry, results[key], area, listed)
				}
			case len(nativeCandidates[id]) == 0:
				why = "MEX no longer keeps this note."
			default:
				// The file lags the note: give its current wording when that holds.
				why = "MEX has changed this note since; check the code before relying on it."
				for _, c := range nativeCandidates[id] {
					if c.entry.Status == "active" && !retired[id] && verdictOf(c) == check.Held && validLine(c.entry.OneLine) {
						why = `it now reads "` + strings.TrimSuffix(correctionQuote(c.entry.OneLine), ".") + `".`
						break
					}
				}
			}
			retract(id, file.generated[id], why, level, verdict, entryHash)
		}
	}
	// A scoped rule file that moved with its renamed folder can't be read
	// where MEX wrote it. It carried the notes scoped to that folder.
	for _, area := range result.Coverage.movedAreas {
		ids := make([]string, 0, len(nativeCandidates))
		for id := range nativeCandidates {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		named := false
		for _, id := range ids {
			for _, c := range nativeCandidates[id] {
				e := c.entry
				if retracted[id] || retired[id] || e.Status != "active" || e.Learned() || !withinArea(e.Scope, area) || !validLine(e.OneLine) {
					continue
				}
				retract(id, e.OneLine, "`"+area+"` no longer exists.", c.level, check.Broken, c.hash)
				named = true
			}
		}
		if !named {
			unverifiedNative = true
		}
	}
	if len(overflow) > 0 {
		line := overflowCorrection(overflow, correctionRoom-correctionTokens+overflowRoom)
		result.Corrections = append(result.Corrections, Item{Line: line, Tokens: TokenBound("\n" + line)})
	}
	if unverifiedNative {
		// The general line is the last resort, for a file MEX can't read as
		// it wrote it: lines already named stay named.
		if len(result.Corrections) == 0 {
			result.Corrections = []Item{{Line: nativeSetAside, Tokens: TokenBound("\n" + nativeSetAside)}}
		} else {
			result.Corrections = append(result.Corrections, Item{Line: nativeUnchecked, Tokens: TokenBound("\n" + nativeUnchecked)})
		}
	}
	lap("brief-rule-file-check")
	result.NativeStale = len(result.Corrections) > 0
	tokens := TokenBound(Priority) + 32
	for _, correction := range result.Corrections {
		tokens += correction.Tokens
	}
	fallbackIDs := map[string]bool{}
	var fallbackEntries []fallbackEntry
	result.CodexFallback, fallbackEntries = codexFallback(root, opts, personalState, func(item fallbackEntry, area string) bool {
		c, found := byID[item.ID]
		if !found || c.level != item.Level || (c.level != "team" && c.level != "personal") ||
			retired[item.ID] || result.Coverage.Covers(item.ID, opts.Agent, opts.Path) {
			return false
		}
		e := c.entry
		scope := "**"
		if area != "" {
			scope = area + "/**"
		}
		if e.Status != "active" || !matchesFallbackEntry(item, e) ||
			!contains(e.Scope, scope) || e.Source.Type == "rule-file" || strength(e) == 4 ||
			(e.Kind != "rule" && e.Kind != "decision" && e.Kind != "pitfall" && e.Kind != "procedure" && e.Kind != "recipe") ||
			e.Learned() {
			return false
		}
		if c.level == "personal" {
			gone, err := personalState.HasSetting(opts.ProjectID, "knowledge.retired."+item.ID)
			if err != nil || gone {
				return false
			}
		}
		if c.level == "team" && ruleChanges.For(e.ID, c.hash) != nil {
			return false
		}
		return verdictOf(c) == check.Held || (len(e.Checks) == 0 && !e.Learned() && verdictOf(c) == check.Unknown)
	})
	for _, item := range fallbackEntries {
		fallbackIDs[item.ID] = true
		result.NativeLoaded = append(result.NativeLoaded, Item{ID: item.ID, Level: item.Level})
	}
	itemFor := func(c candidate, verdict string) Item {
		e := c.entry
		label := entries.Label(e, c.level)
		if c.level == "rule-file" {
			label = "[repo]"
		}
		line := label + " " + e.OneLine
		return Item{ID: e.ID, Line: line, Level: c.level, Verdict: verdict, Tokens: TokenBound("\n" + line + " (" + e.ID + ")"), Hash: c.hash, Scopes: append([]string{}, e.Scope...), Kind: e.Kind, Title: e.OneLine}
	}
	var addGroup groupFunc
	addGroup = func(c candidate, visiting, seen map[string]bool, area bool) ([]Item, bool) {
		e := c.entry
		if len(visiting) >= 32 {
			return nil, false
		}
		// Once the rule files are set aside, the person's notes they carried
		// come in the brief instead, checked, or the agent would have none.
		covered := result.Coverage.Covers(e.ID, opts.Agent, opts.Path) && !(unverifiedNative && c.level == "personal")
		if seen[e.ID] || visiting[e.ID] || fallbackIDs[e.ID] || covered {
			return nil, true
		}
		if !usable(c, area) {
			return nil, false
		}
		verdict := verdictOf(c)
		if !allowed(e, verdict, c.level) {
			return nil, false
		}
		visiting[e.ID] = true
		items := []Item{itemFor(c, verdict)}
		if len(e.Companions) > 32 {
			return nil, false
		}
		for _, id := range e.Companions {
			companion, exists := byID[id]
			if !exists {
				return nil, false
			}
			extra, ok := addGroup(companion, visiting, seen, area)
			if !ok {
				return nil, false
			}
			items = append(items, extra...)
		}
		return items, true
	}
	// The area selection: personal notes first, then at most three entries
	// whose scope covers the folder the session starts in.
	selectArea := func() []Item {
		seen, lines := map[string]bool{}, map[string]bool{}
		var out []Item
		areaItems, r := 0, room{team: tokens}
		for _, c := range all {
			if seen[c.entry.ID] || c.level == "hint" {
				continue
			}
			group, ok := addGroup(c, map[string]bool{}, seen, true)
			if !ok {
				continue
			}
			area := 0
			for _, item := range group {
				if item.Level != "personal" {
					area++
				}
			}
			if !r.fits(group) || areaItems+area > 3 {
				continue
			}
			for _, item := range group {
				if lines[item.Line] {
					continue
				}
				out = append(out, item)
				seen[item.ID], lines[item.Line] = true, true
				r.add(item)
				if item.Level != "personal" {
					areaItems++
				}
			}
		}
		return out
	}
	var sc *scorer
	if opts.WorkingSet != nil {
		sc = newScorer(opts.WorkingSet)
	}
	if sc == nil || sc.empty() {
		result.Items = append(result.Items, selectArea()...)
	} else {
		w := workingSelection{sc: sc, all: all, usable: usable, verdictOf: verdictOf, addGroup: addGroup, itemFor: itemFor, hintAllowed: opts.HintAllowed}
		result.Items = w.main(tokens)
		result.Lane = w.lane()
		result.Folder = selectArea()
	}
	// Setup's repo-wide commands reach an agent that has no MEX rule file
	// carrying them (the person's own AGENTS.md sits where MEX would write):
	// after the person's notes, only while room is left. A command whose
	// script is gone (not held) never goes out.
	fillCommands := func(items []Item) []Item {
		used := tokens // commands share the team budget, not the notes'
		for _, item := range items {
			if item.Level != "personal" {
				used += item.Tokens
			}
		}
		for _, c := range all {
			e := c.entry
			if !setupRecipe(e) || retired[e.ID] || fallbackIDs[e.ID] || e.Status != "active" || !validLine(e.OneLine) || result.Coverage.Covers(e.ID, opts.Agent, opts.Path) {
				continue
			}
			root := len(e.Scope) > 0
			for _, s := range e.Scope {
				root = root && s == "**"
			}
			if !root || overdue() {
				continue
			}
			verdict := verdictOf(c)
			if verdict != check.Held {
				continue
			}
			item := itemFor(c, verdict)
			if used+item.Tokens > MaxTokens {
				continue
			}
			items = append(items, item)
			used += item.Tokens
		}
		return items
	}
	result.Items = fillCommands(result.Items)
	lap("brief-select")
	if result.Folder != nil {
		result.Folder = fillCommands(result.Folder)
	}
	ids := []string{}
	for _, item := range result.Items {
		ids = append(ids, item.ID)
	}
	for _, item := range result.Lane {
		ids = append(ids, item.ID)
	}
	result.Text = result.Render(ids)
	result.Tokens = TokenBound(result.Text)
	return result, nil
}

// clockLaps reports the time since the previous lap under each name. It does
// no clock work without a trace.
func clockLaps(trace func(string, time.Duration)) func(string) {
	if trace == nil {
		return func(string) {}
	}
	last := time.Now()
	return func(name string) {
		now := time.Now()
		trace(name, now.Sub(last))
		last = now
	}
}
