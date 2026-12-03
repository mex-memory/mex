package pattern

import "strings"

type directive struct {
	literal string
	marker  string
	name    string
}

// Only whole directive names opt a literal into comment matching. The
// bare TypeScript aliases still require the @ used by the compiler.
func parseDirective(p string) directive {
	d := directive{literal: p, name: p}
	for _, marker := range []string{"//", "/*", "#"} {
		if rest, ok := strings.CutPrefix(p, marker); ok {
			d.marker = marker
			d.name = strings.TrimLeft(rest, " \t")
			break
		}
	}
	switch d.name {
	case "ts-expect-error", "ts-ignore", "ts-nocheck", "ts-check":
		if d.marker != "" {
			return directive{}
		}
		d.name = "@" + d.name
	case "@ts-expect-error", "@ts-ignore", "@ts-nocheck", "@ts-check",
		"eslint-disable", "eslint-disable-line", "eslint-disable-next-line", "prettier-ignore", "biome-ignore":
	case "nolint", "noqa", "type: ignore", "pylint: disable", "pylint: disable-next", "pragma warning disable":
	default:
		return directive{}
	}
	if d.marker != "" && !d.allows(d.marker) {
		return directive{}
	}
	return d
}

func (d directive) allows(marker string) bool {
	switch d.name {
	case "noqa", "type: ignore", "pylint: disable", "pylint: disable-next", "pragma warning disable":
		return marker == "#"
	case "nolint", "eslint-disable-line", "eslint-disable-next-line":
		return marker == "//" || marker == "/*" && d.name != "nolint"
	default:
		return marker == "//" || marker == "/*"
	}
}

func (d directive) spans(code string) [][2]int {
	if !strings.Contains(code, d.literal) {
		return nil
	}
	var spans [][2]int
	scanCode(code, false, func(start, end int, marker string) {
		if !d.allows(marker) || d.marker != "" && marker != d.marker {
			return
		}
		body := start + len(marker)
		head := strings.TrimLeft(code[body:end], " \t")
		tail, ok := strings.CutPrefix(head, d.name)
		if !ok || !d.endsName(tail) || d.name == "nolint" && body+len(head) != end {
			return
		}
		at := end - len(head) + len(d.name) - len(d.literal)
		if d.marker != "" {
			at = start
		}
		if strings.HasPrefix(code[at:end], d.literal) {
			spans = append(spans, [2]int{at, at + len(d.literal)})
		}
	})
	return spans
}

func (d directive) endsName(tail string) bool {
	if len(tail) == 0 || strings.ContainsRune(" \t\r\n", rune(tail[0])) {
		return true
	}
	switch d.name {
	case "nolint", "noqa":
		return tail[0] == ':'
	case "type: ignore":
		return tail[0] == '['
	case "pylint: disable", "pylint: disable-next":
		return tail[0] == '='
	}
	return false
}

// IsDirectiveLiteral reports whether a learned literal matches a directive.
func IsDirectiveLiteral(p string) bool {
	return parseDirective(p).name != ""
}
