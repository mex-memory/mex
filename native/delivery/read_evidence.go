package delivery

import (
	"encoding/json"
	"path"
	"strings"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/delivery/rank"
	"github.com/mex-memory/mex/native/index/shift"
)

// A deferred hint applies to the entire entry, so an exact file or a
// repository-wide scope must never inherit a directory-specific decision.
func folderScopes(e *entries.Entry) bool {
	for _, s := range e.Scope {
		prefix, ok := strings.CutSuffix(s, "/**")
		if !ok || prefix == "" || strings.ContainsAny(prefix, "*?[]{}") {
			return false
		}
	}
	return len(e.Scope) > 0
}

// A directory can contain code, package metadata and documentation. A strong
// match to a task is only half of the evidence. Record the kind of file
// evidence to check, never the request, terms or a path from the request.
func folderEvidence(condition, line, work string, words, excluded map[string]bool, phrases map[[2]string]bool) byte {
	if len(excluded) > 0 {
		return usualRead
	}
	cond := subjectTerms(condition)
	_, recommendation, _ := strings.Cut(line, ", ")
	recommendation, _, _ = strings.Cut(recommendation, ". ")
	advice := subjectTerms(recommendation)
	if cond["doc"] || cond["docs"] || cond["documentation"] || cond["page"] || cond["matter"] {
		shared := 0
		linked := false
		for word := range cond {
			if words[word] {
				shared++
				linked = linked || advice[word]
			}
		}
		if shared >= 2 && linked {
			return metadataRead
		}
	}
	if _, paired := sharedPhrase(condition, phrases); !paired {
		return usualRead
	}
	if (cond["packag"] || cond["manifest"]) && (advice["runner"] || advice["script"] || advice["command"] || cond["script"] || cond["command"]) {
		// A question about the executable for the named command
		// asks for the runner even if it uses neither its name nor
		// the word "runner". Require a separate matching phrase.
		if advice["runner"] && words["command"] && chooseExecutable().MatchString(work) {
			return manifestRead
		}
		for word := range advice {
			if words[word] && !cond[word] {
				return manifestRead
			}
		}
	}
	if strings.Contains(condition, ".<") && memberMention(condition, work) {
		// A receiver alone says nothing about the purpose of the call.
		rest := trialMember().ReplaceAllString(condition, ",")
		if _, ok := sharedPhrase(rest, phrases); ok {
			return memberRead
		}
		// The receiver may explain the existing code match too. Defer
		// when the prompt shares only its name and none of the subject
		// or the action.
		for word := range subjectTerms(rest + " " + recommendation) {
			if words[word] {
				return usualRead
			}
		}
		return laterRead
	}
	return usualRead
}

var chooseExecutable = lazy(`(?i)\b(?:which|what) executable (?:should|do|can|must|will|would)\b`)

var trialMember = lazy("\\x60([a-zA-Z_$][a-zA-Z0-9_$]*(?:\\.[a-zA-Z_$][a-zA-Z0-9_$]*)+)\\.<[a-zA-Z_][a-zA-Z_0-9]*>\\x60")

var metadataKey = lazy("(?m)^([a-zA-Z][a-zA-Z_-]{2,60}):[ \\t]")

// Match one qualified receiver. Multiple placeholders cannot corroborate
// one another across a prompt and a file.
func memberMention(condition, text string) bool {
	owners := trialMember().FindAllStringSubmatch(condition, 2)
	if len(owners) != 1 {
		return false
	}
	owner := owners[0][1]
	// A path or import specifier can look like a qualified method.
	text = trialSubjectPath().ReplaceAllString(text, ",")
	for rest := text; ; {
		before, after, found := strings.Cut(rest, owner+".")
		if !found {
			return false
		}
		prev, _ := utf8.DecodeLastRuneInString(before)
		next, _ := utf8.DecodeRuneInString(after)
		if !identifierRune(prev) && prev != '.' && identifierRune(next) {
			return true
		}
		rest = after
	}
}

func matchesFolder(hint byte, e *entries.Entry, v toolView) bool {
	dir := false
	for _, s := range e.Scope {
		if prefix, ok := strings.CutSuffix(s, "/**"); ok && prefix != "" && !strings.ContainsAny(prefix, "*?[]{}") && strings.HasPrefix(v.rel, prefix+"/") {
			dir = true
			break
		}
	}
	if !dir {
		return false
	}
	text := boundedText(v.output.Text, 16384)
	condition, _, _ := strings.Cut(e.OneLine, ", ")
	switch hint {
	case manifestRead:
		// The package command table is independent of dependency names.
		if !v.readFromStart || path.Base(v.rel) != "package.json" {
			return false
		}
		var pkg map[string]json.RawMessage
		if json.Unmarshal([]byte(text), &pkg) != nil {
			return false
		}
		// Struct field matching ignores case. Only a literal scripts
		// table with string commands can corroborate a runner choice.
		var commands map[string]*string
		if json.Unmarshal(pkg["scripts"], &commands) != nil || commands == nil {
			return false
		}
		for _, command := range commands {
			if command == nil {
				return false
			}
		}
		return true
	case metadataRead:
		if !v.readFromStart || !shift.DocumentationPath(v.rel) {
			return false
		}
		front, ok := strings.CutPrefix(strings.ReplaceAll(text, "\r\n", "\n"), "---\n")
		if !ok {
			return false
		}
		front, _, ok = strings.Cut(front+"\n", "\n---\n")
		if !ok {
			return false
		}
		terms := subjectTerms(condition)
		for _, key := range metadataKey().FindAllStringSubmatch(front, 32) {
			for _, word := range rank.Tokens(key[1]) {
				if terms[word] {
					return true
				}
			}
		}
	case memberRead:
		if shift.DocumentationPath(v.rel) || isManifest(v.rel) {
			return false
		}
		return memberMention(condition, text)
	}
	return false
}

// A location is usually weak. An explicitly repeated compound name can
// corroborate two topic words even when they are separated in the prompt.
var componentName = lazy(`\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]+\b`)

func explicitComponent(work, location, head string, words map[string]bool) bool {
	if !componentName().MatchString(location) {
		return false
	}
	count := 0
	for word := range subjectTerms(head) {
		if words[word] {
			count++
		}
	}
	if count < 2 {
		return false
	}
	for _, name := range componentName().FindAllString(location, 4) {
		if containsSymbol(work, name) {
			return true
		}
	}
	return false
}
