// Package shellparse reads evidence out of shell commands and apply_patch
// payloads. It only parses text; nothing here ever runs a command.
//
// Paths come back absolute, resolved against the command's working folder.
// Deciding which project a path belongs to happens later.
package shellparse

import (
	"math"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

const maxCommand = 64 * 1024

const maxReads = 20

// Segments splits a command on |, ;, & and newlines outside quotes.
func Segments(command string) []string {
	if len(command) > maxCommand {
		command = command[:maxCommand]
	}
	var out []string
	var quote byte
	start := 0
	escaped := false
	for i := 0; i < len(command); i++ {
		c := command[i]
		if escaped {
			escaped = false
			continue
		}
		if c == '\\' && quote != '\'' {
			escaped = true
			continue
		}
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
		if c == '|' || c == ';' || c == '&' || c == '\n' {
			if s := strings.TrimSpace(command[start:i]); s != "" {
				out = append(out, s)
			}
			start = i + 1
		}
	}
	if s := strings.TrimSpace(command[start:]); s != "" {
		out = append(out, s)
	}
	return out
}

// TruncatedPart is the first part when the head of a command was dropped.
// A reader cannot tell whether a check in the dropped head ran before or
// after a write, so it must not send the agent back on that command.
const TruncatedPart = "# [command truncated]"

// CommandParts returns the parts of a command in the order they run.
// Heredoc and here-string bodies are not parts: a check after a script
// stays its own part, and a line of the script is not a command. The
// split is Segments (`;`, `&&`, `||`, pipelines and newlines) outside
// quotes. A command longer than maxCommand keeps its tail and starts
// with TruncatedPart.
func CommandParts(command string) []string {
	var texts []string
	for _, part := range OrderedParts(command) {
		texts = append(texts, part.Text)
	}
	return texts
}

// Part is a simple command and the operator immediately before it.
type Part struct {
	Text   string
	Before string
}

// OrderedParts keeps the operators and uses the same numbering as IndexedWrites.
func OrderedParts(command string) []Part {
	skeleton := CompactCommand(command)
	truncated := false
	if len(skeleton) > maxCommand {
		truncated = true
		skeleton = tailAfterBreak(skeleton, maxCommand)
	}
	parts := splitParts(skeleton)
	if truncated && (len(parts) == 0 || parts[0].Text != TruncatedPart) {
		parts = append([]Part{{Text: TruncatedPart}}, parts...)
	}
	return parts
}

// CompactCommand drops heredoc and here-string bodies so the commands
// around a long script still fit in a journal row. Heredoc placeholders
// don't start another heredoc when the stored command is parsed again.
func CompactCommand(command string) string {
	skeleton, docs := stripHeredocs(command)
	var hers []hereString
	skeleton, hers = stripHereStrings(skeleton)
	if len(docs) == 0 && len(hers) == 0 {
		return command
	}
	return strings.ReplaceAll(skeleton, "<<__DOC_", "__DOC_")
}

func splitParts(command string) []Part {
	var out []Part
	var quote byte
	var escaped bool
	start, before := 0, ""
	add := func(end int) bool {
		if s := strings.TrimSpace(command[start:end]); s != "" {
			out = append(out, Part{Text: s, Before: before})
			return true
		}
		return false
	}
	for i := 0; i < len(command); i++ {
		c := command[i]
		switch {
		case escaped:
			escaped = false
		case c == '\\' && quote != '\'':
			escaped = true
		case quote != 0:
			if c == quote {
				quote = 0
			}
		case c == '\'' || c == '"':
			quote = c
		case c == '&' && ((i > 0 && strings.ContainsRune("><", rune(command[i-1]))) ||
			(i+1 < len(command) && command[i+1] == '>')):
			// Shell fd duplication (2>&1) and combined output (&>).
		case strings.ContainsRune("|;&\n", rune(c)):
			end := i + 1
			if end < len(command) && ((c == '|' || c == '&') && command[end] == c || c == '|' && command[end] == '&') {
				end++
			}
			if add(i) || c != '\n' {
				before = command[i:end]
			}
			start, i = end, end-1
		}
	}
	add(len(command))
	return out
}

// WithoutRedirects gives a command matcher the executable and arguments,
// separately from the shell's output destinations.
func WithoutRedirects(text string) string {
	if !strings.Contains(text, ">") {
		return text
	}
	return strings.TrimSpace(blankRedirects(text))
}

func tailAfterBreak(s string, max int) string {
	if len(s) <= max || max <= 0 {
		return s
	}
	s = s[len(s)-max:]
	for len(s) > 0 && !utf8.RuneStart(s[0]) {
		s = s[1:]
	}
	if i := strings.IndexAny(s, "\n;&|"); i >= 0 && i < 512 {
		s = s[i+1:]
	}
	return s
}

var wordRe = lazyRegexp(`"[^"\n]*"|'[^'\n]*'|[^\s]+`)

// RawWords splits one segment into the same words as Words, keeping their
// quotes, so a caller can tell a quoted value from one the shell would expand.
func RawWords(segment string) []string { return wordRe().FindAllString(segment, -1) }

// Words splits one segment into words, dropping the outer quotes.
func Words(segment string) []string {
	raw := RawWords(segment)
	out := make([]string, len(raw))
	for i, w := range raw {
		out[i] = unquote(w)
	}
	return out
}

func unquote(w string) string {
	if len(w) > 0 && (w[0] == '"' || w[0] == '\'') {
		w = w[1:]
	}
	if len(w) > 0 && (w[len(w)-1] == '"' || w[len(w)-1] == '\'') {
		w = w[:len(w)-1]
	}
	return w
}

var msysDrive = lazyRegexp(`^/([a-zA-Z])/`)

// Resolve makes a path from a command absolute against cwd, with forward
// slashes on every OS so the same payload gives the same path anywhere.
// A Git Bash path such as /c/src becomes C:/src. Go's file APIs accept
// forward slashes on Windows.
func Resolve(cwd, p string) string {
	p = msysDrive().ReplaceAllString(slashes(p), "$1:/")
	if !isAbs(p) {
		if p == "" {
			p = slashes(cwd)
		} else {
			p = slashes(cwd) + "/" + p
		}
	}
	return path.Clean(p)
}

func slashes(p string) string { return strings.ReplaceAll(p, `\`, "/") }

// isAbs accepts both POSIX and Windows absolute paths on any OS, since
// payloads can come from another machine or a recorded fixture.
func isAbs(p string) bool {
	if strings.HasPrefix(p, "/") || strings.HasPrefix(p, `\`) {
		return true
	}
	return len(p) >= 3 && p[1] == ':' && (p[2] == '/' || p[2] == '\\')
}

var searchStart = lazyRegexp(`^(?:(?:rg|grep|egrep|fgrep|ag|ack)\s|git\s+grep\s)`)
var psSearchStart = lazyRegexp(`(?i)^(?:Select-String|sls)\s`)

// SearchSegment returns the first segment that runs a text search, or "".
func SearchSegment(command string) string {
	for _, s := range Segments(command) {
		if searchStart().MatchString(s) || psSearchStart().MatchString(s) {
			return s
		}
	}
	return ""
}

// SearchCwd is the folder the first search runs in, following plain `cd dir` segments.
func SearchCwd(command, cwd string) string {
	for _, s := range Segments(command) {
		if SearchSegment(s) != "" {
			break
		}
		w := Words(s)
		if len(w) == 2 && w[0] == "cd" {
			cwd = Resolve(cwd, w[1])
		}
	}
	return cwd
}

var takesValue = lazyRegexp(`^(--glob|--iglob|--type|--type-not|--type-add|--include|--exclude|--exclude-dir|--exclude-from|--max-count|--max-columns|-g|-t|-T|-A|-B|-C|-m|-f|--file)$`)
var psTakesValue = lazyRegexp(`(?i)^-(?:LiteralPath|Path|Encoding|Context)$`)

// SearchPattern is the pattern of the first search, including when a later
// segment filters its output.
func SearchPattern(command string) string {
	seg := SearchSegment(command)
	if seg == "" {
		return ""
	}
	t := Words(seg)
	if len(t) > 0 && psSearchProgram().MatchString(t[0]) {
		for i, w := range t {
			if strings.EqualFold(w, "-Pattern") {
				if i+1 < len(t) {
					return t[i+1]
				}
				return ""
			}
		}
		t = t[1:]
		for len(t) > 0 {
			w := t[0]
			t = t[1:]
			if psTakesValue().MatchString(w) {
				if len(t) > 0 {
					t = t[1:]
				}
				continue
			}
			if !strings.HasPrefix(w, "-") {
				return w
			}
		}
		return ""
	}
	if len(t) > 0 && t[0] == "git" {
		t = t[1:]
	}
	if len(t) > 0 {
		t = t[1:]
	}
	for len(t) > 0 {
		w := t[0]
		t = t[1:]
		switch {
		case w == "--" || w == "-e" || w == "--regexp":
			if len(t) > 0 {
				return t[0]
			}
			return ""
		case strings.HasPrefix(w, "--regexp="):
			return w[len("--regexp="):]
		case takesValue().MatchString(w):
			if len(t) > 0 {
				t = t[1:]
			}
		case strings.HasPrefix(w, "-"):
		default:
			return w
		}
	}
	return ""
}

// Read is one explicit file read in a command. Offset is 1-based. Tail is set
// instead of Offset/Limit when only the last lines were read.
type Read struct {
	Path   string
	Offset int
	Limit  int
	Tail   int
}

var numberedSlice = lazyRegexp(`^(?:nl\s+-ba|cat)\s+("[^"\n]+"|'[^'\n]+'|[^\s|;]+)\s*\|\s*sed\s+-n\s+['"]?(\d+)(?:,(\d+))?p['"]?\s*$`)
var sedRange = lazyRegexp(`^(\d+)(?:,(\d+))?p$`)

// Reads lists explicit file reads (sed -n, head, tail, cat, less, more, nl,
// a search of one file, and the PowerShell forms). Pipelines that read stdin
// never invent a range. precisePipes accepts the exact `nl -ba f | sed -n a,bp`
// form Codex uses. A redirect of stdout is not a read: the agent does not see
// the file. Redirecting only stderr still is.
func Reads(command, cwd string, precisePipes bool) []Read {
	if len(command) > maxCommand {
		command = command[:maxCommand]
	}
	if precisePipes {
		if m := numberedSlice().FindStringSubmatch(strings.TrimSpace(command)); m != nil {
			off, err1 := strconv.Atoi(m[2])
			end := off
			var err2 error
			if m[3] != "" {
				end, err2 = strconv.Atoi(m[3])
			}
			if err1 != nil || err2 != nil || off < 1 || end < off {
				return nil
			}
			return []Read{{Path: Resolve(cwd, unquote(m[1])), Offset: off, Limit: end - off + 1}}
		}
	}
	skeleton, _ := stripHeredocs(command)
	skeleton, _ = stripHereStrings(skeleton)
	var reads []Read
	if ps, ok := powershellReads(skeleton, cwd); ok {
		reads = ps
	} else {
		reads = posixReads(skeleton, cwd)
	}
	return dedupeReads(append(reads, searchFileReads(skeleton, cwd)...))
}

func posixReads(command, cwd string) []Read {
	var reads []Read
	for _, seg := range Segments(command) {
		if strings.Contains(seg, "$(") || strings.Contains(seg, "`") {
			continue
		}
		// Word-splitting a long command is the slow part. A segment whose
		// program cannot read a file has nothing to list.
		prog := leadingProgram(seg)
		if !isCd(prog) && !isPosixReader(prog) {
			continue
		}
		if stdoutRedirected(seg) {
			continue
		}
		w := Words(blankRedirects(seg))
		if len(w) == 0 {
			continue
		}
		program := w[0]
		w = w[1:]
		if isCd(program) && len(w) == 1 {
			cwd = Resolve(cwd, w[0])
			continue
		}
		if program != "sed" && program != "head" && program != "tail" && program != "cat" && program != "nl" && program != "less" && program != "more" {
			continue
		}
		var offset, limit, tail int
		switch program {
		case "sed":
			if len(w) < 2 || w[0] != "-n" {
				continue
			}
			m := sedRange().FindStringSubmatch(w[1])
			w = w[2:]
			if m == nil {
				continue
			}
			offset, _ = strconv.Atoi(m[1])
			last := offset
			if m[2] != "" {
				last, _ = strconv.Atoi(m[2])
			}
			limit = last - offset + 1
			if offset < 1 || limit < 1 {
				continue
			}
		case "head", "tail":
			count := 10
			switch {
			case len(w) > 0 && w[0] == "-n":
				if len(w) < 2 {
					continue
				}
				n, err := strconv.Atoi(w[1])
				if err != nil {
					continue
				}
				count, w = n, w[2:]
			case len(w) > 0 && dashNumber().MatchString(w[0]):
				count, _ = strconv.Atoi(w[0][1:])
				w = w[1:]
			case len(w) > 0 && strings.HasPrefix(w[0], "--lines="):
				n, err := strconv.Atoi(w[0][len("--lines="):])
				if err != nil {
					continue
				}
				count, w = n, w[1:]
			case len(w) > 0 && strings.HasPrefix(w[0], "-") && w[0] != "--":
				continue
			}
			if count <= 0 {
				continue
			}
			if program == "head" {
				offset, limit = 1, count
			} else {
				// A tail's offset needs the file length; no range is guessed.
				tail = count
			}
		}
		for i := 0; i < len(w) && len(reads) < maxReads; i++ {
			word := w[i]
			if program == "nl" && (word == "-b" || word == "-s" || word == "-w" || word == "-v" || word == "-i") {
				i++
				continue
			}
			if strings.HasPrefix(word, "-") || strings.HasPrefix(word, "+") || strings.Contains(word, "__DOC_") || strings.HasPrefix(word, "<") {
				continue
			}
			reads = append(reads, Read{Path: Resolve(cwd, word), Offset: offset, Limit: limit, Tail: tail})
		}
	}
	return reads
}

var psIndexed = lazyRegexp(`^\((.+)\)\[(\d+)\.\.(\d+)\]$`)
var psCd = lazyRegexp(`(?i)^(?:cd|chdir|Set-Location|sl)$`)
var psReader = lazyRegexp(`(?i)^(?:Get-Content|gc|cat|type)$`)
var psPath = lazyRegexp(`(?i)^-(?:Path|LiteralPath)$`)
var psCount = lazyRegexp(`(?i)^-(?:TotalCount|Head|First|Tail)$`)
var psSelect = lazyRegexp(`(?i)^Select-Object\s+-(First|Last)\s+(\d+)$`)
var psSelectAny = lazyRegexp(`(?i)^Select-Object\b`)

// Only a single literal, line-oriented reader can give this exact range.
// Raw, indexed, pre-limited or multi-file input changes what Skip counts.
// Match the original pipeline so splitting cannot hide an empty stage.
const psLiteralPipe = `(?i)^(?:Get-Content|gc|cat|type)[ \t]+(?:-(?:Path|LiteralPath)[ \t]+)?` +
	`(?:'[^'\r\n]+'|"[^"\r\n]+"|[^\s'",;|&<>(){}@#]+)[ \t]*\|[ \t]*` +
	`Select-Object[ \t]+`

var psSelectSlice = lazyRegexp(psLiteralPipe + `-(Skip|First)[ \t]+(\d+)[ \t]+-(Skip|First)[ \t]+(\d+)$`)
var psSingleSlice = lazyRegexp(psLiteralPipe + `-(?:First|Last)[ \t]+\d+$`)

func psSkipFirst(command string) (offset, limit int, ok bool) {
	if len(command) >= maxCommand {
		return 0, 0, false // The command might have been truncated mid-option.
	}
	m := psSelectSlice().FindStringSubmatch(strings.TrimSpace(command))
	if m == nil || strings.EqualFold(m[1], m[3]) {
		return 0, 0, false
	}
	if strings.EqualFold(m[1], "First") {
		m[2], m[4] = m[4], m[2]
	}
	// PowerShell counts are Int32. Bound the inclusive last line as well.
	skip, err1 := strconv.ParseInt(m[2], 10, 32)
	first, err2 := strconv.ParseInt(m[4], 10, 32)
	if err1 != nil || err2 != nil || first == 0 || skip+first > math.MaxInt32 {
		return 0, 0, false
	}
	return int(skip) + 1, int(first), true
}

// powershellReads handles literal PowerShell reads only: no expansion,
// script blocks or globs. ok is false when the command isn't PowerShell-like.
func powershellReads(command, cwd string) ([]Read, bool) {
	if !psReadVerb(command) {
		return nil, false
	}
	out := []Read{}
	segs := splitParts(command)
	for s := 0; s < len(segs) && len(out) < maxReads; s++ {
		seg := segs[s].Text
		if stdoutRedirected(seg) || strings.Contains(seg, "$(") || strings.Contains(seg, "`") {
			continue
		}
		var offset, limit, tail int
		if m := psIndexed().FindStringSubmatch(strings.TrimSpace(seg)); m != nil {
			a, _ := strconv.Atoi(m[2])
			b, _ := strconv.Atoi(m[3])
			if b < a {
				continue
			}
			seg, offset, limit = m[1], a+1, b-a+1
		}
		w := Words(blankRedirects(seg))
		if len(w) == 0 {
			continue
		}
		if psCd().MatchString(w[0]) && len(w) == 2 {
			cwd = Resolve(cwd, w[1])
			continue
		}
		args, found := findPSReader(w)
		if !found {
			continue
		}
		w = args
		var files []string
		valid := true
		for i := 0; i < len(w); i++ {
			word := w[i]
			switch {
			case psPath().MatchString(word):
				if i+1 >= len(w) || strings.HasPrefix(w[i+1], "-") || !psLiteralPath(w[i+1]) {
					valid = false
				} else {
					i++
					files = append(files, w[i])
				}
			case strings.EqualFold(word, "-Raw"), strings.EqualFold(word, "-NoNewline"):
			case strings.EqualFold(word, "-Encoding"), strings.EqualFold(word, "-Delimiter"):
				i++
				if i >= len(w) {
					valid = false
				}
			case psCount().MatchString(word):
				i++
				n := -1
				if i < len(w) {
					if v, err := strconv.Atoi(w[i]); err == nil {
						n = v
					}
				}
				if n <= 0 || offset != 0 || tail != 0 {
					valid = false
				} else if strings.EqualFold(word, "-Tail") {
					tail = n
				} else {
					offset, limit = 1, n
				}
			case strings.HasPrefix(word, "-"):
				valid = false
			default:
				if !psLiteralPath(word) {
					valid = false
				} else {
					files = append(files, word)
				}
			}
			if !valid {
				break
			}
		}
		if s+1 < len(segs) {
			next := segs[s+1]
			// A second filter can change or discard any apparent slice.
			if next.Before == "|" && s+2 < len(segs) && segs[s+2].Before == "|" {
				continue
			}
			if psSelectAny().MatchString(next.Text) && next.Before != "|" {
				continue
			}
			if m := psSelect().FindStringSubmatch(next.Text); m != nil {
				s++
				count, err := strconv.ParseInt(m[2], 10, 32)
				n := int(count)
				last := strings.EqualFold(m[1], "last")
				switch {
				case err != nil || n <= 0 || tail != 0:
					valid = false
				case offset != 0 && limit != 0:
					if last && limit > n {
						offset += limit - n
					}
					if n < limit {
						limit = n
					}
				case !last:
					offset, limit = 1, n
				default:
					tail = n
				}
			} else if valid && psSelectAny().MatchString(next.Text) {
				offset, limit, valid = psSkipFirst(command)
			}
		}
		if !valid {
			continue
		}
		for _, f := range files {
			if len(out) >= maxReads {
				break
			}
			out = append(out, Read{Path: Resolve(cwd, f), Offset: offset, Limit: limit, Tail: tail})
		}
	}
	return out, true
}

// findPSReader starts at Get-Content (or an alias) when it is the command,
// including `$x = Get-Content file`. A mention later in an argument is not.
func findPSReader(words []string) ([]string, bool) {
	for i, w := range words {
		if !psReader().MatchString(strings.TrimSuffix(w, ".exe")) {
			continue
		}
		if i == 0 || words[i-1] == "=" || words[i-1] == "|" || words[i-1] == "&" {
			return words[i+1:], true
		}
	}
	return nil, false
}

// psReadVerb recognises the same PowerShell reads the old hint did. A regex
// with .* walked every long command, including ones that only print.
func psReadVerb(s string) bool {
	for i := 0; i < len(s); i++ {
		if i != 0 && !psHintBoundary(s[i-1]) {
			continue
		}
		if psVerbAt(s[i:]) {
			return true
		}
	}
	return false
}

func psHintBoundary(c byte) bool {
	switch c {
	case ';', '(', ' ', '\t', '\n', '\r', '\v', '\f':
		return true
	}
	return false
}

func psVerbAt(s string) bool {
	if n, ok := foldLen(s, "Get-Content"); ok && spaceAt(s, n) {
		return true
	}
	if n, ok := foldLen(s, "gc"); ok && spaceAt(s, n) {
		return true
	}
	if n, ok := foldLen(s, "type"); ok && spaceAt(s, n) {
		return true
	}
	if n, ok := foldLen(s, "Select-Object"); ok && selectFirstOrLast(s[n:]) {
		return true
	}
	if n, ok := foldLen(s, "cat"); ok && spaceAt(s, n) && catHasPSFlag(s[n:]) {
		return true
	}
	return false
}

func foldLen(s, prefix string) (int, bool) {
	if len(s) < len(prefix) || !strings.EqualFold(s[:len(prefix)], prefix) {
		return 0, false
	}
	return len(prefix), true
}

func spaceAt(s string, i int) bool {
	return i < len(s) && asciiSpace(s[i])
}

func asciiSpace(c byte) bool {
	switch c {
	case ' ', '\t', '\n', '\r', '\v', '\f':
		return true
	}
	return false
}

func selectFirstOrLast(s string) bool {
	i := 0
	if len(s) == 0 || !asciiSpace(s[0]) {
		return false
	}
	for i < len(s) && asciiSpace(s[i]) {
		i++
	}
	_, first := foldLen(s[i:], "-First")
	_, last := foldLen(s[i:], "-Last")
	return first || last
}

func catHasPSFlag(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == '|' {
			j := i + 1
			for j < len(s) && asciiSpace(s[j]) {
				j++
			}
			if _, ok := foldLen(s[j:], "Select-Object"); ok {
				return true
			}
		}
		if s[i] != '-' || (i > 0 && wordByte(s[i-1])) {
			continue
		}
		for _, name := range []string{"Path", "TotalCount", "Head", "First", "Tail"} {
			n, ok := foldLen(s[i+1:], name)
			if ok && (i+1+n == len(s) || !wordByte(s[i+1+n])) {
				return true
			}
		}
	}
	return false
}

func wordByte(c byte) bool {
	return c == '_' || (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
}

func isPosixReader(prog string) bool {
	switch prog {
	case "sed", "head", "tail", "cat", "nl", "less", "more":
		return true
	}
	return false
}

var codexHeader = lazyRegexp(`^Exit code: (-?\d+)\r?\nWall time: [^\r\n]*\r?\nOutput:\r?\n`)

// Output strips the execution header Codex puts on shell results and returns
// the exit code it reports, if any.
func Output(response string) (body string, exitCode *int) {
	m := codexHeader().FindStringSubmatch(response)
	if m == nil {
		return response, nil
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return response[len(m[0]):], nil
	}
	return response[len(m[0]):], &n
}

var dashNumber = lazyRegexp(`^-\d+$`)
var psSearchProgram = lazyRegexp(`(?i)^(?:Select-String|sls)$`)

// lazyRegexp compiles on first use, so hook calls that never parse a command
// don't pay for compiling every pattern at start-up.
func lazyRegexp(expr string) func() *regexp.Regexp {
	return sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(expr) })
}
