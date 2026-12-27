package shift

import (
	"encoding/json"
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// LangOf is the index's language for a path, as langOf in classify.ts.
func LangOf(file string) string {
	base := path.Base(strings.ReplaceAll(file, `\`, "/"))
	dot := strings.LastIndexByte(base, '.')
	if dot <= 0 {
		return "other"
	}
	switch strings.ToLower(base[dot:]) {
	case ".ts", ".mts", ".cts":
		return "ts"
	case ".tsx":
		return "tsx"
	case ".js", ".mjs", ".cjs", ".jsx":
		return "js"
	case ".py", ".pyi":
		return "py"
	case ".rs":
		return "rs"
	case ".cs":
		return "cs"
	}
	return "other"
}

// Compiled on first use: the hook starts on every agent call, and package
// init time is paid even when nothing is edited.
var lineRules = sync.OnceValue(func() struct{ comment, fromAbove, below, decorator, attribute *regexp.Regexp } {
	return struct{ comment, fromAbove, below, decorator, attribute *regexp.Regexp }{
		comment:   regexp.MustCompile(`^\s*(//|/\*|\*)`),
		fromAbove: regexp.MustCompile(`^\s*([|&.+\-*/?:,=)\]}]|=>)`),
		below:     regexp.MustCompile(`([=+\-*/|&?:,(\[{]|=>)\s*$`),
		decorator: regexp.MustCompile(`^\s*(@|#\[)`),
		attribute: regexp.MustCompile(`^\s*\[`),
	}
})

// changesNesting reports whether a change's removed or added lines may alter
// structure: they open or close blocks, add or remove a decorator or
// attribute, or continue the statement above or below. Any code change in
// Python counts. The same rule as changesNesting in src/file-index/shifts.ts.
func changesNesting(lang string, removed, added []string) bool {
	if lang == "py" {
		for _, line := range append(append([]string{}, removed...), added...) {
			trimmed := strings.TrimSpace(line)
			if trimmed != "" && !strings.HasPrefix(trimmed, "#") {
				return true
			}
		}
		return false
	}
	rules := lineRules()
	for _, lines := range [][]string{removed, added} {
		var code []string
		for _, line := range lines {
			if strings.TrimSpace(line) != "" && !rules.comment.MatchString(line) {
				code = append(code, line)
			}
		}
		if len(code) == 0 {
			continue
		}
		for _, line := range code {
			if rules.decorator.MatchString(line) || (lang == "cs" && rules.attribute.MatchString(line)) {
				return true
			}
		}
		if rules.fromAbove.MatchString(code[0]) || rules.below.MatchString(code[len(code)-1]) {
			return true
		}
		if !balanced(strings.Join(lines, "\n")) {
			return true
		}
	}
	return false
}

func balanced(text string) bool {
	curly, round, square := 0, 0, 0
	for _, c := range text {
		switch c {
		case '{':
			curly++
		case '(':
			round++
		case '[':
			square++
		case '}':
			if curly--; curly < 0 {
				return false
			}
		case ')':
			if round--; round < 0 {
				return false
			}
		case ']':
			if square--; square < 0 {
				return false
			}
		}
	}
	return curly == 0 && round == 0 && square == 0
}

// Hunk is one replaced piece of text: Old became New.
type Hunk struct {
	Old      string
	New      string
	Linewise bool // Codex patches carry complete lines, including context.
}

// RangesFromStructuredPatch reads Claude Code's Edit and Write tool response,
// whose "structuredPatch" numbers every changed line. Context lines are
// skipped, so only lines that really changed are marked. False when the
// response has no patch.
func RangesFromStructuredPatch(response, lang string) ([]Range, bool) {
	changes, ok := structuredChanges(response)
	if !ok {
		return nil, false
	}
	var ranges []Range
	for _, c := range changes {
		ranges = append(ranges, c.lineRange(lang))
	}
	return ranges, true
}

type lineChange struct {
	from     int
	old, new []string
}

func (c lineChange) lineRange(lang string) Range {
	return Range{From: c.from, To: c.from + len(c.old) - 1, Delta: len(c.new) - len(c.old), Nest: changesNesting(lang, c.old, c.new)}
}

func structuredChanges(response string) ([]lineChange, bool) {
	var parsed struct {
		Patch []struct {
			OldStart int      `json:"oldStart"`
			Lines    []string `json:"lines"`
		} `json:"structuredPatch"`
	}
	if json.Unmarshal([]byte(response), &parsed) != nil || parsed.Patch == nil {
		return nil, false
	}
	var changes []lineChange
	for _, hunk := range parsed.Patch {
		line := max(1, hunk.OldStart)
		from := 0
		var removed, added []string
		flush := func() {
			if len(removed) > 0 || len(added) > 0 {
				changes = append(changes, lineChange{from, removed, added})
			}
			removed, added = nil, nil
		}
		for _, text := range hunk.Lines {
			if text == "" {
				flush()
				line++
				continue
			}
			switch text[0] {
			case '-':
				if len(removed) == 0 && len(added) == 0 {
					from = line
				}
				removed = append(removed, text[1:])
				line++
			case '+':
				if len(removed) == 0 && len(added) == 0 {
					from = line
				}
				added = append(added, text[1:])
			case '\\':
				// "\ No newline at end of file"
			default:
				flush()
				line++
			}
		}
		flush()
	}
	sort.SliceStable(changes, func(i, j int) bool { return changes[i].from < changes[j].from })
	return changes, true
}

func splitLines(text string) []string {
	if text == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(text, "\n"), "\n")
}

// RangesFromHunks places each hunk in the file as it is after the edit, by
// finding its new text exactly once. Lines shared at the start and end of the
// old and new text are not counted as changed. False when any hunk can't be
// placed for certain: its new text is empty, missing, or appears twice.
func RangesFromHunks(after string, hunks []Hunk, lang string) ([]Range, bool) {
	after = normalizeNewlines(after)
	spots, ok := locateHunks(after, hunks)
	if !ok {
		return nil, false
	}
	var ranges []Range
	delta := 0
	for _, spot := range spots {
		oldText, newText := spot.old, spot.new
		if strings.HasSuffix(oldText, "\n") && strings.HasSuffix(newText, "\n") {
			oldText, newText = strings.TrimSuffix(oldText, "\n"), strings.TrimSuffix(newText, "\n")
		}
		old, newLines := strings.Split(oldText, "\n"), strings.Split(newText, "\n")
		if spot.linewise {
			old, newLines = splitLines(spot.old), splitLines(spot.new)
		}
		line := strings.Count(after[:spot.offset], "\n") + 1 - delta
		// The patch can carry unchanged context between two changes.
		changes, ok := changedRuns(line, old, newLines)
		if !ok {
			return nil, false
		}
		for _, c := range changes {
			ranges = append(ranges, c.lineRange(lang))
		}
		delta += len(newLines) - len(old)
	}
	return ranges, true
}

func normalizeNewlines(text string) string {
	return strings.ReplaceAll(text, "\r\n", "\n")
}

type locatedHunk struct {
	offset   int
	old, new string
	linewise bool
}

func locateHunks(after string, hunks []Hunk) ([]locatedHunk, bool) {
	var spots []locatedHunk
	for _, h := range hunks {
		old, newText := normalizeNewlines(h.Old), normalizeNewlines(h.New)
		if old == newText {
			continue
		}
		if newText == "" {
			return nil, false
		}
		first := -1
		for offset := 0; offset < len(after); {
			match := strings.Index(after[offset:], newText)
			if match < 0 {
				break
			}
			at := offset + match
			if !h.Linewise || at == 0 || after[at-1] == '\n' {
				if first >= 0 {
					return nil, false
				}
				first = at
			}
			offset = at + 1
		}
		if h.Linewise && strings.HasSuffix(newText, "\n") {
			// Patch text has a terminator even when the last source line does not.
			last := strings.TrimSuffix(newText, "\n")
			at := len(after) - len(last)
			if last != "" && strings.HasSuffix(after, last) && (at == 0 || after[at-1] == '\n') {
				if first >= 0 {
					return nil, false
				}
				first, newText = at, last
			}
		}
		if first < 0 {
			return nil, false
		}
		spots = append(spots, locatedHunk{first, old, newText, h.Linewise})
	}
	sort.Slice(spots, func(i, j int) bool { return spots[i].offset < spots[j].offset })
	for i := 1; i < len(spots); i++ {
		if spots[i-1].offset+len(spots[i-1].new) > spots[i].offset {
			return nil, false
		}
	}
	return spots, true
}

// changedRuns keeps common lines out of the ranges. When the match would
// require a large diff table, the caller cannot claim exact changed lines.
func changedRuns(line int, old, newLines []string) ([]lineChange, bool) {
	for len(old) > 0 && len(newLines) > 0 && old[0] == newLines[0] {
		old, newLines = old[1:], newLines[1:]
		line++
	}
	for len(old) > 0 && len(newLines) > 0 && old[len(old)-1] == newLines[len(newLines)-1] {
		old, newLines = old[:len(old)-1], newLines[:len(newLines)-1]
	}
	if len(old) == 0 && len(newLines) == 0 {
		return nil, true
	}
	if len(old) == 0 || len(newLines) == 0 {
		return []lineChange{{line, old, newLines}}, true
	}
	width := len(newLines) + 1
	if len(old)+1 > 4096/width {
		return nil, false
	}
	lcs := make([]int, (len(old)+1)*width)
	for i := len(old) - 1; i >= 0; i-- {
		for j := len(newLines) - 1; j >= 0; j-- {
			n := i*width + j
			if old[i] == newLines[j] {
				lcs[n] = 1 + lcs[n+width+1]
			} else {
				lcs[n] = max(lcs[n+width], lcs[n+1])
			}
		}
	}
	var changes []lineChange
	i, j := 0, 0
	for i < len(old) || j < len(newLines) {
		a, b := i, j
		for i < len(old) || j < len(newLines) {
			if i < len(old) && j < len(newLines) && old[i] == newLines[j] {
				break
			}
			if j == len(newLines) || i < len(old) && lcs[(i+1)*width+j] >= lcs[i*width+j+1] {
				i++
			} else {
				j++
			}
		}
		if i != a || j != b {
			changes = append(changes, lineChange{line + a, old[a:i], newLines[b:j]})
		}
		i, j = i+1, j+1
	}
	return changes, true
}
