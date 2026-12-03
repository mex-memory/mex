package pattern

import "strings"

// DirectiveHistory counts commits with a real directive in added code.
// Check contiguous added text together to preserve strings and block comments.
func DirectiveHistory(log string, literals []string) []int {
	counts := make([]int, len(literals))
	directives := make([]directive, len(literals))
	for i, literal := range literals {
		directives[i] = parseDirective(literal)
	}
	found := make([]bool, len(literals))
	inCommit, inHunk := false, false
	var added strings.Builder
	checkAdded := func() {
		code := added.String()
		for i, d := range directives {
			if d.name != "" && !found[i] && len(d.spans(code)) != 0 {
				found[i] = true
				counts[i]++
			}
		}
		added.Reset()
	}
	for line := range strings.SplitSeq(log, "\n") {
		switch {
		case strings.HasPrefix(line, "\x00commit "):
			checkAdded()
			clear(found)
			inCommit, inHunk = true, false
		case strings.HasPrefix(line, "diff --git "):
			checkAdded()
			inHunk = false
		case inCommit && strings.HasPrefix(line, "@@ "):
			checkAdded()
			inHunk = true
		case inHunk && strings.HasPrefix(line, "+"):
			added.WriteString(line[1:])
			added.WriteByte('\n')
		case inHunk && (strings.HasPrefix(line, "-") || strings.HasPrefix(line, "\\")):
			// Removed lines and the no-newline marker add no text.
		default:
			checkAdded()
			inHunk = false
		}
	}
	checkAdded()
	return counts
}
