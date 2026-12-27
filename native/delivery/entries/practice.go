package entries

import (
	"slices"
	"strings"
)

// Keep the version syntax in step with versionPinned in the rule file selector.
var pinnedRelease = lazy(`(?i)\b(?:v\d+|\d+\.(?:\d+|x)|(?:release|releases|maintenance|stable)[/_-]v?\d+|(?:version|release|branch)\s+[<=>~^]*v?\d+)\b|\b\d+\.\*|\b\d+\s+(?:branch|release|version)\b`)

// The patterns below also have counterparts in learn-deeper/practice.ts.
var quotedText = lazy("`([^`\n]+)`")
var namedFile = lazy(`^[^\s*?{}\[\]\\]+/[^\s*?{}\[\]\\/]*\.[A-Za-z][A-Za-z0-9]*$`)
var releasePath = lazy(`(?i)^(?:releases?|maintenance|stable|hotfix|support|branch(?:es)?)[/_-]v?\d`)
var releaseAdvice = lazy(`(?i)\b(?:until|expires?|temporar(?:y|ily)|backport(?:s|ed|ing)?|branch(?:es)?|releas(?:e|es|ed|ing)|maintenance|pull[- ]requests?|PRs?|revert(?:s|ed|ing)?|supersed(?:e|es|ed|ing))\b`)
var versionOrder = lazy(`(?i)\b(?:in|for|on|since|before|after|from|to|through|by|target|targeting)\s+\x60?v\d`)
var versionWord = lazy(`(?i)\bv\d+(?:[.+-][a-z0-9]+)*\b`)

func (e *Entry) VersionPinned() bool {
	line := e.OneLine
	if e.PackageNotice() {
		// A version in a package directory is part of its address.
		line = strings.TrimPrefix(line, "Package guidance · "+e.Source.Ref+"#L")
	}
	return ReleasePin(line) && !versionedAddress(line, e.Scope)
}

// ReleasePin reports version syntax without deciding what it refers to.
func ReleasePin(line string) bool {
	return pinnedRelease().MatchString(strings.ReplaceAll(line, "`", ""))
}

// versionedAddress reports that every version in the line belongs to a file
// the entry is scoped to by its exact path: `api/v1/list.ts`, or "the v1
// handler in `api/v1/list.ts`". A path outside the scope is not an address
// for this rule, and release or branch advice keeps its pin.
func versionedAddress(line string, scope []string) bool {
	segments := map[string]bool{}
	rest := quotedText().ReplaceAllStringFunc(line, func(quoted string) string {
		file := strings.Trim(quoted, "`")
		if !slices.Contains(scope, file) || !namedFile().MatchString(file) || releasePath().MatchString(file) {
			return quoted
		}
		for _, part := range strings.Split(file, "/") {
			segments[strings.ToLower(part)] = true
		}
		return "file"
	})
	if len(segments) == 0 || releaseAdvice().MatchString(rest) || versionOrder().MatchString(rest) {
		return false
	}
	rest = versionWord().ReplaceAllStringFunc(rest, func(version string) string {
		if segments[strings.ToLower(version)] {
			return "file"
		}
		return version
	})
	return !ReleasePin(rest)
}

func (e *Entry) PracticeFollowed() bool {
	p := e.Practice
	return p != nil && p.Verdict == "followed" && p.Follows != nil && p.Newest != nil &&
		*p.Newest > 0 && *p.Follows*10 >= *p.Newest*7
}
