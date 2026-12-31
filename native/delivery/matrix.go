package delivery

import (
	"path"
	"strings"
	"unicode"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/delivery/rank"
)

// A literal for one dependency version is still an exact edit check.
// To offer the advice earlier, require that the task and the original
// review both name the dependency and its configuration file, and that
// the read shows multiple versions assigned to the reviewed artifact.
func matrixDependency(it *entries.Item) string {
	e := it.Entry
	if it.Level != "personal" || e.Status != "active" || e.Kind != "rule" || e.Source.Type != "review" ||
		!e.LearnedTrial() || len(e.Scope) != 1 || strings.ContainsAny(e.Scope[0], "*?[]{}") ||
		e.VersionPinned() || processRule(e) || len(e.Aliases) != 0 || it.HasPractice || e.Practice != nil ||
		len(e.When) != 1 || e.When[0].Type != "anti" || e.When[0].Match != "literal" || len(e.When[0].Pattern) > 256 {
		return ""
	}
	literal := e.When[0].Pattern
	if strings.ContainsAny(literal, "\r\n") {
		return ""
	}
	label, value, ok := strings.Cut(literal, ":")
	if !ok {
		return ""
	}
	label = strings.TrimSpace(label)
	dep := strings.TrimRight(label, "0123456789")
	if len(dep) < 4 || dep == label || strings.IndexFunc(dep, func(r rune) bool { return !unicode.IsLetter(r) }) >= 0 ||
		!strings.HasPrefix(strings.TrimSpace(value), dep) || !containsSymbol(value, dep) {
		return ""
	}
	return dep
}

func matrixTask(it *entries.Item, text string, direct, excluded map[string]bool) bool {
	name := matrixDependency(it)
	if name == "" || len(excluded) != 0 || len(direct) < 4 || !containsSymbol(text, name) ||
		inspectionLead().MatchString(text) || inspectionReport().MatchString(text) || strings.ContainsAny(text, "?\r\n") ||
		!newComponent().MatchString(text) && !planChange().MatchString(text) {
		return false
	}
	file := path.Base(it.Entry.Scope[0])
	stem := strings.TrimSuffix(file, path.Ext(file))
	return len(stem) >= 3 && stem != name && containsSymbol(text, stem) &&
		strings.Contains(it.Entry.OneLine, "`"+file+"`")
}

func readsMatrix(it *entries.Item, v toolView) bool {
	dep := matrixDependency(it)
	if dep == "" || v.subagent || v.rel != it.Entry.Scope[0] || v.output == nil || !v.output.OK || v.failed || v.unconfirmedShell || v.output.Background || v.output.Interrupted {
		return false
	}
	pairs := map[[2]string]string{}
	for pair := range rank.ConnectedPairs(it.Entry.OneLine) {
		if !genericTrialTerm(pair[0]) && !genericTrialTerm(pair[1]) && len(pair[0]) >= 4 && len(pair[1]) >= 4 {
			pairs[pair] = ""
		}
	}
	for raw := range strings.SplitSeq(v.sourceText(8192), "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(raw), ":")
		if !ok || strings.ContainsAny(key, " \t;#/'\"") || strings.ContainsAny(value, "#;'\"") {
			continue
		}
		_, suffix, found := strings.Cut(key, dep)
		if !found || len(suffix) == 0 || len(suffix) > 4 || strings.Trim(suffix, "0123456789") != "" ||
			!containsSymbol(key, dep+suffix) || !containsSymbol(value, dep+suffix) {
			continue
		}
		for pair := range rank.ConnectedPairs(value) {
			if first, ok := pairs[pair]; ok {
				if first != "" && first != suffix {
					return true
				}
				pairs[pair] = suffix
			}
		}
	}
	return false
}

// Lightweight matches do not carry review quotes. Check both names
// against the full source before exposing a pre-edit reminder.
func matrixProof(it *entries.Item) bool {
	dep := matrixDependency(it)
	if dep == "" {
		return false
	}
	file := path.Base(it.Entry.Scope[0])
	quote := it.Entry.Source.Quote
	return containsSymbol(quote, dep) && containsSymbol(quote, strings.TrimSuffix(file, path.Ext(file)))
}
