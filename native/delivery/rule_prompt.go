package delivery

import (
	"regexp"
	"strings"

	"github.com/mex-memory/mex/native/internal/contract"
)

// A rule stated in passing ("always use pnpm", "we always use pnpm here") is
// easy for an agent to act on for the task and forget to keep. RulePrompt quotes
// it back to the agent for this turn, so it can save it with `mex note`; the
// agent judges whether it is a lasting rule, and the person approves the
// command. No model, no cost unless a sentence matches.
var (
	// "From now on" says the habit outlives the task, so it wins over a tie
	// such as "don't commit this yet". "In this repo" does not: it also shows
	// up on ordinary tasks ("run the tests in this repo").
	policyFrame = regexp.MustCompile(`(?i)\b(?:from now on|going forward|in future|in the future|as a rule)\b`)
	directive   = regexp.MustCompile(`(?i)\b(?:always|never|don'?t|do not|must|prefer|avoid|commit|push|use|run)\b`)

	// A team habit is the point of the sentence ("We don't use yarn"), not a
	// relative clause ("the parser we don't use").
	habitLead = regexp.MustCompile(`(?i)(?:^|[,:;]\s*|\b(?:and|but|so|also|remember|please)\b\s+)we (?:always|never|prefer|avoid|use|don'?t use|do not use|don'?t|do not)\b`)
	// "we always" / "we don't use" still counts beside "here". Bare "we use" does not.
	explicitHabit = regexp.MustCompile(`(?i)\bwe (?:always|never|prefer|avoid|don'?t use|do not use)\b`)
	weNeed        = regexp.MustCompile(`(?i)\bwe (?:don'?t|do not) need\b`)

	// Points at the work in front of the agent. "this repo" is not in here.
	hardDeicticRe = regexp.MustCompile(`(?i)` +
		`\b(?:this time|right now|for now|just this|this once|yet)\b` +
		`|\bthis (?:function|file|change|method|class|component|module|line|test|diff|patch|bug|task|snippet|helper|type|interface|code|pr|commit|pull|approach|one|version|implementation)\b` +
		`|\b(?:this|that)[.!?]?$` +
		`|\byou(?:'re| are) (?:writing|editing|changing|adding|building|working on)\b` +
		`|\bin your (?:answer|reply|response|message)\b` +
		`|\bbefore you (?:finish|are done|'re done)\b` +
		`|\bwhen you(?:'re| are) done\b` +
		`|\buntil you finish\b`)
	// "the fix" is this change. A condition ("without a test") means it still applies later.
	specificWork      = regexp.MustCompile(`(?i)\bthe fix\b`)
	practiceCondition = regexp.MustCompile(`(?i)\b(?:without|unless)\b|\bbefore you (?:commit|push|merge)\b`)
	barePronoun       = regexp.MustCompile(`(?i)\b(?:it|them)\b`)
	hereWord          = regexp.MustCompile(`(?i)\bhere\b`)
	hereIs            = regexp.MustCompile(`(?i)\bhere is\b`)
	leadingHere       = regexp.MustCompile(`(?i)^here\s*:`)

	// The sentence opens by locating a practice in the repo, not by mentioning
	// the repo in passing ("run the tests in this repo").
	placeLed = regexp.MustCompile(`(?i)^(?:(?:please|pls|plz)\b[\s,]*)?(?:in this (?:repo|repository|project|codebase)|in our (?:repo|repository|project))\b`)
	// "run" is left out: "in this repo, run the tests" is still an order to do a step.
	placePractice = regexp.MustCompile(`(?i)\b(?:always|never|prefer|avoid|don'?t|do not|must not|use|stop using|not use)\b`)

	// A practice word, or "use … instead of". "never mind" is stripped first.
	strongPractice = regexp.MustCompile(`(?i)` +
		`\b(?:always|never|prefer|avoid)\b` +
		`|\b(?:do not|don'?t|must not|cannot|can'?t) use\b` +
		`|\bnot use\b` +
		`|\bstop using\b` +
		`|\bmust not\b` +
		`|\buse\b[^.!?\n]{0,120}\binstead of\b`)
	// "Remember to use pnpm" is a practice. "Remember to run the tests" is a reminder.
	rememberUse = regexp.MustCompile(`(?i)\bremember\b[^.!?\n]{0,80}\buse\b`)
	// "Run the linter before you push" is a standing gate. "Fix the null check
	// before you commit" is this task, and does not start with a check verb.
	standingGate = regexp.MustCompile(`(?i)^(?:(?:please|pls|plz)\s+)?(?:make sure you\s+)?(?:(?:don'?t|do not|always|never)\s+)?(?:run|lint|format|reformat|check|test)\b[^.!?\n]{0,100}\bbefore you (?:commit|push|merge)\b`)

	standingBan = regexp.MustCompile(`(?i)\b(?:never|do not|don'?t)(?: ever)? (?:commit|push)\b`)
	dontRe      = regexp.MustCompile(`(?i)\b(?:do not|don'?t)\b`)
	// The object of a bare "don't commit" when it is this task's work, not a class
	// ("lockfiles", "to main"). "files under" is matched separately and still counts.
	currentWork = regexp.MustCompile(`(?i)\bthe (?:fix|fixes|change|changes|diff|patch|pr|branch|branches|commit|bug|bugs|test|tests|type|types|migration|build|file|files|function|helper|button|page|snapshot)\b`)
	// A kind of thing: a folder, a file class, a pattern, a language. Not "the button".
	generalShape = regexp.MustCompile(`(?i)` +
		`\bfiles?\s+under\b` +
		`|\bgenerated\b` +
		`|\blockfiles?\b` +
		`|\bsecrets?\b` +
		`|\bdefault exports?\b` +
		`|\bnamed exports?\b` +
		`|\bconsole\.logs?\b` +
		`|\.env\b` +
		`|\b(?:typescript|javascript|python|golang|rust)\b` +
		`|\b(?:to|onto) (?:main|master)\b` +
		`|\bearly returns?\b` +
		`|\bnested (?:ifs?|ternar(?:y|ies))\b` +
		`|\bfloating promises?\b` +
		`|\bboolean (?:arguments?|flags?)\b`)
	// "tests that hit the network" is a class. "the tests that failed" is this run.
	definiteThat = regexp.MustCompile(`(?i)\bthe (?:tests?|types?|migration|migrations|build|builds|bug|bugs|fix|fixes|file|files|function|functions|change|changes|diff|diffs|button|buttons|page|pages|helper|helpers|snapshot|snapshots|error|errors|failure|failures|branch|branches)\s+that\b`)
	classCue     = regexp.MustCompile(`(?i)\b(?:that|which)\b`)

	neverMind  = regexp.MustCompile(`(?i)\bnever mind\b`)
	confession = regexp.MustCompile(`(?i)\bI (?:always|never) (?:forget|forgot|remember|miss|wanted|thought)\b`)

	ruleSentence = regexp.MustCompile(`[^.!?\n]+[.!?]?`)
	ruleFence    = regexp.MustCompile("(?s)```.*?```|`[^`\n]*`")
	// Periods inside a token (.env, console.log, 4.17.21) are not sentence ends.
	internalDot = regexp.MustCompile(`([A-Za-z0-9_])\.([A-Za-z0-9_])`)
	leadingDot  = regexp.MustCompile("(^|[\\s\"'(`])\\.([A-Za-z0-9_])")
)

// functionWord is a word that cannot be the thing a rule is about. The verb
// sitting against a pronoun ("commit it") is dropped before this lookup, so
// the pronoun is the object only when nothing real was named.
var functionWord = map[string]bool{
	"a": true, "an": true, "the": true, "to": true, "of": true, "in": true, "on": true,
	"for": true, "and": true, "or": true, "but": true, "with": true, "without": true,
	"you": true, "your": true, "we": true, "our": true, "i": true, "my": true, "me": true,
	"please": true, "pls": true, "plz": true, "just": true, "always": true, "never": true,
	"dont": true, "don't": true, "do": true, "not": true, "yet": true, "now": true,
	"here": true, "from": true, "when": true, "before": true, "after": true, "if": true,
	"so": true, "also": true, "only": true, "can": true, "could": true, "would": true,
	"should": true, "must": true, "let": true, "lets": true, "let's": true, "make": true,
	"sure": true, "again": true, "ever": true, "then": true, "than": true, "into": true,
	"onto": true, "by": true, "as": true, "at": true, "be": true, "is": true, "are": true,
	"was": true, "over": true, "instead": true, "that": true, "this": true, "it": true,
	"them": true,
}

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
	text = normalizeRuleText(text)
	trimmed := strings.TrimSpace(text)
	if strings.HasPrefix(strings.ToLower(trimmed), "mex note") {
		return "" // already a note: the typed form is saved by the hook itself
	}
	// Code and quoted commands are not statements. Inline code stays: "use `pnpm`"
	// is still a sentence about pnpm.
	plain := ruleFence.ReplaceAllStringFunc(text, func(s string) string {
		if strings.HasPrefix(s, "```") {
			return " "
		}
		return s
	})
	plain = protectDots(plain)
	for _, s := range ruleSentence.FindAllString(plain, 64) {
		s = restoreDots(strings.TrimSpace(s))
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

const dotPlaceholder = "\x00"

func protectDots(s string) string {
	for {
		next := internalDot.ReplaceAllString(s, "${1}"+dotPlaceholder+"${2}")
		if next == s {
			break
		}
		s = next
	}
	return leadingDot.ReplaceAllString(s, "${1}"+dotPlaceholder+"${2}")
}

func restoreDots(s string) string {
	return strings.ReplaceAll(s, dotPlaceholder, ".")
}

func normalizeRuleText(s string) string {
	s = strings.NewReplacer(
		"\u2018", "'",
		"\u2019", "'",
		"\u201c", `"`,
		"\u201d", `"`,
	).Replace(s)
	return s
}

// looksLikeLastingRule reports whether the sentence points at a practice that
// should outlive this task. What it points at decides, not the opening word:
// "Always use pnpm" is a practice, "Always use pnpm here" points at this task.
func looksLikeLastingRule(sentence string) bool {
	// "never mind" is not the word "never". "I always forget" is not a directive.
	sentence = strings.TrimSpace(neverMind.ReplaceAllString(sentence, " "))
	sentence = strings.TrimSpace(confession.ReplaceAllString(sentence, " "))
	if len(strings.Fields(sentence)) < 3 {
		return false
	}
	if (policyFrame.MatchString(sentence) && directive.MatchString(sentence)) || habit(sentence) {
		return true
	}
	if taskTied(sentence) {
		return false
	}
	if placeLed.MatchString(sentence) && placePractice.MatchString(sentence) {
		return true
	}
	if strongPractice.MatchString(sentence) || rememberUse.MatchString(sentence) || hasStandingGate(sentence) {
		return true
	}
	return weakPractice(sentence)
}

func habit(sentence string) bool {
	if !habitLead.MatchString(sentence) || weNeed.MatchString(sentence) {
		return false
	}
	// "We always use this function" is about the function being written.
	// "We always use pnpm here" is a team habit; "here" alone is not enough to drop it.
	if hardDeictic(sentence) {
		return false
	}
	if specificWork.MatchString(sentence) && !practiceCondition.MatchString(sentence) && !generalShape.MatchString(sentence) {
		return false
	}
	if mentionsHere(sentence) && !explicitHabit.MatchString(sentence) {
		return false
	}
	return true
}

func taskTied(sentence string) bool {
	if hardDeictic(sentence) || mentionsHere(sentence) {
		return true
	}
	if specificWork.MatchString(sentence) && !practiceCondition.MatchString(sentence) && !generalShape.MatchString(sentence) {
		return true
	}
	return false
}

func hardDeictic(sentence string) bool {
	return hardDeicticRe.MatchString(sentence) || pronounObject(sentence)
}

// mentionsHere reports a "here" that means this place in the task. "Here's the
// rule" and "Here: …" point at the next words, not at a location.
func mentionsHere(sentence string) bool {
	folded := strings.ToLower(sentence)
	folded = strings.ReplaceAll(folded, "here's", " ")
	folded = hereIs.ReplaceAllString(folded, " ")
	folded = leadingHere.ReplaceAllString(folded, " ")
	return hereWord.MatchString(folded)
}

func pronounObject(sentence string) bool {
	loc := barePronoun.FindStringIndex(sentence)
	if loc == nil {
		return false
	}
	before := strings.Fields(sentence[:loc[0]])
	if len(before) == 0 {
		return false
	}
	// The word against the pronoun is the verb ("commit it", "pin it").
	before = before[:len(before)-1]
	for _, w := range before {
		w = strings.ToLower(strings.Trim(w, ".,!?;:\"'()[]"))
		if w == "" || functionWord[w] {
			continue
		}
		return false
	}
	return true
}

func hasStandingGate(sentence string) bool {
	if standingGate.MatchString(sentence) {
		return true
	}
	// "In this repo, run the linter before you push."
	if loc := placeLed.FindStringIndex(sentence); loc != nil {
		rest := strings.TrimSpace(strings.TrimLeft(sentence[loc[1]:], ",;:"))
		return standingGate.MatchString(rest)
	}
	return false
}

// weakPractice is a "don't" whose object is a class of thing, not "don't run
// the tests" and not "don't change the button".
func weakPractice(sentence string) bool {
	if !dontRe.MatchString(sentence) && !standingBan.MatchString(sentence) {
		return false
	}
	if generalShape.MatchString(sentence) {
		return true
	}
	if hasClassClause(sentence) {
		return true
	}
	return standingBan.MatchString(sentence) && !currentWork.MatchString(sentence)
}

// determinerVerb is the verb in "need that helper" / "fix that bug". The
// "that" there points at a particular thing, unlike "tests that call".
var determinerVerb = map[string]bool{
	"need": true, "want": true, "use": true, "fix": true, "see": true, "take": true,
	"have": true, "get": true, "pick": true, "keep": true, "leave": true, "change": true,
	"edit": true, "try": true, "like": true, "prefer": true, "find": true, "make": true,
	"open": true, "read": true, "check": true, "update": true, "rename": true,
	"delete": true, "remove": true, "add": true, "ignore": true, "swallow": true,
	"touch": true, "revert": true, "deploy": true, "run": true, "commit": true,
	"push": true, "call": true, "write": true, "hit": true,
}

func hasClassClause(sentence string) bool {
	cleaned := definiteThat.ReplaceAllString(sentence, " ")
	cleaned = strings.ReplaceAll(strings.ToLower(cleaned), "so that", " ")
	rest := cleaned
	for {
		loc := classCue.FindStringIndex(rest)
		if loc == nil {
			return false
		}
		cue := rest[loc[0]:loc[1]]
		if cue == "that" && determinerVerb[prevWord(rest[:loc[0]])] {
			rest = rest[loc[1]:]
			continue
		}
		word := nextWord(rest[loc[1]:])
		switch word {
		case "", "i", "you", "we", "the", "this", "it", "they", "he", "she", "them", "me", "my", "our", "your", "a", "an":
			rest = rest[loc[1]:]
		default:
			return true
		}
		if rest == "" {
			return false
		}
	}
}

func nextWord(s string) string {
	s = strings.TrimSpace(s)
	word, _, _ := strings.Cut(s, " ")
	return strings.Trim(word, ".,!?;:\"'")
}

func prevWord(s string) string {
	fields := strings.Fields(s)
	if len(fields) == 0 {
		return ""
	}
	return strings.Trim(fields[len(fields)-1], ".,!?;:\"'")
}
