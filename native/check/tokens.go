package check

import (
	"path"
	"strings"
)

// A small tolerant tokenizer for the languages the file index parses. It
// is enough to compare code ignoring layout and comments, and to read a
// literal value; it is not a parser.

type tokenKind int

const (
	tIdent tokenKind = iota
	tNumber
	tString
	tPunct
	tRegex
)

type token struct {
	kind tokenKind
	text string // for strings: the unquoted body as written
	line int    // 1-based
}

type language int

const (
	langOther language = iota
	langJS             // TypeScript, JavaScript
	langPython
	langCLike // Rust, C#, Go: // and /* */ comments
)

func languageOf(name string) language {
	switch strings.ToLower(path.Ext(name)) {
	case ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs":
		return langJS
	case ".py", ".pyi":
		return langPython
	case ".rs", ".cs", ".go", ".java", ".kt", ".swift", ".c", ".h", ".cpp", ".hpp":
		return langCLike
	}
	return langOther
}

func isIdentStart(c byte) bool {
	return c == '_' || c == '$' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c >= 0x80
}

func isIdentPart(c byte) bool { return isIdentStart(c) || (c >= '0' && c <= '9') }

// tokenize splits source into tokens, dropping whitespace and comments.
func tokenize(src []byte, lang language) []token {
	var out []token
	line := 1
	n := len(src)
	expr := true
	holdUntil := 0
	var prev token
	hasPrev := false
	var parenStmt, braceBlock []bool
	emit := func(tok token) {
		out = append(out, tok)
		if lang != langJS {
			return
		}
		old, had := prev, hasPrev
		prev, hasPrev = tok, true
		if holdUntil > 0 {
			return
		}
		switch tok.kind {
		case tIdent:
			expr = jsExprKeyword(tok.text)
		case tNumber, tString, tRegex:
			expr = false
		case tPunct:
			switch tok.text {
			case "(":
				parenStmt = append(parenStmt, jsControlParen(old, had))
				expr = true
			case ")":
				stmt := false
				if n := len(parenStmt); n > 0 {
					stmt = parenStmt[n-1]
					parenStmt = parenStmt[:n-1]
				}
				expr = stmt
			case "{":
				braceBlock = append(braceBlock, !jsObjectBefore(old, had))
				expr = true
			case "}":
				block := true
				if n := len(braceBlock); n > 0 {
					block = braceBlock[n-1]
					braceBlock = braceBlock[:n-1]
				}
				expr = block
			default:
				expr = jsPunctBeforeExpr(tok.text[0])
			}
		}
	}
	for i := 0; i < n; {
		if holdUntil > 0 && i >= holdUntil {
			holdUntil = 0
			expr = false
		}
		c := src[i]
		switch {
		case c == '\n':
			line++
			i++
		case c == ' ' || c == '\t' || c == '\r' || c == '\f' || c == '\v':
			i++
		case lang != langPython && c == '/' && i+1 < n && src[i+1] == '/':
			for i < n && src[i] != '\n' {
				i++
			}
		case lang != langPython && c == '/' && i+1 < n && src[i+1] == '*':
			i += 2
			for i < n && !(src[i] == '*' && i+1 < n && src[i+1] == '/') {
				if src[i] == '\n' {
					line++
				}
				i++
			}
			i += 2
		case lang == langPython && c == '#':
			for i < n && src[i] != '\n' {
				i++
			}
		case c == '"' || c == '\'' || c == '`':
			start := line
			quote := string(c)
			if lang == langPython && i+2 < n && src[i+1] == c && src[i+2] == c {
				quote = strings.Repeat(string(c), 3)
			}
			if lang == langCLike && c == '\'' && !charLiteral(src, i) {
				// A Rust lifetime or label: keep it as punctuation and an ident.
				emit(token{tPunct, "'", line})
				i++
				continue
			}
			j := i + len(quote)
			var body strings.Builder
			for j < n && !strings.HasPrefix(string(src[j:min(n, j+len(quote))]), quote) {
				if src[j] == '\\' && j+1 < n {
					body.WriteByte(src[j])
					body.WriteByte(src[j+1])
					j += 2
					continue
				}
				if src[j] == '\n' {
					line++
					if len(quote) == 1 && c != '`' {
						break
					}
				}
				body.WriteByte(src[j])
				j++
			}
			emit(token{tString, body.String(), start})
			i = min(n, j+len(quote))
		case c >= '0' && c <= '9' || (c == '.' && i+1 < n && src[i+1] >= '0' && src[i+1] <= '9'):
			j := i
			for j < n && (isIdentPart(src[j]) || src[j] == '.' || ((src[j] == '+' || src[j] == '-') && (src[j-1] == 'e' || src[j-1] == 'E'))) {
				j++
			}
			emit(token{tNumber, string(src[i:j]), line})
			i = j
		case isIdentStart(c):
			j := i
			for j < n && isIdentPart(src[j]) {
				j++
			}
			emit(token{tIdent, string(src[i:j]), line})
			i = j
		case lang == langJS && holdUntil == 0 && c == '/' && expr:
			if end, swallow, ok := jsRegexEnd(src, i); ok {
				if swallow {
					emit(token{tRegex, string(src[i:end]), line})
					i = end
					expr = false
					continue
				}
				holdUntil = end
			}
			emit(token{tPunct, "/", line})
			i++
			if holdUntil == 0 {
				expr = true
			}
		default:
			if lang == langJS && (c == '+' || c == '-') && i+1 < n && src[i+1] == c {
				was := expr
				emit(token{tPunct, string(c), line})
				emit(token{tPunct, string(c), line})
				i += 2
				expr = was
				continue
			}
			emit(token{tPunct, string(c), line})
			i++
		}
	}
	return out
}

// jsRegexEnd finds a JS/TS regex that starts at open. swallow is true when a
// body slash would have been read as the start of // or /*.
func jsRegexEnd(src []byte, open int) (end int, swallow bool, ok bool) {
	i, n := open+1, len(src)
	inClass, atClassStart, escaped := false, false, false
	for i < n {
		c := src[i]
		if c == '\n' || c == '\r' {
			return 0, false, false
		}
		if escaped {
			if c == '/' && i+1 < n && (src[i+1] == '/' || src[i+1] == '*') {
				swallow = true
			}
			escaped, atClassStart = false, false
			i++
			continue
		}
		switch c {
		case '\\':
			escaped, atClassStart = true, false
			i++
		case '[':
			if !inClass {
				inClass, atClassStart = true, true
			} else {
				atClassStart = false
			}
			i++
		case '^':
			if atClassStart {
				i++
				continue
			}
			atClassStart = false
			i++
		case ']':
			if inClass && !atClassStart {
				inClass = false
			}
			atClassStart = false
			i++
		case '/':
			if !inClass {
				return i + 1, swallow, true
			}
			if i+1 < n && (src[i+1] == '/' || src[i+1] == '*') {
				swallow = true
			}
			atClassStart = false
			i++
		default:
			atClassStart = false
			i++
		}
	}
	return 0, false, false
}

func jsExprKeyword(s string) bool {
	switch s {
	case "await", "case", "default", "delete", "do", "else", "in", "instanceof", "of", "return", "throw", "typeof", "void", "yield":
		return true
	}
	return false
}

func jsPunctBeforeExpr(c byte) bool {
	switch c {
	case '(', '[', '{', ',', ';', ':', '?', '=', '<', '>', '+', '-', '*', '%', '!', '~', '&', '|', '^', '/':
		return true
	}
	return false
}

func jsControlParen(prev token, ok bool) bool {
	if !ok || prev.kind != tIdent {
		return false
	}
	switch prev.text {
	case "await", "catch", "for", "if", "switch", "while", "with":
		return true
	}
	return false
}

func jsObjectBefore(prev token, ok bool) bool {
	if !ok {
		return false
	}
	if prev.kind == tPunct && len(prev.text) == 1 {
		switch prev.text[0] {
		case '=', '(', '[', ',', ':', '?', '+', '-', '*', '%', '!', '~', '&', '|', '^', '<':
			return true
		}
		return false
	}
	if prev.kind != tIdent {
		return false
	}
	switch prev.text {
	case "await", "case", "default", "delete", "in", "instanceof", "of", "return", "throw", "typeof", "void", "yield":
		return true
	}
	return false
}

// charLiteral reports whether a quote at i starts a character literal like
// 'a' or '\n' rather than a Rust lifetime.
func charLiteral(src []byte, i int) bool {
	if i+2 < len(src) && src[i+1] == '\\' {
		return true
	}
	return i+2 < len(src) && src[i+2] == '\''
}

// unquote turns a string token's body into its value for the common escapes.
func unquote(body string) string {
	if !strings.Contains(body, "\\") {
		return body
	}
	var b strings.Builder
	for i := 0; i < len(body); i++ {
		if body[i] != '\\' || i+1 == len(body) {
			b.WriteByte(body[i])
			continue
		}
		i++
		switch body[i] {
		case 'n':
			b.WriteByte('\n')
		case 't':
			b.WriteByte('\t')
		case 'r':
			b.WriteByte('\r')
		default:
			b.WriteByte(body[i])
		}
	}
	return b.String()
}
