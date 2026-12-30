package delivery

import (
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/crossing"
	"github.com/mex-memory/mex/native/internal/judgement"
	"github.com/mex-memory/mex/native/internal/rulechange"
	"github.com/mex-memory/mex/native/record"
)

// Verdicts as the evaluator stores them; a missing row is unknown.
const (
	held    = "held"
	changed = "changed"
	broken  = "broken"
	unknown = "unknown"
)

// shaped is a candidate after the verdict decided what reaches the model.
type shaped struct {
	candidate
	verdict   string
	action    string // given, replaced, withheld
	full      string // text for the full form ("" when only one form exists)
	oneLine   string
	fullTok   int
	lineTok   int
	trialRef  string // optional review attribution, priced after the claims
	detail    string // stable receipt reason, never canonical entry text
	conflicts []string
}

// shapeEnv gives the verdict stage what it may read: the checkout's files and
// the file index, both bounded.
type shapeEnv struct {
	views           []toolView
	recordDirectory string
	project         string
	checkout        string
	index           *index.Reader
	indexTried      bool
	layerBudget     index.LayerBudget
	rules           *rulechange.Snapshot
	rulesTried      bool
	hooks           *record.Hooks
	judged          *judgement.Reader
	judgedTried     bool
	proof           *check.LearnedProof
	proofTried      bool
	live            *check.Evaluator
	liveTried       bool
	crossed         *crossing.Set
	crossedTried    bool
}

func (s *shapeEnv) reader() *index.Reader {
	if !s.indexTried {
		s.indexTried = true
		if r, err := index.Open(s.recordDirectory, s.project, s.checkout); err == nil {
			s.index = r
		}
	}
	return s.index
}

// QueueStage starts the background check stage for a checkout, unless one
// is already running. The hook package sets it; tests leave it nil.
var QueueStage func(recordDirectory, projectID, checkout string)

func (s *shapeEnv) close() {
	if s.proof != nil {
		if s.proof.NeedsStage && QueueStage != nil {
			QueueStage(s.recordDirectory, s.project, s.checkout)
		}
		s.proof.Close()
	}
	s.judged.Close()
	if s.live != nil {
		_ = s.live.Close()
	}
	if s.index != nil {
		_ = s.index.Close()
	}
}

func (s *shapeEnv) evaluator() *check.Evaluator {
	if s == nil {
		return nil
	}
	if !s.liveTried {
		s.liveTried = true
		s.live, _ = check.NewEvaluator(s.checkout)
		if s.live != nil {
			s.live.LimitDelivery(time.Now().Add(record.ReaderOperationTimeout))
		}
	}
	return s.live
}

// keepsCrossed reports a deliberate crossing that is still uncommitted.
// The set is opened once, and only when a verdict is already in doubt.
func (s *shapeEnv) keepsCrossed(id string) bool {
	if s == nil || s.recordDirectory == "" || s.checkout == "" {
		return false
	}
	if !s.crossedTried {
		s.crossedTried = true
		s.crossed = crossing.Open(s.recordDirectory, s.checkout)
	}
	return s.crossed != nil && s.crossed.Keeps(id)
}

// freshModelHold reports a stored "held" verdict that a model judgment made for the
// entry's current inputs, the same evidence the "(checked by model)" label needs.
func (s *shapeEnv) freshModelHold(it *entries.Item) bool {
	if s == nil || s.hooks == nil {
		return false
	}
	v, ok, err := s.hooks.VerdictOf(s.project, s.checkout, it.Entry.ID)
	if err != nil || !ok || v.Verdict != held || !judgement.ModelKey(v.InputsHash) {
		return false
	}
	want, valid := s.judgedInputs(it, v.InputsHash)
	if !valid {
		return false
	}
	current, fresh := check.CurrentInputsHash(s.checkout, s.recordDirectory, s.project, it)
	return fresh && current == want
}

// shape applies the sheet 40 table: what each kind becomes under each verdict.
// Nothing ever goes out with a warning label: a stale entry is a pointer,
// re-derived, or withheld.
func shape(c candidate, verdict string, env *shapeEnv) shaped {
	it := c.item
	s := shaped{candidate: c, verdict: verdict, action: "given", full: it.Full, oneLine: it.OneLine, fullTok: it.FullTokens, lineTok: it.OneLineTokens}
	kind := it.Entry.Kind
	withhold := func() shaped { s.action, s.full, s.oneLine, s.fullTok, s.lineTok = "withheld", "", "", 0, 0; return s }
	if c.matrixHint && !matrixProof(it) {
		return withhold()
	}
	// A stored hold, a skipped refresh or a synthetic snapshot cannot put an
	// old automatic code-fact back into advice.
	if it.Entry.Unsupported() {
		return withhold()
	}
	learned := it.Entry.Learned()
	// A release pin can age out even if the original review still holds.
	if learned && (it.Entry.VersionPinned() && !it.Entry.PracticeFollowed() && !currentMajorProof(c, env) ||
		it.Entry.Practice != nil && it.Entry.Practice.Verdict == "not-followed") {
		// The instruction stays withheld. At an exact read a live guide
		// can independently answer a compatibility question.
		if text := compatibilityPointer(c, env); text != "" {
			s.action, s.detail, s.verdict = "replaced", compatibilityLocator, held
			s.full, s.oneLine = text, text
			s.fullTok = entries.EstimateTokens(text)
			s.lineTok = s.fullTok
			return s
		}
		return withhold()
	}
	if learned {
		return shapeLearned(s, env, withhold)
	}
	// An inferred boundary is a claim about today's imports. The ordinary
	// live evaluator has no index, so an unknown must not fall through to
	// the personal-note path and repeat an old zero count.
	if check.SetupLayer(it.Entry) {
		if verdict != held || env == nil || env.hooks == nil || env.evaluator() == nil {
			return withhold()
		}
		v, ok, err := env.hooks.VerdictOf(env.project, env.checkout, it.Entry.ID)
		if err != nil || !ok || v.Verdict != held || !env.live.SetupLayerHolds(it, v.InputsHash, c.rel, env.reader(), &env.layerBudget) {
			s.verdict = unknown
			return withhold()
		}
	}
	// A stored changed verdict cannot make a removed header safe to repeat.
	if check.SetupHeader(it.Entry) && (verdict == broken || env.evaluator() == nil || !env.live.HeaderHolds(it.Entry)) {
		if verdict != broken {
			s.verdict = changed
		}
		return withhold()
	}
	// Older builds gave a CODEOWNERS file pattern a folder scope. The stored
	// verdict may predate that check, so a hold here is proven again.
	if check.SetupOwnerScope(it.Entry) {
		if verdict == broken || env.evaluator() == nil {
			return withhold()
		}
		if env.live.OwnerScopeMismatch(it.Entry, c.rel, env.reader) {
			s.verdict = broken
			return withhold()
		}
	}
	// Generated commands require a live check. A script with the same
	// name cannot restore a failed workspace selector or CI invocation.
	strict := requiresCommandProof(it.Entry)
	if strict && (len(it.Entry.Checks) == 0 || env.evaluator() == nil || verdict == changed || verdict == broken) {
		return withhold()
	}
	// Without a live evaluator (the checkout can't be opened) the stored verdicts
	// below decide, as before; the recheck only ever tightens them.
	if live := env.evaluator(); live != nil {
		if live.MissingScope(it.Entry.Scope) {
			s.verdict = broken
			return withhold()
		}
		if !learned && len(it.Entry.Checks) > 0 {
			res := live.EvaluateItem(it.Entry)
			// No stored hold, crossing, pointer or similar script stands in
			// for a generated claim that was never true.
			if res.SetupGuarded() {
				s.verdict = broken
				return withhold()
			}
			current := res.Verdict
			// Avoid opening the file index on a normal, unchanged read.
			// Only the live file fallback may be resolved here. A stage
			// hold is still required and the original target cannot move.
			if verdict == held && kind == "fact" && res.SymbolFilesChanged() {
				if ix := env.reader(); ix != nil && live.DeliverySymbolsHold(it.Entry, res, ix) {
					current = held
				}
			}
			if strict && current != held {
				s.verdict = current
				return withhold()
			}
			// A deliberate crossing is still the rule until that edit is committed.
			// Missing scope, above, and a check whose target is gone are not that.
			bad := current == changed || current == broken || verdict == changed || verdict == broken
			crossed := bad && !res.CompleteGone() && env.keepsCrossed(it.Entry.ID)
			if crossed && (verdict == changed || verdict == broken) {
				verdict = held
			}
			// A model judgment bound to exactly these inputs already decided the change
			// keeps the fact true; the free checks can't tell a comment edit apart.
			// Only a cached "held" can be stale here; other verdicts take the shaping below,
			// with its index freshness guards.
			// Only definite evidence tightens a cached "held": a recheck that ran out of
			// time (unknown) leaves the stored verdict in charge.
			if (current == changed || current == broken) && verdict == held && !crossed && !(kind == "fact" && env.freshModelHold(it)) {
				s.verdict = current
				// The pointer names only the file and symbol, never the note's old words.
				if kind == "fact" {
					if text, ok := pointer(it.Entry, env); ok {
						s.action, s.full, s.oneLine, s.pointer = "replaced", text, text, false
						s.fullTok = entries.EstimateTokens(text)
						s.lineTok = s.fullTok
						return s
					}
				}
				if kind == "recipe" && current == broken && len(it.Entry.Checks) == 1 && it.Entry.Checks[0].Kind == "command" {
					if full, line, ok := rederive(it, env.checkout); ok {
						s.action, s.full, s.oneLine, s.pointer = "replaced", full, line, false
						s.fullTok, s.lineTok = entries.EstimateTokens(full), entries.EstimateTokens(line)
						return s
					}
				}
				return withhold()
			}
		} else if (verdict == changed || verdict == broken) && env.keepsCrossed(it.Entry.ID) {
			verdict = held
		}
	}
	if c.lineOnly && s.oneLine != "" {
		s.full, s.fullTok = s.oneLine, s.lineTok
	}
	if verdict == held && kind == "fact" && env != nil && env.hooks != nil {
		v, ok, err := env.hooks.VerdictOf(env.project, env.checkout, it.Entry.ID)
		if err != nil || !ok {
			verdict = unknown
		} else if v.Verdict != held {
			verdict = v.Verdict
		} else if judgement.ModelKey(v.InputsHash) {
			want, valid := env.judgedInputs(it, v.InputsHash)
			current, fresh := "", false
			if valid {
				current, fresh = check.CurrentInputsHash(env.checkout, env.recordDirectory, env.project, it)
			}
			if valid && fresh && current == want {
				s.full += "\n(checked by model)"
				s.oneLine += " (checked by model)"
				s.fullTok = entries.EstimateTokens(s.full)
				s.lineTok = entries.EstimateTokens(s.oneLine)
			} else {
				verdict = changed
			}
		}
	}
	s.verdict = verdict
	if it.Level == "team" && verdict != broken && env != nil && (kind == "rule" || kind == "decision" || kind == "pitfall") {
		if !env.rulesTried {
			env.rulesTried = true
			env.rules = rulechange.Read(env.recordDirectory, env.project, env.checkout)
		}
		if signal := env.rules.For(it.Entry.ID, it.Hash); signal != nil {
			text, ok := pointer(it.Entry, env)
			if !ok && len(signal.Files) > 0 {
				text, ok = fmt.Sprintf("MEX has a note being reviewed. Current code: `%s`.", signal.Files[0].Path), true
			}
			if !ok {
				return withhold()
			}
			s.action, s.verdict, s.full, s.oneLine, s.pointer = "replaced", changed, text, text, false
			s.fullTok = entries.EstimateTokens(text)
			s.lineTok = s.fullTok
			return s
		}
	}
	// A checked observation is what the code did, not a person's standing
	// policy. After those checks say the code changed, point at today's
	// location or withhold. Human-authored rules stay on the table below.
	if kind == "rule" && verdict == changed && len(it.Entry.Checks) > 0 &&
		it.Entry.Evidence == "observed" && it.Entry.Source.Type == "observed" {
		if env == nil {
			return withhold()
		}
		text, ok := pointer(it.Entry, env)
		if !ok {
			return withhold()
		}
		s.action, s.full, s.oneLine, s.pointer = "replaced", text, text, false
		s.fullTok = entries.EstimateTokens(text)
		s.lineTok = s.fullTok
		return s
	}
	legacyFact := false
	if kind == "fact" {
		for _, c := range it.Entry.Checks {
			if c.Kind == "legacy-grounding" {
				legacyFact = true
				break
			}
		}
	}
	// Imported documentation is not the user's own typed assertion. Its old
	// code baseline remains unresolved at either storage level.
	if it.Level == "personal" && !legacyFact {
		if verdict == broken {
			return withhold()
		}
		// A personal fact the code has changed is the user's own claim about
		// code that no longer reads the same: point at today's code, as for a
		// team fact, never restate it. Without checks there is no verdict to
		// act on, so the note goes out as written.
		if kind == "fact" && verdict == changed && len(it.Entry.Checks) > 0 {
			text, ok := pointer(it.Entry, env)
			if !ok {
				return withhold()
			}
			s.action, s.full, s.oneLine, s.pointer = "replaced", text, text, false
			s.fullTok = entries.EstimateTokens(text)
			s.lineTok = s.fullTok
			return s
		}
		return s
	}
	if it.Level == "hint" || kind == "hint" {
		// An observed hint carries no checks, so its verdict is unknown; the
		// Node side's mirror, which already gated it, vouches for its source.
		// Any check that does run and doubts it withholds it.
		if verdict == held || verdict == unknown {
			return s
		}
		return withhold()
	}
	switch kind {
	case "fact":
		switch verdict {
		case held:
			return s
		case broken:
			return withhold()
		default: // changed, or unknown: point at today's code, never restate it
			text, ok := pointer(it.Entry, env)
			if !ok {
				return withhold()
			}
			s.action, s.full, s.oneLine, s.pointer = "replaced", text, text, false
			s.fullTok = entries.EstimateTokens(text)
			s.lineTok = s.fullTok
			return s
		}
	case "recipe":
		if verdict == held {
			return s
		}
		if verdict == unknown && recipeCommandExists(it.Entry, env.checkout) {
			return s
		}
		full, line, ok := rederive(it, env.checkout)
		if !ok {
			if verdict == unknown || verdict == changed {
				// Nothing to re-derive from: a changed recipe whose command
				// still exists is still the recipe.
				if recipeCommandExists(it.Entry, env.checkout) {
					return s
				}
			}
			return withhold()
		}
		s.action, s.full, s.oneLine, s.pointer = "replaced", full, line, false
		s.fullTok, s.lineTok = entries.EstimateTokens(full), entries.EstimateTokens(line)
		return s
	default: // rule, decision, pitfall, procedure
		if verdict == broken {
			return withhold()
		}
		return s
	}
}

func learnedPointer(id string) string {
	return fmt.Sprintf("MEX is re-checking a learned rule: `mex recall %s`", id)
}

func (s *shapeEnv) judgedInputs(it *entries.Item, cached string) (string, bool) {
	if !s.judgedTried {
		s.judgedTried = true
		s.judged = judgement.Open(s.recordDirectory, s.project, s.checkout)
	}
	return s.judged.HeldInputs(it.Entry.ID, it.Hash, cached)
}

// learned decides a learned rule the way every channel does: the stage's
// stored verdict while its key is current, otherwise the stage's evaluator
// here, within a per-rule limit.
func (s *shapeEnv) learned(it *entries.Item, rel string) check.LearnedVerdict {
	if s == nil {
		return check.LearnedVerdict{Verdict: unknown}
	}
	if !s.proofTried {
		s.proofTried = true
		var store check.StoredVerdicts
		if s.hooks != nil {
			store = s.hooks
		}
		s.proof, _ = check.OpenLearnedProof(s.checkout, s.recordDirectory, s.project, store)
	}
	if s.proof == nil {
		return check.LearnedVerdict{Verdict: unknown}
	}
	return s.proof.Verdict(it, rel)
}

// shapeLearned shapes a learned rule from its one verdict. Held goes out as
// the rule; changed, or not decided within its limit, is a pointer to
// recall; broken and unknown are withheld. Nothing learned goes out on a
// weaker proof than the stage's.
func shapeLearned(s shaped, env *shapeEnv, withhold func() shaped) shaped {
	it := s.item
	if s.noticeDone {
		s = withhold()
		s.detail = noticeObserved
		s.verdict = unknown
		return s
	}
	if it.Entry.PackageNotice() && (env == nil || s.moment != momentAnchor || s.rel == "") {
		return withhold()
	}
	mirror := it.Entry.FolderMirror() && s.moment == momentAnchor
	if mirror && (env == nil || s.rel == "" || !s.anchorRelease) {
		return withhold()
	}
	if env == nil {
		// Nothing to check against: never given as true. A held or changed
		// verdict from the caller is the pointer to recall.
		if s.verdict == held || s.verdict == changed {
			text := learnedPointer(it.Entry.ID)
			s.action, s.full, s.oneLine, s.pointer = "replaced", text, text, false
			s.fullTok = entries.EstimateTokens(text)
			s.lineTok = s.fullTok
			return s
		}
		return withhold()
	}
	if live := env.evaluator(); live != nil && live.MissingScope(it.Entry.Scope) {
		s.verdict = broken
		return withhold()
	}
	lv := env.learned(it, s.rel)
	verdict := lv.Verdict
	s.verdict = verdict
	if mirror {
		// The lightweight selector has no practice fields. Require the full
		// co-change record before inferring a relationship between files.
		if verdict != held || it.Entry.Practice == nil || it.Entry.Practice.Form != "co-change" {
			return withhold()
		}
		pair := env.documentTwin(it.Entry.Scope, s.rel)
		if pair == "" || documentHandled(env.views, pair) {
			return withhold()
		}
		s.oneLine = entries.Label(it.Entry, it.Level) + " Related documentation · " + pair + " — Check whether this change also applies there."
		s.lineTok = entries.EstimateTokens(s.oneLine)
		s.full, s.fullTok = s.oneLine, s.lineTok
		return s
	}
	if it.Entry.PackageNotice() && verdict != held {
		// A stale location must not turn into a second, unverified pointer.
		return withhold()
	}
	if it.Entry.PackageNotice() {
		// A bare README path doesn't explain why it matters. Identify the
		// decision without treating the migration as a ban on backports.
		s.oneLine += " — Migration notice. Check where the fix belongs."
		s.lineTok = entries.EstimateTokens(s.oneLine)
		s.full, s.fullTok = s.oneLine, s.lineTok
		return s
	}
	if it.Entry.RecentDecision() {
		if s.moment != momentAnchor || verdict != held {
			return withhold()
		}
		s.oneLine = entries.RecentDecisionLine(it.Entry)
		s.lineTok = entries.EstimateTokens(s.oneLine)
		s.full, s.fullTok = s.oneLine, s.lineTok
		return s
	}
	if s.lineOnly && s.oneLine != "" {
		s.full, s.fullTok = s.oneLine, s.lineTok
	}
	switch {
	case verdict == held:
		return s
	case lv.Pending || verdict == changed:
		text := learnedPointer(it.Entry.ID)
		if !lv.Pending {
			code := entries.Entry{}
			for _, c := range it.Entry.Checks {
				if symbol, _ := c.Target["symbol"].(string); symbol != "" {
					code.Checks = append(code.Checks, c)
				}
			}
			if current, ok := pointer(&code, env); ok {
				text = current
			}
		}
		s.action, s.full, s.oneLine, s.pointer = "replaced", text, text, false
		s.fullTok = entries.EstimateTokens(text)
		s.lineTok = s.fullTok
		return s
	}
	return withhold()
}

// pointer names where today's code is, from the entry's own checks. It never
// repeats the stale claim. No location found means no pointer.
func pointer(e *entries.Entry, env *shapeEnv) (string, bool) {
	for _, c := range e.Checks {
		file, _ := c.Target["file"].(string)
		if file == "" || strings.Contains(file, "..") {
			continue
		}
		info, err := os.Stat(filepath.Join(env.checkout, filepath.FromSlash(file)))
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		symbol, _ := c.Target["symbol"].(string)
		if symbol != "" {
			if r := env.reader(); r != nil {
				if out, miss := r.Outline(file); miss == nil {
					parts := strings.Split(symbol, ".")
					for i, s := range out.Symbols {
						if s.Name != parts[len(parts)-1] || !parentsMatch(out.Symbols, i, parts) {
							continue
						}
						return fmt.Sprintf("MEX has a note on `%s`. Verify it against `%s:%d-%d` before using it.", symbol, file, s.Start, s.End), true
					}
				}
			}
			// The symbol can't be placed: point at the file only when the
			// name is still in it.
			if data, err := readBounded(filepath.Join(env.checkout, filepath.FromSlash(file)), 2<<20); err == nil && strings.Contains(string(data), parts0(symbol)) {
				return fmt.Sprintf("MEX has a note on `%s`. Verify it against `%s` before using it.", symbol, file), true
			}
			continue
		}
		return fmt.Sprintf("MEX has a note on `%s`; it changed since. Current version: `%s`.", path.Base(file), file), true
	}
	return "", false
}

func parts0(symbol string) string { return symbol[strings.LastIndex(symbol, ".")+1:] }

func parentsMatch(symbols []index.Symbol, i int, parts []string) bool {
	at := symbols[i].Parent
	for j := len(parts) - 2; j >= 0; j-- {
		if at == nil || *at < 0 || *at >= len(symbols) || symbols[*at].Name != parts[j] {
			return false
		}
		at = symbols[*at].Parent
	}
	return true
}

func readBounded(p string, max int64) ([]byte, error) {
	info, err := os.Stat(p)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > max {
		return nil, os.ErrInvalid
	}
	return os.ReadFile(p)
}

// manifestScripts reads one package manifest's script names.
func manifestScripts(file string) (map[string]string, bool) {
	data, err := readBounded(file, 1<<20)
	if err != nil {
		return nil, false
	}
	var m struct {
		Scripts map[string]string `json:"scripts"`
	}
	if json.Unmarshal(data, &m) != nil {
		return nil, false
	}
	return m.Scripts, true
}

// recipeScript is the manifest file and script name a recipe's command check
// names, e.g. package.json and test:unit.
func recipeScript(e *entries.Entry) (file, script, run string) {
	for _, c := range e.Checks {
		if c.Kind != "command" {
			continue
		}
		run, _ = c.Target["run"].(string)
		file, _ = c.Target["file"].(string)
		ptr, _ := c.Target["pointer"].(string)
		if strings.HasPrefix(ptr, "/scripts/") {
			script = strings.ReplaceAll(strings.ReplaceAll(strings.TrimPrefix(ptr, "/scripts/"), "~1", "/"), "~0", "~")
		}
		if script == "" && run != "" {
			if w := normalizeCommand(run); len(w) >= 2 && w[0] == "pm" {
				script = w[1]
			}
		}
		return
	}
	return "", "", ""
}

func requiresCommandProof(e *entries.Entry) bool {
	if e.Kind == "procedure" && e.Source.Type == "ci" || e.Kind == "recipe" && (strings.HasPrefix(e.ID, "mx_setup") || e.Source.Type == "mined" && strings.HasPrefix(e.ID, "mx_fact")) {
		return true
	}
	for _, c := range e.Checks {
		if c.Kind == "command" && c.Target["checkScript"] == true {
			return true
		}
	}
	return false
}

func recipeCommandExists(e *entries.Entry, checkout string) bool {
	file, script, _ := recipeScript(e)
	if script == "" || !strings.HasSuffix(file, "package.json") {
		return false
	}
	scripts, ok := manifestScripts(filepath.Join(checkout, filepath.FromSlash(file)))
	_, exists := scripts[script]
	return ok && exists
}

// rederive matches a recipe whose script is gone against today's scripts,
// using the recipe's own words: the old script name's parts and the words of
// its text. Deterministic and bounded (at most 64 manifests). It answers only
// when one script wins clearly.
func rederive(it *entries.Item, checkout string) (full, line string, ok bool) {
	e := it.Entry
	file, script, run := recipeScript(e)
	if script == "" || run == "" || !strings.HasSuffix(file, "package.json") {
		return "", "", false
	}
	want := nameParts(script)
	textWords := map[string]bool{}
	for _, w := range strings.FieldsFunc(strings.ToLower(e.OneLine+" "+e.Text), func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
	}) {
		textWords[w] = true
	}
	type option struct {
		dir, name string
		score     float64
	}
	var options []option
	manifests := []string{file}
	for _, pattern := range []string{"packages/*/package.json", "apps/*/package.json", "libs/*/package.json", "services/*/package.json"} {
		matches, _ := filepath.Glob(filepath.Join(checkout, filepath.FromSlash(pattern)))
		sort.Strings(matches)
		for _, m := range matches {
			if r, ok := relTo(slash(checkout), slash(m)); ok && r != file {
				manifests = append(manifests, r)
			}
			if len(manifests) >= 64 {
				break
			}
		}
	}
	for _, mf := range manifests {
		scripts, ok := manifestScripts(filepath.Join(checkout, filepath.FromSlash(mf)))
		if !ok {
			continue
		}
		for name := range scripts {
			if mf == file && name == script {
				return "", "", false // still there: nothing to re-derive
			}
			got := nameParts(name)
			score := overlap(want, got)
			for _, p := range got {
				if textWords[p] && !contains(want, p) {
					score += 0.25
				}
			}
			if mf == file {
				score += 0.1 // prefer the same manifest
			}
			options = append(options, option{path.Dir(mf), name, score})
		}
	}
	sort.Slice(options, func(i, j int) bool {
		if options[i].score != options[j].score {
			return options[i].score > options[j].score
		}
		return options[i].dir+options[i].name < options[j].dir+options[j].name
	})
	if len(options) == 0 {
		return "", "", false
	}
	bestIndex := 0
	clear := options[0].score >= 0.6 && (len(options) == 1 || options[0].score-options[1].score >= 0.2)
	if !clear && len(want) > 0 {
		// `test` inside only `test:ci` scores 0.5. Use it when nothing else
		// contains the old name and the next script is clearly behind.
		// Several `test:*` scripts stay withheld.
		found, ambiguous := -1, false
		for i, opt := range options {
			if !containsAll(nameParts(opt.name), want) {
				continue
			}
			if found >= 0 {
				ambiguous = true
				break
			}
			found = i
		}
		if found >= 0 && !ambiguous {
			next := 0.0
			for j, opt := range options {
				if j != found && opt.score > next {
					next = opt.score
				}
			}
			if options[found].score >= 0.5 && (len(options) == 1 || options[found].score-next >= 0.2) {
				bestIndex = found
				clear = true
			}
		}
	}
	if !clear {
		return "", "", false
	}
	best := options[bestIndex]
	recorded := words(run)
	if len(recorded) < 2 || !runners[recorded[0]] || strings.HasPrefix(best.name, "-") ||
		strings.ContainsFunc(best.name, func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune(":_-.", r))
		}) {
		return "", "", false
	}
	// A script rename does not prove the old arguments or surrounding advice.
	newRun := recorded[0] + " "
	if recorded[0] == "npm" || recorded[1] == "run" || recorded[1] == "run-script" {
		newRun += "run "
	}
	newRun += best.name
	if best.dir != "." && best.dir != path.Dir(file) && !strings.ContainsFunc(best.dir, unsafeWorkspacePath) {
		newRun = "cd " + best.dir + " && " + newRun
	}
	manifest := path.Join(best.dir, "package.json")
	line = fmt.Sprintf("MEX found a possible replacement in `%s`: `%s`. Check the script before running it.", manifest, newRun)
	return line, line, true
}

func unsafeWorkspacePath(r rune) bool {
	return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/_-.", r))
}

func nameParts(name string) []string {
	return strings.FieldsFunc(strings.ToLower(name), func(r rune) bool { return r == ':' || r == '-' || r == '_' || r == '/' || r == '.' })
}

func overlap(a, b []string) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	n := 0
	for _, x := range a {
		if contains(b, x) {
			n++
		}
	}
	union := len(a) + len(b) - n
	return float64(n) / float64(union)
}

func containsAll(got, want []string) bool {
	for _, w := range want {
		if !contains(got, w) {
			return false
		}
	}
	return true
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
