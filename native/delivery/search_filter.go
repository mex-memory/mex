package delivery

import (
	"encoding/json"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record/place"
)

// These are ripgrep's built-in types, which can differ from graph languages.
var grepTypeExtensions = map[string][]string{
	"ts":   {".cts", ".mts", ".ts", ".tsx"},
	"js":   {".cjs", ".js", ".jsx", ".mjs", ".vue"},
	"py":   {".py", ".pyi"},
	"rust": {".rs"},
	"go":   {".go"},
	"cs":   {".cs"},
	"java": {".java", ".jsp", ".jspx", ".properties"},
}

// searchPaths admits checkout-relative definitions within the search root and
// its filter. Graph relationships are checked separately for freshness.
func searchPaths(ev contract.Event, tool contract.Tool, scope string) func(string) bool {
	filter := tool.Input.Filter
	matches := func(string) bool { return true }
	switch {
	case filter == "":
	case strings.HasPrefix(filter, "type:"):
		exts := grepTypeExtensions[strings.TrimPrefix(filter, "type:")]
		matches = func(rel string) bool { return slices.Contains(exts, path.Ext(rel)) }
	default:
		matches = grepGlob(filter)
		// An including glob overrides the type in ripgrep. An excluding glob
		// still leaves the type in force on files it didn't exclude.
		if strings.HasPrefix(filter, "!") && len(tool.RawInput) > 0 {
			var input struct {
				Type string `json:"type"`
			}
			if len(tool.RawInput) > 8192 || json.Unmarshal(tool.RawInput, &input) != nil {
				return func(string) bool { return false }
			}
			if input.Type != "" {
				globMatches, exts := matches, grepTypeExtensions[input.Type]
				matches = func(rel string) bool {
					return slices.Contains(exts, path.Ext(rel)) && globMatches(rel)
				}
			}
		}
	}
	if scope == "" && filter != "" {
		scope = ev.Cwd
	}
	if scope == "" {
		return matches
	}
	if !filepath.IsAbs(scope) {
		scope = shellparse.Resolve(ev.Cwd, scope)
	}
	real, err := place.RealPath(scope)
	if err != nil {
		return func(string) bool { return false }
	}
	if filepath.Clean(real) == filepath.Clean(ev.Checkout) {
		return matches
	}
	scoped, ok := place.RelativeToCheckout(ev.Checkout, real)
	return func(rel string) bool {
		if !ok {
			return false
		}
		if rel == scoped {
			return matches(path.Base(rel))
		}
		rest, inside := strings.CutPrefix(rel, scoped+"/")
		return inside && matches(rest)
	}
}

func grepGlob(pattern string) func(string) bool {
	const maxGlobBytes = 512
	reject := func(string) bool { return false }
	if len(pattern) > maxGlobBytes || strings.HasPrefix(pattern, "#") || strings.ContainsAny(pattern, "\r\n\x00") {
		return reject
	}
	for strings.HasSuffix(pattern, " ") && !strings.HasSuffix(pattern, "\\ ") {
		pattern = pattern[:len(pattern)-1]
	}
	pattern, exclude := strings.CutPrefix(pattern, "!")
	pattern, anchored := strings.CutPrefix(pattern, "/")
	pattern, dirOnly := strings.CutSuffix(pattern, "/")
	if pattern == "" || dirOnly && !exclude {
		return reject
	}
	baseOnly := !anchored && !strings.Contains(pattern, "/")
	// Go's regexp matches runes. Ripgrep's ? and classes match bytes.
	byteMatch := strings.ContainsAny(pattern, "?[")
	if byteMatch {
		pattern = globByteString(pattern)
	}
	re := compileGrepGlob(pattern)
	if re == nil {
		return reject
	}
	match := func(rel string) bool {
		if baseOnly {
			rel = path.Base(rel)
		}
		if byteMatch {
			rel = globByteString(rel)
		}
		return re.MatchString(rel)
	}
	if !exclude {
		return match
	}
	return func(rel string) bool {
		if !dirOnly && match(rel) {
			return false
		}
		// An excluded directory prunes the walk before it reaches the file.
		for dir := path.Dir(rel); dir != "." && dir != "/"; dir = path.Dir(dir) {
			if match(dir) {
				return false
			}
		}
		return true
	}
}

func globByteString(s string) string {
	i := strings.IndexFunc(s, nonASCII)
	if i == -1 {
		return s
	}
	var b strings.Builder
	b.WriteString(s[:i])
	for ; i < len(s); i++ {
		b.WriteRune(rune(s[i]))
	}
	return b.String()
}

func nonASCII(r rune) bool { return r >= utf8.RuneSelf }

// Ripgrep globs are case-sensitive even on Windows. Ordinary wildcards stay
// within one component. A whole ** component can consume directories.
func compileGrepGlob(pattern string) *regexp.Regexp {
	var out strings.Builder
	out.WriteString("(?s)^")
	depth := 0
	for i := 0; i < len(pattern); i++ {
		switch c := pattern[i]; c {
		case '*':
			start := i
			for i+1 < len(pattern) && pattern[i+1] == '*' {
				i++
			}
			afterSlash := start > 0 && pattern[start-1] == '/'
			branchStart := start == 0 || depth > 0 && strings.ContainsRune("{,", rune(pattern[start-1]))
			if i == start+1 && (afterSlash || branchStart) {
				if i+1 == len(pattern) || afterSlash && depth > 0 && strings.ContainsRune(",}", rune(pattern[i+1])) {
					out.WriteString(".*")
					continue
				}
				if pattern[i+1] == '/' {
					out.WriteString("(?:[^/]+/)*")
					i++
					continue
				}
			}
			out.WriteString("[^/]*")
		case '?':
			out.WriteString("[^/]")
		case '{':
			depth++
			out.WriteString("(?:")
		case ',', '}':
			if c == ',' && depth == 0 {
				out.WriteByte(c)
				continue
			}
			// Empty alternatives have special globset semantics. A branch
			// we can't prove should never admit an excluded definition.
			if depth == 0 || i == 0 || strings.ContainsRune("{,", rune(pattern[i-1])) {
				return nil
			}
			if c == ',' {
				out.WriteByte('|')
			} else {
				depth--
				out.WriteByte(')')
			}
		case '[':
			end := strings.IndexByte(pattern[i+1:], ']')
			if end < 1 {
				return nil
			}
			class := pattern[i+1 : i+1+end]
			if strings.ContainsAny(class, `[/\`) || strings.ContainsFunc(class, nonASCII) {
				return nil
			}
			if class[0] == '!' || class[0] == '^' {
				class = class[1:]
				if strings.HasPrefix(class, "-") {
					class = "\\" + class
				}
				class = "^/" + class
			} else {
				// Decline ranges that could match a separator.
				re, err := regexp.Compile("[" + class + "]")
				if err != nil || re.MatchString("/") {
					return nil
				}
			}
			out.WriteString("[" + class + "]")
			i += end + 1
		case '\\':
			if i+1 == len(pattern) {
				return nil
			}
			i++
			out.WriteString(regexp.QuoteMeta(pattern[i : i+1]))
		default:
			out.WriteString(regexp.QuoteMeta(pattern[i : i+1]))
		}
	}
	if depth != 0 {
		return nil
	}
	out.WriteByte('$')
	re, _ := regexp.Compile(out.String())
	return re
}
