package delivery

import (
	"crypto/sha256"
	"encoding/hex"
	"math"
	"sort"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/record"
)

// Per-moment sizes (sheet 30, Budgets). Estimated tokens.
const (
	momentTarget  = 200
	momentCeiling = 600
	reservedLane  = 400
	sessionFactor = 3
)

// The rising bar of the online knapsack policy (Zhou, Chakrabarty and Lukose,
// 2008): psi(z) = (U*e/L)^z * (L/e), z the share of the epoch budget used.
// L admits the weakest initial prompt item (and a weakest-evidence command
// of 600 tokens). U admits only the strongest exact matches near saturation.
const (
	barLow = 1.0 / 6000.0 * math.E
	// Saturation boundary: person-backed exact file, two path segments,
	// 20 estimated tokens. Stronger specificity remains lexicographically prior.
	barHigh = patternBand * (2 + .0001*(3*257+2) + .000001/2)
)

func bar(z float64) float64 {
	if z < 0 {
		z = 0
	}
	if z > 1 {
		z = 1
	}
	return math.Pow(barHigh*math.E/barLow, z) * (barLow / math.E)
}

type planned struct {
	shaped
	form       string // full or one-line (pointer and re-derived replies use full)
	text       string
	tokens     int
	correction bool
	heldBack   bool
	parent     string
}

// pack orders and sizes one reply: failure fixes first, then the strongest
// trigger; full form for the first item, one-line after; a per-moment ceiling
// that only companions may exceed. Items that don't fit are logged as held
// back, never cut mid-text.
func pack(items []shaped, companions func(id string) *shaped, scorers ...Scorer) []planned {
	return packReserved(items, companions, reservedLane, scorers...)
}

func packReserved(items []shaped, companions func(id string) *shaped, reserveBudget int, scorers ...Scorer) []planned {
	var scorer Scorer = tiersScorer{}
	if len(scorers) > 0 {
		scorer = scorers[0]
	}
	return packInto(items, companions, reserveBudget, scorer, 0)
}

func trialReminder(s shaped) bool {
	e := s.item.Entry
	return s.moment == momentAnchor && e.LearnedTrial() && !e.RecentDecision() && len(e.When) == 0
}

// Fit the checked claims first. A source reference must never displace
// another reminder or push a full claim down to its one-line form.
func compactTrial(text, ref string) string {
	if ref != "" {
		if rest, ok := strings.CutPrefix(text, entries.TrialLabel+ref+" "); ok {
			return entries.TrialLabel + " " + rest
		}
	}
	return text
}

// A receipt hashes the actual text. Both supported forms describe the
// same revision only when the stored entry hash also agrees.
func matchesGiven(it *entries.Item, text, hash string) bool {
	if contentHash(it.Hash+"\n"+text) == hash {
		return true
	}
	short := compactTrial(text, it.Entry.TrialReference(it.Level))
	return short != text && contentHash(it.Hash+"\n"+short) == hash
}

// A location can change where work belongs, but its path has little lexical
// overlap with the code. Let one verified notice or an explicitly requested
// test instruction precede speculative folder rules for the same read.
// Keep stronger evidence in place and use the
// ordinary token budget. No promotion for late or unverified locations.
func prioritizeReadNotice(items []shaped) {
	for i, s := range items {
		if s.moment != momentAnchor || s.action != "given" || s.verdict != held || s.rel == "" || !s.item.Entry.PackageNotice() && !s.requestedTest {
			continue
		}
		j := i
		for j > 0 {
			prev := items[j-1]
			if !trialReminder(prev) || prev.rel != s.rel || prev.reserve || prev.tier != tierFolder || prev.action != "given" {
				break
			}
			j--
		}
		copy(items[j+1:i+1], items[j:i])
		items[j] = s
		return
	}
}

func packInto(items []shaped, companions func(string) *shaped, reserveBudget int, scorer Scorer, budget int) []planned {
	laneUsed := map[string]int{}
	for i := range items {
		s := &items[i]
		if s.action != "given" || s.reserve || !trialReminder(*s) || s.trialRef != "" {
			continue
		}
		if ref := s.item.Entry.TrialReference(s.item.Level); ref != "" {
			s.trialRef = ref
			s.full, s.oneLine = compactTrial(s.full, ref), compactTrial(s.oneLine, ref)
			s.fullTok, s.lineTok = entries.EstimateTokens(s.full), entries.EstimateTokens(s.oneLine)
		}
	}
	sort.SliceStable(items, func(i, j int) bool { return scorer.Less(items[i], items[j]) })
	prioritizeReadNotice(items)
	var out []planned
	seen := map[string]bool{}
	used, reserved := 0, 0
	markerPaid := false
	for _, s := range items {
		id := s.item.Entry.ID
		if seen[id] {
			continue
		}
		seen[id] = true
		p := planned{shaped: s}
		if s.action == "withheld" || s.action == "held-back" {
			out = append(out, p)
			continue
		}
		duplicate := false
		for _, prior := range out {
			if !prior.heldBack && prior.action != "withheld" && itemSimilar(s.item, prior.item) {
				duplicate = true
				break
			}
		}
		if duplicate {
			p.action, p.detail = "withheld", "similar"
			out = append(out, p)
			continue
		}
		limit, spent := momentCeiling, &used
		// A trial at first touch has no demonstrated violation. Keep these
		// reminders within the normal target. Later touches can surface the
		// rest without crowding out corrections or a proven edit warning.
		if trialReminder(s) {
			limit = momentTarget
		}
		if s.reserve {
			limit, spent = reserveBudget, &reserved
		}
		overhead := entries.EstimateTokens(idSuffix(s.pointer, id))
		if !markerPaid {
			overhead += 8
		}
		lane := record.LaneFor(record.DeliveryCandidate{Surface: record.SurfaceForMoment(s.moment), Exempt: s.exempt, Reserved: s.reserve})
		if budget > 0 && lane != "critical" {
			limit = min(limit, *spent+max(0, record.LaneLimit(lane, budget)-laneUsed[lane]))
		}
		fullCost, lineCost := s.fullTok+overhead, s.lineTok+overhead
		if s.fullTok > 0 && fullCost <= limit-*spent && (*spent+fullCost <= momentTarget || *spent == 0 || s.reserve || s.action == "replaced") {
			p.form, p.text, p.tokens = "full", s.full, fullCost
			// A procedure at first edit or a digest can put the one-line
			// text in both slots. Resume needs the form actually delivered.
			if s.lineOnly && s.action == "given" && p.text == s.oneLine {
				p.form = "one-line"
			}
		} else if s.lineTok > 0 && lineCost <= limit-*spent {
			p.form, p.text, p.tokens = "one-line", s.oneLine, lineCost
		} else {
			p.form, p.tokens, p.heldBack = "one-line", lineCost, true
			out = append(out, p)
			continue
		}
		if s.action == "replaced" && (s.item.Entry.Kind == "fact" || s.detail == compatibilityLocator) {
			p.form = "pointer"
		}
		*spent += p.tokens
		laneUsed[lane] += p.tokens
		markerPaid = true
		out = append(out, p)
	}
	for i := range out {
		p := &out[i]
		ref := p.trialRef
		if ref == "" || p.heldBack || p.action != "given" || !strings.HasPrefix(p.text, entries.TrialLabel+" ") {
			continue
		}
		lane := record.LaneFor(record.DeliveryCandidate{Surface: record.SurfaceForMoment(p.moment), Exempt: p.exempt})
		text := strings.Replace(p.text, entries.TrialLabel, entries.TrialLabel+ref, 1)
		delta := entries.EstimateTokens(text) - entries.EstimateTokens(p.text)
		if used+delta > momentTarget || budget > 0 && lane != "critical" && laneUsed[lane]+delta > record.LaneLimit(lane, budget) {
			continue
		}
		p.text, p.tokens = text, p.tokens+delta
		p.oneLine = strings.Replace(p.oneLine, entries.TrialLabel, entries.TrialLabel+ref, 1)
		p.lineTok = entries.EstimateTokens(p.oneLine)
		used += delta
		laneUsed[lane] += delta
	}
	// Companions travel with what was chosen, in one-line form.
	if companions != nil {
		n := len(out)
		for i := 0; i < n; i++ {
			if out[i].heldBack || out[i].action == "withheld" {
				continue
			}
			for _, cid := range out[i].item.Entry.Companions {
				if seen[cid] || len(out) >= 32 {
					continue
				}
				c := companions(cid)
				if c == nil || c.action == "withheld" || c.lineTok == 0 {
					continue
				}
				seen[cid] = true
				c.reserve, c.exempt = out[i].reserve, out[i].exempt
				out = append(out, planned{shaped: *c, form: "one-line", text: c.oneLine, tokens: c.lineTok + entries.EstimateTokens(" ("+cid+")"), parent: out[i].item.Entry.ID})
			}
		}
	}
	return out
}

func contentHash(text string) string {
	sum := sha256.Sum256([]byte(text))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// requestCandidates turns a plan into ledger candidates, in render order.
func requestCandidates(plan []planned) []record.DeliveryCandidate {
	var out []record.DeliveryCandidate
	for _, p := range plan {
		c := record.DeliveryCandidate{EntryID: p.item.Entry.ID, Moment: p.moment, Form: p.form, Tokens: p.tokens, Reserved: p.reserve, Exempt: p.exempt, Resend: p.resend, ContentHash: contentHash(p.item.Hash + "\n" + p.text)}
		c.Surface = record.SurfaceForMoment(p.moment)
		if p.parent != "" {
			for _, parent := range plan {
				if parent.item.Entry.ID == p.parent {
					c.Surface = record.SurfaceForMoment(parent.moment)
					break
				}
			}
		}
		c.Detail, c.Parent = p.detail, p.parent
		c.Title, c.Kind, c.Level = p.item.Entry.OneLine, p.item.Entry.Kind, p.item.Level
		if p.detail == compatibilityLocator {
			c.Title = p.text
		}
		c.EntryHash = p.item.Hash
		if p.item.Entry.Learned() && (p.moment == momentAnchor || p.moment == momentRejected || p.moment == momentEdit) {
			c.RulePath = p.rel
		}
		switch {
		case p.correction:
			c.Correction, c.Moment, c.Form = true, "correction", "one-line"
		case p.action == "withheld":
			c.Action, c.Form, c.Tokens = "withheld", "one-line", 0
		case p.heldBack:
			c.Action = "held-back"
			c.Detail = "moment-budget"
		default:
			c.Action = p.action
		}
		if c.Form == "" {
			c.Form = "one-line"
		}
		out = append(out, c)
	}
	return out
}

// admit applies the rising bar under the ledger's lock. Past the session
// ceiling the bar sits half a budget higher: harder, never closed.
func admit(plan []planned, scorers ...Scorer) func(record.Epoch, record.DeliveryCandidate) bool {
	var scorer Scorer = tiersScorer{}
	if len(scorers) > 0 {
		scorer = scorers[0]
	}
	byID := map[string]planned{}
	for _, p := range plan {
		byID[p.item.Entry.ID] = p
	}
	return func(e record.Epoch, c record.DeliveryCandidate) bool {
		p, ok := byID[c.EntryID]
		if !ok || e.Budget <= 0 {
			return false
		}
		z := float64(e.TokensSent) / float64(e.Budget)
		if e.SessionTokens > sessionFactor*e.Budget {
			z += 0.5
		}
		return p.anchorRelease || scorer.BudgetOnly() || scorer.Value(p.shaped, c.Tokens) >= bar(z)
	}
}

// render builds the one context block of a reply from what the ledger gave.
func render(block string, plan []planned, receipts []record.Receipt) string {
	given := map[string]bool{}
	corrected := map[string]bool{}
	for _, r := range receipts {
		switch {
		case r.Correction && r.Action != "shadow":
			corrected[r.EntryID] = true
		case r.Action == "given" || r.Action == "replaced":
			given[r.EntryID] = true
		}
	}
	var b strings.Builder
	for _, p := range plan {
		id := p.item.Entry.ID
		switch {
		case p.correction && corrected[id] && p.text != "":
			b.WriteString(strings.TrimSpace(p.text) + " (" + id + ")\n")
		case p.correction && corrected[id]:
			b.WriteString("Correction: the MEX note " + id + " given earlier no longer matches the code; set it aside.\n")
		case !p.correction && given[id] && p.text != "":
			b.WriteString(strings.TrimSpace(p.text))
			b.WriteString(idSuffix(p.pointer, id) + "\n")
		}
	}
	if b.Len() == 0 {
		return ""
	}
	return "[mex " + block + "]\n" + strings.TrimRight(b.String(), "\n")
}

// idSuffix ends a delivered line: the entry's id, or for a prompt pointer the
// command that reads the entry in full.
func idSuffix(pointer bool, id string) string {
	if pointer {
		return " (full text: `mex expand " + id + "`)"
	}
	return " (" + id + ")"
}
