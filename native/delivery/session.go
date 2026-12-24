package delivery

import (
	"strings"

	"github.com/mex-memory/mex/native/brief"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

// Session life (sheet 31): what the agent gets when its context changes
// under it. Each block is small and built from what the ledger says the agent
// was given; nothing here is a new moment.

const (
	recoveryBudget        = 400
	recoveryNotesReserve  = 150
	recoverySeparatorCost = 1
	checkedRecoveryBudget = recoveryBudget - recoveryNotesReserve - recoverySeparatorCost
	subagentBrief         = 600
	maxIDList             = 20
)

// readOnlyAgents are subagent types that only look: they get moment items,
// never the brief. Unknown types are treated as editing, the safer side for
// a brief of one-liners.
var readOnlyAgents = map[string]bool{"explore": true, "plan": true, "claude-code-guide": true, "statusline-setup": true}

// lifecycleBlock builds the recovery block (after compaction), the resume
// corrections, or the subagent brief, and records them in the ledger.
func lifecycleBlock(h *record.Hooks, ev contract.Event, env Environment, reason string, signal int, epoch record.Epoch, start brief.Result) (string, error) {
	switch {
	case reason == "startup" || reason == "clear" || reason == "fork":
		return startBlock(h, ev, env, start)
	case reason == "compact" && signal == 1:
		var checked string
		if ev.Agent == "claude-code" {
			checked = checkedRecovery(h, ev, env, epoch.Number)
		}
		if epoch.Number == 0 {
			return checked, nil
		}
		budget := recoveryBudget
		if checked != "" {
			budget -= entries.EstimateTokens(checked) + recoverySeparatorCost
		} else if ev.Agent == "claude-code" && !env.CaptureDisabled && epoch.CompactSignals&2 == 0 {
			// PostCompact can arrive after SessionStart. Leave the same room
			// for its checked items even when the blocks use separate replies.
			budget = recoveryNotesReserve
		}
		notes, err := recovery(h, ev, env, epoch.Number-1, budget)
		if checked == "" {
			return notes, err
		}
		if notes == "" || err != nil {
			return checked, nil
		}
		return checked + "\n\n" + notes, nil
	case reason == "resume":
		return resumeCorrections(h, ev, env)
	case reason == "subagent" && !readOnlyAgents[strings.ToLower(ev.AgentType)]:
		return subagentStartBrief(h, ev, env)
	}
	return "", nil
}

type known struct {
	snap        *entries.Snapshot
	byID        map[string]*entries.Item
	senv        *shapeEnv
	retirements entries.Retirements
	h           *record.Hooks
	ev          contract.Event
	cache       map[string]string
}

func loadKnown(h *record.Hooks, ev contract.Event, env Environment) (*known, error) {
	snap, err := entries.Load(env.RecordDirectory, env.Home, ev.ProjectID, ev.Checkout)
	if err != nil {
		return nil, err
	}
	k := &known{snap: &snap, byID: map[string]*entries.Item{}, senv: &shapeEnv{recordDirectory: env.RecordDirectory, project: ev.ProjectID, checkout: ev.Checkout, hooks: h}, h: h, ev: ev, cache: map[string]string{}}
	k.retirements.Directory = env.RecordDirectory
	for i := range snap.Items {
		k.byID[snap.Items[i].Entry.ID] = &snap.Items[i]
	}
	for _, imported := range brief.ReadImported(brief.Options{Checkout: ev.Checkout, MexHome: env.Home, ProjectID: ev.ProjectID}) {
		it := imported
		k.byID[it.Entry.ID] = &it
	}
	return k, nil
}

func (k *known) close() {
	k.senv.close()
	k.retirements.Close()
}

func (k *known) verdict(id string) string {
	if v, ok := k.cache[id]; ok {
		return v
	}
	v, ok, err := k.h.VerdictOf(k.ev.ProjectID, k.ev.Checkout, id)
	out := unknown
	if err == nil && ok {
		out = v.Verdict
	}
	k.cache[id] = out
	return out
}

// oneLine is what an earlier delivery becomes now: the current one-line form,
// a pointer or a re-derived recipe, or nothing when the verdict withholds it.
func (k *known) oneLine(id, moment string) (shaped, bool) {
	it := k.byID[id]
	if it == nil || it.Entry.Learned() || !k.retirements.Allows(k.ev.ProjectID, k.ev.Checkout, it) {
		return shaped{}, false
	}
	s := shape(candidate{item: it, moment: moment, tier: tierFile, exempt: true}, k.verdict(id), k.senv)
	if s.action == "withheld" || s.lineTok == 0 {
		return shaped{}, false
	}
	return s, true
}

// commit records a lifecycle block's items and renders what the ledger gave.
func commit(h *record.Hooks, ev contract.Event, env Environment, header string, plan []planned, tail string) (string, error) {
	if len(plan) == 0 {
		return "", nil
	}
	req := baseRequest(ev, env, ev.ProjectID, ev.Checkout)
	req.Candidates = requestCandidates(plan)
	surfaceTargets(plan, nil, req.Candidates)
	res, err := h.CheckAndMark(req)
	if err != nil || len(res.Receipts) == 0 {
		return "", err
	}
	body := render(res.Receipts[0].BlockID, plan, res.Receipts)
	if body == "" {
		return "", nil
	}
	marker, rest, _ := strings.Cut(body, "\n")
	out := marker + "\n" + header + "\n" + rest
	if tail != "" {
		out += "\n" + tail
	}
	return out, nil
}

// recovery: after compaction, one-line forms of the entries given in the
// previous epoch whose scope covers a file edited in it, verdicts re-checked,
// within 400 tokens, plus the ids of the rest. Everything else comes back at
// its next moment.
func recovery(h *record.Hooks, ev contract.Event, env Environment, previous, budget int) (string, error) {
	const header = brief.Priority + "\nMEX notes for the files you were editing:"
	used := entries.EstimateTokens("[mex 000000000000000000000000]\n" + header)
	if used >= budget {
		return "", nil
	}
	given, _, err := h.EpochSelected(ev.SessionID, ev.AgentID, ev.ProjectID, ev.Checkout, previous, surfaceSetting(env, ev.ProjectID, "recovery") == "shadow")
	if err != nil || len(given) == 0 {
		return "", err
	}
	files, err := h.EpochFiles(ev.SessionID, ev.AgentID, ev.ProjectID, ev.Checkout, previous)
	if err != nil {
		return "", err
	}
	k, err := loadKnown(h, ev, env)
	if err != nil {
		return "", err
	}
	defer k.close()
	var plan []planned
	var rest []string
	for i := len(given) - 1; i >= 0; i-- { // newest first
		g := given[i]
		it := k.byID[g.EntryID]
		if it != nil && (it.Entry.Learned() || !k.retirements.Allows(ev.ProjectID, ev.Checkout, it)) {
			continue
		}
		if it == nil || !coversAny(it, files) {
			if it != nil && k.verdict(g.EntryID) != broken {
				rest = append(rest, g.EntryID)
			}
			continue
		}
		s, ok := k.oneLine(g.EntryID, "recovery")
		if !ok {
			continue
		}
		lineCost := entries.EstimateTokens("\n" + strings.TrimSpace(s.oneLine) + " (" + g.EntryID + ")")
		if used+lineCost > budget {
			rest = append(rest, g.EntryID)
			continue
		}
		used += lineCost
		plan = append(plan, planned{shaped: s, form: "one-line", text: s.oneLine, tokens: s.lineTok})
	}
	tail := ""
	for count := min(len(rest), maxIDList); count > 0; count-- {
		candidate := "Also given before compaction, back when they apply: " + strings.Join(rest[:count], ", ") + "."
		if used+entries.EstimateTokens("\n"+candidate) <= budget {
			tail = candidate
			break
		}
	}
	return commit(h, ev, env, header, plan, tail)
}

func coversAny(it *entries.Item, files []string) bool {
	for _, f := range files {
		if inScope(it, f) {
			return true
		}
		if it.Level == "rule-file" {
			for _, scope := range it.Entry.Scope {
				if index.MatchesScope(scope, f) {
					return true
				}
			}
		}
	}
	return false
}

// resumeCorrections: the agent replays its own history on resume, so nothing
// is sent again. An entry given in this epoch that is now broken or gone gets
// a correction; one whose text changed gets its new one-line form.
func resumeCorrections(h *record.Hooks, ev contract.Event, env Environment) (string, error) {
	given, _, err := h.EpochSelected(ev.SessionID, ev.AgentID, ev.ProjectID, ev.Checkout, -1, surfaceSetting(env, ev.ProjectID, "recovery") == "shadow")
	if err != nil || len(given) == 0 {
		return "", err
	}
	k, err := loadKnown(h, ev, env)
	if err != nil {
		return "", err
	}
	defer k.close()
	var plan []planned
	used := 0
	for _, g := range given {
		// Synthetic receipts (startup, locations, caller cards, etc.) are
		// not stored notes. Their absence from byID is never a deletion.
		if strings.HasPrefix(g.EntryID, "mex:") {
			continue
		}
		it := k.byID[g.EntryID]
		if it != nil && !k.retirements.Allows(ev.ProjectID, ev.Checkout, it) {
			continue
		}
		var p planned
		switch {
		case it == nil || k.verdict(g.EntryID) == broken:
			stub := &entries.Item{Entry: &entries.Entry{ID: g.EntryID}}
			p = planned{shaped: shaped{candidate: candidate{item: stub, moment: "correction", reserve: true}}, form: "one-line", tokens: 20, correction: true}
		case g.Moment != "recovery" && (g.Form == "full" || g.Form == "one-line"):
			text := it.OneLine
			if g.Form == "full" {
				text = it.Full
			}
			if matchesGiven(it, text, g.ContentHash) {
				continue
			}
			// Older hooks marked some one-line moments as full. Trust the
			// short form only when its hash also proves the entire entry
			// is unchanged, including any edits confined to the body.
			legacyLine := g.Moment == momentDigest || g.Moment == momentEdit && it.Entry.Kind == "procedure"
			if g.Form == "full" && legacyLine && it.Hash != "" && matchesGiven(it, it.OneLine, g.ContentHash) {
				continue
			}
			s, ok := k.oneLine(g.EntryID, "correction")
			if !ok {
				continue
			}
			// A changed observed rule is recorded as full/one-line even
			// when the rendered text is a location pointer. matchesGiven
			// compares the original claim and misses; skip only when the
			// prior hash already names this revision and this pointer.
			if sameObservedPointer(it, s, g.ContentHash) {
				continue
			}
			p = planned{shaped: s, form: "one-line", text: "Updated: " + s.oneLine, tokens: s.lineTok + 2, correction: true}
		default:
			continue
		}
		if used+p.tokens > reservedLane {
			continue
		}
		used += p.tokens
		plan = append(plan, p)
	}
	return commit(h, ev, env, "MEX notes changed since they were given:", plan, "")
}

// sameObservedPointer is true only when the prior receipt hash proves the
// current note revision and the exact nonempty location pointer now shaped
// for a changed observed rule. Text-only hashes do not count.
func sameObservedPointer(it *entries.Item, s shaped, hash string) bool {
	if it == nil || it.Entry == nil || it.Hash == "" || hash == "" {
		return false
	}
	e := it.Entry
	if e.Kind != "rule" || e.Evidence != "observed" || e.Source.Type != "observed" {
		return false
	}
	if s.action != "replaced" || strings.TrimSpace(s.oneLine) == "" {
		return false
	}
	return contentHash(it.Hash+"\n"+s.oneLine) == hash
}

// An editing subagent starts with the parent's priority line and one-liners of what the
// parent was given this epoch, within its own 600-token budget.
func subagentStartBrief(h *record.Hooks, ev contract.Event, env Environment) (string, error) {
	given, _, err := h.EpochSelected(ev.SessionID, "", ev.ProjectID, ev.Checkout, -1, surfaceSetting(env, ev.ProjectID, "recovery") == "shadow")
	if err != nil || len(given) == 0 {
		return "", err
	}
	k, err := loadKnown(h, ev, env)
	if err != nil {
		return "", err
	}
	defer k.close()
	var plan []planned
	used := entries.EstimateTokens(brief.Priority)
	for i := len(given) - 1; i >= 0; i-- {
		s, ok := k.oneLine(given[i].EntryID, "brief")
		if !ok || used+s.lineTok > subagentBrief {
			continue
		}
		used += s.lineTok
		plan = append(plan, planned{shaped: s, form: "one-line", text: s.oneLine, tokens: s.lineTok})
	}
	return commit(h, ev, env, brief.Priority+"\nMEX notes the main session has for this work:", plan, "")
}
