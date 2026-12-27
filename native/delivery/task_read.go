package delivery

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/delivery/rank"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/safefile"
	"github.com/mex-memory/mex/native/record/place"
)

// A hook runs in a fresh process. Carry the decision about each existing
// note, never the prompt, its words or a searchable digest of those words.
// This is a short-lived hint for successful reads. No receipt, coverage,
// truth, edit, or permission decision can be made from it.
type readFocus []byte

const (
	usualRead byte = iota
	laterRead
	namedRead
	creationRead
	guideRead
	metadataRead
	manifestRead
	memberRead
	laterFolderRead
	plannedRead
	actionRead
	matrixRead
	testRead
	familyRead
	verifiedScopeRead
	linkedRead    byte = 16 // plus a scope ordinal
	maxFocusNotes      = 2048
	focusAge           = 15 * time.Minute
)

func focusFile(ev contract.Event, env Environment) string {
	if ev.SessionID == "" || ev.ProjectID == "" || ev.Checkout == "" || env.RecordDirectory == "" || ev.AgentID != "" {
		return ""
	}
	key := strings.Join([]string{ev.Agent, ev.SessionID, ev.ProjectID, ev.Checkout}, "\x00")
	return filepath.Join(env.RecordDirectory, "read-focus-"+place.ShortHash(key))
}

// Bind positions to the actual note revisions. The full and lightweight
// snapshots use the same identities. Reordered or changed notes invalidate
// the hint, as does a damaged file.
func focusDigest(items []entries.Item, data []byte) []byte {
	h := sha256.New()
	h.Write(data)
	for _, it := range items {
		io.WriteString(h, it.Entry.ID+"\x00"+it.Level+"\x00"+it.Hash+"\n")
	}
	return h.Sum(nil)
}

func rememberFocus(ev contract.Event, env Environment, snap *entries.Snapshot, anchors ...Anchor) {
	file := focusFile(ev, env)
	if file == "" {
		return
	}
	var focused readFocus
	if snap != nil && len(snap.Items) <= maxFocusNotes && ev.Prompt != nil && ev.Prompt.Typed && !capture.Pasted(ev.Prompt.Text) && !rank.Machine(ev.Prompt.Text) {
		focused = focusNotes(ev.Prompt.Text, snap.Items, anchors...)
		if ev.Agent == "codex" || ev.Agent == "claude-code" {
			focused = tagVerifiedScopeFocus(focused, snap.Items, anchors)
		}
	}
	if len(focused) == 0 {
		_ = os.Remove(file)
		return
	}
	data := binary.LittleEndian.AppendUint64(nil, uint64(env.Now.Unix()))
	data = append(data, focused...)
	data = append(data, focusDigest(snap.Items, data)...)
	f, err := os.CreateTemp(env.RecordDirectory, ".read-focus-*")
	if err != nil {
		_ = os.Remove(file)
		return
	}
	_, werr := f.Write(data)
	if f.Close() != nil || werr != nil || os.Rename(f.Name(), file) != nil {
		_ = os.Remove(f.Name())
		_ = os.Remove(file)
	}
}

func loadFocus(ev contract.Event, env Environment, snap *entries.Snapshot) readFocus {
	file := focusFile(ev, env)
	if file == "" || len(snap.Items) > maxFocusNotes || !safefile.Regular(file) {
		return nil
	}
	f, err := os.Open(file)
	if err != nil {
		return nil
	}
	defer f.Close()
	n := 8 + len(snap.Items)
	b, err := io.ReadAll(io.LimitReader(f, int64(n+sha256.Size+1)))
	if err != nil || len(b) != n+sha256.Size {
		return nil
	}
	then := time.Unix(int64(binary.LittleEndian.Uint64(b)), 0)
	if then.After(env.Now) || env.Now.Sub(then) > focusAge || !bytes.Equal(b[n:], focusDigest(snap.Items, b[:n])) {
		return nil
	}
	return b[8:n]
}

// Request verbs, paths, and generic descriptions of a change do not identify
// the affected behavior. Use the same identifier splitting as recall.
func subjectTerms(text string) map[string]bool {
	terms := map[string]bool{}
	if strings.ContainsAny(text, "/\\") {
		text = trialSubjectPath().ReplaceAllString(text, ",")
	}
	for _, word := range rank.Tokens(text) {
		if genericTrialTerm(word) {
			continue
		}
		switch word {
		case "creat", "implement", "implementation", "improv", "support", "introduc", "adjust", "ensur", "allow", "decid", "handl", "review", "keep", "project", "current", "function", "method", "class", "test", "help", "need", "want", "issu", "bug", "problem", "continu", "again", "correct", "small":
			continue
		}
		terms[word] = true
	}
	return terms
}

var newComponent = lazy(`(?i)\b(?:add(?:ing)?|creat(?:e|ing)|introduc(?:e|ing)|implement(?:ing)?)\b`)
var createInstruction = lazy(`(?i)^(?:to |when )?(?:add(?:ing)?|creat(?:e|ing)|introduc(?:e|ing)|implement(?:ing)?)\b`)
var submissionQuestion = lazy(`(?i)\b(?:contribut(?:e|ing|or|ion)s?|(?:submi(?:t|tting|ssion)|open(?:ing)?)\s+(?:a[n]? |the |my )?(?:pr|pull request|patch|proposal|issue|change))\b`)
var submissionInstruction = lazy(`(?i)\b(?:open|submit|propose|file|creat(?:e|ing))\b.{0,56}\b(?:issue|proposal|pull request|pr)\b`)
var contributionFile = lazy(`(?i)(?:^|/)contributing(?:\.(?:md|mdx|rst|txt))?$`)

// Only an explicit, documented destination can bridge directories. For
// instance, adding a driver can start with a read of the registry, before
// opening an implementation under drivers/. Both the question and the
// actual read must independently identify that component.
func destination(e *entries.Entry) string {
	if e.Source.Type != "docs" || len(e.When) != 0 || len(e.Scope) != 1 || !createInstruction().MatchString(e.OneLine) {
		return ""
	}
	dir, ok := strings.CutSuffix(e.Scope[0], "/**")
	if !ok || strings.ContainsAny(dir, "*?[]{}") || !strings.Contains(e.OneLine, "\x60"+dir+"/") {
		return ""
	}
	subject, _, ok := strings.Cut(e.OneLine, ", ")
	if !ok {
		return ""
	}
	terms := subjectTerms(subject)
	words := rank.Tokens(filepath.Base(dir))
	if len(words) != 1 || !terms[words[0]] || len(words[0]) < 4 {
		return ""
	}
	return words[0]
}

// "Add metrics to a driver" is not a request to create a driver.
func addingDestination(text, word string) bool {
	if word == "" {
		return false
	}
	for _, at := range newComponent().FindAllStringIndex(text, 8) {
		before := strings.ToLower(strings.TrimSpace(text[:at[0]]))
		if strings.HasSuffix(before, "not") || strings.HasSuffix(before, "n't") || strings.HasSuffix(before, "avoid") {
			continue
		}
		phrase := strings.ToLower(boundedText(text[at[1]:], 100))
		phrase = strings.TrimPrefix(strings.TrimSpace(phrase), "support for ")
		phrase, _, _ = strings.Cut(phrase, ".")
		for i, token := range strings.Fields(phrase) {
			if i > 4 || token == "to" || token == "for" || token == "in" || token == "on" || token == "with" || token == "and" {
				break
			}
			if contains(rank.Tokens(token), word) {
				return true
			}
		}
	}
	return false
}

func focusNotes(text string, items []entries.Item, anchors ...Anchor) readFocus {
	words := subjectTerms(text)
	if len(words) < 2 && !newComponent().MatchString(text) && !submissionQuestion().MatchString(text) {
		return nil
	}
	var out readFocus
	prose := subjectTerms(strings.ToLower(text))
	adding := newComponent().MatchString(text)
	asking := submissionQuestion().MatchString(text)
	work, excluded := requestedWork(text, len(words))
	// A new feature can bring secondary obligations that the author
	// has not mentioned. Don't infer irrelevance from missing words
	// alone when a review lacks an explicit applicability condition.
	creating := adding && len(excluded) == 0 && directAddition().MatchString(work)
	direct := words
	if len(excluded) > 0 {
		// Words such as "leave" introduce the exclusion, not the task.
		direct = subjectTerms(work)
	}
	planning := planningChange(work)
	inspect := inspectionRequest(text, len(words))
	boundary := explicitReadBoundary(text)
	question, distinct := reviewQuestion(work)
	separate := separateQuestion(work)
	phrases := map[[2]string]bool{}
	for pair := range rank.ConnectedPairs(work) {
		// A generic term can still complete an explicit phrase such
		// as "currency code". Require an independent subject in it.
		if words[pair[0]] || words[pair[1]] {
			phrases[pair] = true
		}
	}
	for i, it := range items {
		e := it.Entry
		if it.Level != "personal" || e.Status != "active" || !e.LearnedTrial() || !learnedProse(e) || e.PackageNotice() || e.FolderMirror() {
			continue
		}
		action := usualRead
		switch {
		case boundary.deferRead(&it, phrases):
			action = laterRead
		case e.RecentDecision():
			// A decision can only be held for a later touch. It must
			// still pass its own scope and evidence checks.
			if deferRecentRead(&it, work, words, prose, excluded, phrases) {
				action = laterRead
			}
		// A final instruction can revoke testing even when requestedWork
		// dropped it as an unrelated preservation constraint.
		case boundary == nil && testRequest(&it, text):
			action = testRead
		case e.Source.Type == "docs" && contributionFile().MatchString(e.Source.Ref) && asking && submissionInstruction().MatchString(e.OneLine):
			action = guideRead
		case e.Source.Type == "docs" && adding && addingDestination(text, destination(e)):
			action = creationRead
		case len(e.When) == 1 && boundary == nil && matrixTask(&it, work, direct, excluded):
			action = matrixRead
		case inspect != nil && inspect.excludes(&it):
			action = laterFolderRead
		case planning && boundary == nil && plannedFollowUp(e, work):
			action = plannedRead
		case unrelatedFamily(&it, work, direct):
			action = familyRead
		case e.Source.Type == "review" && len(e.When) == 0 && !it.HasPractice && e.Practice == nil:
			clause, _, ok := strings.Cut(e.OneLine, ", ")
			if !ok || !strings.HasPrefix(clause, "When ") || strings.Count(clause, "\x60")%2 != 0 {
				if !deferUnrelatedReview(e, work, direct, creating) {
					continue
				}
				action = laterFolderRead
				break
			}
			// A location can identify the file without identifying the task.
			// "When updating fee calculations in billing" concerns fees.
			topic := trialFileKind().ReplaceAllString(clause, ",")
			if head, location, ok := strings.Cut(topic, " in "); ok && len(subjectTerms(head)) >= 2 && !explicitComponent(work, location, head, words) {
				topic = head
			}
			subject := subjectTerms(topic)
			if len(subject) == 0 {
				continue
			}
			shared, omitted := 0, 0
			plain := false
			var match string
			for term := range subject {
				if words[term] {
					match = term
					plain = plain || prose[term]
					shared++
					if excluded[term] {
						omitted++
					}
				}
			}
			switch {
			case omitted > 0 && omitted*2 >= shared && !asksAboutAction(work, e.OneLine, phrases, "", false):
				// The request explicitly leaves much of the matched condition alone.
				action = laterRead
			case shared == 2 && len(words) >= 3 && len(subject) >= 4 &&
				weakPair(e, topic, words, phrases, plain) && !namesSymbol(work, topic) &&
				!asksAboutAction(work, e.OneLine, phrases, "", false) && !actionSupport(e.OneLine, subject, prose, excluded):
				action = laterRead
			case shared >= 2 || shared == 1 && len(subject) == 1:
				action = namedRead
			case asksAboutAction(text, e.OneLine, phrases, match, plain):
				// An explicit request about the recommended action still
				// deserves the ordinary file check, even if it omits "when".
			case len(words) >= 2 && shared == 0:
				action = laterRead
			case len(words) >= 2 && shared == 1:
				// A module name is not an operation. Likewise a single
				// word is weak if both sides have several other terms.
				if question[match] && shortPlural(subject, question) {
					// A second term can fall below the ranker's minimum
					// stem length. Keep the ordinary in-file evidence.
					break
				}
				if scopeNames(e, match) || len(words) >= 3 && len(subject) >= 3 &&
					!namesSymbol(work, topic) && !actionSupport(e.OneLine, subject, prose, excluded) {
					action = laterRead
				}
			}
			if action != laterRead && plain && (shared >= 2 || shared == 1 && len(subject) <= 2) {
				if linked := linkedScope(e, anchors); linked != usualRead {
					action = linked
				}
			}
			if shared > 0 && (action == usualRead || action == namedRead) &&
				(distinct && !questionApplies(e, question) || separate.unrelated(e, subject)) && linkedScope(e, anchors) == usualRead {
				action = laterRead
			}
			if action == namedRead && !processRule(e) && folderScopes(e) {
				if hint := folderEvidence(clause, e.OneLine, work, words, excluded, phrases); hint != usualRead {
					action = hint
				}
			}
			// A versioned trial stays withheld. Only remember whether the
			// task independently identified its subject and action, for
			// navigation to examples in the current source.
			if action == namedRead && e.VersionPinned() && shared >= 2 && e.Kind == "rule" && !processRule(e) && requestedAction(e.OneLine, subject, prose, excluded) {
				action = actionRead
			}
		}
		if action != usualRead {
			if out == nil {
				out = make(readFocus, len(items))
			}
			out[i] = action
		}
	}
	return out
}

// For a concrete request and a specific decision, one shared term
// can be just the name of the component. Keep the ordinary read when
// the user asks about the API or the recommendation itself.
func deferRecentRead(it *entries.Item, work string, words, prose, excluded map[string]bool, phrases map[[2]string]bool) bool {
	e := it.Entry
	if len(words) < 4 || e.Source.Type != "review" || len(e.When) != 0 || e.Practice != nil || it.HasPractice {
		return false
	}
	for _, scope := range e.Scope {
		if strings.ContainsAny(scope, "*?[]{}") {
			return false
		}
	}
	condition, _, ok := strings.Cut(e.OneLine, ", ")
	framed := ok && (strings.HasPrefix(condition, "When ") || strings.HasPrefix(condition, "For ") || strings.HasPrefix(condition, "To "))
	if !framed {
		if !recentAPI().MatchString(e.OneLine) {
			return false
		}
		condition = e.OneLine
	}
	subject := subjectTerms(condition)
	if len(subject) < 3 || namesSymbol(work, condition) {
		return false
	}
	shared := 0
	var match string
	for term := range subject {
		if words[term] {
			match = term
			shared++
		}
	}
	return (shared == 0 || shared == 1 && (framed || onlyReceiverMatch(condition, match))) &&
		!asksAboutAction(work, e.OneLine, phrases, "", false) && !actionSupport(e.OneLine, subject, prose, excluded)
}

// A shared local receiver in a qualified API isn't independent evidence
// of the same operation. Keep member names and ordinary prose as evidence.
func onlyReceiverMatch(line, word string) bool {
	receiver := false
	for _, span := range backticked(line) {
		name, _, _ := strings.Cut(span, "(")
		root, member, ok := strings.Cut(name, ".")
		if !ok || !trialSymbol().MatchString(name) {
			continue
		}
		if contains(rank.Tokens(member), word) {
			return false
		}
		if root[0] >= 'a' && root[0] <= 'z' {
			tokens := rank.Tokens(root)
			receiver = receiver || len(tokens) == 1 && tokens[0] == word
		}
		line = strings.ReplaceAll(line, "`"+span+"`", ",")
	}
	return receiver && !subjectTerms(line)[word]
}

// Words inside a quoted wildcard such as @acme/event-* identify a
// family of artifacts. A concrete, unrelated task in the same family
// still needs evidence of the instruction itself on the current read.
var familyPrefix = lazy(`\x60(?:@[a-zA-Z0-9_.-]+/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*[-_.]\*\x60`)

func unrelatedFamily(it *entries.Item, work string, words map[string]bool) bool {
	e := it.Entry
	if !strings.Contains(e.OneLine, "*\x60") || e.Kind != "rule" || e.Source.Type != "review" || !repoWideScope(e) ||
		len(e.When) != 0 || len(e.Aliases) != 0 || e.VersionPinned() || strings.HasPrefix(e.OneLine, "When ") ||
		(it.HasPractice || e.Practice != nil) && !it.OnlyUncheckedPractice() || inspectionSafety().MatchString(e.OneLine) {
		return false
	}
	// A note without practice metadata already has its own deferral.
	// Don't turn that into a weaker check on the read.
	if !it.HasPractice && e.Practice == nil && deferUnrelatedReview(e, work, words, false) {
		return false
	}
	topic := *e
	topic.OneLine = familyPrefix().ReplaceAllString(e.OneLine, ",")
	return topic.OneLine != e.OneLine && deferUnrelatedReview(&topic, work, words, false)
}

var directAddition = lazy(`(?i)(?:^|[.!?]\s+)(?:please\s+)?(?:add|create|implement|introduce)\s+`)

// Some provisional reviews lead with an instruction instead of a
// "When ..." clause. A directory can encompass many unrelated policies.
// For a specific request with no shared subject, wait for an actual edit
// or the next request. Never promote an entry on this basis.
func deferUnrelatedReview(e *entries.Entry, work string, words map[string]bool, creating bool) bool {
	if len(words) < 4 || len(e.Scope) == 0 || processRule(e) {
		return false
	}
	folder := false
	for _, scope := range e.Scope {
		if dir, ok := strings.CutSuffix(scope, "/**"); scope == "**" || ok && !strings.ContainsAny(dir, "*?[]{}") {
			folder = true
		} else if strings.ContainsAny(scope, "*?[]{}") {
			return false
		}
	}
	if !folder {
		return false
	}
	// An explicit addition to a named component may need advice
	// that is not in the task vocabulary. Keep the usual file test.
	if creating {
		for _, scope := range e.Scope {
			dir, ok := strings.CutSuffix(scope, "/**")
			if !ok {
				continue
			}
			name := rank.Tokens(path.Base(dir))
			if len(name) == 1 && len(name[0]) >= 4 && words[name[0]] {
				return false
			}
		}
	}
	if namesSymbol(work, e.OneLine) {
		return false
	}
	subject := subjectTerms(e.OneLine)
	if len(subject) < 3 {
		return false
	}
	for word := range subject {
		// A connective such as "including" can introduce unrelated
		// examples on each side. A named symbol was checked above.
		switch word {
		case "includ", "them", "rather", "out":
			continue
		}
		if words[word] {
			return false
		}
	}
	return true
}

// Preserve explicit requests that precede a second question. A prompt
// can ask for multiple changes and a clarification in one turn.
var earlierRequest = lazy(`(?i)(?:^|[.!]\s+)(?:please\s+|(?:can|could|would) you\s+|(?:fix|update|add|change|implement|create|write|replace|refactor|explain)\s+)`)

func hasEarlierRequest(before string) bool {
	return strings.Contains(before, "?") || earlierRequest().MatchString(before)
}

// A request may explicitly settle one decision before asking about
// another. Require an actual question, not just a second sentence.
// Earlier questions remain live even when the last one changes subject.
var settledChoice = lazy(`(?i)\s+(?:is|are|has been|have been) (?:already )?(?:supplied|provided|chosen|selected|resolved|fixed|decided)$`)
var taskPreface = lazy(`(?i)^(?:as|while|when) [^,?!]{5,160},\s+((?:what|which|where|how|should|does|do)\s+.+)$`)

type questionScope struct {
	settled, direct map[string]bool
}

func separateQuestion(text string) questionScope {
	if !strings.HasSuffix(text, "?") || strings.Count(text, "?") != 1 {
		return questionScope{}
	}
	at := strings.LastIndex(text, ". ")
	if at < 0 || hasEarlierRequest(text[:at]) {
		return questionScope{}
	}
	tail := strings.TrimSpace(text[at+2:])
	if m := taskPreface().FindStringSubmatch(tail); m != nil {
		if terms := subjectTerms(m[1]); len(terms) >= 3 {
			return questionScope{direct: terms}
		}
	}
	before := text[:at]
	if j := strings.LastIndex(before, ". "); j >= 0 {
		before = before[j+2:]
	}
	if span := settledChoice().FindStringIndex(before); span != nil {
		settled, direct := subjectTerms(before[:span[0]]), subjectTerms(tail)
		if len(settled) >= 2 && len(direct) >= 3 {
			return questionScope{settled: settled, direct: direct}
		}
	}
	return questionScope{}
}

func (q questionScope) unrelated(e *entries.Entry, subject map[string]bool) bool {
	if len(q.direct) == 0 {
		return false
	}
	if len(q.settled) == 0 {
		return !questionApplies(e, q.direct)
	}
	// Require two terms in the settled choice. The new question can
	// still ask about that choice, or about the recommended action.
	overlap := 0
	for term := range q.settled {
		if subject[term] {
			overlap++
		}
		if q.direct[term] {
			return false
		}
	}
	if overlap < 2 {
		return false
	}
	_, action, _ := strings.Cut(e.OneLine, ", ")
	for term := range subjectTerms(action) {
		if q.direct[term] {
			return false
		}
	}
	// A repeated project or directory name alone does not reopen a
	// settled decision. A second subject term does.
	n := 0
	for term := range subject {
		if q.direct[term] {
			n++
		}
	}
	return n < 2
}

// Keep the setup as context. A separate, specific question can ask
// about another aspect of the same feature. A vague follow-up cannot.
var decisionRequest = lazy("(?i)\\bdecide\\s+")

func reviewQuestion(text string) (map[string]bool, bool) {
	at := strings.LastIndex(text, ". ")
	if at < 0 {
		return nil, false
	}
	tail := strings.TrimSpace(text[at+2:])
	if ask := decisionRequest().FindStringIndex(tail); ask != nil {
		tail = tail[ask[1]:]
	} else if !strings.HasSuffix(tail, "?") {
		return nil, false
	}
	terms := subjectTerms(tail)
	if len(terms) < 3 {
		return nil, false
	}
	// A direct request followed by a separate question can have
	// two answers. Retain the terms for short names and plurals.
	before := text[:at]
	if strings.Contains(before, "?") || strings.HasSuffix(tail, "?") &&
		!strings.Contains(before, ". ") && earlierRequest().MatchString(before) {
		return terms, false
	}
	// Repeating a specific part of the setup is evidence that the
	// question still concerns it, even under a different name.
	for term := range subjectTerms(text[:at]) {
		if terms[term] {
			return terms, false
		}
	}
	return terms, true
}

// rank leaves four-letter plurals intact so three-letter words
// (such as "key") can otherwise disagree with their plural.
func shortPlural(subject, question map[string]bool) bool {
	for word := range subject {
		if len(word) == 4 && strings.HasSuffix(word, "s") && !strings.HasSuffix(word, "ss") && !question[word] && question[word[:3]] {
			return true
		}
	}
	return false
}

func questionApplies(e *entries.Entry, question map[string]bool) bool {
	// The question may refer to the recommended action, a qualified
	// name in the full condition, or the component named in the scope.
	for _, word := range rank.Tokens(e.OneLine) {
		if question[word] {
			return true
		}
	}
	for _, scope := range e.Scope {
		for _, word := range rank.Tokens(scope) {
			if question[word] {
				return true
			}
		}
	}
	return false
}

// Dots within a qualified symbol or filename do not end an exclusion.
var exclusionBoundary = lazy(`(?i)[?!;\n]|\.\s|,\s+and\b|\b(?:then|but)\b|\band\s+(?:add|fix|change|update|replace|modify|implement|check)\b`)

var preserveTail = lazy(`(?i)^(?:(?:leave|keep) (.+) (?:alone|unchanged|as is)|(?:do not|don't|donâ€™t) (?:change|modify|alter|touch) (.+))$`)

// Only a final explicit exclusion counts. If a term also appears in the
// requested work, it is still evidence for that work.
func requestedWork(text string, terms int) (string, map[string]bool) {
	work, tail, ok := strings.Cut(text, " without changing ")
	if !ok {
		if at := strings.LastIndex(text, ". "); at >= 0 {
			last := strings.TrimSuffix(strings.TrimSpace(text[at+2:]), ".")
			if len(last) <= 144 {
				if match := preserveTail().FindStringSubmatch(last); match != nil {
					work, tail, ok = text[:at], match[1]+match[2], true
				}
			}
		}
	}
	if !ok || terms < 3 || len(tail) > 120 || exclusionBoundary().MatchString(strings.TrimRight(strings.TrimSpace(tail), ".?!")) {
		return text, nil
	}
	active := subjectTerms(work)
	if len(active) == 0 {
		return text, nil
	}
	excluded := subjectTerms(tail)
	for term := range active {
		delete(excluded, term)
	}
	return work, excluded
}

// Two hits in a detailed condition need independent support. A single
// compound can name a scoped API. A location alone does not establish
// the activity in "When doing X for Y".
func weakPair(e *entries.Entry, topic string, words map[string]bool, phrases map[[2]string]bool, plain bool) bool {
	pair, ok := sharedPhrase(topic, phrases)
	if !ok {
		return true
	}
	if !plain {
		// The match came from splitting an identifier. Require its
		// parts to name a scope as well as appearing in the condition.
		for _, scope := range e.Scope {
			for name := range rank.ConnectedPairs(scope) {
				if pair == name {
					return false
				}
			}
		}
		return true
	}
	work, _, ok := strings.Cut(topic, " for ")
	if !ok {
		return false
	}
	head := subjectTerms(work)
	for term := range head {
		if words[term] {
			return false
		}
	}
	return len(head) >= 2
}

// A question may describe the recommendation in a different order.
// Require distinct words beyond the condition, ignoring excluded work
// and matches which come only from splitting the same identifier.
func actionSupport(claim string, subject, prose, excluded map[string]bool) bool {
	_, advice, _ := strings.Cut(claim, ", ")
	// The first comma may still be inside a list of examples. Use
	// only the final clause of the instruction, before its rationale.
	advice, _, _ = strings.Cut(advice, ". ")
	if at := strings.LastIndex(advice, ", "); at >= 0 {
		advice = advice[at+2:]
	}
	count := 0
	for term := range subjectTerms(advice) {
		if prose[term] && !subject[term] && !excluded[term] {
			count++
			if count == 2 {
				return true
			}
		}
	}
	return false
}

func sharedPhrase(text string, phrases map[[2]string]bool) ([2]string, bool) {
	for pair := range rank.ConnectedPairs(text) {
		if phrases[pair] {
			return pair, true
		}
	}
	return [2]string{}, false
}

func scopeNames(e *entries.Entry, word string) bool {
	for _, scope := range e.Scope {
		if contains(rank.Tokens(scope), word) {
			return true
		}
	}
	return false
}

func asksAboutAction(text, claim string, phrases map[[2]string]bool, match string, plain bool) bool {
	_, advice, _ := strings.Cut(claim, ", ")
	// A module name can be the actual subject when it also names the
	// recommended action and the user asked about it in ordinary prose.
	if plain && subjectTerms(advice)[match] {
		return true
	}
	_, paired := sharedPhrase(advice, phrases)
	return paired || namesSymbol(text, advice)
}

func namesSymbol(text, clause string) bool {
	for _, name := range backticked(clause) {
		if len(name) >= 3 && trialSymbol().MatchString(name) && containsSymbol(text, name) {
			return true
		}
	}
	return false
}

// Store the matched scope's position in the note. No path from a prompt
// is retained. Only paths already verified against this checkout qualify.
func linkedScope(e *entries.Entry, anchors []Anchor) byte {
	for _, a := range anchors {
		if a.Kind != "path" || a.Path == "" {
			continue
		}
		for n, scope := range e.Scope {
			if n >= 16 {
				break
			}
			dir, folder := strings.CutSuffix(scope, "/**")
			if !strings.ContainsAny(dir, "*?[]{}") && (scope == a.Path || folder && strings.HasPrefix(a.Path, dir+"/")) {
				return linkedRead + byte(n)
			}
		}
	}
	return usualRead
}

func testPair(a, b string) bool {
	ext := path.Ext(a)
	if ext == "" || ext != path.Ext(b) {
		return false
	}
	a, b = strings.TrimSuffix(a, ext), strings.TrimSuffix(b, ext)
	for _, suffix := range []string{".test", ".spec", "_test"} {
		if a == b+suffix || b == a+suffix {
			return true
		}
	}
	return false
}

// A nearby file or a mention in prose isn't enough. Look for the matching
// test beside the implementation or a relative import in the read itself.
func relatedRead(v toolView, scope string) bool {
	dir, folder := strings.CutSuffix(scope, "/**")
	if !folder {
		if !onDisk(v.checkout, scope) {
			return false
		}
		if testPair(v.rel, scope) {
			return true
		}
	}
	stem := scope
	switch path.Ext(scope) {
	case ".ts", ".tsx", ".js", ".jsx":
		stem = strings.TrimSuffix(scope, path.Ext(scope))
	}
	for _, m := range importSpec().FindAllStringSubmatch(boundedText(v.output.Text, 16384), 128) {
		spec := m[1]
		if !strings.HasPrefix(spec, "./") && !strings.HasPrefix(spec, "../") {
			continue
		}
		target := path.Join(path.Dir(v.rel), spec)
		if target == ".." || strings.HasPrefix(target, "../") {
			continue
		}
		if folder && strings.HasPrefix(target, dir+"/") || target == scope || stem != scope && (target == stem || target == stem+".js") {
			return true
		}
	}
	return false
}

// This check never widens a code rule or changes an edit. Recognition of
// a requested topic can bring a scoped trial to a successful partial read.
// Keep repository-wide rules tied to evidence in the code.
func (f readFocus) applies(i int, it *entries.Item, v toolView, normal bool, broad func(*entries.Entry) bool) bool {
	if i >= len(f) || f[i] == usualRead || v.name != contract.ToolRead || v.subagent || v.output == nil ||
		strings.TrimSpace(boundedText(v.output.Text, 16384)) == "" {
		return normal
	}
	e := it.Entry
	action := f[i]
	if action == actionRead {
		action = namedRead
	}
	if !normal && (action == namedRead || f[i] >= linkedRead) && processRule(e) {
		return false
	}
	if f[i] >= linkedRead {
		n := int(f[i] - linkedRead)
		if normal || n >= len(e.Scope) || shift.DocumentationPath(v.rel) || broad(e) {
			return normal
		}
		return inScope(it, v.rel) || relatedRead(v, e.Scope[n])
	}
	switch action {
	case laterRead:
		return false
	case familyRead:
		if !normal || isManifest(v.rel) {
			return normal
		}
		// The filename itself can be a target. Don't spend the trial
		// solely on a parent directory, import, or reference to a path.
		topic := *e
		topic.OneLine = familyPrefix().ReplaceAllStringFunc(e.OneLine, func(token string) string {
			if strings.HasPrefix(path.Base(v.rel), token[1:len(token)-2]) {
				return token
			}
			return ","
		})
		return trialApplies(&topic, v, v.output.Text, &trialContext{})
	case matrixRead:
		return normal || inScope(it, v.rel) && readsMatrix(it, v)
	case plannedRead:
		return normal || inScope(it, v.rel) && followUpSource(e, v.rel)
	case laterFolderRead:
		if !normal || scopeTier(it, v.rel) == tierFile {
			return normal
		}
		// A literal file may be written with
		// different case on Windows. Use the existing scope matcher.
		for _, scope := range it.Scopes {
			if !strings.ContainsAny(scope.Glob, "*?[]{}") && scope.MatchString(v.rel) {
				return true
			}
		}
		return false
	case namedRead, metadataRead, manifestRead, memberRead:
		if normal || !inScope(it, v.rel) {
			return normal
		}
		// Metadata, manifests and member uses still need evidence in
		// the read, even in a directory the index considers narrow.
		if action == namedRead && !shift.DocumentationPath(v.rel) && !broad(e) {
			return true
		}
		return action != namedRead && !processRule(e) && matchesFolder(f[i], e, v)
	case creationRead:
		if normal || shift.DocumentationPath(v.rel) {
			return normal
		}
		word := destination(e)
		for _, w := range rank.Tokens(v.rel) {
			if word == w {
				return true
			}
		}
	case guideRead:
		return normal || v.rel == e.Source.Ref && inScope(it, v.rel) && (len(e.When) == 0 || len(e.When) == 1 && markedHandIn(e))
	}
	return normal
}

// Examples and rationales often repeat an API mentioned in the task.
// Require two independent words in the instruction itself.
func requestedAction(claim string, subject, prose, excluded map[string]bool) bool {
	_, advice, ok := strings.Cut(claim, ", ")
	if !ok {
		return false
	}
	for _, sep := range []string{", ", ". ", " as ", " instead ", " because ", " so that "} {
		advice, _, _ = strings.Cut(advice, sep)
	}
	n := 0
	for word := range subjectTerms(advice) {
		if len(word) >= 4 && !subject[word] && prose[word] && !excluded[word] {
			n++
		}
	}
	return n >= 2
}
