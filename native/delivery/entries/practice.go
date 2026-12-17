package entries

import "strings"

// Keep the version syntax in step with versionPinned in the rule file selector.
var pinnedRelease = lazy(`(?i)\b(?:v\d+|\d+\.(?:\d+|x)|(?:release|releases|maintenance|stable)[/_-]v?\d+|(?:version|release|branch)\s+[<=>~^]*v?\d+)\b|\b\d+\.\*|\b\d+\s+(?:branch|release|version)\b`)

func (e *Entry) VersionPinned() bool {
	line := e.OneLine
	if e.PackageNotice() {
		// A version in a package directory is part of its address.
		line = strings.TrimPrefix(line, "Package guidance · "+e.Source.Ref+"#L")
	}
	return pinnedRelease().MatchString(strings.ReplaceAll(line, "`", ""))
}

func (e *Entry) PracticeFollowed() bool {
	p := e.Practice
	return p != nil && p.Verdict == "followed" && p.Follows != nil && p.Newest != nil &&
		*p.Newest > 0 && *p.Follows*10 >= *p.Newest*7
}
