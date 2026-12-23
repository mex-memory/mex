package delivery

import (
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/delivery/rank"
)

// An explanation of existing behavior can explicitly set another subject
// aside. Require a separate exclusion. A vague question, request for advice
// or additional instruction is not enough to defer a review.
var inspectionLead = lazy(`(?i)^(?:(?:can|could|would) you\s+)?(?:please\s+)?` +
	`(?:(?:explain|describe|trace|walk me through|help me understand)\b|` +
	`(?:how|what|why|when|where|which)\s+(?:does|do|did|is|are|was|were|happens?)\b)`)
var inspectionBoundary = lazy(`(?i)[.?!]\s+(?:please\s+)?`)
var inspectionWithout = lazy(`(?i)\s+without\s+(?:changing|modifying|altering|touching|editing)\s+`)
var inspectionOtherRequest = lazy(`(?i)^\s*[a-z]{3,}ing\s|[?!;\n]|\.\s|` +
	`\b(?:i|we|then|should|would|could|recommend|suggest|please|instead|best|how to|conventions?|rules?|polic(?:y|ies))\b|` +
	`\b(?:and|but|also)\s+(?:add|fix|change|update|replace|modify|implement|check|make|keep|explain|describe|trace)\b`)
var inspectionContainer = lazy(`(?i)\b(?:in|within|inside|of) (?:this|that|the current) (?:class|file|directory|function|module|package|method|folder|component)\b`)

// A specific instruction to explain existing behavior can also rule out
// unrelated advice. Preserve ordinary questions, mixed work, and requests
// for history, recommendations, or safeguards.
var inspectionReport = lazy(`(?i)^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:explain|describe|trace|review|check)\s+(how|what|which|why|when|where|whether)\b`)
var inspectionOnly = lazy(`(?i)^(.+?)\. (?:read[- ]only|no (?:changes|edits)|do not (?:edit|make changes)|only (?:explain|describe|trace) ((?:how|what|which|why|when|where|whether)\s+.+))\.?$`)
var inspectionIntent = lazy(`(?i)\b(?:did|was|were|previously|history|historical|decisions?|rationale|trade-?offs?|chose|chosen|changed|commits?|pull requests?|prs?|reviews?|before changing|how to|fix|update|edit|write|implement|refactor|replace|remove|create|modify|patch|change|add|build|propose|plan|design|recommend|suggest)\b`)
var inspectionMoreWork = lazy(`(?i)\b(?:and|but|also|then|or)\s+(?:please\s+)?(?:make|refactor|remove|create|build|patch|write|edit|implement|add|fix|update|change|modify|replace)\b`)
var inspectionSafety = lazy(`(?i)\b(?:safe(?:ty|ly)?|unsafe|security|risks?|privacy|sensitive|credentials?|secrets?|passwords?|permissions?|auth(?:entication|orization)?|access control|data loss|destructive|leak(?:s|ing)?|vulnerabilit(?:y|ies))\b`)

type inspection struct {
	reportOnly       bool
	work             string
	direct, excluded map[string]bool
	phrases          map[[2]string]bool
}

func inspectionRequest(text string, terms int) *inspection {
	if len(text) > 1024 || terms < 4 {
		return nil
	}
	lead := inspectionLead().FindStringIndex(text)
	report := inspectionReport().FindStringSubmatchIndex(text)
	if lead == nil && report == nil {
		return nil
	}
	// Normalize polite questions locally. Ordinary change requests use
	// the original exclusion parser and their original wording.
	var work string
	var excluded map[string]bool
	if lead != nil {
		question := inspectionBoundary().ReplaceAllString(text[lead[1]:], ". ")
		question = inspectionWithout().ReplaceAllString(question, " without changing ")
		work, excluded = requestedWork(question, terms)
	}
	// "Check" and "review" alone do not imply a read-only task. An
	// explicit report-only tail must keep its own subject in the question.
	if report != nil && len(excluded) == 0 {
		question := inspectionBoundary().ReplaceAllString(text, ". ")
		if match := inspectionOnly().FindStringSubmatch(question); match != nil {
			work = strings.TrimSpace(match[1][report[2]:] + " " + match[2])
		} else {
			return nil
		}
	}
	reportOnly := report != nil && !inspectionIntent().MatchString(work) && !inspectionSafety().MatchString(text) && !inspectionMoreWork().MatchString(text)
	if (len(excluded) == 0 && !reportOnly) || inspectionOtherRequest().MatchString(work) {
		return nil
	}

	// A fragment of an identifier or the phrase "in this class" doesn't
	// by itself name the question. Preserve whole symbols and phrases.
	plain := inspectionContainer().ReplaceAllString(work, ",")
	direct := subjectTerms(strings.ReplaceAll(strings.ToLower(plain), "_", ""))
	// As in reviewQuestion, require three independent terms in the question itself.
	if len(direct) < 3 {
		return nil
	}
	pairs := map[[2]string]bool{}
	for pair := range rank.ConnectedPairs(work) {
		pairs[pair] = true
	}
	return &inspection{reportOnly: reportOnly, work: work, direct: direct, excluded: excluded, phrases: pairs}
}

// Apply only to untriggered, personal trial rules in simple directory
// or repository scopes. A single direct topic word preserves eligibility.
func (q *inspection) excludes(it *entries.Item) bool {
	e := it.Entry
	if e.Kind != "rule" || e.Source.Type != "review" || len(e.When) != 0 || len(e.Aliases) != 0 ||
		strings.HasPrefix(e.OneLine, "When ") || processRule(e) || e.VersionPinned() {
		return false
	}
	if (it.HasPractice || e.Practice != nil) && !it.OnlyUncheckedPractice() {
		return false
	}
	if !folderScopes(e) && !(len(e.Scope) == 1 && e.Scope[0] == "**") {
		return false
	}
	if namesSymbol(q.work, e.OneLine) {
		return false
	}
	if _, ok := sharedPhrase(e.OneLine, q.phrases); ok {
		return false
	}
	subject := subjectTerms(e.OneLine)
	if len(subject) < 3 || shortPlural(subject, q.direct) || shortPlural(q.direct, subject) {
		return false
	}
	omitted := false
	for term := range subject {
		if q.direct[term] {
			return false
		}
		omitted = omitted || q.excluded[term]
	}
	return omitted || q.reportOnly && !inspectionSafety().MatchString(e.OneLine)
}
