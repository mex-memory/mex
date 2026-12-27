package check

import (
	"strings"
	"unicode"

	pathscope "github.com/mex-memory/mex/native/internal/scope"
)

// Limit authority discovery to repository-wide instruction locations. Never
// walk the tree or treat examples under arbitrary docs/ or tests as policy.
var policyFiles = []string{
	"AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md",
	"CONTRIBUTING.md", "contributing.md", "CONTRIBUTING.rst", "contributing.rst",
	".github/CONTRIBUTING.md", ".github/contributing.md",
	"docs/CONTRIBUTING.md", "docs/contributing.md", "docs/CONTRIBUTING.rst", "docs/contributing.rst",
}

func policyTouched(e *Entry, changed map[string]bool) bool {
	if e.Source.Learned(e.ID) {
		if changed["package.json"] && (optionalInstaller().MatchString(e.OneLine) || e.Source.Type == "review" && relativeTarget(e.OneLine)) {
			return true
		}
		for _, file := range policyFiles {
			if changed[file] {
				return true
			}
		}
		// Counterevidence can live outside the files an entry's checks name.
		// Each test parses the claim first, so other reviews stay untouched.
		if e.Source.Type == "review" {
			return behaviorTouched(e, changed) || exceptionTouched(e, changed) || propertyTouched(e, changed)
		}
	}
	return false
}

// propertyTouched reports an edit to a file that could declare an exception
// to a decorator claim, under the same path limits as propertyException.
func propertyTouched(e *Entry, changed map[string]bool) bool {
	claim, ok := parsePropertyClaim(e.OneLine)
	if !ok {
		return false
	}
	for _, c := range e.Checks {
		if c.Kind != "scope" {
			continue
		}
		inScope, err := pathscope.CompileGlob(str(c.Target, "glob"))
		if err != nil {
			continue
		}
		for file := range changed {
			if languageOf(file) == langJS && inScope.MatchString(file) && namesEach(file, claim.subject) {
				return true
			}
		}
	}
	return false
}

type counterEvidence struct {
	file, hash, reason string
}

type policyText struct {
	source counterEvidence
	words  map[string]bool
	exact  string
}

var withdrawal = lazy(`(?i)^(?:(?:withdrawn|revoked|rescinded|retracted|superseded|obsolete)(?: (?:instruction|rule|policy|guidance|requirement))?|(?:do not|no longer) (?:apply|follow|use|recommend))\s*[:–—-]\s*(.+)$`)
var reversal = lazy(`(?i)\b(?:(?:this|which|that|now) (?:replaces|supersedes|revokes|overrides)|(?:may|must|should|can|is|are) no longer|(?:previous|old|former) (?:rule|policy|requirement|prohibition) (?:is|has been) (?:lifted|revoked|withdrawn|removed|replaced))\b`)

func normalizedText(text string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.Trim(text, " \t*_\"'“”.:")), " "))
}

// Only distinctive terms participate. Common context ("pull request", "when
// reviewing") is never enough to suppress a rule about an unrelated action.
func subjectWords(s string) map[string]bool {
	words := map[string]bool{}
	for _, word := range strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }) {
		if len(word) < 3 {
			continue
		}
		switch word {
		case "the", "and", "for", "not", "use", "using", "this", "that", "then", "when", "after", "before", "with", "without", "from", "your", "you", "our", "its", "should", "must", "may", "can", "always", "never", "instead", "rather", "than", "every", "only", "old", "new", "pull", "requests", "request", "rule", "policy", "contributors", "reviewer", "previous", "does", "own", "has", "been", "are", "would", "will", "their":
			continue
		}
		words[word] = true
	}
	return words
}

// Build once per evaluator. A mention or a changed file is insufficient.
// Quoted examples, fenced snippets and conditionals aren't new instructions.
func (ev *Evaluator) readPolicies() []policyText {
	if ev.policies != nil {
		return ev.policies
	}
	ev.policies = []policyText{}
	seen := map[string]bool{}
	for _, file := range policyFiles {
		r := ev.boundedEvidence(file)
		if r.err != nil || seen[r.hash] {
			continue
		}
		seen[r.hash] = true
		source := counterEvidence{file, r.hash, "repository instructions may supersede this guidance in " + file}
		var paragraph []string
		flush := func() {
			if len(paragraph) == 0 {
				return
			}
			s := strings.Join(paragraph, " ")
			paragraph = nil
			if len(s) <= 1200 && reversal().MatchString(s) && !strings.Contains(s, "?") {
				ev.policies = append(ev.policies, policyText{source: source, words: subjectWords(s)})
			}
		}
		comment := false
		fence := ""
		for _, row := range strings.Split(string(r.data), "\n") {
			line := strings.TrimSpace(row)
			if fence != "" {
				if strings.HasPrefix(line, fence) {
					fence = ""
				}
				continue
			}
			if comment || strings.HasPrefix(line, "<!--") {
				comment = !strings.Contains(line, "-->")
				flush()
				continue
			}
			if strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~") {
				fence = line[:3]
				flush()
				continue
			}
			if line == "" || strings.HasPrefix(line, ">") || strings.HasPrefix(line, "#") || strings.HasPrefix(row, "    ") || strings.HasPrefix(row, "\t") {
				flush()
				continue
			}
			if strings.HasPrefix(line, "- ") || strings.HasPrefix(line, "* ") || strings.HasPrefix(line, "+ ") {
				flush()
				line = strings.TrimSpace(line[2:])
			}
			if m := withdrawal().FindStringSubmatch(line); m != nil {
				flush()
				withdrawn := source
				withdrawn.reason = "repository instructions withdraw this guidance in " + file
				ev.policies = append(ev.policies, policyText{source: withdrawn, exact: normalizedText(m[1])})
				continue
			}
			if strings.HasPrefix(strings.ToLower(line), "if ") {
				flush()
				continue
			}
			paragraph = append(paragraph, line)
		}
		flush()
	}
	return ev.policies
}

func (ev *Evaluator) conflict(e *Entry) counterEvidence {
	if e.OneLine == "" || !e.Source.Learned(e.ID) || e.Source.Type == "person" {
		return counterEvidence{}
	}
	if cached, ok := ev.conflicts[e]; ok {
		return cached
	}
	if ev.conflicts == nil {
		ev.conflicts = make(map[*Entry]counterEvidence)
	}
	var result counterEvidence
	claim := normalizedText(e.OneLine)
	var words map[string]bool
	for _, notice := range ev.readPolicies() {
		if notice.exact != "" {
			if notice.exact == claim {
				result = notice.source
				break
			}
			continue
		}
		if words == nil {
			words = subjectWords(claim)
		}
		shared := 0
		for word := range words {
			if notice.words[word] {
				shared++
			}
		}
		// Make this a reason to withhold, never a proof of the new rule.
		if shared >= 3 && shared*2 >= len(words)-1 && shared*5 >= len(notice.words) {
			result = notice.source
			break
		}
	}
	if result.file == "" {
		result = ev.installerConflict(e)
	}
	if result.file == "" && e.Source.Type == "docs" {
		result = ev.removalConflict(e)
	}
	if result.file == "" && e.Source.Type == "review" {
		result = ev.reviewAssumptions(e)
	}
	if result.file == "" && e.Source.Type == "review" {
		result = ev.reviewConflict(e)
	}
	if result.file == "" && e.Source.Type == "review" {
		result = ev.behaviorConflict(e)
	}
	if result.file == "" && e.Source.Type == "review" {
		result = ev.exceptionConflict(e)
	}
	ev.conflicts[e] = result
	return result
}
