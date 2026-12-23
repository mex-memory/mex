package check

import (
	"path"
	"strings"
)

// A workspace can ship without its source: the folder is a link into a
// submodule or a private checkout that most people don't have. Its scripts
// then skip their work and still succeed. This file recognizes a missing
// source tree and a small Node wrapper that does nothing without one. Nothing
// is run, and anything not fully understood counts as real work.

// maxWrapperBytes bounds the wrapper read on the hook path.
const maxWrapperBytes = 16 << 10

// sourceTree reports a folder that holds checked-in code. An install or a
// build creates folders such as node_modules and dist, so their absence says
// nothing about whether a command is right.
func sourceTree(at string) bool {
	switch path.Base(at) {
	case "src", "source", "test", "tests", "spec", "specs", "__tests__":
	default:
		return false
	}
	for _, part := range strings.Split(at, "/") {
		switch part {
		case "node_modules", "dist", "build", "out", "target", "coverage":
			return false
		}
	}
	return true
}

// linkText reports a source tree that Git wrote as a text file because the
// checkout has no symbolic links. The file is the link's target with no line
// ending. The path exists, but there is no source behind it. The target is
// never opened: the command can't use it through a text file either way.
func (ev *Evaluator) linkText(at string) bool {
	if !sourceTree(at) {
		return false
	}
	text := ev.smallFile(at, 1024)
	if !strings.Contains(text, "/") || text[0] == '/' || strings.HasSuffix(text, "/") {
		return false
	}
	return strings.IndexFunc(text, func(r rune) bool { return r <= ' ' || strings.ContainsRune("\"'`$;&|<>()*?:\\\x7f\ufffd", r) }) < 0
}

// smallFile returns a file's text, or "" when it is absent or over the limit.
// It leaves the evaluator's cache alone, since delivery counts those files
// against its own budget.
func (ev *Evaluator) smallFile(at string, limit int) string {
	read, cached := ev.files.cache[at]
	if !cached {
		if ev.files.root == nil || !safeRelative(at) || ev.overdue() {
			return ""
		}
		info, err := ev.files.root.Stat(at)
		if err != nil || !info.Mode().IsRegular() || info.Size() > int64(limit) {
			return ""
		}
		read = ev.files.load(at)
	}
	if read.err != nil || len(read.data) > limit {
		return ""
	}
	return string(read.data)
}

// wrapperNeeds returns the source tree a `node file.mjs` script tests for when
// that tree is missing and the wrapper does nothing without it.
func (ev *Evaluator) wrapperNeeds(script, folder string) string {
	words := strings.Fields(script)
	if len(words) != 2 || words[0] != "node" {
		return ""
	}
	file, ok := literalPath(folder, words[1])
	if !ok {
		return ""
	}
	switch path.Ext(file) {
	case ".js", ".mjs", ".cjs":
	default:
		return ""
	}
	text := ev.smallFile(file, maxWrapperBytes)
	if !strings.Contains(text, "existsSync") {
		return ""
	}
	tokens, ok := jsTokens(text)
	if !ok {
		return ""
	}
	w := wrapper{ev: ev, tokens: tokens, file: file, cwd: folder, names: map[string]jsValue{}}
	return w.needs()
}

// ── Tokens ──

type jsToken struct {
	kind byte // 'w' word, 's' plain string, 'x' other constant, 't' template with code, 'p' punctuation
	text string
	line bool // first on its line
}

// jsTokens splits the small part of JavaScript these wrappers use. A regular
// expression or a division can't be told apart without a full parser, so a
// file with either one is refused.
func jsTokens(src string) ([]jsToken, bool) {
	src = strings.TrimPrefix(src, "\ufeff")
	if strings.HasPrefix(src, "#!") {
		_, src, _ = strings.Cut(src, "\n")
	}
	var out []jsToken
	line := true
	add := func(kind byte, text string) {
		out = append(out, jsToken{kind, text, line})
		line = false
	}
	for i := 0; i < len(src); {
		c := src[i]
		switch {
		case c == '\n':
			line = true
			i++
		case c == ' ' || c == '\t' || c == '\r':
			i++
		case strings.HasPrefix(src[i:], "//"):
			end := strings.IndexByte(src[i:], '\n')
			if end < 0 {
				return out, true
			}
			i += end
		case strings.HasPrefix(src[i:], "/*"):
			end := strings.Index(src[i+2:], "*/")
			if end < 0 {
				return nil, false
			}
			line = line || strings.Contains(src[i+2:i+2+end], "\n")
			i += end + 4
		case c == '"' || c == '\'' || c == '`':
			if c == '`' && len(out) > 0 {
				// A tag before a template is a call.
				if last := out[len(out)-1]; last.kind == 'w' && last.text != "return" || last.text == ")" || last.text == "]" {
					return nil, false
				}
			}
			kind, size := jsString(src[i:])
			if size == 0 {
				return nil, false
			}
			add(kind, src[i+1:i+size-1])
			i += size
		case wordByte(c):
			end := i + 1
			for end < len(src) && wordByte(src[end]) {
				end++
			}
			kind := byte('w')
			if c >= '0' && c <= '9' {
				kind = 'x'
			}
			add(kind, src[i:end])
			i = end
		case strings.IndexByte("(){}[];,.=!<>+-*%&|?:", c) >= 0:
			add('p', src[i:i+1])
			i++
		default:
			return nil, false
		}
	}
	return out, true
}

func wordByte(c byte) bool {
	return c == '_' || c == '$' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// jsString measures the string or template at the start of src. Size 0 means
// it isn't closed, or nests code too deep to follow.
func jsString(src string) (kind byte, size int) {
	quote := src[0]
	kind = 's'
	for i := 1; i < len(src); i++ {
		switch c := src[i]; {
		case c == quote:
			return kind, i + 1
		case c == '\\':
			i++
			if kind == 's' {
				kind = 'x'
			}
		case c == '\n' && quote != '`':
			return 0, 0
		case c == '$' && quote == '`' && i+1 < len(src) && src[i+1] == '{':
			kind = 't'
			end := strings.IndexAny(src[i+2:], "}{`'\"/")
			if end < 0 || src[i+2+end] != '}' {
				return 0, 0
			}
			i += 2 + end
		}
	}
	return 0, 0
}

// ── Wrapper ──

// jsValue is what is known about an expression that has no effect. Paths are
// relative to the checkout, though the wrapper sees absolute ones.
type jsValue struct {
	kind byte // 0 unknown, 's' string, 'p' path, 'l' file URL string, 'u' file URL object, 'e' path exists, 'a' path is absent, 'm' module, 'f' module function, 'o' anything else
	text string
}

type wrapper struct {
	ev        *Evaluator
	tokens    []jsToken
	at        int
	file, cwd string
	names     map[string]jsValue
}

func (w *wrapper) peek() jsToken {
	if w.at < len(w.tokens) {
		return w.tokens[w.at]
	}
	return jsToken{}
}

func (w *wrapper) next() jsToken {
	t := w.peek()
	w.at++
	return t
}

// take consumes the given words and punctuation, or nothing.
func (w *wrapper) take(texts ...string) bool {
	if w.at+len(texts) > len(w.tokens) {
		return false
	}
	for i, text := range texts {
		if t := w.tokens[w.at+i]; t.text != text || t.kind != 'w' && t.kind != 'p' {
			return false
		}
	}
	w.at += len(texts)
	return true
}

// skip passes over one bracketed group without looking inside.
func (w *wrapper) skip(open string) bool {
	if t := w.peek(); t.kind != 'p' || t.text != open {
		return false
	}
	for depth := 0; w.at < len(w.tokens); {
		t := w.next()
		if t.kind != 'p' {
			continue
		}
		switch t.text {
		case "(", "[", "{":
			depth++
		case ")", "]", "}":
			if depth--; depth == 0 {
				return true
			}
		}
	}
	return false
}

// ends accepts the end of a statement. Without a semicolon the next line must
// start with a word, since a bracket or an operator would continue this one.
func (w *wrapper) ends() bool {
	if w.at >= len(w.tokens) || w.take(";") {
		return true
	}
	t := w.peek()
	return t.kind == 'p' && t.text == "}" || t.line && t.kind == 'w' && t.text != "in" && t.text != "instanceof"
}

// needs reads the top level of the file. Imports, constants and definitions do
// nothing by themselves. A test for a missing source tree skips its block. Any
// other statement may be work, so the wrapper is left alone.
func (w *wrapper) needs() string {
	missing := ""
	for w.at < len(w.tokens) {
		if w.take(";") {
			continue
		}
		t := w.peek()
		if t.kind == 's' { // "use strict"
			w.at++
			if !w.ends() {
				return ""
			}
			continue
		}
		if t.kind != 'w' {
			return ""
		}
		ok := false
		switch t.text {
		case "import":
			w.at++
			ok = w.imports()
		case "const", "let", "var":
			w.at++
			ok = w.declares()
		case "async", "function":
			w.take("async")
			if w.take("function") {
				w.take("*")
				ok = w.bind(w.next(), jsValue{kind: 'o'}) && w.skip("(") && w.skip("{")
			}
		case "class":
			w.at++
			ok = w.class()
		case "if":
			w.at++
			at, exits, quiet := w.branches()
			if !quiet {
				return ""
			}
			if missing == "" {
				missing = at
			}
			if exits {
				return w.unreached(missing)
			}
			ok = true
		case "console":
			_, ok = w.quiet()
		}
		if !ok {
			return ""
		}
	}
	return missing
}

// unreached is called after the wrapper exits. Only an import below that point
// still runs, because imports run first.
func (w *wrapper) unreached(missing string) string {
	for w.at < len(w.tokens) {
		if t := w.next(); t.kind != 'w' || t.text != "import" && t.text != "export" {
			continue
		}
		if after := w.peek(); after.kind != 'p' || after.text != "(" && after.text != "." {
			return ""
		}
	}
	return missing
}

// branches reads an if statement after its keyword, with the tested path
// missing. The branch that runs must only print or exit.
func (w *wrapper) branches() (at string, exits, ok bool) {
	if !w.take("(") {
		return "", false, false
	}
	test := w.value()
	if !w.take(")") || test.kind != 'e' && test.kind != 'a' || !sourceTree(test.text) ||
		strings.ContainsAny(test.text, "`\r\n") || !w.ev.unavailable("e", test.text) {
		return "", false, false
	}
	runs := test.kind == 'a'
	exits, ok = w.branch(runs)
	if ok && w.take("else") {
		var other bool
		other, ok = w.branch(!runs)
		exits = exits || other
	}
	return test.text, exits, ok
}

func (w *wrapper) branch(runs bool) (exits, ok bool) {
	block := w.peek().kind == 'p' && w.peek().text == "{"
	switch {
	case !runs && block:
		return false, w.skip("{")
	case !runs:
		return false, w.skipStatement()
	case !block:
		return w.quiet()
	}
	w.at++
	for !w.take("}") {
		if w.take(";") {
			continue
		}
		if exits { // nothing may follow an exit in the same block
			return false, false
		}
		if exits, ok = w.quiet(); !ok {
			return false, false
		}
	}
	return exits, true
}

// skipStatement passes over a one-line statement without braces.
func (w *wrapper) skipStatement() bool {
	switch w.peek().text {
	case "if", "for", "while", "do", "try", "switch", "with", "function", "class":
		return false
	}
	for first := true; w.at < len(w.tokens); first = false {
		t := w.peek()
		if t.line && !first {
			return false
		}
		if t.kind == 'p' {
			switch t.text {
			case ";":
				w.at++
				return true
			case "(", "[", "{":
				if !w.skip(t.text) {
					return false
				}
				continue
			case ")", "]", "}":
				return false
			}
		}
		w.at++
	}
	return false
}

// quiet reads one statement that only prints or stops the wrapper.
func (w *wrapper) quiet() (exits, ok bool) {
	switch {
	case w.take("return"): // the top level of a CommonJS file
		return true, w.ends()
	case w.take("process", ".", "exit", "("):
		if w.peek().kind == 'x' {
			w.at++
		}
		return true, w.take(")") && w.ends()
	case w.take("console", "."):
		switch w.next().text {
		case "log", "info", "warn", "error":
		default:
			return false, false
		}
		if !w.take("(") {
			return false, false
		}
		for !w.take(")") {
			if w.value().kind == 0 {
				return false, false
			}
			if t := w.peek(); t.kind != 'p' || t.text != ")" && t.text != "," && t.text != "+" {
				return false, false
			} else if t.text != ")" {
				w.at++
			}
		}
		return false, w.ends()
	}
	return false, false
}

// bind names a value. The globals this reader relies on can't be replaced.
func (w *wrapper) bind(name jsToken, value jsValue) bool {
	if name.kind != 'w' || value.kind == 0 {
		return false
	}
	switch name.text {
	case "console", "process":
		if value != (jsValue{'m', name.text}) {
			return false
		}
	case "URL":
		if value != (jsValue{'f', "url.URL"}) {
			return false
		}
	case "require", "__dirname", "__filename":
		// ES modules often define the last two themselves.
		if name.text == "require" || value.kind != 'p' {
			return false
		}
	}
	w.names[name.text] = value
	return true
}

// module accepts an installed or built-in package. A file of the repository
// can do its work while it is being imported.
func module(t jsToken) (string, bool) {
	if t.kind != 's' || t.text == "" || strings.ContainsAny(t.text[:1], "./#") {
		return "", false
	}
	name := strings.TrimPrefix(t.text, "node:")
	return name, !strings.Contains(name, ":")
}

func exported(module, name string) jsValue {
	if name == "default" {
		return jsValue{'m', module}
	}
	return jsValue{'f', module + "." + name}
}

func (w *wrapper) imports() bool {
	type binding struct {
		local jsToken
		name  string
	}
	var bindings []binding
	for !w.take("from") {
		switch t := w.next(); {
		case t.kind == 'w':
			bindings = append(bindings, binding{t, "default"})
		case t.kind == 'p' && t.text == "*" && w.take("as"):
			bindings = append(bindings, binding{w.next(), "default"})
		case t.kind == 'p' && t.text == "{":
			for !w.take("}") {
				name := w.next()
				local := name
				if w.take("as") {
					local = w.next()
				}
				bindings = append(bindings, binding{local, name.text})
				if !w.take(",") && w.peek().text != "}" {
					return false
				}
			}
		default:
			return false
		}
		if !w.take(",") && w.peek().text != "from" {
			return false
		}
	}
	from, ok := module(w.next())
	if !ok || len(bindings) == 0 {
		return false
	}
	for _, b := range bindings {
		if !w.bind(b.local, exported(from, b.name)) {
			return false
		}
	}
	return w.ends()
}

func (w *wrapper) declares() bool {
	if !w.take("{") {
		name := w.next()
		return w.take("=") && w.bind(name, w.initial()) && w.ends()
	}
	names := map[jsToken]string{}
	for !w.take("}") {
		name := w.next()
		local := name
		if w.take(":") {
			local = w.next()
		}
		names[local] = name.text
		if !w.take(",") && w.peek().text != "}" {
			return false
		}
	}
	if !w.take("=") {
		return false
	}
	from := w.value()
	if from.kind != 'm' {
		return false
	}
	for local, name := range names {
		if !w.bind(local, jsValue{'f', from.text + "." + name}) {
			return false
		}
	}
	return w.ends()
}

// initial reads a variable's value: a function, a plain list or object, or an
// expression that value understands.
func (w *wrapper) initial() jsValue {
	start := w.at
	w.take("async")
	if w.take("function") {
		w.take("*")
		if w.peek().kind == 'w' {
			w.at++
		}
		if w.skip("(") && w.skip("{") {
			return jsValue{kind: 'o'}
		}
		return jsValue{}
	}
	if w.skip("(") && w.take("=", ">") && w.skip("{") {
		return jsValue{kind: 'o'}
	}
	w.at = start
	if open := w.peek(); open.kind == 'p' && (open.text == "{" || open.text == "[") {
		if !w.skip(open.text) {
			return jsValue{}
		}
		for _, t := range w.tokens[start:w.at] {
			// A call, a construction or code in a template may do anything.
			if t.kind == 't' || t.kind == 'p' && t.text == "(" || t.kind == 'w' && (t.text == "new" || t.text == "await") {
				return jsValue{}
			}
		}
		return jsValue{kind: 'o'}
	}
	return w.value()
}

// class accepts a definition whose members run only once it is used. Static
// members and computed names run right away.
func (w *wrapper) class() bool {
	if !w.bind(w.next(), jsValue{kind: 'o'}) {
		return false
	}
	if w.take("extends") && w.next().kind != 'w' {
		return false
	}
	start := w.at
	if !w.skip("{") {
		return false
	}
	depth := 0
	for _, t := range w.tokens[start:w.at] {
		if t.kind == 'w' && t.text == "static" {
			return false
		}
		if t.kind != 'p' {
			continue
		}
		switch t.text {
		case "[":
			if depth == 1 {
				return false
			}
			depth++
		case "(", "{":
			depth++
		case ")", "]", "}":
			depth--
		}
	}
	return true
}

// value reads an expression with no effect. Kind 0 means it isn't one.
func (w *wrapper) value() jsValue {
	if w.take("!") {
		switch v := w.value(); v.kind {
		case 'e':
			return jsValue{'a', v.text}
		case 'a':
			return jsValue{'e', v.text}
		}
		return jsValue{}
	}
	if w.take("(") {
		if v := w.value(); w.take(")") {
			return v
		}
		return jsValue{}
	}
	t := w.next()
	switch t.kind {
	case 's':
		return jsValue{'s', t.text}
	case 'x':
		return jsValue{kind: 'o'}
	case 'w':
	default:
		return jsValue{}
	}
	if v, known := w.names[t.text]; known && t.text != "process" && t.text != "URL" {
		return w.uses(v)
	}
	switch t.text {
	case "true", "false", "null", "undefined":
		return jsValue{kind: 'o'}
	case "__filename":
		return jsValue{'p', w.file}
	case "__dirname":
		return jsValue{'p', path.Dir(w.file)}
	case "process":
		if w.take(".", "cwd", "(", ")") {
			return jsValue{'p', w.cwd}
		}
	case "import":
		switch {
		case w.take(".", "meta", ".", "url"):
			return jsValue{'l', w.file}
		case w.take(".", "meta", ".", "filename"):
			return jsValue{'p', w.file}
		case w.take(".", "meta", ".", "dirname"):
			return jsValue{'p', path.Dir(w.file)}
		}
	case "new":
		if !w.take("URL", "(") {
			return jsValue{}
		}
		args, ok := w.arguments()
		if !ok || len(args) != 2 || args[0].kind != 's' || args[1].kind != 'l' || strings.ContainsAny(args[0].text, "%?#") {
			return jsValue{}
		}
		if at, ok := from(path.Dir(args[1].text), args[0]); ok {
			return jsValue{'u', at}
		}
	case "require":
		if w.take("(") {
			if name, ok := module(w.next()); ok && w.take(")") {
				return w.uses(jsValue{'m', name})
			}
		}
	}
	return jsValue{}
}

// uses follows a known name through one member and one call.
func (w *wrapper) uses(v jsValue) jsValue {
	if v.kind == 'm' && w.take(".") {
		v = exported(v.text, w.next().text)
	}
	if !w.take("(") {
		return v
	}
	args, ok := w.arguments()
	if !ok || v.kind != 'f' {
		return jsValue{}
	}
	return w.call(v.text, args)
}

// arguments reads a call's arguments after the opening bracket.
func (w *wrapper) arguments() (args []jsValue, ok bool) {
	for !w.take(")") {
		v := w.value()
		if v.kind == 0 || !w.take(",") && w.peek().text != ")" {
			return nil, false
		}
		args = append(args, v)
	}
	return args, true
}

func (w *wrapper) call(name string, args []jsValue) jsValue {
	if len(args) == 0 {
		return jsValue{}
	}
	first := args[0]
	switch name {
	case "fs.existsSync":
		if len(args) != 1 {
			return jsValue{}
		}
		if first.kind == 'u' {
			return jsValue{'e', first.text}
		}
		if at, ok := from(w.cwd, first); ok {
			return jsValue{'e', at}
		}
	case "url.fileURLToPath":
		if first.kind == 'l' || first.kind == 'u' {
			return jsValue{'p', first.text}
		}
	case "path.dirname":
		if first.kind == 'p' && first.text != "." {
			return jsValue{'p', path.Dir(first.text)}
		}
	case "path.join", "path.resolve":
		at, kind := w.cwd, byte('p')
		if name == "path.join" && first.kind == 's' {
			at, kind = ".", 's' // still relative to wherever it is used
		}
		for i, arg := range args {
			if name == "path.join" && i > 0 && arg.kind != 's' {
				return jsValue{}
			}
			var ok bool
			if at, ok = from(at, arg); !ok {
				return jsValue{}
			}
		}
		return jsValue{kind, at}
	}
	return jsValue{}
}

// from resolves a path against a folder of the checkout and stays inside it.
func from(base string, v jsValue) (string, bool) {
	switch v.kind {
	case 'p':
		return v.text, true
	case 's':
		if strings.HasPrefix(v.text, "/") || strings.ContainsAny(v.text, ":\\") {
			return "", false
		}
		at := path.Join(base, v.text)
		return at, at != ".." && !strings.HasPrefix(at, "../")
	}
	return "", false
}
