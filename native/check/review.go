package check

import (
	"path"
	"sort"
	"strings"
)

// Read supplemental evidence under the same confinement as ordinary checks.
// Don't let a large contributor guide consume the hook's whole read budget or
// poison the normal reader's cache with a smaller per-file limit.
func (ev *Evaluator) boundedEvidence(file string) fileRead {
	const limit = 64 << 10
	if r, ok := ev.files.cache[file]; ok {
		if len(r.data) > limit {
			return fileRead{err: errUnreadable}
		}
		return r
	}
	bounded := *ev.files
	bounded.maxBytes = limit
	r := bounded.load(file)
	if r.err == nil {
		ev.files.cache[file] = r
	}
	return r
}

// Only use a named positive instruction which the review itself corroborates.
// Future conventions, prohibitions and examples don't require an occurrence.
var requiredCall = lazy("(?i)\\b(?:call|invoke) +`\\.?([a-z_$][a-z0-9_$]*)\\(\\)`")
var hypothetical = lazy(`(?i)\b(?:adding|introducing|new|example|could|might|optionally|consider|rather|shouldn't|nor|instead of)\b`)
var importSubject = lazy("(?i)\\b(?:when|while) +(?:dynamically +)?importing [^`\\n,]{0,80}`([a-z][a-z0-9_-]*:[a-z][a-z0-9_./-]*)`")

func requiredOperation(claim, quote string) (call, module string) {
	if m := importSubject().FindStringSubmatch(claim); m != nil && strings.Contains(quote, m[1]) {
		return "", m[1]
	}
	matches := requiredCall().FindAllStringSubmatchIndex(claim, 2)
	if len(matches) != 1 {
		return "", ""
	}
	at := matches[0]
	name := claim[at[2]:at[3]]
	prefix := claim[:at[0]]
	if negativeInvocation().MatchString(prefix) || hypothetical().MatchString(prefix) || negativeInvocation().MatchString(quote) ||
		!(strings.Contains(quote, "`"+name+"()`") || strings.Contains(quote, "`."+name+"()`")) {
		return "", ""
	}
	return name, ""
}

// A missing operation is a reason to question review-only guidance if we
// can inspect its entire narrow implementation scope. Never infer absence
// from sampled files, the index, or an incomplete directory listing.
func (ev *Evaluator) implementationFiles(glob string) []string {
	if !safeRelative(glob) {
		return nil
	}
	if !strings.ContainsAny(glob, "*?[]{}") {
		if lang := languageOf(glob); lang == langJS || lang == langPython {
			return []string{glob}
		}
		return nil
	}
	dir, ok := strings.CutSuffix(glob, "/**")
	if !ok || strings.ContainsAny(dir, "*?[]{}") || ev.files.root == nil {
		return nil
	}
	d, err := ev.files.root.Open(dir)
	if err != nil {
		return nil
	}
	defer d.Close()
	entries, err := d.ReadDir(33)
	if err != nil || len(entries) > 32 {
		return nil
	}
	var files []string
	for _, entry := range entries {
		if !entry.Type().IsRegular() {
			return nil
		}
		name := entry.Name()
		if strings.Contains(name, ".test.") || strings.Contains(name, ".spec.") || strings.HasSuffix(name, ".d.ts") || strings.HasPrefix(name, "test_") || strings.HasSuffix(name, "_test.py") {
			continue
		}
		if lang := languageOf(name); lang == langJS || lang == langPython {
			files = append(files, path.Join(dir, name))
			if len(files) > 8 {
				return nil
			}
		}
	}
	sort.Strings(files)
	return files
}

func (ev *Evaluator) reviewConflict(e *Entry) counterEvidence {
	call, module := e.ReviewCall, e.ReviewModule
	if e.Source.Quote != "" {
		call, module = requiredOperation(e.OneLine, e.Source.Quote)
	}
	if call == "" && module == "" {
		return counterEvidence{}
	}
	var scope string
	for _, c := range e.Checks {
		if c.Kind == "scope" {
			if scope != "" {
				return counterEvidence{}
			}
			scope = str(c.Target, "glob")
		}
	}
	files := ev.implementationFiles(scope)
	if len(files) == 0 {
		return counterEvidence{}
	}
	var hashes []string
	for _, file := range files {
		r := ev.boundedEvidence(file)
		if r.err != nil {
			return counterEvidence{}
		}
		tokens := tokenize(r.data, languageOf(file))
		for i, t := range tokens {
			if module != "" && t.kind == tString && t.text == module {
				return counterEvidence{}
			}
			if call != "" && t.kind == tIdent && t.text == call && i+1 < len(tokens) && tokens[i+1].kind == tPunct && tokens[i+1].text == "(" {
				return counterEvidence{}
			}
		}
		hashes = append(hashes, file+" "+r.hash)
	}
	subject := "call to " + call
	if module != "" {
		subject = "module name " + module
	}
	return counterEvidence{scope, hashBytes([]byte(strings.Join(hashes, "\n"))), "the reviewed " + subject + " was not found in " + scope}
}
