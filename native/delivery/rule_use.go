package delivery

import (
	"regexp"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/pattern"
)

// ruleEditOutcome records only what the tool supplied. In particular, a
// worktree diff against HEAD can include another call's changes.
func ruleEditOutcome(it *entries.Item, v toolView) string {
	if !v.knownEdit || v.blind || v.failed || v.output == nil || v.output.Interrupted || v.removedTruncated || len(v.added) > 32768 {
		return ""
	}
	observable := false
	missed := "missed"
	if v.name == contract.ToolWrite && !v.created && !v.appended {
		// A whole-file replacement can retain a match it never added.
		missed = ""
	}
	for _, t := range it.Entry.When {
		if !pattern.PreciseCodePattern(t.Type, t.Match, t.Pattern) || (t.Type != "anti" && t.Type != "rejected") {
			continue
		}
		observable = true
		if pattern.CodeCount(t.Match, t.Pattern, v.added) > 0 {
			return missed
		}
	}
	violated := false
	importsIncomplete := false
	importScopes(it, v.rel, func(to *regexp.Regexp) bool {
		observable = true
		importsIncomplete = len(importSpec().FindAllStringIndex(v.added, 257)) > 256
		violated = len(importsInto(v.rel, v.added, to)) > 0
		return violated
	})
	if violated {
		return missed
	}
	if observable && !importsIncomplete {
		return "followed"
	}
	return ""
}
