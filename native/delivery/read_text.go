package delivery

import (
	"strconv"
	"strings"
)

// sourceText decodes Claude's numbered Read display for checks on code.
// Raw host text is kept for capture, presentation, and exact edit checks.
// Only remove a complete, consecutive sequence matching the requested range.
func (v toolView) sourceText(limit int) string {
	if v.output == nil {
		return ""
	}
	raw := boundedText(v.output.Text, limit)
	if !v.numberedBatch || v.failed || !v.output.OK || !strings.HasPrefix(raw, strconv.Itoa(v.start)+"\t") {
		return raw
	}
	// Omit an incomplete final line, including a label cut at the byte cap.
	shown := raw
	if len(v.output.Text) > len(raw) {
		last := strings.LastIndexByte(raw, '\n')
		if last < 0 {
			return raw
		}
		shown = raw[:last]
	}
	var text strings.Builder
	text.Grow(len(raw))
	n := v.start
	for line := range strings.SplitSeq(shown, "\n") {
		if n < v.start || v.end != 0 && n > v.end {
			return raw
		}
		label, source, found := strings.Cut(line, "\t")
		if !found || label != strconv.Itoa(n) {
			return raw
		}
		if n > v.start {
			text.WriteByte('\n')
		}
		text.WriteString(source)
		n++
	}
	if n <= v.start+1 {
		return raw
	}
	return text.String()
}
