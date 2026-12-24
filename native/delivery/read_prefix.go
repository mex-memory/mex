package delivery

import (
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	readPrefixMaxCommand = 4 << 10
	readPrefixMaxBytes   = 192 << 10
	readPrefixMaxPaths   = 4
	readPrefixMaxAlts    = 16
)

// verifiedScopedPaths returns checkout-relative paths whose full bodies are
// proven by stdout, from byte zero after a verified directory listing.
// When eligible is non-nil it runs after parsing and before the checkout is
// opened, with every remaining cat and sed path, including a final sed, and
// no rg path. An optional final root manifest is omitted from that list.
// False declines the command. A trailing sed or rg is not success and is not
// returned; those bytes must be the exact sed ranges or rg -n lines. A single
// final cat of a root build manifest, optionally piped to head -N, is
// removable non-evidence after those preview bytes match the checkout; with
// no head, every manifest byte must match. The manifest is never returned.
// Blank, diagnostic, and forged tails are not evidence. Uncertainty returns nil.
func verifiedScopedPaths(checkout, command, stdout string, eligible func([]string) bool) []string {
	if command == "" || len(command) > readPrefixMaxCommand || stdout == "" || len(stdout) > readPrefixMaxBytes {
		return nil
	}
	command = strings.TrimSpace(command)
	base, headN, ok := readPrefixCutHead(command)
	if !ok || base == "" || !readPrefixChars(base) {
		return nil
	}
	segs, ok := readPrefixSplit(base)
	if !ok || len(segs) == 0 {
		return nil
	}
	parent := ""
	if p, isLS := readPrefixLS(segs[0].text); isLS {
		if len(segs) < 2 || segs[1].before != ";" {
			return nil
		}
		parent = p
		segs = segs[1:]
	} else if segs[0].text == "ls" || strings.HasPrefix(segs[0].text, "ls ") {
		return nil
	}
	previewFile, previewN := "", 0
	if len(segs) >= 2 {
		if file, preview := readPrefixPreview(segs[len(segs)-1].text); preview {
			before := segs[len(segs)-1].before
			if before != ";" && before != "&&" {
				return nil
			}
			previewFile, previewN = file, headN
			headN = 0
			segs = segs[:len(segs)-1]
		}
	}
	full, fullOK := readPrefixPieces(segs)
	if headN > 0 {
		fullOK = false
	}
	var head []readPrefixPiece
	var tail readPrefixTail
	headOK := false
	if len(segs) >= 2 {
		if tail, ok = readPrefixSuffix(segs[len(segs)-1].text, headN); ok {
			head, headOK = readPrefixPieces(segs[:len(segs)-1])
		}
	}
	var paths []string
	switch {
	case fullOK:
		paths = readPrefixFlat(full, "")
	case headOK:
		extra := ""
		if !tail.rg {
			extra = tail.sed
		}
		paths = readPrefixFlat(head, extra)
	default:
		return nil
	}
	if len(paths) == 0 || len(paths) > readPrefixMaxPaths {
		return nil
	}
	for _, rel := range paths {
		if isManifest(rel) {
			return nil
		}
	}
	if eligible != nil && !eligible(paths) {
		return nil
	}
	root, err := readPrefixOpen(checkout)
	if err != nil {
		return nil
	}
	defer root.Close()
	listing := ""
	if parent != "" {
		listing, ok = visibleDirListing(root, parent)
		if !ok || !strings.HasPrefix(stdout, listing) {
			return nil
		}
		stdout = stdout[len(listing):]
	}
	if previewFile != "" {
		want, previewOK := readPrefixPreviewText(root, previewFile, previewN)
		if !previewOK || len(want) >= len(stdout) || !strings.HasSuffix(stdout, want) {
			return nil
		}
		stdout = stdout[:len(stdout)-len(want)]
	}
	if fullOK {
		if got := readPrefixMatch(root, full, stdout, parent, listing, true, readPrefixTail{}); got != nil {
			return got
		}
	}
	if headOK {
		return readPrefixMatch(root, head, stdout, parent, listing, false, tail)
	}
	return nil
}

type readPrefixSeg struct {
	text   string
	before string
}

type readPrefixPiece struct {
	paths []string
	spans [][2]int
}

type readPrefixWord struct {
	text   string
	quoted bool
}

// readPrefixTail is the unproven final command. rg operands stay here only
// to check the tail; they are never returned as evidence.
type readPrefixTail struct {
	rg       bool
	numbered bool
	sed      string
	spans    [][2]int
	headN    int
	pattern  string
	lits     []string
	paths    []string
}

func readPrefixOpen(checkout string) (*os.Root, error) {
	if checkout == "" || strings.Contains(checkout, "\\") || strings.IndexByte(checkout, 0) >= 0 {
		return nil, os.ErrInvalid
	}
	osPath := filepath.FromSlash(checkout)
	if !filepath.IsAbs(osPath) {
		return nil, os.ErrInvalid
	}
	info, err := os.Lstat(osPath)
	if err != nil || !info.IsDir() {
		if err == nil {
			err = os.ErrInvalid
		}
		return nil, err
	}
	return os.OpenRoot(osPath)
}

func readPrefixText(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' ||
		c == ' ' || c == '\t' || c == '/' || c == '.' || c == '_' || c == '-' ||
		c == ',' || c == ';' || c == '{' || c == '}'
}

// readPrefixChars allows one shell grammar: words, quotes, &&, ;, and braces.
// Inside single quotes a pattern may contain "|" , a literal ", and \* .
// Paths get no globbing, expansion, or other escapes.
func readPrefixChars(command string) bool {
	quote := byte(0)
	for i := 0; i < len(command); i++ {
		c := command[i]
		if quote != 0 {
			if c == quote {
				quote = 0
				continue
			}
			if quote == '\'' && c == '\\' {
				if i+1 >= len(command) || command[i+1] != '*' {
					return false
				}
				i++
				continue
			}
			if c == '&' {
				if i+1 >= len(command) || command[i+1] != '&' || (i+2 < len(command) && command[i+2] == '&') {
					return false
				}
				i++
				continue
			}
			if readPrefixText(c) || c == '"' || c == '\'' || c == '|' {
				continue
			}
			return false
		}
		if c == '\'' || c == '"' {
			quote = c
			continue
		}
		if c == '&' {
			if i+1 >= len(command) || command[i+1] != '&' || (i+2 < len(command) && command[i+2] == '&') {
				return false
			}
			i++
			continue
		}
		if !readPrefixText(c) {
			return false
		}
	}
	return quote == 0
}

// readPrefixCutHead accepts one trailing "| head -N" and nothing else.
// A quoted "|" stays in the command. N is one bounded integer.
func readPrefixCutHead(command string) (base string, headN int, ok bool) {
	quote := byte(0)
	pipe := -1
	for i := 0; i < len(command); i++ {
		c := command[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			continue
		}
		if c == '|' {
			if pipe >= 0 {
				return "", 0, false
			}
			pipe = i
		}
	}
	if quote != 0 {
		return "", 0, false
	}
	if pipe < 0 {
		return command, 0, true
	}
	if pipe == 0 || !readPrefixSpace(command[pipe-1]) || pipe+1 >= len(command) || !readPrefixSpace(command[pipe+1]) {
		return "", 0, false
	}
	n, ok := readPrefixHead(command[pipe+1:])
	if !ok {
		return "", 0, false
	}
	base = strings.TrimSpace(command[:pipe])
	if base == "" {
		return "", 0, false
	}
	return base, n, true
}

func readPrefixSpace(c byte) bool {
	return c == ' ' || c == '\t'
}

func readPrefixHead(rest string) (int, bool) {
	rest = strings.Trim(rest, " \t")
	if !strings.HasPrefix(rest, "head") {
		return 0, false
	}
	rest = rest[len("head"):]
	if rest == "" || !readPrefixSpace(rest[0]) {
		return 0, false
	}
	arg := strings.Trim(rest, " \t")
	if arg == "" || strings.ContainsAny(arg, " \t") {
		return 0, false
	}
	n, ok := strings.CutPrefix(arg, "-")
	if !ok {
		return 0, false
	}
	return readPrefixNum(n)
}

func readPrefixSplit(command string) ([]readPrefixSeg, bool) {
	var out []readPrefixSeg
	quote := byte(0)
	start := 0
	before := ""
	flush := func(end int, op string) bool {
		text := strings.TrimSpace(command[start:end])
		if text == "" || len(out) >= readPrefixMaxPaths+2 {
			return false
		}
		out = append(out, readPrefixSeg{text: text, before: before})
		before = op
		start = end + len(op)
		return true
	}
	for i := 0; i < len(command); {
		c := command[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			i++
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			i++
			continue
		}
		if c == ';' {
			if !flush(i, ";") {
				return nil, false
			}
			i = start
			continue
		}
		if c == '&' && i+1 < len(command) && command[i+1] == '&' {
			if !flush(i, "&&") {
				return nil, false
			}
			i = start
			continue
		}
		if c == '&' {
			return nil, false
		}
		i++
	}
	if quote != 0 || !flush(len(command), "") {
		return nil, false
	}
	return out, true
}

func readPrefixLS(seg string) (string, bool) {
	parent, ok := strings.CutPrefix(seg, "ls ")
	if !ok || strings.ContainsAny(parent, " \t'\"") || !readPrefixPath(parent) {
		return "", false
	}
	return parent, true
}

func readPrefixPieces(segs []readPrefixSeg) ([]readPrefixPiece, bool) {
	if len(segs) == 0 || len(segs) > readPrefixMaxPaths {
		return nil, false
	}
	out := make([]readPrefixPiece, 0, len(segs))
	total := 0
	for _, seg := range segs {
		piece, ok := readPrefixParse(seg.text)
		if !ok {
			return nil, false
		}
		total += len(piece.paths)
		if total > readPrefixMaxPaths {
			return nil, false
		}
		out = append(out, piece)
	}
	return out, total > 0
}

func readPrefixParse(seg string) (readPrefixPiece, bool) {
	words, ok := readPrefixWords(seg)
	if !ok || words[0].quoted {
		return readPrefixPiece{}, false
	}
	switch words[0].text {
	case "cat":
		if len(words) < 2 {
			return readPrefixPiece{}, false
		}
		var paths []string
		for _, word := range words[1:] {
			got, ok := readPrefixCatArg(word)
			if !ok {
				return readPrefixPiece{}, false
			}
			paths = append(paths, got...)
			if len(paths) > readPrefixMaxPaths {
				return readPrefixPiece{}, false
			}
		}
		return readPrefixPiece{paths: paths}, len(paths) > 0
	case "sed":
		file, spans, ok := readPrefixSed(words)
		if !ok || len(spans) != 1 || spans[0][0] != 1 {
			return readPrefixPiece{}, false
		}
		return readPrefixPiece{paths: []string{file}, spans: spans}, true
	default:
		return readPrefixPiece{}, false
	}
}

func readPrefixWords(seg string) ([]readPrefixWord, bool) {
	var out []readPrefixWord
	var b strings.Builder
	quote := byte(0)
	quoted := false
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		switch {
		case quote != 0:
			if c == quote {
				if b.Len() == 0 {
					return nil, false
				}
				quote = 0
				continue
			}
			b.WriteByte(c)
		case c == '\'' || c == '"':
			if b.Len() > 0 || quoted {
				return nil, false
			}
			quote = c
			quoted = true
		case c == ' ' || c == '\t':
			if b.Len() == 0 {
				continue
			}
			out = append(out, readPrefixWord{text: b.String(), quoted: quoted})
			b.Reset()
			quoted = false
		default:
			if quoted && quote == 0 {
				return nil, false
			}
			b.WriteByte(c)
		}
	}
	if quote != 0 {
		return nil, false
	}
	if b.Len() > 0 {
		out = append(out, readPrefixWord{text: b.String(), quoted: quoted})
	}
	return out, len(out) > 0
}

func readPrefixCatArg(word readPrefixWord) ([]string, bool) {
	if strings.ContainsAny(word.text, "{}") {
		if word.quoted {
			return nil, false
		}
		return readPrefixBrace(word.text)
	}
	if !readPrefixPath(word.text) {
		return nil, false
	}
	return []string{word.text}, true
}

// One flat basename list: cat dir/{a,b}.go. Nested braces, ranges and
// slashes inside the list are not expanded.
func readPrefixBrace(arg string) ([]string, bool) {
	open := strings.IndexByte(arg, '{')
	close := strings.IndexByte(arg, '}')
	if open < 0 || close <= open || strings.Count(arg, "{") != 1 || strings.Count(arg, "}") != 1 {
		return nil, false
	}
	prefix, inner, suffix := arg[:open], arg[open+1:close], arg[close+1:]
	if !strings.Contains(inner, ",") || strings.Contains(suffix, "..") || strings.ContainsAny(suffix, "/{}") {
		return nil, false
	}
	if prefix != "" {
		if !strings.HasSuffix(prefix, "/") || !readPrefixPath(strings.TrimSuffix(prefix, "/")) {
			return nil, false
		}
	}
	for i := 0; i < len(suffix); i++ {
		c := suffix[i]
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-' || c == '.') {
			return nil, false
		}
	}
	items := strings.Split(inner, ",")
	if len(items) < 2 || len(items) > readPrefixMaxPaths {
		return nil, false
	}
	paths := make([]string, 0, len(items))
	for _, item := range items {
		if !readPrefixBase(item) {
			return nil, false
		}
		full := prefix + item + suffix
		if !readPrefixPath(full) {
			return nil, false
		}
		paths = append(paths, full)
	}
	return paths, true
}

func readPrefixBase(s string) bool {
	if s == "" || s[0] == '.' || s[0] == '-' {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func readPrefixFlat(pieces []readPrefixPiece, extra string) []string {
	var paths []string
	for _, piece := range pieces {
		paths = append(paths, piece.paths...)
	}
	if extra != "" {
		paths = append(paths, extra)
	}
	return paths
}

// readPrefixSed is `sed -n SCRIPT FILE`. An unquoted script is only `1,Np`.
func readPrefixSed(words []readPrefixWord) (string, [][2]int, bool) {
	if len(words) != 4 || words[0].quoted || words[1].quoted || words[0].text != "sed" || words[1].text != "-n" || !readPrefixPath(words[3].text) {
		return "", nil, false
	}
	spans, ok := readPrefixSpans(words[2].text)
	if !ok || (!words[2].quoted && (len(spans) != 1 || spans[0][0] != 1)) {
		return "", nil, false
	}
	return words[3].text, spans, true
}

func readPrefixSpans(script string) ([][2]int, bool) {
	parts := strings.Split(script, ";")
	if len(parts) == 0 || len(parts) > 4 {
		return nil, false
	}
	spans := make([][2]int, 0, len(parts))
	prev := 0
	for _, part := range parts {
		start, end, ok := readPrefixSpan(part)
		if !ok || start <= prev {
			return nil, false
		}
		spans = append(spans, [2]int{start, end})
		prev = end
	}
	return spans, true
}

func readPrefixNum(s string) (int, bool) {
	if s == "" || s[0] < '1' || s[0] > '9' || len(s) > 6 {
		return 0, false
	}
	for i := 1; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > readPrefixMaxBytes {
		return 0, false
	}
	return n, true
}

func readPrefixSpan(part string) (int, int, bool) {
	start, rest, ok := strings.Cut(part, ",")
	end, ok2 := strings.CutSuffix(rest, "p")
	if !ok || !ok2 || strings.Contains(rest, ",") {
		return 0, 0, false
	}
	a, aOK := readPrefixNum(start)
	b, bOK := readPrefixNum(end)
	if !aOK || !bOK || a > b {
		return 0, 0, false
	}
	return a, b, true
}

func readPrefixSuffix(seg string, headN int) (readPrefixTail, bool) {
	words, ok := readPrefixWords(seg)
	if !ok || words[0].quoted {
		return readPrefixTail{}, false
	}
	switch words[0].text {
	case "rg":
		pattern, paths, numbered, ok := readPrefixRG(words)
		if !ok {
			return readPrefixTail{}, false
		}
		lits, ok := readPrefixRGLits(pattern)
		if !ok {
			return readPrefixTail{}, false
		}
		return readPrefixTail{rg: true, numbered: numbered, headN: headN, pattern: pattern, lits: lits, paths: paths}, true
	case "sed":
		if headN > 0 {
			return readPrefixTail{}, false
		}
		file, spans, ok := readPrefixSed(words)
		if !ok {
			return readPrefixTail{}, false
		}
		return readPrefixTail{sed: file, spans: spans}, true
	default:
		return readPrefixTail{}, false
	}
}

func readPrefixRG(words []readPrefixWord) (pattern string, paths []string, numbered bool, ok bool) {
	args := words[1:]
	sawN, sawF := false, false
	for len(args) > 0 && !args[0].quoted && (args[0].text == "-n" || args[0].text == "-F") {
		if (args[0].text == "-n" && sawN) || (args[0].text == "-F" && sawF) {
			return "", nil, false, false
		}
		sawN = sawN || args[0].text == "-n"
		sawF = sawF || args[0].text == "-F"
		args = args[1:]
	}
	if len(args) < 2 || len(args) > 3 || !readPrefixPattern(args[0], sawN, sawF) {
		return "", nil, false, false
	}
	ops := args[1:]
	if len(ops) == 2 && !sawN {
		return "", nil, false, false
	}
	if len(ops) == 1 && ops[0].text == "." {
		return args[0].text, []string{"."}, sawN, true
	}
	paths = make([]string, 0, len(ops))
	for _, p := range ops {
		if !readPrefixPath(p.text) {
			return "", nil, false, false
		}
		paths = append(paths, p.text)
	}
	return args[0].text, paths, sawN, true
}

func readPrefixPattern(word readPrefixWord, sawN, sawF bool) bool {
	if strings.Contains(word.text, "|") && (!word.quoted || !sawN || sawF) {
		return false
	}
	parts := strings.Split(word.text, "|")
	if len(parts) > readPrefixMaxAlts {
		return false
	}
	for _, part := range parts {
		if !readPrefixPatternPart(part) {
			return false
		}
	}
	return true
}

func readPrefixPatternPart(s string) bool {
	if s == "" || s[0] == '.' || s[0] == '-' || strings.Contains(s, "..") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '\\' {
			if i+1 >= len(s) || s[i+1] != '*' {
				return false
			}
			i++
			continue
		}
		if c == '"' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-' || c == '.' {
			continue
		}
		return false
	}
	return true
}

func readPrefixPath(rel string) bool {
	if strings.Contains(rel, "|") || !plainDocPath(rel) {
		return false
	}
	for _, part := range strings.Split(rel, "/") {
		if part[0] == '-' {
			return false
		}
	}
	return true
}

func readPrefixBody(root *os.Root, file string) []byte {
	body := readAnchor(root, file)
	if strings.TrimSpace(string(body)) == "" {
		return nil
	}
	return body
}

func readPrefixLines(body []byte, n int) bool {
	if n < 1 || len(body) == 0 {
		return false
	}
	lines := 1
	if body[len(body)-1] == '\n' {
		lines = 0
	}
	for _, c := range body {
		if c == '\n' {
			lines++
			if lines > n {
				return false
			}
		}
	}
	return lines >= 1 && lines <= n
}

func readPrefixChild(listing, parent, file string) bool {
	base := path.Base(file)
	if path.Dir(file) != parent || base == "." || base == ".." {
		return false
	}
	for _, line := range strings.Split(listing, "\n") {
		if line == base {
			return true
		}
	}
	return false
}

func readPrefixMatch(root *os.Root, pieces []readPrefixPiece, stdout, parent, listing string, exact bool, tail readPrefixTail) []string {
	var paths []string
	var bodies []byte
	for _, piece := range pieces {
		for _, file := range piece.paths {
			if parent != "" && !readPrefixChild(listing, parent, file) {
				return nil
			}
			body := readPrefixBody(root, file)
			if body == nil {
				return nil
			}
			if len(piece.spans) > 0 && (len(piece.spans) != 1 || piece.spans[0][0] != 1 || !readPrefixLines(body, piece.spans[0][1])) {
				return nil
			}
			if len(body) > readPrefixMaxBytes || len(bodies) > readPrefixMaxBytes-len(body) {
				return nil
			}
			bodies = append(bodies, body...)
			paths = append(paths, file)
		}
	}
	if len(paths) == 0 {
		return nil
	}
	got := string(bodies)
	if exact {
		if stdout == got {
			return paths
		}
		return nil
	}
	if !strings.HasPrefix(stdout, got) {
		return nil
	}
	if tail.rg && !readPrefixRGProof(bodies) {
		return nil
	}
	if !readPrefixTailOK(root, tail, stdout[len(got):]) {
		return nil
	}
	return paths
}

func readPrefixTailOK(root *os.Root, tail readPrefixTail, text string) bool {
	if tail.rg {
		return readPrefixRGText(text, tail)
	}
	if tail.sed == "" {
		return false
	}
	return readPrefixSedText(root, tail.sed, tail.spans, text)
}

// readPrefixRGProof requires 16 non-whitespace prefix bytes before an rg tail.
func readPrefixRGProof(bodies []byte) bool {
	n := 0
	for _, c := range bodies {
		if c != ' ' && c != '\t' && c != '\n' && c != '\r' && c != '\v' && c != '\f' {
			n++
			if n >= 16 {
				return true
			}
		}
	}
	return false
}

// readPrefixRGText checks rg -n lines only. Search paths are not opened and
// are not evidence. A diagnostic or a blank tail is rejected.
func readPrefixRGText(text string, tail readPrefixTail) bool {
	if !tail.numbered || strings.TrimSpace(text) == "" || strings.IndexByte(text, 0) >= 0 {
		return false
	}
	lines := strings.Split(text, "\n")
	if strings.HasSuffix(text, "\n") {
		lines = lines[:len(lines)-1]
	}
	if len(lines) == 0 || (tail.headN > 0 && len(lines) > tail.headN) {
		return false
	}
	for _, line := range lines {
		if !readPrefixRGLine(line, tail) {
			return false
		}
	}
	return true
}

// readPrefixRGLine is `N:text` or `path:N:text`. Content must contain one
// searched literal. A pathless line needs a single operand. Ambiguous lines
// are rejected.
func readPrefixRGLine(line string, tail readPrefixTail) bool {
	if line == "" || strings.IndexByte(line, 0) >= 0 {
		return false
	}
	first, rest, ok := strings.Cut(line, ":")
	if !ok {
		return false
	}
	noPath := false
	content := ""
	if _, nOK := readPrefixNum(first); nOK {
		noPath = true
		content = rest
	}
	num, body, hasNum := strings.Cut(rest, ":")
	_, nOK := readPrefixNum(num)
	shown := hasNum && nOK && readPrefixRGShown(first, tail.paths)
	if noPath == shown {
		return false
	}
	if shown {
		if !readPrefixRGFile(first, tail.paths) {
			return false
		}
		content = body
	} else if len(tail.paths) != 1 {
		return false
	}
	return readPrefixRGHas(content, tail.lits)
}

func readPrefixRGShown(file string, operands []string) bool {
	if len(operands) == 1 && operands[0] == "." {
		file, _ = strings.CutPrefix(file, "./")
	}
	return readPrefixPath(file)
}

func readPrefixRGFile(file string, operands []string) bool {
	if !readPrefixRGShown(file, operands) {
		return false
	}
	if len(operands) == 1 && operands[0] == "." {
		return true
	}
	for _, op := range operands {
		if file == op || strings.HasPrefix(file, op+"/") {
			return true
		}
	}
	return false
}

func readPrefixRGLits(pattern string) ([]string, bool) {
	parts := strings.Split(pattern, "|")
	if len(parts) == 0 || len(parts) > readPrefixMaxAlts {
		return nil, false
	}
	for i, part := range parts {
		parts[i] = strings.ReplaceAll(part, `\*`, "*")
	}
	return parts, true
}

func readPrefixRGHas(content string, lits []string) bool {
	for _, lit := range lits {
		if lit != "" && strings.Contains(content, lit) {
			return true
		}
	}
	return false
}

func readPrefixSedText(root *os.Root, file string, spans [][2]int, text string) bool {
	if strings.TrimSpace(text) == "" || strings.IndexByte(text, 0) >= 0 {
		return false
	}
	body := readPrefixBody(root, file)
	got, ok := readPrefixSpanBytes(body, spans)
	return ok && text == string(got)
}

// readPrefixPreview is one literal `cat` of a top-level product manifest.
// Nested, hidden, or unlisted names are not a preview.
func readPrefixPreview(seg string) (string, bool) {
	words, ok := readPrefixWords(seg)
	if !ok || len(words) != 2 || words[0].quoted || words[0].text != "cat" {
		return "", false
	}
	file := words[1].text
	if strings.Contains(file, "/") || !readPrefixPath(file) || !isManifest(file) {
		return "", false
	}
	return file, true
}

// readPrefixPreviewText is the exact preview bytes of one root manifest.
// n is the trailing head count, or 0 for a full cat. The file is opened
// only through readAnchor. Blank, linked, oversized, or unreadable
// manifests are not a preview.
func readPrefixPreviewText(root *os.Root, file string, n int) (string, bool) {
	if n < 0 || file == "" {
		return "", false
	}
	body := readAnchor(root, file)
	if len(body) == 0 || strings.TrimSpace(string(body)) == "" {
		return "", false
	}
	if n == 0 {
		return string(body), true
	}
	out := readPrefixHeadBytes(body, n)
	if len(out) == 0 {
		return "", false
	}
	return string(out), true
}

func readPrefixHeadBytes(body []byte, n int) []byte {
	if n < 1 || len(body) == 0 {
		return nil
	}
	seen := 0
	for i, c := range body {
		if c != '\n' {
			continue
		}
		seen++
		if seen == n {
			return body[:i+1]
		}
	}
	return body
}

// readPrefixSpanBytes is the sed `p` output for spans that sit inside body.
// A range past the file is not sed's silent short write; it is rejected.
func readPrefixSpanBytes(body []byte, spans [][2]int) ([]byte, bool) {
	if len(body) == 0 || len(spans) == 0 {
		return nil, false
	}
	s := string(body)
	lines := strings.Split(s, "\n")
	if strings.HasSuffix(s, "\n") {
		lines = lines[:len(lines)-1]
	}
	for _, sp := range spans {
		if sp[0] < 1 || sp[1] < sp[0] || sp[1] > len(lines) {
			return nil, false
		}
	}
	var b strings.Builder
	for _, sp := range spans {
		for n := sp[0]; n <= sp[1]; n++ {
			b.WriteString(lines[n-1])
			b.WriteByte('\n')
		}
	}
	if strings.TrimSpace(b.String()) == "" {
		return nil, false
	}
	return []byte(b.String()), true
}
