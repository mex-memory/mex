package check

import (
	"path"
	"strings"
)

// A review is evidence that a recommendation was made. It cannot on its
// own establish that a rollout is still pending or a default is in force.
var pendingChange = lazy("(?i)\\b(?:until|before) +(?:pr +|issue +)?`?(?:#[0-9]+|[a-z][a-z0-9]+-[0-9]+)`? +(?:lands?|merges?|ships?|is (?:merged|released|closed|resolved))\\b")
var runtimeDefault = lazy("(?i)\\b(?:enabled|disabled|on|off) by default\\b|`default(?:Value)?\\s*[:=]\\s*(?:false|true)`")
var requiredFlag = lazy("\\b(?:behind|gated by|guarded by) (?:the (?:feature )?flag )?`([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)`")
var readPresence = lazy("(?i)\\b(?:treat|assume) `([a-z_$][a-z0-9_$]*)` (?:as |is )(?:always )?present\\b")
var unsetFlag = lazy(`(?i)\bflag is (?:unset|missing|absent), (?:treat|consider) it (?:as )?(enabled|disabled)\b`)

// A heading can identify a review but supply no evidence for the particular
// guidance. Apply this only to a single heading with no subject in common,
// never to ordinary prose or an entry with an independent implementation check.
var reviewTitle = lazy(`^(?:#{1,6}\s+\S.*|\*\*[^*]+\*\*|__[^_]+__)$`)
var temporarySubset = lazy(`(?i)\b(?:these|those)\b[^.!?]*\buntil\b`)
var sunset = lazy(`(?i)\buntil\b`)

func unsupportedReview(line, quote string) counterEvidence {
	quote = strings.TrimSpace(quote)
	if sunset().MatchString(line) && temporarySubset().MatchString(quote) && !temporarySubset().MatchString(line) {
		return counterEvidence{"review", "subset", "the review limits temporary advice to a particular set, and the checks do not establish the broader rule"}
	}
	if strings.ContainsAny(quote, "\r\n") || !reviewTitle().MatchString(quote) {
		return counterEvidence{}
	}
	terms := subjectWords(line)
	for word := range subjectWords(quote) {
		if terms[word] {
			return counterEvidence{}
		}
	}
	return counterEvidence{"review", "heading", "the review heading does not identify the subject of this guidance and there is no independent check"}
}

// During a major prerelease, "next major" could mean the line under
// development or its successor. An earlier review without an implementation
// or policy check cannot establish the current destination for a change.
var nextMajor = lazy("(?i)\\bnext major(?: (?:version|release))?\\b")
var targetBranch = lazy("(?i)\\b(?:target|base|merge|against|into) (?:the )?(?:branch )?`[a-z0-9_./-]+`")
var majorPreview = lazy(`^[1-9][0-9]*\.0\.0-[0-9A-Za-z]`)

func relativeTarget(line string) bool {
	return nextMajor().MatchString(line) && targetBranch().MatchString(line)
}

func (ev *Evaluator) previewTarget() counterEvidence {
	const file = "package.json"
	r := ev.boundedEvidence(file)
	if r.err != nil {
		return counterEvidence{}
	}
	doc, err := parseConfig(file, r.data)
	if err == nil {
		value, _ := resolvePointer(doc, "/version")
		v, _ := value.(string)
		if versionSyntax().MatchString(v) && majorPreview().MatchString(v) {
			return counterEvidence{file, r.hash, "the checkout is already on a major prerelease and the review does not confirm the branch for the next major"}
		}
	}
	return counterEvidence{}
}

func (ev *Evaluator) reviewAssumptions(e *Entry) counterEvidence {
	if pendingChange().MatchString(e.OneLine) {
		// A local feature flag remaining off says nothing about issue state.
		return counterEvidence{"review", "rollout", "the review depends on a ticket or pull request whose current status is unverified"}
	}
	var symbol *Check
	weak := true
	for i, c := range e.Checks {
		switch c.Kind {
		case "scope", "source":
		case "symbol":
			if symbol != nil {
				return counterEvidence{}
			}
			symbol = &e.Checks[i]
			weak = false
		default:
			weak = false
		}
	}
	if weak {
		if relativeTarget(e.OneLine) && repositoryWideScope(e) {
			if preview := ev.previewTarget(); preview.reason != "" {
				return preview
			}
		}
		if missing := unsupportedReview(e.OneLine, e.Source.Quote); missing.reason != "" {
			return missing
		}
		if runtimeDefault().MatchString(e.OneLine) {
			return counterEvidence{"review", "default", "the review has no implementation check for this default"}
		}
		if m := requiredFlag().FindStringSubmatch(e.OneLine); m != nil {
			return ev.reviewFlag(e, m[1])
		}
	}
	if symbol == nil || languageOf(str(symbol.Target, "file")) != langJS || negativeInvocation().MatchString(e.OneLine) {
		return counterEvidence{}
	}
	field, flag := readPresence().FindStringSubmatch(e.OneLine), unsetFlag().FindStringSubmatch(e.OneLine)
	if field == nil && flag == nil {
		return counterEvidence{}
	}
	file := str(symbol.Target, "file")
	r := ev.boundedEvidence(file)
	if r.err != nil {
		return counterEvidence{}
	}
	tokens := ev.definitionTokens(*symbol)
	var defaults []string
	for i, t := range tokens {
		if t.kind != tIdent || i+2 >= len(tokens) {
			continue
		}
		if field != nil && t.text == field[1] && i > 0 && tokens[i-1].kind == tPunct && tokens[i-1].text == "." &&
			tokens[i+1].kind == tPunct && tokens[i+1].text == "?" && tokens[i+2].kind == tPunct && tokens[i+2].text == "?" {
			return counterEvidence{file, r.hash, "the reviewed implementation supplies a fallback for " + t.text + " in " + file}
		}
		if flag != nil && (t.text == "defaultValue" || t.text == "default") && tokens[i+1].kind == tPunct && tokens[i+1].text == ":" {
			// Require a single, literal option. A boolean expression starting
			// with a literal is not evidence of the resolved default.
			value := tokens[i+2]
			if value.kind != tIdent || (value.text != "true" && value.text != "false") || i+3 >= len(tokens) || tokens[i+3].kind != tPunct || (tokens[i+3].text != "," && tokens[i+3].text != "}") {
				return counterEvidence{}
			}
			defaults = append(defaults, value.text)
		}
	}
	if len(defaults) == 1 && (defaults[0] == "true") != strings.EqualFold(flag[1], "enabled") {
		return counterEvidence{file, r.hash, "the reviewed implementation sets a different flag default in " + file}
	}
	return counterEvidence{}
}

// Only inspect explicit source paths. A flag may live in another module,
// so missing local support means uncertainty, not proof of removal. Never
// open environment files to look for a flag.
func (ev *Evaluator) reviewFlag(e *Entry, flag string) counterEvidence {
	var inputs []string
	for _, c := range e.Checks {
		if c.Kind != "scope" {
			continue
		}
		file := str(c.Target, "glob")
		if !safeRelative(file) || strings.ContainsAny(file, "*?[]{}") {
			return counterEvidence{}
		}
		lang := languageOf(file)
		if base := strings.ToLower(path.Base(file)); lang == langOther || base == ".env" || strings.HasPrefix(base, ".env.") {
			continue
		}
		if len(inputs) >= 8 {
			return counterEvidence{}
		}
		r := ev.boundedEvidence(file)
		if r.err != nil {
			return counterEvidence{}
		}
		for _, t := range tokenize(r.data, lang) {
			if (t.kind == tIdent || t.kind == tString) && t.text == flag {
				return counterEvidence{}
			}
		}
		inputs = append(inputs, file+" "+r.hash)
	}
	if len(inputs) == 0 {
		return counterEvidence{}
	}
	return counterEvidence{"review", hashBytes([]byte(strings.Join(inputs, "\n"))), "the named flag " + flag + " is unverified in the reviewed code"}
}

var optionalInstaller = lazy("(?i)^(?:use )?`?(pnpm|yarn|npm|bun)`? (?:is (?:otherwise )?optional|(?:when installing|for installing|to install) [^.;]{1,80}; (?:it is |it’s |it's )?(?:otherwise )?optional)\\.?$")

// Require an explicit root install gate. A packageManager field, lockfile
// or a workspace's own installation convention does not imply enforcement.
func (ev *Evaluator) installerConflict(e *Entry) counterEvidence {
	m := optionalInstaller().FindStringSubmatch(e.OneLine)
	if m == nil {
		return counterEvidence{}
	}
	for _, c := range e.Checks {
		if c.Kind == "scope" && str(c.Target, "glob") != "**" {
			return counterEvidence{}
		}
	}
	const file = "package.json"
	r := ev.boundedEvidence(file)
	if r.err != nil {
		return counterEvidence{}
	}
	doc, err := parseConfig(file, r.data)
	if err != nil {
		return counterEvidence{}
	}
	raw, _ := resolvePointer(doc, "/scripts/preinstall")
	cmd, _ := raw.(string)
	if strings.ContainsAny(cmd, "\n\r") {
		return counterEvidence{}
	}
	install := strings.Join(strings.Fields(cmd), " ")
	required := "only-allow " + strings.ToLower(m[1])
	if install == required || install == "npx "+required || install == "npx --yes "+required {
		return counterEvidence{file, r.hash, "the root preinstall script requires " + m[1]}
	}
	return counterEvidence{}
}

var removedAPI = lazy("`([A-Za-z_$][A-Za-z0-9_.$]*)(?:\\(\\))?` (?i:(?:is|was|has been) (?:now )?removed)\\b")

// A changed quotation may still support most of the recommendation while
// disagreeing about the availability of a named API. Match the same name
// in the current section, not a historical mention in another section.
func (ev *Evaluator) removalConflict(e *Entry) counterEvidence {
	if !strings.Contains(strings.ToLower(e.OneLine), "removed") {
		return counterEvidence{}
	}
	for _, c := range e.Checks {
		if c.Kind != "quote" || c.Role != Complete {
			continue
		}
		exact := normalizeQuote(str(c.Target, "exact"))
		match := removedAPI().FindStringSubmatch(exact)
		if match == nil || !strings.Contains(e.OneLine, "`"+match[1]+"`") {
			continue
		}
		file := str(c.Target, "file")
		r := ev.files.read(file)
		if r.err != nil {
			continue
		}
		sections := quoteSections(string(r.data), file, str(c.Target, "heading"))
		if len(sections) != 1 || strings.Contains(sections[0], exact) {
			continue
		}
		text := sections[0]
		name := "`" + match[1] + "` "
		for {
			_, tail, found := strings.Cut(text, name)
			if !found {
				break
			}
			lower := strings.ToLower(tail[:min(len(tail), 64)])
			if strings.HasPrefix(lower, "is deprecated") || strings.HasPrefix(lower, "will be removed") || strings.HasPrefix(lower, "is still available") {
				return counterEvidence{file, r.hash, "the current documentation does not confirm removal of " + match[1] + " in " + file}
			}
			text = tail
		}
	}
	return counterEvidence{}
}
