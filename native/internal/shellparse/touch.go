package shellparse

import (
	"strconv"
	"strings"
)

const maxWrites = 20

// Write is one file a command creates or replaces. Visible is set when the
// new bytes sit in the command itself, so a check can run before the command.
// Otherwise only the path is known and the file has to be read afterwards.
type Write struct {
	Path    string
	Visible bool
	Text    string
	Append  bool
}

// IndexedWrite is a write with its zero-based command part and whether the
// destination receives command output.
type IndexedWrite struct {
	Write
	Part   int
	Output bool
}

type heredocDoc struct {
	literal bool
	body    string
}

type hereString struct {
	literal bool
	body    string
}

type redir struct {
	fd      int
	both    bool
	append  bool
	target  string
	literal bool
}

// Writes lists repo files a command writes. Paths are absolute, like Reads.
// A quoted heredoc, a here-string, an echo argument or a string literal passed
// to writeFileSync is the new text. A computed write names the file only.
func Writes(command, cwd string) []Write {
	var out []Write
	seen := map[string]int{}
	for _, w := range IndexedWrites(command, cwd) {
		if i, ok := seen[w.Path]; ok {
			if w.Visible && !out[i].Visible {
				out[i] = w.Write
			}
			continue
		}
		if len(out) >= maxWrites {
			break
		}
		seen[w.Path] = len(out)
		out = append(out, w.Write)
	}
	return out
}

func IndexedWrites(command, cwd string) []IndexedWrite {
	if len(command) > maxCommand {
		command = command[:maxCommand]
	}
	skeleton, docs := stripHeredocs(command)
	skeleton, heres := stripHereStrings(skeleton)
	var out []IndexedWrite
	add := func(w Write, part int, output bool) {
		if w.Path == "" || isNullTarget(w.Path) || scratchPath(w.Path) || strings.Contains(w.Path, unknownCwdMark) {
			return
		}
		if len(out) >= 4*maxWrites {
			return
		}
		out = append(out, IndexedWrite{Write: w, Part: part, Output: output})
	}
	for i, part := range splitParts(skeleton) {
		seg := part.Text
		// Same reason as reads: a long echo or a test command has no write
		// in it, and splitting every word is what made the hook slow.
		prog := leadingProgram(seg)
		if !isCd(prog) && !mayWrite(seg, prog) {
			continue
		}
		words := Words(seg)
		if len(words) > 0 && isCd(words[0]) {
			// A variable, a glob, `cd -` or a home folder is the shell's own
			// state. Later relative writes in this command land somewhere MEX
			// can't know, so they are not named edits.
			if target, ok := cdTarget(words); ok {
				cwd = Resolve(cwd, target)
			} else {
				cwd = unknownCwd
			}
			continue
		}
		doc, hasDoc := docIn(seg, docs)
		for _, r := range scanRedirects(seg) {
			if !r.literal || isNullTarget(r.target) || badPath(r.target) {
				continue
			}
			if r.fd != 1 && !r.both && r.fd != 2 {
				continue
			}
			w := Write{Path: Resolve(cwd, r.target), Append: r.append}
			if (r.fd == 1 || r.both) && hasDoc && (commandProgram(seg) == "cat" || commandProgram(seg) == "tee") && doc.literal {
				w.Visible, w.Text = true, doc.body
			} else if r.fd == 1 || r.both {
				if text, ok := echoText(seg); ok {
					w.Visible, w.Text = true, text
				}
			}
			add(w, i, true)
		}
		for _, w := range programWrites(seg, cwd, doc, hasDoc, heres) {
			add(w, i, prog == "tee" || prog == "tee-object")
		}
	}
	return out
}

func docIn(seg string, docs []heredocDoc) (heredocDoc, bool) {
	for _, word := range Words(seg) {
		n, ok := docIndex(word)
		if ok && n >= 0 && n < len(docs) {
			return docs[n], true
		}
	}
	return heredocDoc{}, false
}

func docIndex(word string) (int, bool) {
	const mark = "__DOC_"
	i := strings.Index(word, mark)
	if i < 0 {
		return 0, false
	}
	rest := word[i+len(mark):]
	end := strings.Index(rest, "__")
	if end < 0 {
		return 0, false
	}
	n, err := strconv.Atoi(rest[:end])
	return n, err == nil
}

func hereIndex(word string) (int, bool) {
	const mark = "__HS_"
	if !strings.HasPrefix(word, mark) {
		return 0, false
	}
	rest := word[len(mark):]
	end := strings.Index(rest, "__")
	if end < 0 {
		return 0, false
	}
	n, err := strconv.Atoi(rest[:end])
	return n, err == nil
}

// stripHeredocs removes heredoc bodies so the operators and the rest of the
// command can be split on quotes. Each body is addressable as <<__DOC_n__.
func stripHeredocs(command string) (string, []heredocDoc) {
	var b strings.Builder
	var docs []heredocDoc
	quote := byte(0)
	escaped := false
	for i := 0; i < len(command); {
		c := command[i]
		if escaped {
			b.WriteByte(c)
			escaped = false
			i++
			continue
		}
		if c == '\\' && quote != '\'' {
			escaped = true
			b.WriteByte(c)
			i++
			continue
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			b.WriteByte(c)
			i++
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			b.WriteByte(c)
			i++
			continue
		}
		if c == '<' && i+1 < len(command) && command[i+1] == '<' {
			i += 2
			if i < len(command) && command[i] == '-' {
				i++
			}
			for i < len(command) && (command[i] == ' ' || command[i] == '\t') {
				i++
			}
			delim := ""
			quoted := false
			if i < len(command) && (command[i] == '\'' || command[i] == '"') {
				q := command[i]
				quoted = true
				i++
				start := i
				for i < len(command) && command[i] != q && command[i] != '\n' {
					i++
				}
				delim = command[start:i]
				if i < len(command) && command[i] == q {
					i++
				}
			} else {
				start := i
				for i < len(command) && !strings.ContainsRune(" \t\n|&;<>", rune(command[i])) {
					i++
				}
				delim = strings.ReplaceAll(command[start:i], "\\", "")
				quoted = strings.Contains(command[start:i], "\\")
			}
			nl := strings.IndexByte(command[i:], '\n')
			if delim == "" || nl < 0 {
				b.WriteString("<<")
				continue
			}
			header := command[i : i+nl]
			i += nl + 1
			var lines []string
			closed := false
			for i < len(command) {
				lineEnd := strings.IndexByte(command[i:], '\n')
				line := command[i:]
				next := len(command)
				if lineEnd >= 0 {
					line = command[i : i+lineEnd]
					next = i + lineEnd + 1
				}
				if strings.TrimRight(line, "\r") == delim {
					i = next
					closed = true
					break
				}
				lines = append(lines, strings.TrimRight(line, "\r"))
				i = next
				if lineEnd < 0 {
					break
				}
			}
			body := ""
			if len(lines) > 0 {
				body = strings.Join(lines, "\n") + "\n"
			}
			literal := quoted || closed && !strings.ContainsAny(body, "$`\\")
			if !closed {
				literal = false
			}
			b.WriteString("<<__DOC_" + strconv.Itoa(len(docs)) + "__")
			b.WriteString(header)
			b.WriteByte('\n')
			docs = append(docs, heredocDoc{literal: literal, body: body})
			continue
		}
		b.WriteByte(c)
		i++
	}
	return b.String(), docs
}

// stripHereStrings lifts PowerShell here-strings out of the command. A
// literal one is addressable as __HS_n__.
func stripHereStrings(command string) (string, []hereString) {
	var b strings.Builder
	var docs []hereString
	quote := byte(0)
	for i := 0; i < len(command); {
		c := command[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			b.WriteByte(c)
			i++
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			b.WriteByte(c)
			i++
			continue
		}
		if c == '@' && i+1 < len(command) && (command[i+1] == '\'' || command[i+1] == '"') {
			q := command[i+1]
			rest := command[i+2:]
			nl := strings.IndexByte(rest, '\n')
			if nl >= 0 && strings.TrimSpace(rest[:nl]) == "" {
				bodyStart := i + 2 + nl + 1
				closer := "\n" + string(q) + "@"
				if idx := strings.Index(command[bodyStart:], closer); idx >= 0 {
					body := strings.ReplaceAll(command[bodyStart:bodyStart+idx], "\r\n", "\n")
					if !strings.HasSuffix(body, "\n") && body != "" {
						body += "\n"
					}
					literal := q == '\'' || !strings.ContainsAny(body, "$`")
					b.WriteString("__HS_" + strconv.Itoa(len(docs)) + "__")
					docs = append(docs, hereString{literal: literal, body: body})
					i = bodyStart + idx + len(closer)
					continue
				}
			}
		}
		b.WriteByte(c)
		i++
	}
	return b.String(), docs
}

func scanRedirects(s string) []redir {
	var out []redir
	quote := byte(0)
	escaped := false
	for i := 0; i < len(s); i++ {
		c := s[i]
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
		if c != '>' {
			continue
		}
		fd := 1
		both := false
		j := i - 1
		if j >= 0 && s[j] == '&' {
			both = true
			j--
		}
		k := j
		for k >= 0 && s[k] >= '0' && s[k] <= '9' {
			k--
		}
		if k < j && (k < 0 || !isWord(s[k])) {
			n := 0
			for t := k + 1; t <= j; t++ {
				n = n*10 + int(s[t]-'0')
			}
			fd = n
		}
		i++
		appendR := false
		if i < len(s) && s[i] == '>' {
			appendR = true
			i++
		}
		if i < len(s) && s[i] == '&' {
			continue
		}
		for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= len(s) {
			break
		}
		target, literal, next := readShellWord(s, i)
		i = next - 1
		if both {
			fd = 1
		}
		out = append(out, redir{fd: fd, both: both, append: appendR, target: target, literal: literal})
	}
	return out
}

func isWord(c byte) bool {
	return c == '_' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}

func readShellWord(s string, i int) (word string, literal bool, next int) {
	if i >= len(s) {
		return "", false, i
	}
	if s[i] == '\'' || s[i] == '"' {
		q := s[i]
		i++
		start := i
		for i < len(s) && s[i] != q {
			i++
		}
		word = s[start:i]
		if i < len(s) {
			i++
		}
		literal = q == '\'' || !strings.ContainsAny(word, "$`")
		return word, literal, i
	}
	start := i
	for i < len(s) && !strings.ContainsRune(" \t\r\n|&;<>", rune(s[i])) {
		i++
	}
	word = s[start:i]
	return word, !strings.ContainsAny(word, "$`*?"), i
}

func stdoutRedirected(segment string) bool {
	for _, r := range scanRedirects(segment) {
		if r.fd == 1 || r.both {
			return true
		}
	}
	return false
}

func commandProgram(seg string) string {
	words := Words(blankRedirects(seg))
	words = skipAssign(words)
	if len(words) == 0 {
		return ""
	}
	return strings.TrimSuffix(strings.ToLower(baseName(words[0])), ".exe")
}

func skipAssign(words []string) []string {
	for len(words) > 0 && strings.Contains(words[0], "=") && !strings.HasPrefix(words[0], "-") {
		words = words[1:]
	}
	return words
}

func isCd(word string) bool {
	switch strings.ToLower(word) {
	case "cd", "chdir", "set-location", "sl":
		return true
	}
	return false
}

// leadingProgram is the first command word, skipping env assignments, without
// splitting the rest of the segment.
func leadingProgram(seg string) string {
	i := 0
	for i < len(seg) {
		for i < len(seg) && (seg[i] == ' ' || seg[i] == '\t') {
			i++
		}
		if i >= len(seg) {
			return ""
		}
		j := i
		quote := byte(0)
		for j < len(seg) {
			c := seg[j]
			if quote != 0 {
				if c == quote {
					quote = 0
				}
				j++
				continue
			}
			if c == '\'' || c == '"' {
				quote = c
				j++
				continue
			}
			if c == ' ' || c == '\t' || c == '\r' {
				break
			}
			j++
		}
		tok := unquote(seg[i:j])
		i = j
		if tok == "" {
			continue
		}
		if strings.Contains(tok, "=") && !strings.HasPrefix(tok, "-") {
			continue
		}
		return strings.TrimSuffix(strings.ToLower(baseName(tok)), ".exe")
	}
	return ""
}

func isSearchProgram(prog string) bool {
	switch prog {
	case "grep", "egrep", "fgrep", "rg", "ag", "ack", "findstr", "git", "select-string", "sls":
		return true
	}
	return false
}

// mayWrite is true when the segment can create or replace a file. Echo and
// other commands join this only when they redirect, so a long command that
// only prints is not split into words.
func mayWrite(seg, prog string) bool {
	switch prog {
	case "tee", "sed", "cp", "mv", "copy", "move",
		"copy-item", "move-item", "cpi", "mi",
		"set-content", "sc", "out-file", "add-content", "ac",
		"node", "nodejs", "bun", "deno", "python", "python3", "py",
		"patch":
		return true
	case "perl":
		return perlInPlace(Words(blankRedirects(seg)))
	case "awk":
		return awkInPlace(Words(blankRedirects(seg)))
	case "dd":
		return strings.Contains(seg, "of=")
	case "git":
		// A read such as git log must not be split into words. checkout,
		// restore and apply still are, so the paths they name can be seen.
		return !gitReadOnly(Words(blankRedirects(seg)))
	}
	if strings.Contains(seg, ">") || strings.Contains(seg, "<<") {
		return true
	}
	switch prog {
	case "echo", "printf", "write-output", "write-host":
		return false
	}
	return strings.Contains(seg, "WriteAll") || strings.Contains(seg, "AppendAll")
}

func baseName(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	if i := strings.LastIndex(p, "/"); i >= 0 {
		return p[i+1:]
	}
	return p
}

func blankRedirects(s string) string {
	var b strings.Builder
	quote := byte(0)
	escaped := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			b.WriteByte(c)
			escaped = false
			continue
		}
		if c == '\\' && quote != '\'' {
			escaped = true
			b.WriteByte(c)
			continue
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			b.WriteByte(c)
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			b.WriteByte(c)
			continue
		}
		if c != '>' {
			b.WriteByte(c)
			continue
		}
		trimmed := trimRedirectFD(b.String())
		b.Reset()
		b.WriteString(trimmed)
		b.WriteByte(' ')
		if i+1 < len(s) && s[i+1] == '>' {
			i++
		}
		// `>&1`, `>&-` and `>& file`: the target is a word like a file's.
		if i+1 < len(s) && s[i+1] == '&' {
			i++
		}
		for i+1 < len(s) && (s[i+1] == ' ' || s[i+1] == '\t') {
			i++
		}
		if i+1 >= len(s) {
			break
		}
		_, _, next := readShellWord(s, i+1)
		i = next - 1
	}
	return b.String()
}

// trimRedirectFD drops a descriptor glued to a redirect (`2>`, `&>`).
// `echo 2 > file` keeps the `2`: the space means it is an argument.
func trimRedirectFD(cur string) string {
	k := len(cur) - 1
	if k < 0 {
		return cur
	}
	saw := false
	if cur[k] == '&' || cur[k] == '*' {
		// `&>` in bash; `*>` is PowerShell's redirect of every stream.
		saw = true
		k--
	}
	for k >= 0 && cur[k] >= '0' && cur[k] <= '9' {
		saw = true
		k--
	}
	if !saw || (k >= 0 && isWord(cur[k])) {
		return cur
	}
	return cur[:k+1]
}

func echoText(seg string) (string, bool) {
	words := skipAssign(Words(blankRedirects(seg)))
	if len(words) == 0 || baseName(words[0]) != "echo" {
		return "", false
	}
	args := words[1:]
	nl := true
	if len(args) > 0 && (args[0] == "-n" || args[0] == "-NoNewline") {
		nl = false
		args = args[1:]
	}
	for _, a := range args {
		if strings.ContainsAny(a, "$`") || strings.Contains(a, "__HS_") || strings.Contains(a, "__DOC_") {
			return "", false
		}
	}
	text := strings.Join(args, " ")
	if nl {
		text += "\n"
	}
	return text, true
}

func programWrites(seg, cwd string, doc heredocDoc, hasDoc bool, heres []hereString) []Write {
	words := skipAssign(Words(blankRedirects(seg)))
	if len(words) == 0 {
		return nil
	}
	prog := strings.TrimSuffix(strings.ToLower(baseName(words[0])), ".exe")
	var out []Write
	switch prog {
	case "tee":
		appendR := false
		for _, w := range words[1:] {
			switch {
			case w == "-a" || w == "--append":
				appendR = true
			case strings.HasPrefix(w, "-"):
			case badPath(w):
			default:
				item := Write{Path: Resolve(cwd, w), Append: appendR}
				if hasDoc && doc.literal {
					item.Visible, item.Text = true, doc.body
				}
				out = append(out, item)
			}
		}
	case "sed":
		for _, file := range sedFiles(words) {
			if !badPath(file) {
				out = append(out, Write{Path: Resolve(cwd, file)})
			}
		}
	case "cp", "mv", "copy", "move":
		if dest, ok := copyDest(words); ok {
			out = append(out, Write{Path: Resolve(cwd, dest)})
		}
	case "perl":
		for _, file := range perlFiles(words) {
			if !badPath(file) && pathLikeFile(file) {
				out = append(out, Write{Path: Resolve(cwd, file)})
			}
		}
	case "awk":
		for _, file := range awkFiles(words) {
			if !badPath(file) && pathLikeFile(file) {
				out = append(out, Write{Path: Resolve(cwd, file)})
			}
		}
	case "dd":
		if dest, ok := ddOut(words); ok {
			out = append(out, Write{Path: Resolve(cwd, dest)})
		}
	case "git":
		out = append(out, gitWorktreeWrites(words, cwd)...)
	default:
		if item, ok := psCmdletWrite(words, cwd, heres); ok {
			out = append(out, item)
		}
		if item, ok := copyItemWrite(words, cwd); ok {
			out = append(out, item)
		}
	}
	out = append(out, scriptWrites(prog, words, cwd, doc, hasDoc)...)
	switch prog {
	case "echo", "printf", "write-output", "write-host":
	default:
		out = append(out, dotnetWrites(seg, cwd)...)
	}
	return out
}

func sedFiles(words []string) []string {
	inplace := false
	usedE := false
	var files []string
	sawScript := false
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "--":
			files = append(files, words[i+1:]...)
			return files
		case w == "-e" || w == "-f" || w == "--expression" || w == "--file":
			usedE = true
			inplace = inplace || false
			if i+1 < len(words) {
				i++
			}
		case w == "-i" || w == "--in-place" || strings.HasPrefix(w, "--in-place=") || strings.HasPrefix(w, "-i") && w != "-i":
			inplace = true
			if w == "-i" && i+1 < len(words) && !strings.HasPrefix(words[i+1], "-") && !strings.Contains(words[i+1], "/") && strings.Contains(words[i+1], ".") == false && len(words[i+1]) < 8 {
				// -i with a backup suffix is the next word only when it doesn't look like a script.
			}
		case strings.HasPrefix(w, "-"):
		default:
			if !usedE && !sawScript {
				sawScript = true
				continue
			}
			files = append(files, w)
		}
	}
	if !inplace {
		return nil
	}
	return files
}

func copyDest(words []string) (string, bool) {
	var args []string
	for _, w := range words[1:] {
		if w == "--" {
			continue
		}
		if strings.HasPrefix(w, "-") || strings.HasPrefix(w, "/") && len(w) == 2 {
			continue
		}
		args = append(args, w)
	}
	if len(args) < 2 {
		return "", false
	}
	dest := args[len(args)-1]
	if badPath(dest) || !oneFile(dest) {
		return "", false
	}
	return dest, true
}

func copyItemWrite(words []string, cwd string) (Write, bool) {
	prog := strings.ToLower(words[0])
	if prog != "copy-item" && prog != "move-item" && prog != "cpi" && prog != "mi" {
		return Write{}, false
	}
	var args []string
	dest := ""
	for i := 1; i < len(words); i++ {
		w := words[i]
		if strings.EqualFold(w, "-Destination") || strings.EqualFold(w, "-Dest") {
			if i+1 < len(words) {
				i++
				dest = words[i]
			}
			continue
		}
		if strings.HasPrefix(w, "-") {
			continue
		}
		args = append(args, w)
	}
	if dest == "" && len(args) >= 2 {
		dest = args[len(args)-1]
	}
	if dest == "" || badPath(dest) || !oneFile(dest) {
		return Write{}, false
	}
	return Write{Path: Resolve(cwd, dest)}, true
}

func psCmdletWrite(words []string, cwd string, heres []hereString) (Write, bool) {
	prog := strings.ToLower(words[0])
	appendR := false
	switch prog {
	case "add-content", "ac":
		appendR = true
	case "set-content", "sc", "out-file":
	default:
		return Write{}, false
	}
	path, value := "", ""
	pathSet, valueSet := false, false
	noNL := false
	valueLiteral := false
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch strings.ToLower(w) {
		case "-path", "-literalpath", "-filepath":
			if i+1 >= len(words) {
				return Write{}, false
			}
			i++
			path, pathSet = words[i], true
		case "-value", "-inputobject":
			if i+1 >= len(words) {
				return Write{}, false
			}
			i++
			value, valueSet = resolveHere(words[i], heres)
			valueLiteral = valueSet
			valueSet = true
		case "-append":
			appendR = true
		case "-nonewline":
			noNL = true
		case "-encoding", "-width", "-confirm", "-whatif", "-force", "-noclobber":
			if strings.EqualFold(w, "-encoding") || strings.EqualFold(w, "-width") {
				i++
			}
		default:
			if strings.HasPrefix(w, "-") {
				return Write{}, false
			}
			if !pathSet {
				path, pathSet = w, true
			}
		}
	}
	if !pathSet || badPath(path) {
		return Write{}, false
	}
	// sc and ac are Set-Content and Add-Content in PowerShell, and sc is also
	// the service tool. A path with no folder and no extension is that tool.
	if (prog == "sc" || prog == "ac") && !strings.ContainsAny(path, "/\\.") {
		return Write{}, false
	}
	item := Write{Path: Resolve(cwd, path), Append: appendR}
	if valueLiteral && !strings.ContainsAny(value, "$`") {
		item.Visible = true
		item.Text = value
		if !noNL && !strings.HasSuffix(value, "\n") {
			item.Text += "\n"
		}
	}
	return item, true
}

func resolveHere(word string, heres []hereString) (string, bool) {
	n, ok := hereIndex(word)
	if !ok {
		return word, !strings.ContainsAny(word, "$`")
	}
	if n < 0 || n >= len(heres) || !heres[n].literal {
		return "", false
	}
	return heres[n].body, true
}

func scriptWrites(prog string, words []string, cwd string, doc heredocDoc, hasDoc bool) []Write {
	lang := ""
	switch prog {
	case "node", "nodejs", "bun", "deno":
		lang = "js"
	case "python", "python3", "py":
		lang = "py"
	default:
		return nil
	}
	script := evalScript(words)
	if script == "" && hasDoc && doc.literal {
		script = doc.body
	}
	if script == "" {
		return nil
	}
	if lang == "js" {
		return jsWrites(script, cwd)
	}
	return pythonWrites(script, cwd)
}

func evalScript(words []string) string {
	for i, w := range words {
		if (w == "-e" || w == "--eval" || w == "-c" || w == "--command") && i+1 < len(words) {
			return words[i+1]
		}
	}
	return ""
}

// unknownCwd stands for a folder a `cd` moved to that MEX can't resolve.
// A relative path resolved against it keeps the mark and is dropped; it is
// deep enough that a few `..` can't climb out of it.
const (
	unknownCwdMark = "<unknown folder>"
	unknownCwd     = "/" + unknownCwdMark + "/1/2/3/4/5/6/7/8/9/10/11/12/13/14/15/16"
)

// cdTarget is the one folder a cd names, when MEX can resolve it.
func cdTarget(words []string) (string, bool) {
	target := ""
	for _, w := range words[1:] {
		switch {
		case strings.EqualFold(w, "-Path") || strings.EqualFold(w, "-LiteralPath") || strings.EqualFold(w, "/d"):
		case w == "--" || strings.HasPrefix(w, "-") && w != "-":
		case target != "":
			return "", false
		default:
			target = w
		}
	}
	if target == "" || badPath(target) {
		return "", false
	}
	return target, true
}

// badPath is a word that isn't a literal path: a variable, a glob, a home
// folder, or a PowerShell expression such as (Join-Path $dir 'x.log').
func badPath(p string) bool {
	if p == "" || p == "-" || strings.HasPrefix(p, "&") || strings.HasPrefix(p, "~") {
		return true
	}
	if strings.HasPrefix(p, "(") || strings.HasPrefix(p, "@(") || strings.HasPrefix(p, "[") || strings.HasPrefix(p, "{") {
		return true
	}
	if strings.ContainsAny(p, "*?$`\r\n") || strings.Contains(p, "__HS_") || strings.Contains(p, "__DOC_") {
		return true
	}
	return false
}

// scratchPath is a stand-in file a command writes on the way to the real
// one (`sed ... > area.tmp && cat area.tmp > area.ts`). It is not the edit.
// Scratch reports a stand-in file a command writes on the way to the real
// one. Callers that discover writes from git use the same list.
func Scratch(path string) bool { return scratchPath(path) }

func scratchPath(p string) bool {
	base := strings.ToLower(baseName(p))
	switch {
	case strings.HasSuffix(base, ".tmp"), strings.HasSuffix(base, ".temp"),
		strings.HasSuffix(base, ".bak"), strings.HasSuffix(base, ".swp"),
		strings.HasSuffix(base, ".orig"), strings.HasSuffix(base, "~"):
		return true
	}
	return false
}

func isNullTarget(p string) bool {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "", "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "nul", "null", "$null", "con", "conout$":
		return true
	}
	lower := strings.ToLower(p)
	return strings.HasPrefix(lower, "/dev/fd/") || strings.HasPrefix(p, "&")
}

func dotnetWrites(seg, cwd string) []Write {
	var out []Write
	for _, name := range []string{"WriteAllText", "AppendAllText", "WriteAllLines", "AppendAllLines"} {
		from := 0
		for {
			i := strings.Index(seg[from:], name+"(")
			if i < 0 {
				break
			}
			i += from
			if quotedAt(seg, i) {
				from = i + len(name)
				continue
			}
			args, next, ok := parenArgs(seg, i+len(name))
			from = next
			if !ok || len(args) == 0 {
				continue
			}
			path, pathOK := psArg(args[0])
			if !pathOK || badPath(path) {
				continue
			}
			item := Write{Path: Resolve(cwd, path), Append: strings.HasPrefix(name, "Append")}
			// WriteAllLines takes a list. The list is not the file body, so
			// the lines are read from the diff after the command runs.
			if len(args) > 1 && (name == "WriteAllText" || name == "AppendAllText") {
				if text, ok := psArg(args[1]); ok && !strings.ContainsAny(text, "$`") {
					item.Visible, item.Text = true, text
				}
			}
			out = append(out, item)
		}
	}
	return out
}

func quotedAt(s string, at int) bool {
	quote := byte(0)
	for i := 0; i < at && i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
		}
	}
	return quote != 0
}

func parenArgs(s string, open int) ([]string, int, bool) {
	if open >= len(s) || s[open] != '(' {
		return nil, open, false
	}
	var args []string
	var b strings.Builder
	depth := 0
	quote := byte(0)
	for i := open; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			b.WriteByte(c)
			if c == quote {
				quote = 0
			}
			continue
		}
		switch c {
		case '\'', '"':
			quote = c
			b.WriteByte(c)
		case '(':
			if depth > 0 {
				b.WriteByte(c)
			}
			depth++
		case ')':
			depth--
			if depth == 0 {
				if arg := strings.TrimSpace(b.String()); arg != "" {
					args = append(args, arg)
				}
				return args, i + 1, true
			}
			b.WriteByte(c)
		case ',':
			if depth == 1 {
				args = append(args, strings.TrimSpace(b.String()))
				b.Reset()
			} else {
				b.WriteByte(c)
			}
		default:
			b.WriteByte(c)
		}
	}
	return nil, len(s), false
}

func psArg(raw string) (string, bool) {
	if len(raw) >= 2 && raw[0] == '\'' && raw[len(raw)-1] == '\'' {
		return strings.ReplaceAll(raw[1:len(raw)-1], "''", "'"), true
	}
	if len(raw) >= 2 && raw[0] == '"' && raw[len(raw)-1] == '"' {
		inner := raw[1 : len(raw)-1]
		if strings.ContainsAny(inner, "$`") {
			return "", false
		}
		return inner, true
	}
	if strings.ContainsAny(raw, "$`") || strings.Contains(raw, " ") {
		return "", false
	}
	return raw, true
}

type jsArg struct {
	kind string // string, ident, other
	val  string
}

func jsWrites(script, cwd string) []Write {
	binds := map[string]string{}
	var out []Write
	for i := 0; i < len(script); {
		i = skipJS(script, i)
		if i >= len(script) {
			break
		}
		if script[i] == '\'' || script[i] == '"' || script[i] == '`' {
			_, next, ok := readJSString(script, i)
			if !ok {
				i++
				continue
			}
			i = next
			continue
		}
		if !isIdentStart(script[i]) {
			i++
			continue
		}
		start := i
		i++
		for i < len(script) && isIdentCont(script[i]) {
			i++
		}
		name := script[start:i]
		j := skipJS(script, i)
		if name == "const" || name == "let" || name == "var" {
			if j < len(script) && isIdentStart(script[j]) {
				id, next := readIdent(script, j)
				k := skipJS(script, next)
				if k < len(script) && script[k] == '=' {
					k = skipJS(script, k+1)
					if k < len(script) && (script[k] == '\'' || script[k] == '"' || script[k] == '`') {
						if text, after, ok := readJSString(script, k); ok {
							binds[id] = text
							i = after
							continue
						}
					}
				}
			}
		}
		if j < len(script) && script[j] == '(' && jsWriteName(name) {
			args, next, ok := readJSArgs(script, j)
			if ok {
				if item, good := jsWrite(name, args, binds, cwd); good {
					out = append(out, item)
				}
			}
			i = next
			continue
		}
	}
	return out
}

func jsWriteName(name string) bool {
	switch name {
	case "writeFileSync", "writeFile", "appendFileSync", "appendFile", "writeTextFile", "writeTextFileSync":
		return true
	}
	return false
}

func jsWrite(name string, args []jsArg, binds map[string]string, cwd string) (Write, bool) {
	if len(args) == 0 {
		return Write{}, false
	}
	path := ""
	switch args[0].kind {
	case "string":
		path = args[0].val
	case "ident":
		path = binds[args[0].val]
	}
	if path == "" || badPath(path) {
		return Write{}, false
	}
	item := Write{Path: Resolve(cwd, path), Append: strings.HasPrefix(name, "append")}
	if len(args) > 1 && args[1].kind == "string" {
		item.Visible, item.Text = true, args[1].val
	}
	return item, true
}

func readJSArgs(script string, open int) ([]jsArg, int, bool) {
	if open >= len(script) || script[open] != '(' {
		return nil, open, false
	}
	i := open + 1
	var args []jsArg
	for i < len(script) {
		i = skipJS(script, i)
		if i >= len(script) {
			return nil, i, false
		}
		switch script[i] {
		case ')':
			return args, i + 1, true
		case ',':
			i++
			continue
		}
		if script[i] == '\'' || script[i] == '"' || script[i] == '`' {
			text, next, ok := readJSString(script, i)
			if !ok {
				arg, next := readJSOther(script, i)
				args = append(args, jsArg{kind: "other", val: arg})
				i = next
				continue
			}
			args = append(args, jsArg{kind: "string", val: text})
			i = next
			continue
		}
		if isIdentStart(script[i]) {
			id, next := readIdent(script, i)
			k := skipJS(script, next)
			if k < len(script) && script[k] == '(' {
				arg, after := readJSOther(script, i)
				args = append(args, jsArg{kind: "other", val: arg})
				i = after
				continue
			}
			args = append(args, jsArg{kind: "ident", val: id})
			i = next
			continue
		}
		arg, next := readJSOther(script, i)
		args = append(args, jsArg{kind: "other", val: arg})
		i = next
	}
	return nil, i, false
}

func readJSOther(script string, i int) (string, int) {
	start := i
	depth := 0
	quote := byte(0)
	for i < len(script) {
		c := script[i]
		if quote != 0 {
			if c == '\\' && i+1 < len(script) {
				i += 2
				continue
			}
			if c == quote {
				quote = 0
			}
			i++
			continue
		}
		if c == '\'' || c == '"' || c == '`' {
			quote = c
			i++
			continue
		}
		if c == '(' || c == '[' || c == '{' {
			depth++
			i++
			continue
		}
		if c == ')' || c == ']' || c == '}' {
			if depth == 0 {
				break
			}
			depth--
			i++
			continue
		}
		if c == ',' && depth == 0 {
			break
		}
		i++
	}
	return script[start:i], i
}

func readJSString(s string, i int) (string, int, bool) {
	if i >= len(s) {
		return "", i, false
	}
	q := s[i]
	if q != '\'' && q != '"' && q != '`' {
		return "", i, false
	}
	var b strings.Builder
	i++
	for i < len(s) {
		c := s[i]
		if c == '\\' && i+1 < len(s) {
			switch s[i+1] {
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			default:
				b.WriteByte(s[i+1])
			}
			i += 2
			continue
		}
		if q == '`' && c == '$' && i+1 < len(s) && s[i+1] == '{' {
			return "", i, false
		}
		if c == q {
			return b.String(), i + 1, true
		}
		if c == '\n' && q != '`' {
			return "", i, false
		}
		b.WriteByte(c)
		i++
	}
	return "", len(s), false
}

func skipJS(s string, i int) int {
	for i < len(s) {
		switch s[i] {
		case ' ', '\t', '\r', '\n':
			i++
			continue
		}
		if strings.HasPrefix(s[i:], "//") {
			if n := strings.IndexByte(s[i:], '\n'); n >= 0 {
				i += n + 1
				continue
			}
			return len(s)
		}
		if strings.HasPrefix(s[i:], "/*") {
			if n := strings.Index(s[i+2:], "*/"); n >= 0 {
				i += n + 4
				continue
			}
			return len(s)
		}
		break
	}
	return i
}

func readIdent(s string, i int) (string, int) {
	start := i
	i++
	for i < len(s) && isIdentCont(s[i]) {
		i++
	}
	return s[start:i], i
}

func isIdentStart(c byte) bool {
	return c == '_' || c == '$' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func isIdentCont(c byte) bool {
	return isIdentStart(c) || c >= '0' && c <= '9'
}

func pythonWrites(script, cwd string) []Write {
	binds := map[string]string{}
	var out []Write
	for i := 0; i < len(script); {
		i = skipPy(script, i)
		if i >= len(script) {
			break
		}
		if script[i] == '\'' || script[i] == '"' || script[i] == '#' {
			if script[i] == '#' {
				if n := strings.IndexByte(script[i:], '\n'); n >= 0 {
					i += n + 1
					continue
				}
				break
			}
			_, next, ok := readPyString(script, i)
			if !ok {
				i++
				continue
			}
			i = next
			continue
		}
		if !isIdentStart(script[i]) || script[i] == '$' {
			i++
			continue
		}
		name, next := readIdent(script, i)
		j := skipPy(script, next)
		if j < len(script) && script[j] == '=' && (j+1 >= len(script) || script[j+1] != '=') {
			k := skipPy(script, j+1)
			if k < len(script) && (script[k] == '\'' || script[k] == '"') {
				if text, after, ok := readPyString(script, k); ok {
					binds[name] = text
					i = after
					continue
				}
			}
		}
		if name == "open" && j < len(script) && script[j] == '(' {
			args, after, ok := readPyArgs(script, j)
			if !ok {
				i = next
				continue
			}
			path := pyPath(args, binds)
			mode := "r"
			if len(args) > 1 && args[1].kind == "string" {
				mode = args[1].val
			}
			if path != "" && pyWritesMode(mode) {
				item := Write{Path: Resolve(cwd, path), Append: strings.Contains(mode, "a")}
				if text, ok := chainedWrite(script, after); ok {
					item.Visible, item.Text = true, text
				}
				out = append(out, item)
			}
			i = after
			continue
		}
		if (name == "write_text" || name == "write_bytes") && j < len(script) && script[j] == '(' {
			path := pathCallBefore(script, i, binds)
			args, after, ok := readPyArgs(script, j)
			if ok && path != "" {
				item := Write{Path: Resolve(cwd, path)}
				if len(args) > 0 && args[0].kind == "string" {
					item.Visible, item.Text = true, args[0].val
				}
				out = append(out, item)
			}
			i = after
			continue
		}
		i = next
	}
	return out
}

func pyPath(args []jsArg, binds map[string]string) string {
	if len(args) == 0 {
		return ""
	}
	switch args[0].kind {
	case "string":
		if badPath(args[0].val) {
			return ""
		}
		return args[0].val
	case "ident":
		if p := binds[args[0].val]; p != "" && !badPath(p) {
			return p
		}
	}
	return ""
}

func pyWritesMode(mode string) bool {
	return strings.ContainsAny(mode, "wax+")
}

func chainedWrite(script string, i int) (string, bool) {
	j := skipPy(script, i)
	if !strings.HasPrefix(script[j:], ".write(") {
		return "", false
	}
	args, _, ok := readPyArgs(script, j+len(".write"))
	if !ok || len(args) == 0 || args[0].kind != "string" {
		return "", false
	}
	return args[0].val, true
}

func pathCallBefore(script string, nameAt int, binds map[string]string) string {
	j := nameAt - 1
	for j >= 0 && (script[j] == ' ' || script[j] == '\t') {
		j--
	}
	if j < 0 || script[j] != '.' {
		return ""
	}
	k := j - 1
	for k >= 0 && (script[k] == ' ' || script[k] == '\t') {
		k--
	}
	if k < 0 || script[k] != ')' {
		return ""
	}
	depth := 0
	for k >= 0 {
		switch script[k] {
		case ')':
			depth++
		case '(':
			depth--
			if depth == 0 {
				head := strings.TrimRight(script[:k], " \t")
				if !strings.HasSuffix(head, "Path") {
					return ""
				}
				args, _, ok := readPyArgs(script, k)
				if !ok {
					return ""
				}
				return pyPath(args, binds)
			}
		}
		k--
	}
	return ""
}

func readPyArgs(script string, open int) ([]jsArg, int, bool) {
	return readJSArgs(script, open)
}

func readPyString(s string, i int) (string, int, bool) {
	if i+2 < len(s) && (strings.HasPrefix(s[i:], "'''") || strings.HasPrefix(s[i:], `"""`)) {
		q := s[i : i+3]
		end := strings.Index(s[i+3:], q)
		if end < 0 {
			return "", len(s), false
		}
		return s[i+3 : i+3+end], i + 3 + end + 3, true
	}
	return readJSString(s, i)
}

func skipPy(s string, i int) int {
	for i < len(s) {
		if s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n' {
			i++
			continue
		}
		if s[i] == '#' {
			if n := strings.IndexByte(s[i:], '\n'); n >= 0 {
				i += n + 1
				continue
			}
			return len(s)
		}
		break
	}
	return i
}

// searchFileReads is a search whose target is one file: the same evidence a
// Read of that file would be. A directory, a glob or a recursive search of
// the worktree is not.
func searchFileReads(command, cwd string) []Read {
	var out []Read
	for _, seg := range Segments(command) {
		prog := leadingProgram(seg)
		if !isCd(prog) && !isSearchProgram(prog) {
			continue
		}
		if stdoutRedirected(seg) || strings.Contains(seg, "$(") || strings.Contains(seg, "`") {
			continue
		}
		cleaned := blankRedirects(seg)
		words := Words(cleaned)
		if len(words) == 2 && isCd(words[0]) {
			// A variable or glob is the shell's own state; later paths stay
			// where the command started rather than under a made-up folder.
			if !badPath(words[1]) {
				cwd = Resolve(cwd, words[1])
			}
			continue
		}
		for _, p := range searchPaths(cleaned) {
			if !oneFile(p) {
				continue
			}
			out = append(out, Read{Path: Resolve(cwd, p)})
			if len(out) >= maxReads {
				return out
			}
		}
	}
	return out
}

func oneFile(p string) bool {
	if p == "" || p == "." || p == ".." || p == "-" || strings.HasSuffix(p, "/") || strings.HasSuffix(p, "\\") {
		return false
	}
	if strings.ContainsAny(p, "*?[]$`") || strings.Contains(p, "://") {
		return false
	}
	if strings.Contains(p, ":") && !(len(p) >= 3 && p[1] == ':' && (p[2] == '/' || p[2] == '\\')) {
		return false
	}
	base := baseName(p)
	return strings.Contains(base, ".") && !strings.HasPrefix(base, ".")
}

func searchPaths(segment string) []string {
	words := Words(segment)
	if len(words) == 0 {
		return nil
	}
	prog := strings.TrimSuffix(strings.ToLower(baseName(words[0])), ".exe")
	args := words[1:]
	switch prog {
	case "grep", "egrep", "fgrep", "rg", "ag", "ack":
		return unixSearchPaths(args)
	case "findstr":
		return findstrPaths(args)
	case "git":
		return gitGrepPaths(args)
	default:
		if psSearchProgram().MatchString(words[0]) {
			return psSearchPaths(args)
		}
	}
	return nil
}

func unixSearchPaths(args []string) []string {
	var paths []string
	sawPattern := false
	filesOnly := false
	for i := 0; i < len(args); i++ {
		w := args[i]
		switch {
		case w == "--":
			rest := args[i+1:]
			if !sawPattern && len(rest) > 0 {
				rest = rest[1:]
			}
			return append(paths, rest...)
		case w == "--files" || w == "-l" || w == "--files-with-matches":
			filesOnly = true
		case w == "-e" || w == "--regexp":
			if i+1 < len(args) {
				i++
				sawPattern = true
			}
		case strings.HasPrefix(w, "--regexp="):
			sawPattern = true
		case takesValue().MatchString(w):
			i++
		case strings.HasPrefix(w, "-"):
		default:
			if !sawPattern {
				sawPattern = true
				continue
			}
			paths = append(paths, w)
		}
	}
	if filesOnly && !sawPattern {
		return nil
	}
	return paths
}

func findstrPaths(args []string) []string {
	var paths []string
	sawPattern := false
	for _, w := range args {
		if strings.HasPrefix(w, "/") || strings.HasPrefix(w, "-") {
			continue
		}
		if !sawPattern {
			sawPattern = true
			continue
		}
		paths = append(paths, w)
	}
	return paths
}

func gitGrepPaths(args []string) []string {
	for i := 0; i < len(args); i++ {
		w := args[i]
		if w == "-C" || w == "-c" || w == "--git-dir" || w == "--work-tree" {
			i++
			continue
		}
		if strings.HasPrefix(w, "-") {
			continue
		}
		if w != "grep" {
			return nil
		}
		return unixSearchPaths(args[i+1:])
	}
	return nil
}

func psSearchPaths(args []string) []string {
	var paths []string
	for i := 0; i < len(args); i++ {
		w := args[i]
		if strings.EqualFold(w, "-Path") || strings.EqualFold(w, "-LiteralPath") {
			if i+1 < len(args) {
				i++
				paths = append(paths, args[i])
			}
		}
	}
	return paths
}

func dedupeReads(in []Read) []Read {
	seen := map[string]bool{}
	var out []Read
	for _, r := range in {
		if r.Path == "" || seen[r.Path] {
			continue
		}
		seen[r.Path] = true
		out = append(out, r)
		if len(out) >= maxReads {
			break
		}
	}
	return out
}

func psLiteralPath(p string) bool {
	return p != "" && !strings.ContainsAny(p, "*?[]$`") && !strings.HasPrefix(p, "~") && !strings.Contains(p, "__HS_") && !strings.Contains(p, "__DOC_")
}
