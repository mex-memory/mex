package delivery

import "strings"

// A person who states a lasting rule does it in their own sentences. A prompt
// can also carry text the person did not write for this purpose: a pasted
// task or issue, a quoted pull request body, acceptance criteria, someone
// else's words. A sentence from that is a requirement of one task, however
// much it looks like a rule ("Do not push", "- tests pass for all 50
// fixtures"), so none of it is offered.
var (
	// A heading, a quote, or a field of a form. "Remember:" and "Note:" are
	// not here: people write those themselves.
	pastedHeading = lazy(`(?m)^[ \t]{0,3}#{1,6}[ \t]+\S`)
	pastedQuote   = lazy(`(?m)^[ \t]*>[ \t]?\S`)
	formLabel     = lazy(`(?im)^[ \t]*(?:title|description|summary|body|acceptance criteria|linked issues?|steps to reproduce|expected(?: behaviou?r)?|actual(?: behaviou?r)?|context|background|problem|motivation|requirements?)[ \t]*:`)
	// A label with nothing after it opens a block of pasted text.
	formLabelOpen = lazy(`(?im)^[ \t]*(?:title|description|summary|body|acceptance criteria|linked issues?|steps to reproduce|expected(?: behaviou?r)?|actual(?: behaviou?r)?|context|background|problem|motivation|requirements?)[ \t]*:[ \t]*$`)
	listItem      = lazy(`^[ \t]*(?:[-*+\x{2022}]|\d{1,3}[.)])[ \t]+(\S.*)$`)
	// A list the person introduces as their rules is their own statement.
	rulesLeadIn = lazy(`(?i)\b(?:rules?|conventions?|guidelines?|standards?|house style|ground rules|preferences|practices|policy|policies)\b[^\n]*:[ \t]*$`)
	// Someone else's words, reported.
	reportedSpeech = lazy(`(?i)\b(?:said|says|wrote|writes|asked|suggested|mentioned|commented|replied|stated|pointed out)\s*(?:that\b|[:,"'])|\baccording to\b`)
	// "As I said, ..." is the person's own statement.
	ownSpeech    = lazy(`(?i)\b(?:i|we)(?:'ve| have)?\s+(?:already\s+)?(?:said|wrote|asked|suggested|mentioned|stated|pointed out)\b`)
	openingQuote = lazy(`^["']\S`)
	// "Do not push." has no object: it says what not to do now, not what is true later.
	bareProhibition = lazy(`(?i)^(?:please\s+)?(?:do not|don'?t|never)\s+[a-z]+[.!]?$`)
)

// longestOwnPrompt is how long a prompt can be and still be something a
// person typed to say a rule. Past it, the text is a paste.
const longestOwnPrompt = 2000

// pastedBrief reports whether the prompt (code fences already removed) is,
// or contains, a pasted document rather than the person's own statements.
func pastedBrief(plain string) bool {
	if len(plain) > longestOwnPrompt {
		return true
	}
	if pastedHeading().MatchString(plain) || pastedQuote().MatchString(plain) || formLabelOpen().MatchString(plain) {
		return true
	}
	if len(formLabel().FindAllString(plain, 2)) >= 2 {
		return true
	}
	items := 0
	for _, line := range ownLines(plain) {
		if line.listed && !line.rules {
			items++
		}
	}
	return items >= 3
}

type ruleLine struct {
	text   string
	listed bool
	rules  bool // a list item under a lead-in that names rules
}

func ownLines(plain string) []ruleLine {
	var out []ruleLine
	underRules := false
	for _, raw := range strings.Split(plain, "\n") {
		trimmed := strings.TrimSpace(raw)
		if m := listItem().FindStringSubmatch(raw); m != nil {
			out = append(out, ruleLine{text: m[1], listed: true, rules: underRules})
			continue
		}
		underRules = trimmed != "" && rulesLeadIn().MatchString(trimmed)
		out = append(out, ruleLine{text: raw})
	}
	return out
}

// ownWords is the prompt without the lines that are a list of someone's
// requirements. Items of a list the person introduced as their rules stay.
func ownWords(plain string) string {
	var kept []string
	for _, line := range ownLines(plain) {
		if line.listed && !line.rules {
			continue
		}
		kept = append(kept, line.text)
	}
	return strings.Join(kept, "\n")
}

// quotedOrBare reports a sentence that is another person's reported words, a
// quotation, or a prohibition with nothing it applies to.
func quotedOrBare(sentence string) bool {
	s := strings.TrimSpace(sentence)
	if openingQuote().MatchString(s) || bareProhibition().MatchString(s) {
		return true
	}
	return reportedSpeech().MatchString(s) && !ownSpeech().MatchString(s)
}
