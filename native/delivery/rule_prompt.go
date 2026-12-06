package delivery

import (
	"regexp"
	"strings"

	"github.com/mex-memory/mex/native/internal/contract"
)

// A rule stated in passing ("we always use pnpm here") is easy for an agent to
// act on for the task and forget to keep. RulePrompt quotes it back to the
// agent for this turn, so it can save it with `mex note`; the agent judges
// whether it is a lasting rule, and the person approves the command. No model,
// no cost unless a sentence matches.
var (
	// A one-off request can contain "always" or "don't run" and still be only about this task.
	lastingFrame = regexp.MustCompile(`(?i)\b(?:from now on|going forward|in future|in the future|in this repo|in this project|in our repo|as a rule|remember)\b`)
	teamHabit    = regexp.MustCompile(`(?i)\bwe (?:always|never|use|prefer|don'?t use|do not use)\b`)
	standingBan  = regexp.MustCompile(`(?i)\b(?:never|do not|don'?t)(?: ever)? (?:commit|push)\b`)
	directive    = regexp.MustCompile(`(?i)\b(?:always|never|don'?t|do not|must|prefer|commit|push|use|run|avoid)\b`)
	oneOff       = regexp.MustCompile(`(?i)\b(?:this time|right now|for now|just this|this once|yet|this change|this pr|this commit|this pull)\b|\bthis[.!?]?$`)
	ruleSentence = regexp.MustCompile(`[^.!?\n]+[.!?]?`)
	ruleFence    = regexp.MustCompile("(?s)```.*?```|`[^`\n]*`")
)

const maxRuleQuote = 200

// RulePrompt returns one line for a prompt that states what looks like a
// lasting rule, or "" when none does.
func RulePrompt(ev contract.Event) string {
	if ev.Kind != contract.Prompt || ev.Prompt == nil || !ev.Prompt.Typed || ev.ProjectID == "" || ev.AgentID != "" || ev.Background {
		return ""
	}
	sentence := ruleSentenceIn(ev.Prompt.Text)
	if sentence == "" {
		return ""
	}
	return `MEX: the person said "` + strings.TrimRight(sentence, ".!") + `". If that is a lasting rule or fact about this repo, not a one-off request, save it in their words with mex note "<their words>" and tell them.`
}

func ruleSentenceIn(text string) string {
	if len(text) > 16*1024 {
		text = text[:16*1024]
	}
	trimmed := strings.TrimSpace(text)
	if strings.HasPrefix(strings.ToLower(trimmed), "mex note") {
		return "" // already a note: the typed form is saved by the hook itself
	}
	// Code and quoted commands are not statements.
	plain := ruleFence.ReplaceAllStringFunc(text, func(s string) string {
		if strings.HasPrefix(s, "```") {
			return " "
		}
		return s
	})
	for _, s := range ruleSentence.FindAllString(plain, 64) {
		s = strings.TrimSpace(s)
		// Three words is enough for "Don't commit lockfiles." Two is not a rule.
		if strings.HasSuffix(s, "?") || len(strings.Fields(s)) < 3 || !looksLikeLastingRule(s) {
			continue
		}
		if len(s) > maxRuleQuote {
			s = strings.TrimSpace(s[:maxRuleQuote]) + "…"
		}
		return strings.ReplaceAll(s, `"`, `'`)
	}
	return ""
}

// A lasting rule is a team habit, a framed directive, or a standing ban on commit or push.
// A one-off marker drops a bare ban ("don't commit this yet"); a lasting frame still wins.
func looksLikeLastingRule(sentence string) bool {
	if teamHabit.MatchString(sentence) || (lastingFrame.MatchString(sentence) && directive.MatchString(sentence)) {
		return true
	}
	return standingBan.MatchString(sentence) && !oneOff.MatchString(sentence)
}
