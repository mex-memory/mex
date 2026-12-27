package delivery

import (
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
)

// A scope match doesn't by itself make a change reminder useful during a
// task the user explicitly confined to presentation or inspection. Preserve
// actual edits, triggered checks, safety guidance and checked practice.
var whitespaceRequest = lazy("(?i)^(?:please )?(?:(?:fix|clean up|normalize|tidy|adjust|remove) (?:the )?(?:trailing )?(?:white ?space|spacing|indentation|line endings) only|(?:fix|clean up|normalize|tidy|adjust|remove) only (?:the )?(?:trailing )?(?:white ?space|spacing|indentation|line endings))(?: (?:in|of|for) [" + "\x60" + "a-z0-9_@./-]+)?(?:[.] (?:keep|preserve|leave) (?:all )?(?:existing )?(?:behavio[u]?r|wording|logic|content)(?: and (?:wording|content|behavio[u]?r))?(?: unchanged| alone)?)?[.]?$")
var layoutAdvice = lazy(`(?i)\b(?:white ?space|spaces?|spacing|tabs?|indent\w*|newlines?|lines?|line[- ]?(?:breaks?|endings?)|format\w*|wrap\w*|align\w*|layout|blank|trim\w*|separators?)\b`)

// Typography decisions can describe formatting constraints without
// explicitly naming whitespace, e.g. a fixed column for comments.
var decisionLayout = lazy(`(?i)\b(?:columns?|widths?|margins?|pad(?:ding|ded)?|leading|trailing|delimiters?|reflow\w*|reformat\w*|breaks?|crlf|lf|eol|carriage returns?|fences?|fenced|literals?)\b|\\[nrt]`)

var documentationOnly = lazy(`(?i)^(?:please )?(?:document|describe) (.{12,240})[.] (?:no (?:runtime|behavioral|code) changes?(?: (?:is|are) (?:needed|required))?|do not (?:change|modify|touch) (?:the )?(?:code|behavio[u]?r|implementation))[.]?$`)
var docsSubject = lazy(`(?i)\b(?:docs?|document\w*|comments?|examples?|readme|guides?|links?|write|writing)\b`)
var existingFocus = lazy(`(?i)^(.{10,240})[.] (?:please )?focus on (?:the )?existing (.{2,100}) and (?:keep|leave) (.{2,100}) (?:unchanged|alone)[.]?$`)

type readBoundary struct {
	layout, docs, existing bool
	work                   string
	words, excluded        map[string]bool
}

var changeInstruction = lazy(`(?i)^(?:replace|migrate|convert|rename|remove|rewrite|delete)\s`)
var existingTask = lazy(`(?i)\b(?:existing|current)\s`)

func explicitReadBoundary(text string) *readBoundary {
	if len(text) > 640 || inspectionSafety().MatchString(text) {
		return nil
	}
	if whitespaceRequest().MatchString(text) {
		return &readBoundary{layout: true}
	}
	var b readBoundary
	if m := documentationOnly().FindStringSubmatch(text); m != nil {
		b.work, b.docs = m[1], true
	} else if inspectionReport().MatchString(text) {
		if m := existingFocus().FindStringSubmatch(text); m != nil {
			b.work, b.existing = m[1]+" "+m[2], true
			if inspectionOtherRequest().MatchString(m[3]) || inspectionIntent().MatchString(m[3]) {
				return nil
			}
		} else {
			b.work, b.excluded = requestedWork(text, 4)
			b.existing = existingTask().MatchString(b.work)
			if len(b.excluded) == 0 {
				return nil
			}
		}
	} else {
		return nil
	}
	if inspectionIntent().MatchString(b.work) || inspectionOtherRequest().MatchString(b.work) || inspectionMoreWork().MatchString(text) {
		return nil
	}
	b.words = subjectTerms(b.work)
	if len(b.words) < 4 {
		return nil
	}
	return &b
}

func (b *readBoundary) deferRead(it *entries.Item, phrases map[[2]string]bool) bool {
	if b == nil {
		return false
	}
	e := it.Entry
	if len(e.When) > 0 || len(e.Aliases) > 0 ||
		e.Source.Type != "review" && e.Source.Type != "docs" || processRule(e) || e.VersionPinned() ||
		(it.HasPractice || e.Practice != nil) && !it.OnlyUncheckedPractice() || inspectionSafety().MatchString(e.OneLine) {
		return false
	}
	if e.Kind != "rule" && !e.RecentDecision() {
		// Only defer ordinary review decisions on explicit layout-only reads.
		if !b.layout || e.Kind != "decision" || e.Source.Type != "review" ||
			it.HasPractice || e.Practice != nil || decisionLayout().MatchString(e.OneLine) {
			return false
		}
	}
	if b.layout {
		return !layoutAdvice().MatchString(e.OneLine)
	}
	if e.Source.Type != "review" || e.RecentDecision() || strings.HasPrefix(e.OneLine, "When ") || namesSymbol(b.work, e.OneLine) {
		return false
	}
	if b.docs && docsSubject().MatchString(e.OneLine) {
		return false
	}
	if _, pair := sharedPhrase(e.OneLine, phrases); pair {
		return false
	}
	claims := subjectTerms(e.OneLine)
	if len(claims) < 3 || shortPlural(claims, b.words) || shortPlural(b.words, claims) {
		return false
	}
	shared := 0
	excluded := false
	for term := range claims {
		if b.words[term] {
			shared++
		}
		excluded = excluded || b.excluded[term]
	}
	// For an explicit limit to existing behavior, a lone noun naming
	// the component cannot identify one of many directory rules. Otherwise
	// defer only a rule about an excluded operation or a disjoint subject.
	if b.docs {
		return shared == 0
	}
	if b.existing && shared < 2 && (folderScopes(e) || createInstruction().MatchString(e.OneLine) || changeInstruction().MatchString(e.OneLine)) {
		return true
	}
	return excluded && shared < 2
}
