package delivery

import (
	"path"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/graph"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
)

// Only a broad, conditional trial with one unambiguous named test subject.
// File-scoped instructions and explicit checks have their own evidence.
func testInstruction(it *entries.Item) (string, string) {
	e := it.Entry
	if it.Level != "personal" || e.Source.Type != "docs" || e.Status != "active" || e.Kind != "rule" ||
		len(e.Scope) != 1 || e.Scope[0] != "**" || len(e.When) != 0 || it.HasPractice || e.Practice != nil ||
		!strings.HasPrefix(e.OneLine, "When testing ") || !e.LearnedTrial() || processRule(e) || e.PackageNotice() || e.FolderMirror() {
		return "", ""
	}
	clause, _, ok := strings.Cut(e.OneLine, ", ")
	names := backticked(clause)
	if !ok || len(names) != 1 || len(names[0]) < 3 || !trialSymbol().MatchString(names[0]) || strings.Count(clause, "\x60") != 2 {
		return "", ""
	}
	return names[0], clause
}

var testingIntent = lazy("(?i)\\b(?:test|tests|testing)\\b")
var testExclusion = lazy("(?i)\\b(?:not|no|without|avoid|skip|ignore|unchanged|don['’]t)\\b")
var testReversal = lazy("(?i)\\b(?:it|that|them|these|those|instead|skip|ignore|unchanged)\\b")
var testCondition = lazy("(?i)\\b(?:with|using|under|against|without|on|in)\\s+.+$")
var testSource = lazy("(?i)^(?:tests?|spec)(?:[-_][a-z0-9_-]+)?\\.[cm]?[jt]sx?$")
var testDeclaration = lazy("(?m)^\\s*(?:test|it|describe)\\s*\\(")

func testRequest(it *entries.Item, work string) bool {
	name, clause := testInstruction(it)
	if name == "" {
		return false
	}
	// Keep the subject, test request, and any stated qualifier together.
	qualifier := strings.ToLower(testCondition().FindString(clause))
	_, condition, _ := strings.Cut(qualifier, " ")
	requested := false
	for _, part := range exclusionBoundary().Split(work, -1) {
		// A request may forbid unrelated work or constrain the test. Reject
		// negation of the subject, testing task or qualifier anywhere, including
		// later clauses that revoke an earlier request.
		if negative := testExclusion().FindStringIndex(part); negative != nil {
			if containsSymbol(part, name) || testingIntent().MatchString(part) ||
				testReversal().MatchString(part[negative[0]:]) || condition != "" && containsSymbol(strings.ToLower(part), condition) {
				return false
			}
			continue
		}
		if containsSymbol(part, name) && testingIntent().MatchString(part) &&
			(qualifier == "" || containsSymbol(strings.ToLower(part), qualifier)) {
			requested = true
		}
	}
	return requested
}

func readsTest(v toolView, name string) bool {
	if v.name != contract.ToolRead || v.output == nil || v.subagent || v.failed || v.unconfirmedShell ||
		!v.output.OK || v.output.Background || v.output.Interrupted || shift.DocumentationPath(v.rel) || isManifest(v.rel) {
		return false
	}
	text := v.sourceText(16384)
	return containsSymbol(text, name) && (graph.TestPath(v.rel) ||
		testSource().MatchString(path.Base(v.rel)) && testDeclaration().MatchString(text))
}
