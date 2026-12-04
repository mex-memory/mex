package shift

import (
	"path"
	"slices"
	"strings"
)

// DocumentationPath recognizes documentation by filename. A directory named
// docs can also contain runnable examples and build configuration.
func DocumentationPath(file string) bool {
	name := strings.ToLower(path.Base(file))
	switch path.Ext(name) {
	case ".md", ".mdx", ".rst", ".adoc", ".asciidoc", ".org":
		return true
	case "", ".txt":
		switch strings.TrimSuffix(name, ".txt") {
		case "readme", "changelog", "changes", "license", "contributing", "authors", "notice":
			return true
		}
	}
	return false
}

func HasDocumentationSyntax(file string) bool {
	switch LangOf(file) {
	case "ts", "tsx", "js", "py":
		return true
	}
	return strings.EqualFold(path.Ext(file), ".go")
}

// DocumentationOnly proves that both sides contain the same code. The
// post-edit file supplies context for partial block comments and docstrings.
func DocumentationOnly(file, after, response string, hunks []Hunk) bool {
	if !HasDocumentationSyntax(file) {
		return false
	}
	after = normalizeNewlines(after)
	lang := LangOf(file)
	var before strings.Builder
	if changes, ok := structuredChanges(response); ok {
		lines := strings.Split(after, "\n")
		cursor, delta := 0, 0
		for _, c := range changes {
			start := c.from - 1 + delta
			end := start + len(c.new)
			if start < cursor || end > len(lines) || !slices.Equal(lines[start:end], trimCR(c.new)) {
				return false
			}
			for _, line := range lines[cursor:start] {
				before.WriteString(line + "\n")
			}
			for _, line := range trimCR(c.old) {
				before.WriteString(line + "\n")
			}
			cursor, delta = end, delta+len(c.new)-len(c.old)
		}
		before.WriteString(strings.Join(lines[cursor:], "\n"))
	} else {
		spots, ok := locateHunks(after, hunks)
		if !ok || len(spots) == 0 {
			return false
		}
		cursor := 0
		for _, spot := range spots {
			before.WriteString(after[cursor:spot.offset])
			before.WriteString(spot.old)
			cursor = spot.offset + len(spot.new)
		}
		before.WriteString(after[cursor:])
	}
	oldCode, ok := withoutDocumentation(before.String(), lang == "py")
	newCode, valid := withoutDocumentation(after, lang == "py")
	return ok && valid && slices.Equal(oldCode, newCode)
}

func trimCR(lines []string) []string {
	out := make([]string, len(lines))
	for i, line := range lines {
		out[i] = strings.TrimSuffix(line, "\r")
	}
	return out
}

// Only standalone Python strings in a module or at the start of a function
// or class suite are docstrings. Other strings stay in the comparison.
func withoutDocumentation(text string, python bool) ([]string, bool) {
	var code []string
	var quote, commentEnd string
	var previous string
	for line := range strings.SplitSeq(text, "\n") {
		if quote == "" && commentEnd == "" && python {
			if rest, delim := pythonDocstring(line, previous); delim != "" {
				line, commentEnd = rest, delim
				previous = "docstring"
			}
		}
		var kept strings.Builder
		inString := quote != ""
		for i := 0; i < len(line); {
			tail := line[i:]
			switch {
			case commentEnd != "":
				end := closing(tail, commentEnd)
				if end < 0 {
					i = len(line)
					continue
				}
				i += end + len(commentEnd)
				if python && strings.TrimSpace(line[i:]) != "" {
					return nil, false
				}
				commentEnd = ""
			case quote != "":
				if end := closing(tail, quote); end >= 0 {
					i += end + len(quote)
					kept.WriteString(tail[:end+len(quote)])
					quote = ""
				} else {
					kept.WriteString(tail)
					i = len(line)
				}
			case (!python && strings.HasPrefix(tail, "//")) || (python && tail[0] == '#'):
				if directive(tail) {
					kept.WriteString(tail)
				}
				i = len(line)
			case !python && strings.HasPrefix(tail, "/*"):
				if strings.HasPrefix(tail, "/*!") ||
					strings.HasPrefix(tail, "/* @") || strings.HasPrefix(tail, "/** @") {
					return nil, false
				}
				commentEnd = "*/"
				i += 2
				// A block comment between tokens acts as whitespace.
				if kept.Len() > 0 {
					kept.WriteByte(' ')
				}
			case tail[0] == '\'' || tail[0] == '"' || !python && tail[0] == '`':
				quote = tail[:1]
				if python && strings.HasPrefix(tail, strings.Repeat(quote, 3)) {
					quote = tail[:3]
				}
				kept.WriteString(quote)
				i += len(quote)
			case !python && tail[0] == '\\' && len(tail) > 1:
				kept.WriteString(tail[:2])
				i += 2
			default:
				kept.WriteByte(tail[0])
				i++
			}
		}
		if quote == "'" || quote == "\"" {
			if !strings.HasSuffix(line, "\\") {
				return nil, false
			}
		}
		value := kept.String()
		if quote == "" && !inString {
			value = strings.TrimRight(value, " \t")
		}
		if value != "" || inString {
			code = append(code, value)
			previous = value
		}
	}
	return code, quote == "" && commentEnd == ""
}

func closing(text, delimiter string) int {
	for i := 0; i < len(text); i++ {
		if strings.HasPrefix(text[i:], delimiter) {
			return i
		}
		if delimiter != "*/" && text[i] == '\\' {
			i++
		}
	}
	return -1
}

func indent(line string) int { return len(line) - len(strings.TrimLeft(line, " \t")) }

func pythonDocstring(line, previous string) (string, string) {
	header := strings.TrimSpace(previous)
	suite := (strings.HasPrefix(header, "def ") || strings.HasPrefix(header, "async def ") ||
		strings.HasPrefix(header, "class ")) && strings.HasSuffix(header, ":")
	if previous == "" && indent(line) != 0 || previous != "" && (!suite || indent(line) <= indent(previous)) {
		return "", ""
	}
	line = strings.TrimLeft(line, " \t")
	if len(line) > 1 && strings.ContainsRune("rRuU", rune(line[0])) {
		line = line[1:]
	}
	for _, delim := range []string{"\"\"\"", "'''", "\"", "'"} {
		if !strings.HasPrefix(line, delim) {
			continue
		}
		rest := line[len(delim):]
		if end := closing(rest, delim); end >= 0 {
			if strings.TrimSpace(rest[end+len(delim):]) == "" {
				return rest, delim
			}
		} else if len(delim) == 3 {
			return rest, delim
		}
		break
	}
	return "", ""
}

func directive(line string) bool {
	for _, prefix := range []string{"#!", "# coding:", "# -*-", "# type:", "# noqa", "# fmt:", "# pragma:", "//go:", "// +build",
		"///", "// @", "//@", "// eslint", "// deno-", "// biome", "// prettier", "//nolint"} {
		if strings.HasPrefix(line, prefix) {
			return true
		}
	}
	return false
}
