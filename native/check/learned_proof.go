package check

import (
	"strings"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/graph"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/judgement"
	"github.com/mex-memory/mex/native/internal/rulechange"
	pathscope "github.com/mex-memory/mex/native/internal/scope"
	localrecord "github.com/mex-memory/mex/native/record"
)

// LearnedEvaluations is how many learned rules one hook call evaluates
// itself. A rule whose stored verdict is current costs a key, not an
// evaluation, so the limit never touches it; it bounds only rules whose
// inputs changed or that the stage has not reached yet. Past it a rule is a
// pointer and the stage is queued to decide it.
//
// The limit is a count, not a clock, on purpose: what the agent hears must
// not depend on how busy the machine is. A wall-clock limit gave a loaded
// machine fewer rules than an idle one from the same checkout.
var LearnedEvaluations = 12

// StoredVerdicts reads a checkout's stored verdicts: hooks.db's table.
type StoredVerdicts interface {
	Verdicts(projectID, checkout string) (map[string]localrecord.Verdict, error)
}

// LearnedVerdict is a learned rule's verdict for one channel.
type LearnedVerdict struct {
	// Verdict is held, changed, broken or unknown, as the stage decides it.
	Verdict string
	// Pending: the rule could not be decided within its limit here. It is
	// neither given nor named wrong; the stage is queued to decide it.
	Pending bool
	// Model: held by a model confirmation bound to these exact inputs.
	Model bool
	// Stored: the stage's stored verdict was current and decided this.
	Stored bool
	// Result is the evaluation when this call made one.
	Result *Result
}

// LearnedProof is the one way every channel decides a learned rule: start,
// anchor, hand-in, Stop and the speed bump. It reads what the background
// stage decided with every input (checkout, index, link records), and
// reuses it while the rule's key is unchanged. A rule whose key changed, or
// that has no stored verdict, is evaluated here by the stage's own evaluator,
// up to LearnedEvaluations per call. It never writes verdicts.
type LearnedProof struct {
	checkout, directory, project string
	ev                           *Evaluator
	closeRecords                 func()
	index                        *index.Reader
	indexTried                   bool
	asOf                         string
	graph                        *graph.Store
	graphTried                   bool
	rules                        *rulechange.Snapshot
	rulesTried                   bool
	crossed                      checkoutCrossings
	judged                       *judgement.Reader
	judgedTried                  bool
	store                        StoredVerdicts
	stored                       map[string]localrecord.Verdict
	storedTried                  bool
	evaluated                    int
	decided                      map[string]LearnedVerdict
	// NeedsStage reports a rule this call could not take from the store:
	// nothing stored, a different verdict now, or past LearnedEvaluations.
	NeedsStage bool
}

// OpenLearnedProof opens the checkout. Everything else opens on first use.
func OpenLearnedProof(checkout, directory, project string, store StoredVerdicts) (*LearnedProof, error) {
	ev, err := NewEvaluator(checkout)
	if err != nil {
		return nil, err
	}
	closeRecords, _ := ev.useURLRecords(directory, project, false)
	return &LearnedProof{checkout: checkout, directory: directory, project: project, ev: ev, closeRecords: closeRecords,
		crossed: checkoutCrossings{directory: directory, checkout: checkout},
		store:   store, decided: map[string]LearnedVerdict{}}, nil
}

func (p *LearnedProof) Close() {
	if p == nil {
		return
	}
	p.judged.Close()
	if p.graph != nil {
		_ = p.graph.Close()
	}
	if p.index != nil {
		_ = p.index.Close()
	}
	p.closeRecords()
	_ = p.ev.Close()
}

func (p *LearnedProof) ensureIndex() {
	if p.indexTried {
		return
	}
	p.indexTried = true
	if p.directory == "" || p.project == "" {
		return
	}
	if ix, err := index.Open(p.directory, p.project, p.checkout); err == nil {
		p.index = ix
		p.ev.UseIndex(ix)
		p.asOf = ix.AsOf()
	}
}

func (p *LearnedProof) ensureGraph() {
	if p.graphTried {
		return
	}
	p.graphTried = true
	if p.directory == "" || p.project == "" {
		return
	}
	if g, err := graph.OpenStore(p.directory, p.project, p.checkout, nil); err == nil {
		p.graph = g
		p.ev.UseGraph(g)
	}
}

func (p *LearnedProof) storedVerdict(id string) (localrecord.Verdict, bool) {
	if !p.storedTried {
		p.storedTried = true
		if p.store != nil {
			p.stored, _ = p.store.Verdicts(p.project, p.checkout)
		}
	}
	v, ok := p.stored[id]
	return v, ok
}

// Verdict decides one learned rule. Its answer depends on the checkout and
// the records only, never on the clock. rel is the checkout-relative file the
// channel is about, "" when there is none; a live file in the rule's scope
// proves the scope without asking the index.
func (p *LearnedProof) Verdict(item *entries.Item, rel string) LearnedVerdict {
	if p == nil || item == nil || item.Entry == nil {
		return LearnedVerdict{Verdict: Unknown}
	}
	if item.Entry.PackageNotice() && !p.ev.currentPackage(item.Entry, rel) {
		return LearnedVerdict{Verdict: Changed}
	}
	key := item.Level + "\n" + item.Entry.ID + "\n" + item.Hash
	if d, ok := p.decided[key]; ok {
		return d
	}
	d := p.decide(item, rel)
	p.decided[key] = d
	return d
}

func (p *LearnedProof) decide(item *entries.Item, rel string) LearnedVerdict {
	e := &Entry{OneLine: item.Entry.OneLine, ID: item.Entry.ID, Kind: item.Entry.Kind, Status: item.Entry.Status, When: item.Entry.When, Source: item.Entry.Source}
	for _, c := range item.Entry.Checks {
		c := Check(c)
		switch c.Kind {
		case "pattern", "symbol", "scope", "relation":
			p.ensureIndex()
		}
		if c.Kind == "relation" && str(c.Target, "query") == "calls" {
			p.ensureGraph()
		}
		e.Checks = append(e.Checks, c)
	}
	if !p.rulesTried {
		p.rulesTried = true
		p.rules = rulechange.Read(p.directory, p.project, p.checkout)
	}
	var signal *rulechange.Signal
	if item.Level != Hint {
		signal = p.rules.For(e.ID, item.Hash)
	}
	learned := item.Entry.Learned()
	if judgeEligible(e, learned) && !p.judgedTried {
		p.judgedTried = true
		p.judged = judgement.Open(p.directory, p.project, p.checkout)
	}
	l := Loaded{Hash: item.Hash, Entry: e}
	evaluation := withRuleSignal(p.ev.inputsHash(l, p.asOf), signal)
	key, modelHeld := verdictKey(l, learned, evaluation, p.judged)
	stored, ok := p.storedVerdict(e.ID)
	// The background check has no read path while the index catches up.
	// A confirmed package read supplies a new witness for that scope. Run
	// the ordinary bounded proof below, including all non-scope checks.
	if ok && stored.InputsHash == key && !(item.Entry.PackageNotice() && stored.Verdict == Unknown && rel != "") {
		// The key holds the index's state, and an index can lag the disk: a
		// held scope also needs one file in it that is still there. Until
		// the index catches up the rule is a pointer, not a stale truth.
		if stored.Verdict == Held && !p.scopesLive(e, rel) {
			return LearnedVerdict{Verdict: Unknown, Pending: true}
		}
		return LearnedVerdict{Verdict: stored.Verdict, Model: modelHeld && stored.Verdict == Held, Stored: true}
	}
	if p.evaluated >= LearnedEvaluations {
		p.NeedsStage = true
		return LearnedVerdict{Verdict: Unknown, Pending: true}
	}
	p.evaluated++
	p.proveScopes(e, rel)
	res := p.ev.Evaluate(e)
	res.EvaluationHash = evaluation
	settle(&res, signal, learned, modelHeld)
	if learned && p.crossed.keeps(e, learned, res, signal) {
		// The stage deliberately leaves the original row in place.
		res.Verdict = Held
		return LearnedVerdict{Verdict: Held, Result: &res}
	}
	// This includes an old crossing whose exception no longer applies.
	p.NeedsStage = true
	return LearnedVerdict{Verdict: res.Verdict, Model: res.Label != "", Result: &res}
}

// NoteSymbols shares the lazy index with the brief, without changing the
// ordinary evaluator's limits, learned verdicts, or evaluation budget.
func (p *LearnedProof) NoteSymbols(ev *Evaluator, note *entries.Entry, res Result, deadline time.Time) bool {
	if p == nil || ev == nil || note.Learned() || note.Kind != "fact" || !time.Now().Before(deadline) {
		return false
	}
	p.ensureIndex()
	if p.index == nil {
		return false
	}
	bounded := *ev
	bounded.deliveryScopes = map[string]bool{}
	bounded.deadline = deadline
	return bounded.DeliverySymbolsHold(note, res, p.index)
}

// NoteScopes reuses the checkout's lazy index for a person's path-only note.
// An indexed path must still be a file on disk. Isolate this evidence from
// learned delivery, its cached results and its per-call evaluation limit.
func (p *LearnedProof) NoteScopes(note *entries.Entry) Result {
	unknown := Result{EntryID: note.ID, Verdict: Unknown}
	if p == nil || note.Learned() || note.Source.Type != "person" || len(note.Checks) == 0 {
		return unknown
	}
	p.ensureIndex()
	if p.index == nil || p.ev.indexBehindHead() {
		return unknown
	}
	ev := *p.ev
	ev.deliveryScopes = make(map[string]bool)
	for _, c := range note.Checks {
		glob := str(c.Target, "glob")
		path := strings.TrimSuffix(glob, "/**")
		if c.Kind != "scope" || c.Role != Supporting || !pathscope.Literal(path) || !safeRelative(path) ||
			strings.HasPrefix(path, ".") || strings.Contains(path, "/.") || !ev.liveIndexedPath(glob) {
			return unknown
		}
		ev.deliveryScopes[glob] = true
	}
	return ev.EvaluateItem(note)
}

// proveScopes finds one live file for each scope check, the cheapest proof a
// scope still applies: the file the channel is about, a literal path, or a
// few paths the index lists, each checked on disk. A scope without a live
// file is not proven here; its check is a floor, as in a stage that can't
// count it.
func (p *LearnedProof) proveScopes(e *Entry, rel string) {
	if p.ev.deliveryScopes == nil {
		p.ev.deliveryScopes = map[string]bool{}
	}
	for _, c := range e.Checks {
		if c.Kind != "scope" {
			continue
		}
		glob := str(c.Target, "glob")
		if p.ev.deliveryScopes[glob] {
			continue
		}
		witness := false
		if pathscope.Literal(glob) {
			witness = p.ev.liveFile(pathscope.Normalize(glob))
		} else if re, err := pathscope.CompileGlob(glob); err == nil {
			witness = rel != "" && re.MatchString(rel) && p.ev.liveFile(rel)
			if !witness {
				witness = p.ev.liveIndexedPath(glob)
			}
		}
		if witness {
			p.ev.deliveryScopes[glob] = true
		}
	}
}

// scopesLive reports whether every scope check has a live file.
func (p *LearnedProof) scopesLive(e *Entry, rel string) bool {
	has := false
	for _, c := range e.Checks {
		has = has || c.Kind == "scope"
	}
	if !has {
		return true
	}
	p.ensureIndex()
	p.proveScopes(e, rel)
	for _, c := range e.Checks {
		if c.Kind == "scope" && !p.ev.deliveryScopes[str(c.Target, "glob")] {
			return false
		}
	}
	return true
}
