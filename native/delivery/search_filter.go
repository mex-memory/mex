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
	if tool.Name == contract.ToolShell {
		command := tool.Input.Command
		cwd := shellparse.SearchCwd(command, ev.Cwd)
		_, filters, ok := shellSearchScope(command, shellparse.SearchPattern(command), cwd)
		if !ok {
			return func(string) bool { return false }
		}
		if filters != nil {
			return filters.paths(ev, cwd, scope)
		}
	}
	filter := tool.Input.Filter
	matches := func(string) bool { return true }
	cwdGlob := false
	switch {
	case filter == "":
	case strings.HasPrefix(filter, "type:"):
		exts := grepTypeExtensions[strings.TrimPrefix(filter, "type:")]
		matches = func(rel string) bool { return slices.Contains(exts, path.Ext(rel)) }
	default:
		matches = grepGlob(filter)
		cwdGlob = tool.Name == contract.ToolSearch && !strings.HasPrefix(filter, "!") && strings.Contains(filter, "/")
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
	if cwdGlob && ev.Cwd == "" {
		return func(string) bool { return false }
	}
	if scope == "" && filter != "" {
		scope = ev.Cwd
	}
	if scope == "" {
		return matches
	}
	scoped, ok := checkoutPath(ev, scope)
	if !ok {
		return func(string) bool { return false }
	}
	if scoped == "" && !cwdGlob {
		return matches
	}
	fromCwd := scoped
	if cwdGlob && scope != ev.Cwd {
		fromCwd, ok = checkoutPath(ev, ev.Cwd)
		if !ok {
			return func(string) bool { return false }
		}
	}
	return func(rel string) bool {
		rest, inside := pathFromDirectory(rel, scoped)
		if rel == scoped {
			rest, inside = path.Base(rel), true
		}
		if !inside {
			return false
		}
		if cwdGlob {
			// Grep's path limits the search, while cwd anchors a slash glob.
			rest, inside = pathFromDirectory(rel, fromCwd)
		}
		return inside && matches(rest)
	}
}

func grepGlob(pattern string) func(string) bool {
	if match, ok := compileGlob(pattern); ok {
		return match
	}
	return func(string) bool { return false }
}

// compileGlob is grepGlob that also says whether it could read the pattern,
// for a caller that must treat an unreadable exclusion as unknown.
func compileGlob(pattern string) (func(string) bool, bool) {
	const maxGlobBytes = 512
	if len(pattern) > maxGlobBytes || strings.HasPrefix(pattern, "#") || strings.ContainsAny(pattern, "\r\n\x00") {
		return nil, false
	}
	for strings.HasSuffix(pattern, " ") && !strings.HasSuffix(pattern, "\\ ") {
		pattern = pattern[:len(pattern)-1]
	}
	pattern, exclude := strings.CutPrefix(pattern, "!")
	pattern, anchored := strings.CutPrefix(pattern, "/")
	pattern, dirOnly := strings.CutSuffix(pattern, "/")
	if pattern == "" || dirOnly && !exclude {
		return nil, false
	}
	baseOnly := !anchored && !strings.Contains(pattern, "/")
	// Go's regexp matches runes. Ripgrep's ? and classes match bytes.
	byteMatch := strings.ContainsAny(pattern, "?[")
	if byteMatch {
		pattern = globByteString(pattern)
	}
	re := compileGrepGlob(pattern)
	if re == nil {
		return nil, false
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
		return match, true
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
	}, true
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

// Programs other than rg and grep keep the old rule: any filter flag abstains.
var shellSearchFilter = lazy(`^(-g|--glob|--iglob|-t|--type|--type-add|-T|--type-not|--include|--exclude|--include-dir|--exclude-dir)(=.*)?$|^-[A-Za-z]*[gtT]$|(?i)^-(?:Include|Exclude|Filter)$`)

// Options that take a value, so the value is never read as the pattern or
// the path.
const (
	rgValueShort   = "ABCEMdefgjmrtT"
	grepValueShort = "ABCDdefm"
)

var rgValueLong = lazy(`^--(?:after-context|before-context|context|color|colors|context-separator|dfa-size-limit|encoding|engine|field-context-separator|field-match-separator|file|glob|hostname-bin|hyperlink-format|iglob|ignore-file|max-columns|max-count|max-depth|max-filesize|path-separator|pre|pre-glob|regex-size-limit|regexp|replace|sort|sortr|threads|type|type-add|type-clear|type-not)$`)
var grepValueLong = lazy(`^--(?:after-context|before-context|context|binary-files|devices|directories|exclude|exclude-dir|exclude-from|include|file|label|max-count|regexp|group-separator)$`)

// shellFilters is what a shell search's glob and type filters let through.
type shellFilters struct {
	rg bool
	// rg: -g, --glob and --iglob in order, and -t and -T as extensions.
	globs           []rgGlob
	types, notTypes []string
	cwdGlob         bool // a glob ripgrep matches against the whole path from cwd
	// grep: --include, --exclude and --exclude-dir.
	includes, excludes, excludeDirs []func(string) bool
	rootBase                        string // the first path argument's base name
}

type rgGlob struct {
	pattern  string
	fold     bool
	excludes bool
	match    func(string) bool
}

// shellSearchScope reads a shell search's first path argument (absolute) and
// its file filters: nil when it has none, and ok false when it has a filter
// that can't be read exactly, so every surface abstains.
func shellSearchScope(command, pattern, cwd string) (scope string, filters *shellFilters, ok bool) {
	seg := shellparse.SearchSegment(command)
	words, raws := shellparse.Words(seg), shellparse.RawWords(seg)
	if len(words) < 2 || len(words) != len(raws) {
		return "", nil, true
	}
	rg := false
	switch words[0] {
	case "rg":
		rg = true
	case "grep", "egrep", "fgrep":
	default:
		return otherSearchScope(words, pattern, cwd)
	}
	f := &shellFilters{rg: rg}
	valueShort, valueLong := grepValueShort, grepValueLong
	if rg {
		valueShort, valueLong = rgValueShort, rgValueLong
	}
	filtered, foldAll, fromFile, dirWildcard := false, false, false, false
	seenPattern, stray, positional := false, false, false
	root := ""
	// value reads an option's value exactly: attached to the word after
	// prefix, or the next word when prefix is empty.
	value := func(i *int, prefix string) (string, bool) {
		if prefix == "" {
			if *i+1 >= len(raws) {
				return "", false
			}
			*i++
		}
		lit, ok := shellLiteral(raws[*i], cwd)
		if !ok || !strings.HasPrefix(lit, prefix) {
			return "", false
		}
		return lit[len(prefix):], true
	}
	filter := func(name, v string) bool {
		filtered = true
		switch name {
		case "g", "glob", "iglob":
			f.globs = append(f.globs, rgGlob{pattern: v, fold: name == "iglob"})
		case "t", "type", "T", "type-not":
			exts, known := grepTypeExtensions[v]
			if !known {
				return false
			}
			if name == "t" || name == "type" {
				f.types = append(f.types, exts...)
			} else {
				f.notTypes = append(f.notTypes, exts...)
			}
		case "include", "exclude", "exclude-dir":
			match, ok := grepBaseGlob(v)
			if !ok {
				return false
			}
			switch name {
			case "include":
				f.includes = append(f.includes, match)
			case "exclude":
				f.excludes = append(f.excludes, match)
			default:
				// A wildcard can match a longer suffix of the root than its base.
				dirWildcard = dirWildcard || strings.ContainsAny(v, "*?[")
				f.excludeDirs = append(f.excludeDirs, match)
			}
		default:
			return false
		}
		return true
	}
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case !positional && w == "--":
			positional = true
		case !positional && strings.HasPrefix(w, "--"):
			name, _, attached := strings.Cut(w[2:], "=")
			switch {
			case rg && (name == "glob-case-insensitive" || name == "no-glob-case-insensitive"):
				foldAll, filtered = name == "glob-case-insensitive", true
				continue
			case rg && (name == "type-add" || name == "type-clear"), !rg && name == "exclude-from":
				return "", nil, false
			case !rg && grepFilterPrefix(name):
				// getopt takes an unambiguous prefix of a long option.
				return "", nil, false
			}
			if !attached && !valueLong().MatchString("--"+name) {
				continue
			}
			isFilter := rg && slices.Contains([]string{"glob", "iglob", "type", "type-not"}, name) ||
				!rg && slices.Contains([]string{"include", "exclude", "exclude-dir"}, name)
			if !isFilter {
				if !attached {
					i++
				}
				if name == "regexp" || name == "file" {
					seenPattern, fromFile = true, fromFile || name == "file"
				}
				continue
			}
			prefix := ""
			if attached {
				prefix = "--" + name + "="
			}
			v, ok := value(&i, prefix)
			if !ok || !filter(name, v) {
				return "", nil, false
			}
		case !positional && strings.HasPrefix(w, "-") && w != "-":
			for j := 1; j < len(w); j++ {
				c := w[j]
				if strings.IndexByte(valueShort, c) < 0 {
					continue
				}
				if rg && strings.IndexByte("gtT", c) >= 0 {
					prefix := ""
					if j+1 < len(w) {
						if w[j+1] == '=' {
							return "", nil, false
						}
						prefix = w[:j+1]
					}
					v, ok := value(&i, prefix)
					if !ok || !filter(string(c), v) {
						return "", nil, false
					}
				} else {
					if j+1 == len(w) {
						i++
					}
					if c == 'e' || c == 'f' {
						seenPattern, fromFile = true, fromFile || c == 'f'
					}
				}
				break
			}
		case !seenPattern:
			if w == pattern {
				seenPattern = true
			} else {
				stray = true
			}
		case scope == "":
			scope, root = shellparse.Resolve(cwd, w), w
		}
	}
	if !filtered {
		return scope, nil, true
	}
	if pattern == "" || !seenPattern || stray || fromFile {
		return "", nil, false
	}
	if root == "" {
		root = "."
	}
	root = path.Clean(strings.ReplaceAll(root, `\`, "/"))
	if dirWildcard && strings.Contains(strings.TrimPrefix(root, "/"), "/") {
		return "", nil, false
	}
	f.rootBase = path.Base(root)
	for k := range f.globs {
		g := &f.globs[k]
		g.fold = g.fold || foldAll
		p := g.pattern
		if g.fold {
			if strings.ContainsFunc(p, nonASCII) {
				return "", nil, false
			}
			p = strings.ToLower(p)
		}
		g.excludes = strings.HasPrefix(p, "!")
		core := strings.TrimSuffix(strings.TrimPrefix(p, "!"), "/")
		f.cwdGlob = f.cwdGlob || strings.Contains(core, "/")
		g.match = grepGlob(p)
		if g.fold {
			match := g.match
			// A non-ASCII name could fold onto an ASCII pattern: count it
			// as neither matched nor admitted.
			g.match = func(rel string) bool {
				return !strings.ContainsFunc(rel, nonASCII) && match(strings.ToLower(rel))
			}
		}
	}
	return scope, f, true
}

// otherSearchScope is the old reading for git grep, ag, ack and Select-String.
func otherSearchScope(words []string, pattern, cwd string) (scope string, filters *shellFilters, ok bool) {
	seenPattern := false
	for _, w := range words[1:] {
		switch {
		case shellSearchFilter().MatchString(w):
			return "", nil, false
		case strings.HasPrefix(w, "-"):
		case !seenPattern && w == pattern:
			seenPattern = true
		case seenPattern && scope == "":
			scope = shellparse.Resolve(cwd, w)
		}
	}
	return scope, nil, true
}

// grepFilterPrefix is a shortened filter option, which getopt accepts.
func grepFilterPrefix(name string) bool {
	full := []string{"include", "exclude", "exclude-dir", "exclude-from"}
	if name == "" || slices.Contains(full, name) {
		return false
	}
	for _, f := range full {
		if strings.HasPrefix(f, name) {
			return true
		}
	}
	return false
}

// grepBaseGlob reads a GNU grep --include, --exclude or --exclude-dir value.
// grep matches it with fnmatch against base names, so the shared matcher fits
// only patterns where the two agree: no slash, brace, escape or negation.
func grepBaseGlob(v string) (func(string) bool, bool) {
	if v == "" || strings.ContainsAny(v, `/\{}`) || strings.HasPrefix(v, "!") || strings.HasSuffix(v, " ") || strings.ContainsFunc(v, nonASCII) {
		return nil, false
	}
	return compileGlob(v)
}

// shellLiteral reads one raw word the way sh and PowerShell agree on: plain
// characters and quoted runs with nothing to expand. sh would expand an
// unquoted wildcard that names files in cwd, so that is unreadable too.
func shellLiteral(raw, cwd string) (string, bool) {
	if strings.Contains(raw, `''`) || strings.Contains(raw, `""`) {
		return "", false // PowerShell reads a doubled quote as a quote
	}
	var b strings.Builder
	var quote byte
	wild := false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		switch {
		case quote == '\'':
			if c == '\'' {
				quote = 0
			} else {
				b.WriteByte(c)
			}
		case quote == '"':
			switch c {
			case '"':
				quote = 0
			case '$', '`', '\\':
				return "", false
			default:
				b.WriteByte(c)
			}
		case c == '\'' || c == '"':
			quote = c
		case strings.IndexByte("\\$`~{}(),#<>@", c) >= 0:
			return "", false
		default:
			wild = wild || strings.IndexByte("*?[", c) >= 0
			b.WriteByte(c)
		}
	}
	if quote != 0 {
		return "", false
	}
	lit := b.String()
	if wild {
		if found, err := filepath.Glob(filepath.Join(filepath.FromSlash(cwd), lit)); err != nil || len(found) > 0 {
			return "", false
		}
	}
	return lit, true
}

// checkoutPath is p inside the checkout ("" for the checkout itself).
func checkoutPath(ev contract.Event, p string) (string, bool) {
	if !filepath.IsAbs(p) {
		p = shellparse.Resolve(ev.Cwd, p)
	}
	real, err := place.RealPath(p)
	if err != nil {
		return "", false
	}
	if filepath.Clean(real) == filepath.Clean(ev.Checkout) {
		return "", true
	}
	return place.RelativeToCheckout(ev.Checkout, real)
}

func pathFromDirectory(rel, dir string) (string, bool) {
	if dir == "" {
		return rel, true
	}
	return strings.CutPrefix(rel, dir+"/")
}

// paths admits checkout-relative definitions the shell search covered.
func (f *shellFilters) paths(ev contract.Event, cwd, scope string) func(string) bool {
	if scope == "" {
		scope = cwd
	}
	scoped, ok := checkoutPath(ev, scope)
	if !ok {
		return func(string) bool { return false }
	}
	fromCwd, cwdInside := checkoutPath(ev, cwd)
	return func(rel string) bool {
		rest := rel
		if scoped != "" {
			if rel == scoped {
				return f.namedFile(rel)
			}
			var inside bool
			if rest, inside = strings.CutPrefix(rel, scoped+"/"); !inside {
				return false
			}
		}
		if !f.rg {
			return f.grepAdmits(rest)
		}
		// Ripgrep matches globs against the path from cwd, whatever the root.
		p, inside := pathFromDirectory(rel, fromCwd)
		if !cwdInside || !inside {
			if f.cwdGlob {
				return false
			}
			p = rel
		}
		return f.rgAdmits(p)
	}
}

// namedFile is a file the command names: ripgrep searches it whatever its
// filters say, and grep applies --include and --exclude to its whole name.
func (f *shellFilters) namedFile(rel string) bool {
	if f.rg {
		return true
	}
	if len(f.excludes) > 0 {
		return false // grep also matches any trailing part of the name
	}
	return len(f.includes) == 0 || anyMatch(f.includes, path.Base(rel))
}

// rgAdmits follows ripgrep: an excluding glob drops the file or a directory
// above it; with an including glob the file must match one, and then types
// don't apply; otherwise -t and -T decide. In ripgrep a later glob can win
// over an earlier one; here any exclusion wins, which only ever says no.
func (f *shellFilters) rgAdmits(p string) bool {
	including, included := false, false
	for _, g := range f.globs {
		if g.excludes {
			if !g.match(p) {
				return false
			}
			continue
		}
		including = true
		included = included || g.match(p)
	}
	if including {
		return included
	}
	ext := path.Ext(p)
	if len(f.types) > 0 && !slices.Contains(f.types, ext) {
		return false
	}
	return !slices.Contains(f.notTypes, ext)
}

// grepAdmits follows GNU grep on a file found under the root: base names
// against --include and --exclude, and every directory on the way, the root
// included, against --exclude-dir. In grep the last matching option wins;
// here any exclusion wins, which only ever says no.
func (f *shellFilters) grepAdmits(rest string) bool {
	base := path.Base(rest)
	if len(f.includes) > 0 && !anyMatch(f.includes, base) || anyMatch(f.excludes, base) {
		return false
	}
	if len(f.excludeDirs) == 0 {
		return true
	}
	if anyMatch(f.excludeDirs, f.rootBase) {
		return false
	}
	for dir := path.Dir(rest); dir != "." && dir != "/"; dir = path.Dir(dir) {
		if anyMatch(f.excludeDirs, path.Base(dir)) {
			return false
		}
	}
	return true
}

func anyMatch(matchers []func(string) bool, s string) bool {
	for _, m := range matchers {
		if m(s) {
			return true
		}
	}
	return false
}
