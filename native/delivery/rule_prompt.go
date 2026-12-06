package delivery

import (
	"regexp"
	"strings"

	"github.com/mex-memory/mex/native/internal/contract"
)

// A rule or fact stated in passing ("always use pnpm", "money is stored as
// cents") is easy for an agent to use for the task and forget to keep.
// RulePrompt quotes it back for this turn, so the agent can save it with
// `mex note`. The agent decides, and the person approves the command. No
// model, no cost unless a sentence matches.
//
// The decision is a kind of sentence, not a list of verbs or nouns. A new
// verb ("pin", "format") or a new noun ("vendor", "cents") still matches.
// What stays closed is grammar: a tie to this task, a container word such as
// "folder", and the words that are not objects. A repeated occasion, an
// exclusion ("out of", "away from"), a file pattern, and an address, runtime,
// or branch are that same kind of sentence.
var (
	// "From now on" says the habit outlives the task, so it wins over a tie
	// such as "don't commit this yet". "In this repo" does not: it also shows
	// up on ordinary tasks ("run the tests in this repo").
	policyFrame = regexp.MustCompile(`(?i)\b(?:from now on|going forward|in future|in the future|as a rule)\b`)

	// A team habit is the point of the sentence ("We don't use yarn"), not a
	// relative clause ("the parser we don't use").
	habitLead = regexp.MustCompile(`(?i)(?:^|[,:;]\s*|\b(?:and|but|so|also|remember|please)\b\s+)we (?:always|never|prefer|avoid|use|don'?t use|do not use|don'?t|do not)\b`)
	// "we always" / "we don't use" still counts beside "here". Bare "we use" does not.
	explicitHabit = regexp.MustCompile(`(?i)\bwe (?:always|never|prefer|avoid|don'?t use|do not use)\b`)
	weNeed        = regexp.MustCompile(`(?i)\bwe (?:don'?t|do not) need\b`)

	// Points at the work in front of the agent. "this repo" is not in here;
	// a bare "this" plus whatever noun follows is handled by thisTie.
	hardDeicticRe = regexp.MustCompile(`(?i)` +
		`\b(?:this time|right now|for now|just this|this once|yet)\b` +
		`|\b(?:this|that)[.!?]?$` +
		`|\bin your (?:answer|reply|response|message)\b` +
		`|\bbefore you (?:finish|are done|'re done)\b` +
		`|\bwhen you(?:'re| are) done\b` +
		`|\buntil you finish\b`)
	// "the function you're fixing" and "the function you're writing" are the
	// same tie: the verb is whatever they are doing right now.
	youDoing = regexp.MustCompile(`(?i)\byou(?:'re| are) (?:\w+ )?\w+ing\b`)
	// "for this run", "for this column", "for this" at the end.
	forThis = regexp.MustCompile(`(?i)\bfor this\b`)
	// "this" plus the next word. A whole-repo word is where a practice lives,
	// not the task in front of the agent.
	thisMention = regexp.MustCompile(`(?i)\bthis(?:\s+([a-z0-9]+))?`)
	nowWord     = regexp.MustCompile(`(?i)\bnow\b`)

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
	// A class marker a single path does not have. "src/app.ts" is this file.
	// "src/generated/api.ts" is a class because of "generated".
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

	// A bound is a practice whatever the verb is: "keep functions under 50 lines".
	numericBound = regexp.MustCompile(`(?i)\b(?:under|below|above|over|within|at most|at least|no more than|fewer than)\s+\d+\b`)
	// A fact about the repo, not an instruction. The participle keeps
	// "the bug is in the parser" from looking like "stored as".
	storedAs  = regexp.MustCompile(`(?i)\b(?:is|are|was|were)\s+(?:stored|kept|saved|recorded|measured|represented|expressed|counted|defined)\s+(?:as|in)\b`)
	shipsFrom = regexp.MustCompile(`(?i)\b(?:deploy|ship|release|deploys|ships|releases|builds)\s+from\b`)
	isNumber  = regexp.MustCompile(`(?i)\bis\s+\d{2,6}\b`)
	// The subject of "is 404" when the number is this run's result, not a setting.
	taskSubject = regexp.MustCompile(`(?i)\b(?:tests?|bugs?|failures?|answers?|results?|diffs?|assertions?)\b`)

	neverMind  = regexp.MustCompile(`(?i)\bnever mind\b`)
	confession = regexp.MustCompile(`(?i)\bI (?:always|never) (?:forget|forgot|remember|miss|wanted|thought)\b`)

	ruleSentence = regexp.MustCompile(`[^.!?\n]+[.!?]?`)
	ruleFence    = regexp.MustCompile("(?s)```.*?```|`[^`\n]*`")
	// Periods inside a token (.env, console.log, shipping.js, *.spec.ts) are not
	// sentence ends. A glob's star is not a letter, so the dot after it needs
	// its own pass.
	internalDot = regexp.MustCompile(`([A-Za-z0-9_])\.([A-Za-z0-9_])`)
	starDot     = regexp.MustCompile(`([*?])\.([A-Za-z0-9_])`)
	leadingDot  = regexp.MustCompile("(^|[\\s\"'(`])\\.([A-Za-z0-9_])")

	// "every commit" / "each pull request" is a repeated occasion. The next
	// word has to be the end of that occasion: "every build log" is a pile of
	// logs, not a gate. "per commit" is the same occasion without "every".
	occasionRe    = regexp.MustCompile(`(?i)\b(?:every|each)\s+(?:(?:single|new|git|future|code)\s+)?(pull\s+requests?|merge\s+requests?|deployments?|commits?|push(?:es)?|merges?|releases?|deploys?|reviews?|builds?|saves?|prs?)\b`)
	perOccasionRe = regexp.MustCompile(`(?i)\bper\s+(pull\s+requests?|merge\s+requests?|deployments?|commits?|push(?:es)?|merges?|releases?|deploys?|reviews?|builds?|saves?|prs?)\b`)
	// "all new files" is a class of later work. "all the files" is this task.
	newClassRe         = regexp.MustCompile(`(?i)\b(?:every|each|all|any)\s+new\s+[a-z0-9][a-z0-9_-]*`)
	wheneverYouRe      = regexp.MustCompile(`(?i)\b(?:whenever|every time|each time|any time)\s+you(?:'re| are)?\s+([a-z]+)(?:\s+([a-z]+))?`)
	wheneverRe         = regexp.MustCompile(`(?i)\bwhenever\b`)
	wheneverPossibleRe = regexp.MustCompile(`(?i)\bwhenever\s+possible\b`)
	recurringFactRe    = regexp.MustCompile(`(?i)\b(?:must|should|needs?|has to|have to|ci|pipeline|workflow)\b`)

	// A glob, a dotted suffix, or a multi-part file name. A host
	// (staging.example.internal) is not one of these; the last label decides.
	globWordRe     = regexp.MustCompile(`(?i)(?:^|[\s"'` + "`" + `(])(\S*\*\S*)`)
	leadDotFileRe  = regexp.MustCompile(`(?i)(?:^|[\s"'` + "`" + `(])(\.[a-z0-9]+(?:\.[a-z0-9]+)+)`)
	multiDotFileRe = regexp.MustCompile(`(?i)\b((?:[a-z0-9_-]+\.){2,}[a-z0-9]+)\b`)
	endWithExtRe   = regexp.MustCompile(`(?i)\bend(?:s)?\s+(?:with|in)\s+(\.[a-z0-9]{1,16})\b`)
	// "suffix" and "is" can have the thing in between: "the suffix for handlers is .go".
	suffixIsRe  = regexp.MustCompile(`(?i)\b(?:suffix|extension)\b[^.!?\n]{0,40}\bis\s+(\.[a-z0-9]{1,16})\b`)
	namedFileRe = regexp.MustCompile(`(?i)\b(?:are|is|be)\s+named\s+(\S+)`)
	matchFileRe = regexp.MustCompile(`(?i)\bmatch(?:es)?\s+(\S+)`)

	addressCueRe  = regexp.MustCompile(`(?i)\b(?:is|are)\s+(?:at\s+|on\s+)?(\S+)|\blives?\s+at\s+(\S+)|\bhosted\s+at\s+(\S+)|\bavailable\s+at\s+(\S+)|\bserved\s+from\s+(\S+)|\bpoints?\s+(?:at|to)\s+(\S+)`)
	portFactRe    = regexp.MustCompile(`(?i)\blisten(?:s|ing)?\s+on\s+(?:port\s+)?\d{2,5}\b|\bbinds?\s+(?:to|on)\s+(?:port\s+)?\d{2,5}\b|\b(?:is|are|runs?|executes?)\s+on\s+port\s+\d{2,5}\b`)
	runtimeFactRe = regexp.MustCompile(`(?i)\b(?:runs?|running|executes?|executing|targets?|targeting|requires?|requiring|uses?|using)\s+(?:on\s+)?(?:port\s+)?([A-Za-z][A-Za-z0-9.+#-]{0,24}(?:\.[A-Za-z0-9]+)?)\s+v?\d+(?:\.\d+){0,3}\b|\b(?:is|are)\s+(?:on\s+)?([A-Za-z][A-Za-z0-9.+#-]{0,24}(?:\.[A-Za-z0-9]+)?)\s+v?\d+(?:\.\d+){0,3}\b`)
	versionFactRe = regexp.MustCompile(`(?i)\b(?:version|release|tag)\s+is\s+v?\d+(?:\.\d+){0,3}\b|\bis\s+v?\d+\.\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.-]+)?\b`)
	branchFactRe  = regexp.MustCompile(`(?i)\b([a-z0-9]+)\s+branch\s+is\s+([A-Za-z0-9._/-]+)`)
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

// wholePlace is "this <word>" when the word names the whole repo. Anywhere
// else, "this <word>" is the thing in front of the agent.
var wholePlace = map[string]bool{
	"repo": true, "repository": true, "project": true, "codebase": true,
}

// filler is a lead-in, not the verb of an imperative ("Hey, use tabs for Go").
var filler = map[string]bool{
	"hey": true, "hi": true, "oh": true, "please": true, "pls": true, "plz": true,
	"just": true, "also": true, "so": true, "and": true, "but": true, "quick": true,
	"ok": true, "okay": true, "remember": true, "note": true, "fyi": true,
	"always": true, "never": true, "do": true, "dont": true, "don't": true,
	"not": true, "we": true, "you": true, "i": true, "lets": true, "let's": true,
}

// relationWord joins a general object to a general complement: "use X for Y",
// "store X as Y", "put X in Y", "keep X under N".
var relationWord = map[string]bool{
	"as": true, "for": true, "in": true, "inside": true, "into": true,
	"under": true, "onto": true, "within": true,
}

// placeHead is a container. The name in front of it is open: "vendor folder",
// "view layer", "deploy tree".
var placeHead = map[string]bool{
	"folder": true, "folders": true,
	"directory": true, "directories": true,
	"dir": true, "dirs": true,
	"tree": true, "trees": true,
	"layer": true, "layers": true,
	"package": true, "packages": true,
	"module": true, "modules": true,
	"schema": true, "schemas": true,
	"table": true, "tables": true,
	"loop": true, "loops": true,
	"handler": true, "handlers": true,
}

// locativeStop is a complement that is not a place ("from scratch", "in parallel").
var locativeStop = map[string]bool{
	"scratch": true, "start": true, "parallel": true, "vain": true, "half": true,
	"again": true, "later": true, "first": true, "once": true, "today": true,
	"tonight": true, "now": true, "here": true, "there": true, "me": true,
	"you": true, "them": true, "it": true, "person": true, "turn": true,
	"place": true, "time": true, "fact": true, "order": true, "short": true,
	"full": true, "private": true, "public": true, "particular": true,
	"general": true, "minute": true, "minutes": true, "second": true,
	"seconds": true, "moment": true, "bit": true, "while": true, "hour": true,
	"hours": true, "day": true, "days": true, "sec": true,
}

// clauseBreak ends the object of a prohibition. "so that it matches" is not
// a second practice. "errors and ignore them" still keeps "errors".
var clauseBreak = map[string]bool{
	"so": true, "and": true, "but": true, "or": true, "just": true, "then": true,
	"because": true, "when": true, "if": true, "before": true, "after": true,
	"until": true, "unless": true, "while": true, "that": true, "i'll": true,
	"i": true, "please": true, "without": true,
}

// occasionNextOK is a word that can follow "every commit" without turning it
// into a pile of things ("every build log").
var occasionNextOK = map[string]bool{
	"and": true, "or": true, "but": true, "so": true, "then": true,
	"if": true, "when": true, "before": true, "after": true, "with": true,
	"for": true, "to": true, "we": true, "i": true, "you": true, "please": true,
	"a": true, "an": true, "from": true, "by": true, "using": true,
	"unless": true, "without": true, "via": true,
}

// newClassTaskVerb is an order to handle the files from this task
// ("add all new files"), not a rule about files of that kind.
var newClassTaskVerb = map[string]bool{
	"add": true, "commit": true, "push": true, "open": true, "delete": true,
	"remove": true, "stage": true, "revert": true, "drop": true, "include": true,
	"copy": true, "move": true, "paste": true, "read": true, "look": true,
	"see": true, "show": true,
}

// executionVerb on a file pattern is "open *.spec.ts", an order for this
// task. Naming and placing are the convention.
var executionVerb = map[string]bool{
	"run": true, "fix": true, "open": true, "read": true, "check": true,
	"start": true, "stop": true, "commit": true, "push": true, "add": true,
	"change": true, "update": true, "delete": true, "remove": true, "edit": true,
	"debug": true, "revert": true, "test": true, "lint": true, "format": true,
	"build": true, "install": true, "deploy": true, "restart": true, "bump": true,
	"finish": true, "look": true, "see": true, "show": true, "print": true,
	"explain": true, "hit": true, "curl": true, "rename": true,
}

// codeExt is a file suffix. "user.service.ts" is a pattern; "ghcr.io" is a host.
// The last label is the difference, so the list is suffixes, not products.
var codeExt = map[string]bool{
	"ts": true, "tsx": true, "js": true, "jsx": true, "mjs": true, "cjs": true,
	"go": true, "py": true, "rb": true, "java": true, "rs": true, "php": true,
	"cs": true, "cpp": true, "cc": true, "c": true, "h": true, "hpp": true,
	"md": true, "json": true, "yml": true, "yaml": true, "toml": true,
	"xml": true, "html": true, "css": true, "scss": true, "sql": true,
	"sh": true, "txt": true, "log": true, "lock": true, "csv": true,
	"svg": true, "png": true, "jpg": true, "jpeg": true, "gif": true, "webp": true,
	"wasm": true, "vue": true, "svelte": true, "astro": true, "graphql": true,
	"proto": true, "tf": true, "kt": true, "kts": true, "swift": true, "dart": true,
	"lua": true, "scala": true, "clj": true, "hs": true, "zig": true,
	"ps1": true, "ini": true, "cfg": true, "conf": true, "env": true, "snap": true,
}

// runtimeStop is a word in front of a number that is not a runtime or a version.
var runtimeStop = map[string]bool{
	"about": true, "around": true, "only": true, "nearly": true, "under": true,
	"over": true, "than": true, "least": true, "most": true, "some": true,
	"many": true, "few": true, "every": true, "each": true, "all": true,
	"any": true, "the": true, "this": true, "that": true, "my": true,
	"our": true, "your": true, "its": true, "not": true, "no": true,
	"just": true, "still": true, "also": true, "very": true, "too": true,
	"port": true, "version": true, "number": true, "approximately": true,
	"roughly": true, "exactly": true,
}

// branchValueStop is a state of the branch in this task, not its name.
var branchValueStop = map[string]bool{
	"ready": true, "wrong": true, "broken": true, "stale": true, "old": true,
	"new": true, "green": true, "red": true, "blocked": true, "fine": true,
	"done": true, "good": true, "bad": true, "late": true, "early": true,
	"clean": true, "dirty": true, "ahead": true, "behind": true, "current": true,
	"same": true, "different": true, "open": true, "closed": true, "merged": true,
	"conflicted": true, "diverged": true, "rebased": true, "pushed": true,
	"deployed": true, "protected": true, "locked": true, "missing": true,
	"correct": true, "incorrect": true, "right": true,
}

// nonPlural ends in s and is not a kind of thing.
var nonPlural = map[string]bool{
	"this": true, "does": true, "has": true, "is": true, "as": true, "his": true,
	"was": true, "always": true, "needs": true, "towards": true, "besides": true,
	"across": true, "plus": true, "yes": true, "us": true, "matches": true,
}

const maxRuleQuote = 200

// RulePrompt returns one line for a prompt that states what looks like a
// lasting rule or fact, or "" when none does.
func RulePrompt(ev contract.Event) string {
	if ev.Kind != contract.Prompt || ev.Prompt == nil || !ev.Prompt.Typed || ev.ProjectID == "" || ev.AgentID != "" || ev.Background {
		return ""
	}
	sentence := ruleSentenceIn(ev.Prompt.Text)
	if sentence == "" {
		return ""
	}
	// "do nothing" is the other branch. A line that only says to save is easy
	// to follow on a one-off, and the nudge itself saves nothing.
	return `MEX: the person said "` + strings.TrimRight(sentence, ".!") + `". If it is a lasting rule or fact for later sessions, save it in their words with mex note "<their words>" and tell them. If it is only this task, do nothing.`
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
		next = starDot.ReplaceAllString(next, "${1}"+dotPlaceholder+"${2}")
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

// looksLikeLastingRule reports whether the sentence is a practice or a fact
// that should outlive this task. A tie to this task wins, except a policy
// frame, which already says the habit outlives the task. When the shape is a
// practice or a fact and nothing ties it to this task, it is offered: a
// missed rule is not saved, and a nudge on a one-off is one judgement.
func looksLikeLastingRule(sentence string) bool {
	// "never mind" is not the word "never". "I always forget" is not a directive.
	sentence = strings.TrimSpace(neverMind.ReplaceAllString(sentence, " "))
	sentence = strings.TrimSpace(confession.ReplaceAllString(sentence, " "))
	if len(strings.Fields(sentence)) < 3 {
		return false
	}
	if policySentence(sentence) || habit(sentence) {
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
	if imperativeRelation(sentence) || numericBound.MatchString(sentence) || contrastNot(sentence) {
		return true
	}
	if recurringPractice(sentence) || exclusionRelation(sentence) || patternConvention(sentence) {
		return true
	}
	if weakPractice(sentence) || statedFact(sentence) {
		return true
	}
	return false
}

// policySentence is "from now on" (and the same kind of frame) plus a real
// instruction. The frame alone ("From now on.") is not a practice.
func policySentence(sentence string) bool {
	if !policyFrame.MatchString(sentence) {
		return false
	}
	rest := policyFrame.ReplaceAllString(sentence, " ")
	for _, w := range wordsOf(rest) {
		if !functionWord[w] && !filler[w] {
			return true
		}
	}
	return false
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
	if (mentionsHere(sentence) || mentionsNow(sentence)) && !explicitHabit.MatchString(sentence) {
		return false
	}
	return true
}

func taskTied(sentence string) bool {
	if hardDeictic(sentence) || mentionsHere(sentence) || mentionsNow(sentence) || commitsOneThing(sentence) {
		return true
	}
	if specificWork.MatchString(sentence) && !practiceCondition.MatchString(sentence) && !generalShape.MatchString(sentence) {
		return true
	}
	return false
}

func hardDeictic(sentence string) bool {
	return hardDeicticRe.MatchString(sentence) || youDoing.MatchString(sentence) || forThis.MatchString(sentence) || thisTie(sentence) || pronounObject(sentence)
}

// thisTie is "this" used as a pointer. "this repo" is not a pointer at the task.
func thisTie(sentence string) bool {
	for _, m := range thisMention.FindAllStringSubmatch(sentence, -1) {
		noun := ""
		if len(m) > 1 {
			noun = strings.ToLower(m[1])
		}
		if !wholePlace[noun] {
			return true
		}
	}
	return false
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

// mentionsNow is "now" as this moment. "from now on" is a policy frame, not a moment.
func mentionsNow(sentence string) bool {
	if policyFrame.MatchString(sentence) {
		return false
	}
	return nowWord.MatchString(sentence)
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

// imperativeRelation is "<verb> <general object> <as|for|in|under> <complement>".
// The verb and the nouns are whatever the person said.
func imperativeRelation(sentence string) bool {
	words := wordsOf(sentence)
	for i, w := range words {
		if !relationWord[w] || badRelation(words, i) {
			continue
		}
		verb, object := clauseVerbObject(words[:i])
		if verb == "" || !generalObject(object) || !generalComplement(words[i+1:]) {
			continue
		}
		return true
	}
	return false
}

func badRelation(words []string, i int) bool {
	next := ""
	if i+1 < len(words) {
		next = words[i+1]
	}
	prev := ""
	if i > 0 {
		prev = words[i-1]
	}
	switch words[i] {
	case "for":
		// "out for" is "keep an eye out for", not "use X for Y".
		return next == "now" || next == "this" || next == "that" || next == "" || prev == "out"
	case "as":
		return next == "well" || next == "if" || next == ""
	case "in", "into", "inside", "within":
		return next == "your" || next == "this" || next == "that" || next == "here" || next == "my" || next == "our" || next == ""
	default:
		return next == ""
	}
}

func clauseVerbObject(before []string) (string, []string) {
	i := 0
	for i < len(before) && filler[before[i]] {
		i++
	}
	if i >= len(before) {
		return "", nil
	}
	verb := before[i]
	if functionWord[verb] {
		return "", nil
	}
	object := before[i+1:]
	if len(object) == 0 || len(object) > 6 {
		return "", nil
	}
	return verb, object
}

func generalObject(object []string) bool {
	if len(object) == 0 || len(object) > 6 {
		return false
	}
	switch object[0] {
	case "the", "this", "that", "these", "those", "my", "your", "our", "its":
		return false
	case "every", "each":
		// "each new endpoint" is a class. "each error" is the items in this
		// task. "each pull request" is an occasion, handled on its own.
		for _, w := range object[1:] {
			if w == "new" {
				return true
			}
		}
		return false
	default:
		return true
	}
}

func generalComplement(words []string) bool {
	if len(words) == 0 {
		return false
	}
	switch words[0] {
	case "this", "that", "these", "those", "your", "here", "my", "our":
		return false
	default:
		return true
	}
}

// contrastNot is "use pnpm, not npm" and "pin actions to a sha, not a tag".
func contrastNot(sentence string) bool {
	lower := strings.ToLower(sentence)
	loc := strings.Index(lower, ", not ")
	if loc < 0 {
		return false
	}
	left := strings.TrimSpace(sentence[:loc])
	if len(strings.Fields(left)) < 2 {
		return false
	}
	return !stepCommand.MatchString(left)
}

var stepCommand = regexp.MustCompile(`(?i)^(?:(?:please|pls|plz)\s+)?(?:do not|don't)\s+(?:run|fix|change|stop|start|commit|push)\b`)

// weakPractice is a "don't" whose object is a class or a place, not "don't
// run the tests" and not "don't change the button".
func weakPractice(sentence string) bool {
	if !dontRe.MatchString(sentence) && !standingBan.MatchString(sentence) {
		return false
	}
	if generalShape.MatchString(sentence) || hasClassClause(sentence) {
		return true
	}
	if standingBan.MatchString(sentence) && !currentWork.MatchString(sentence) {
		return true
	}
	if !dontRe.MatchString(sentence) {
		return false
	}
	if practiceCondition.MatchString(sentence) || generalLocative(sentence) || prohibitedKind(sentence) {
		return true
	}
	return false
}

func generalLocative(sentence string) bool {
	words := wordsOf(sentence)
	for i, w := range words {
		if !isPrep(w) {
			continue
		}
		phrase := phraseAfter(words, i+1)
		if len(phrase) == 0 || deicticWord(phrase[0]) {
			continue
		}
		if locativePhraseGeneral(phrase) {
			return true
		}
	}
	return false
}

func phraseAfter(words []string, start int) []string {
	var out []string
	for _, w := range words[start:] {
		if isPrep(w) && len(out) > 0 {
			break
		}
		out = append(out, w)
		if len(out) == 4 {
			break
		}
	}
	return out
}

func locativePhraseGeneral(phrase []string) bool {
	det := ""
	ws := phrase
	if ws[0] == "a" || ws[0] == "an" || ws[0] == "the" {
		det = ws[0]
		ws = ws[1:]
	}
	if len(ws) == 0 {
		return false
	}
	head := ws[len(ws)-1]
	if strings.ContainsAny(head, "/\\") || strings.Contains(strings.Join(ws, "/"), "/") {
		return true
	}
	if placeHead[head] || kindPlural(head) {
		return true
	}
	if (det == "a" || det == "an") && !locativeStop[head] {
		return true
	}
	if det == "" && len(ws) == 1 && !locativeStop[head] {
		return true
	}
	return false
}

func prohibitedKind(sentence string) bool {
	rest := afterProhibition(wordsOf(sentence))
	if len(rest) == 0 {
		return false
	}
	// The first word is the verb ("touch", "allow", "mock").
	rest = rest[1:]
	rest = cutTail(rest)
	if len(rest) == 0 || deicticWord(rest[0]) {
		return false
	}
	prev := ""
	for _, w := range rest {
		if placeHead[w] && !deicticWord(prev) {
			return true
		}
		if kindPlural(w) && !determinerWord(prev) {
			return true
		}
		// "new dependencies" is a class. "the new button" is this task.
		if w == "new" && !determinerWord(prev) {
			return true
		}
		prev = w
	}
	return false
}

func afterProhibition(words []string) []string {
	for i := 0; i < len(words); i++ {
		if words[i] == "don't" || words[i] == "dont" {
			return words[i+1:]
		}
		if words[i] == "do" && i+1 < len(words) && words[i+1] == "not" {
			return words[i+2:]
		}
	}
	return nil
}

func cutTail(words []string) []string {
	for i, w := range words {
		if clauseBreak[w] {
			return words[:i]
		}
	}
	return words
}

func kindPlural(w string) bool {
	if len(w) <= 3 || !strings.HasSuffix(w, "s") || functionWord[w] || nonPlural[w] {
		return false
	}
	if strings.ContainsAny(w, "./\\") {
		return false
	}
	return true
}

func isPrep(w string) bool {
	switch w {
	case "from", "inside", "within", "into", "under", "onto", "in":
		return true
	default:
		return false
	}
}

func deicticWord(w string) bool {
	switch w {
	case "this", "that", "these", "those", "your", "here", "my", "our", "now":
		return true
	default:
		return false
	}
}

func determinerWord(w string) bool {
	switch w {
	case "the", "this", "that", "these", "those", "my", "your", "our", "its", "a", "an":
		return true
	default:
		return false
	}
}

func statedFact(sentence string) bool {
	if storedAs.MatchString(sentence) || shipsFrom.MatchString(sentence) {
		return true
	}
	if addressFact(sentence) || portFact(sentence) || runtimeFact(sentence) || versionFact(sentence) || branchFact(sentence) {
		return true
	}
	loc := isNumber.FindStringIndex(sentence)
	if loc == nil {
		return false
	}
	return !taskSubject.MatchString(sentence[:loc[0]])
}

func wordsOf(sentence string) []string {
	fields := strings.Fields(sentence)
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		w := strings.ToLower(strings.Trim(f, ".,!?;:\"'()[]"))
		if w != "" {
			out = append(out, w)
		}
	}
	return out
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

// commitsOneThing is "commit the scratch file": the and one ordinary thing.
// A plural ("scratch files"), a container ("the vendor folder"), or a class
// word ("generated", ".env") still outlives the task. "to main" is where the
// commit goes, not the thing being committed.
func commitsOneThing(sentence string) bool {
	if generalShape.MatchString(sentence) {
		return false
	}
	words := wordsOf(sentence)
	for i, w := range words {
		if w != "commit" && w != "push" {
			continue
		}
		rest := words[i+1:]
		if len(rest) == 0 {
			continue
		}
		if rest[0] == "straight" && len(rest) > 1 {
			rest = rest[1:]
		}
		if len(rest) == 0 || rest[0] == "to" || rest[0] == "onto" {
			continue
		}
		rest = cutTail(rest)
		if len(rest) == 0 || rest[0] != "the" {
			continue
		}
		head := rest[len(rest)-1]
		if kindPlural(head) || placeHead[head] {
			continue
		}
		return true
	}
	return false
}

// recurringPractice is a plain order whose occasion repeats: "before every
// commit", "each pull request", "whenever you add", "all new files".
func recurringPractice(sentence string) bool {
	if hasOccasion(sentence) || wheneverBody(sentence) {
		return directiveShape(sentence) || recurringFactRe.MatchString(sentence)
	}
	if newClassRe.MatchString(sentence) {
		return newClassPractice(sentence)
	}
	return false
}

func hasOccasion(sentence string) bool {
	if perOccasionRe.MatchString(sentence) {
		return true
	}
	for _, loc := range occasionRe.FindAllStringIndex(sentence, -1) {
		rest := strings.TrimLeft(sentence[loc[1]:], ".,;:!?")
		rest = strings.TrimSpace(rest)
		if rest == "" || occasionNextOK[strings.ToLower(nextWord(rest))] {
			return true
		}
		// "Each pull request needs a reviewer" — the occasion is the subject.
		// "every build log" is not: a noun follows, and the sentence did not start there.
		if occasionLeads(sentence, loc[0]) {
			return true
		}
	}
	return false
}

func occasionLeads(sentence string, at int) bool {
	words := wordsOf(sentence[:at])
	for _, w := range words {
		switch w {
		case "on", "for", "before", "after", "per", "during", "with", "at", "to":
			continue
		default:
			if !filler[w] {
				return false
			}
		}
	}
	return true
}

func wheneverBody(sentence string) bool {
	if wheneverPossibleRe.MatchString(sentence) {
		return false
	}
	if m := wheneverYouRe.FindStringSubmatch(sentence); m != nil {
		verb := strings.ToLower(m[1])
		next := ""
		if len(m) > 2 {
			next = strings.ToLower(m[2])
		}
		switch verb {
		case "done", "stop", "wait", "can", "could", "would", "should", "please":
			return false
		case "finish", "finished", "finishing":
			// "whenever you finish" is the end of this task. "whenever you
			// finish a migration" is the next time that kind of work happens.
			return next == "a" || next == "an" || kindPlural(next) || placeHead[next]
		default:
			return true
		}
	}
	return wheneverRe.MatchString(sentence)
}

func directiveShape(sentence string) bool {
	switch leadingVerb(sentence) {
	case "", "the", "a", "an", "this", "that", "these", "those", "i", "we", "it", "there",
		"my", "our", "your", "its", "is", "are", "was", "were", "has", "have", "had", "been",
		"all", "every", "each", "any":
		return false
	case "before", "after", "whenever", "during", "on", "for", "with", "at", "per":
		return true
	default:
		return !functionWord[leadingVerb(sentence)]
	}
}

func leadingVerb(sentence string) string {
	words := wordsOf(sentence)
	i := 0
	for i < len(words) && (filler[words[i]] || words[i] == "to") {
		i++
	}
	if i+1 < len(words) && words[i] == "make" && words[i+1] == "sure" {
		i += 2
		if i < len(words) && words[i] == "you" {
			i++
		}
	}
	if i >= len(words) {
		return ""
	}
	return words[i]
}

func newClassPractice(sentence string) bool {
	if recurringFactRe.MatchString(sentence) {
		return true
	}
	verb := leadingVerb(sentence)
	if verb == "" || newClassTaskVerb[verb] {
		return false
	}
	// "All new files must…" is caught above. A sentence that only starts with
	// the quantifier ("all new code is bad") is not an order.
	switch verb {
	case "all", "every", "each", "any", "the", "a", "an", "this", "is", "are":
		return false
	default:
		return !functionWord[verb]
	}
}

// exclusionRelation is "keep SQL out of the handlers" or "move logic away
// from the view". "out for" is not this ("keep an eye out for"), and the
// place has to be a kind or a container so "the scratch file" stays this task.
func exclusionRelation(sentence string) bool {
	words := wordsOf(sentence)
	for i := 0; i+1 < len(words); i++ {
		var rest []string
		switch {
		case words[i] == "out" && words[i+1] == "of":
			rest = words[i+2:]
		case words[i] == "away" && words[i+1] == "from":
			rest = words[i+2:]
		default:
			continue
		}
		verb, object := clauseVerbObject(words[:i])
		if verb == "" || !generalObject(object) {
			continue
		}
		rest = cutTail(rest)
		if len(rest) == 0 || deicticWord(rest[0]) {
			continue
		}
		if locativePhraseGeneral(rest) {
			return true
		}
	}
	return false
}

func patternConvention(sentence string) bool {
	return prohibitionOfPattern(sentence) || passivePattern(sentence) || patternComplement(sentence)
}

func prohibitionOfPattern(sentence string) bool {
	if !dontRe.MatchString(sentence) && !containsWord(sentence, "never") {
		return false
	}
	return filePatternLoc(sentence) != nil
}

func containsWord(sentence, word string) bool {
	for _, w := range wordsOf(sentence) {
		if w == word {
			return true
		}
	}
	return false
}

func passivePattern(sentence string) bool {
	if loc := endWithExtRe.FindStringIndex(sentence); loc != nil {
		return subjectIsKind(wordsOf(sentence[:loc[0]]))
	}
	if suffixIsRe.MatchString(sentence) {
		return true
	}
	if m := matchFileRe.FindStringSubmatchIndex(sentence); m != nil && len(m) >= 4 && m[2] >= 0 &&
		tokenIsFilePattern(sentence[m[2]:m[3]]) && subjectIsKind(wordsOf(sentence[:m[0]])) {
		return true
	}
	m := namedFileRe.FindStringSubmatchIndex(sentence)
	if m == nil || len(m) < 4 || m[2] < 0 {
		return false
	}
	if !tokenIsFilePattern(sentence[m[2]:m[3]]) {
		return false
	}
	return subjectIsKind(wordsOf(sentence[:m[0]]))
}

func patternComplement(sentence string) bool {
	loc := filePatternLoc(sentence)
	if loc == nil {
		return false
	}
	verb, object := clauseVerbObject(wordsOf(sentence[:loc[0]]))
	if verb == "" || executionVerb[verb] || !kindObject(object) {
		return false
	}
	return true
}

func kindObject(object []string) bool {
	if !generalObject(object) {
		return false
	}
	if object[0] == "a" || object[0] == "an" {
		return true
	}
	for _, w := range object {
		if kindPlural(w) || placeHead[w] {
			return true
		}
	}
	return false
}

func subjectIsKind(before []string) bool {
	if len(before) == 0 {
		return false
	}
	ws := before
	if ws[0] == "the" || ws[0] == "our" || ws[0] == "a" || ws[0] == "an" {
		ws = ws[1:]
	}
	for len(ws) > 0 {
		last := ws[len(ws)-1]
		if last != "are" && last != "is" && last != "be" {
			break
		}
		ws = ws[:len(ws)-1]
	}
	if len(ws) == 0 {
		return false
	}
	for _, w := range ws {
		if kindPlural(w) || placeHead[w] {
			return true
		}
	}
	return false
}

func filePatternLoc(sentence string) []int {
	var best []int
	consider := func(re *regexp.Regexp) {
		loc := re.FindStringSubmatchIndex(sentence)
		if loc == nil {
			return
		}
		start, end := loc[0], loc[1]
		if len(loc) >= 4 && loc[2] >= 0 {
			start, end = loc[2], loc[3]
		}
		if !tokenIsFilePattern(sentence[start:end]) {
			return
		}
		if best == nil || start < best[0] {
			best = []int{start, end}
		}
	}
	consider(globWordRe)
	consider(leadDotFileRe)
	consider(multiDotFileRe)
	return best
}

func tokenIsFilePattern(tok string) bool {
	tok = strings.Trim(tok, ".,!?;:\"'()[]")
	if tok == "" || !hasLetter(tok) {
		return false
	}
	if strings.ContainsAny(tok, "*?") {
		return true
	}
	last := tok
	if i := strings.LastIndex(tok, "."); i >= 0 {
		last = tok[i+1:]
	}
	last = strings.ToLower(last)
	if isHostName(strings.ToLower(tok)) && !codeExt[last] {
		return false
	}
	if codeExt[last] || strings.HasPrefix(tok, ".") || strings.HasPrefix(tok, "_") {
		return strings.Contains(tok, ".")
	}
	return false
}

func hasLetter(s string) bool {
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') {
			return true
		}
	}
	return false
}

func addressFact(sentence string) bool {
	// "are served" is not an address, and it sits in front of "served from
	// <host>". Resume inside the match so the longer cue can still be seen.
	rest := sentence
	base := 0
	for rest != "" {
		loc := addressCueRe.FindStringSubmatchIndex(rest)
		if loc == nil {
			return false
		}
		if !taskSubject.MatchString(sentence[:base+loc[0]]) && isAddressToken(submatch(rest, loc)) {
			return true
		}
		next := loc[0] + 1
		if next > len(rest) {
			return false
		}
		base += next
		rest = rest[next:]
	}
	return false
}

func submatch(sentence string, loc []int) string {
	for g := 2; g+1 < len(loc); g += 2 {
		if loc[g] >= 0 {
			return sentence[loc[g]:loc[g+1]]
		}
	}
	return ""
}

func isAddressToken(raw string) bool {
	tok := strings.Trim(raw, ".,!?;:\"'()[]<>")
	if tok == "" {
		return false
	}
	lower := strings.ToLower(tok)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		return true
	}
	if lower == "localhost" {
		return true
	}
	host := lower
	if i := strings.IndexAny(host, "/"); i >= 0 {
		host = host[:i]
	}
	return isHostName(host)
}

func isHostName(host string) bool {
	host = strings.Trim(host, ".")
	if host == "localhost" {
		return true
	}
	parts := strings.Split(host, ".")
	if len(parts) < 2 {
		return false
	}
	for _, p := range parts {
		if p == "" {
			return false
		}
		for _, r := range p {
			if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-') {
				return false
			}
		}
	}
	last := parts[len(parts)-1]
	if codeExt[last] || !allLetters(last) {
		return false
	}
	if len(parts) >= 3 {
		return true
	}
	return len(last) <= 3
}

func allLetters(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < 'a' || r > 'z' {
			return false
		}
	}
	return true
}

func portFact(sentence string) bool {
	loc := portFactRe.FindStringIndex(sentence)
	if loc == nil {
		return false
	}
	return !taskSubject.MatchString(sentence[:loc[0]])
}

func runtimeFact(sentence string) bool {
	ms := runtimeFactRe.FindAllStringSubmatchIndex(sentence, -1)
	for _, loc := range ms {
		if taskSubject.MatchString(sentence[:loc[0]]) {
			continue
		}
		word := strings.ToLower(submatch(sentence, loc))
		if word == "" || runtimeStop[word] {
			continue
		}
		return true
	}
	return false
}

func versionFact(sentence string) bool {
	loc := versionFactRe.FindStringIndex(sentence)
	if loc == nil {
		return false
	}
	return !taskSubject.MatchString(sentence[:loc[0]])
}

func branchFact(sentence string) bool {
	for _, m := range branchFactRe.FindAllStringSubmatch(sentence, -1) {
		if len(m) < 3 {
			continue
		}
		// The pattern keeps a dot inside a name ("release/1.2") and would also
		// swallow the sentence's full stop.
		val := strings.ToLower(strings.Trim(m[2], ".,!?;:"))
		if val == "" || branchValueStop[val] {
			continue
		}
		return true
	}
	return false
}
