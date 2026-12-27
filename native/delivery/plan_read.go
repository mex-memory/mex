package delivery

import (
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
)

// An explicit request to plan a submission can make a scoped co-change
// useful on the first read. This is ordinary context, independent of the
// changed-files check and reminder at hand-in.
var planRequest = lazy(`(?i)\b(?:include|outline|describe|give|draft|provide|list|prepare|write)\b[^.?!;\n]{0,64}\b(?:pr|pull[- ]request|submission)[- ](?:plan|checklist|steps|requirements)\b`)
var planExclusion = lazy(`(?i)\b(?:no|skip|ignore|without|avoid|omit|never|not|don['’]t|exclude)\b[^.?!;\n]{0,80}\b(?:pr|pull[- ]request|submission|plan|checklist|docs?|documentation|readme)\b`)
var commandLine = lazy(`(?i)\bcommand[- ]line\b`)
var planChange = lazy(`(?i)\b(?:add|introduce|implement|change|update|extend|rename|modify|remove|replace|support)\b`)

func planningChange(work string) bool {
	return planRequest().MatchString(work) && !planExclusion().MatchString(work) && planChange().MatchString(work)
}

func plannedFollowUp(e *entries.Entry, work string) bool {
	if e.Source.Type != "review" || e.Kind != "rule" || len(e.When) != 0 || !processRule(e) || len(e.Scope) < 2 {
		return false
	}
	condition, action, ok := strings.Cut(e.OneLine, ", ")
	if !ok || !strings.HasPrefix(condition, "When ") {
		return false
	}
	// The action must name another versioned file, not a general policy
	// about approval or branch selection.
	named := false
	for _, scope := range e.Scope {
		if !strings.ContainsAny(scope, "*?[]{}") && strings.Contains(action, "`"+scope+"`") {
			named = true
			break
		}
	}
	if !named {
		return false
	}
	terms := subjectTerms(commandLine().ReplaceAllString(condition, "CLI"))
	task := subjectTerms(commandLine().ReplaceAllString(work, "CLI"))
	shared := 0
	for word := range terms {
		if task[word] {
			shared++
		}
	}
	return shared >= 2 && shared*2 >= len(terms)
}

func followUpSource(e *entries.Entry, rel string) bool {
	_, action, _ := strings.Cut(e.OneLine, ", ")
	for _, scope := range e.Scope {
		if scope == rel && !strings.ContainsAny(scope, "*?[]{}") && !strings.Contains(action, "`"+scope+"`") {
			return true
		}
	}
	return false
}
