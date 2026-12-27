package delivery

import (
	"strings"

	"github.com/mex-memory/mex/native/capture"
)

func init() {
	capture.CommandParts = continuityParts
}

// checkNames are the script and make-target names a recipe treats as the
// repo's full check, not one purpose. `check-types` is not in the set.
var checkNames = map[string]bool{
	"check": true, "checks": true, "verify": true, "ci": true, "validate": true,
	"precheck": true, "pre-commit": true, "precommit": true, "all": true,
}

// continuityParts is the parts of a command whose exit is this one.
// A failing `&&` chain, a pipe, a subshell, or mixed separators hide which
// part failed or passed, so they name nothing. A `;` chain's exit is the
// last part's. An `&&` success means every part passed.
func continuityParts(checkout, command string, exit int) []capture.NamedCommand {
	op, parts, clean := splitShell(command)
	if !clean || len(parts) == 0 {
		return nil
	}
	named := parts
	switch {
	case len(parts) == 1:
	case op == "&&" && exit == 0:
	case op == ";":
		named = parts[len(parts)-1:]
	default:
		return nil
	}
	out := make([]capture.NamedCommand, 0, len(named))
	for _, part := range named {
		key, worth := segmentKind(checkout, part)
		text := strings.TrimSpace(part)
		if text == "" {
			continue
		}
		out = append(out, capture.NamedCommand{Text: text, Key: key, Worth: worth && key != ""})
	}
	return out
}

// segmentKind is a test, check, build, or package script, using the same
// recognition as the test check and the recipe match. Anything else,
// including a read or a search, is not worth repeating.
func segmentKind(checkout, segment string) (key string, worth bool) {
	words := unwrapRunners(commandWords(segment))
	if len(words) == 0 || isEcho(words[0]) {
		return "", false
	}
	if key, ok := packageKey(checkout, words); ok {
		return narrowed(key, words), true
	}
	if key, ok := commandKindKey(words); ok {
		return narrowed(key, words), true
	}
	cover := (*scriptCover)(nil)
	if checkout != "" {
		cover = newScriptCover(checkout)
	}
	if commandCoversTests(segment, cover) {
		norm := normalizeCommand(segment)
		if len(norm) == 0 {
			return "", false
		}
		return "run\x00" + strings.Join(norm, "\x00"), true
	}
	return "", false
}

func narrowed(key string, words []string) string {
	if commandNarrowed(words) {
		return key + "\x00narrow"
	}
	return key
}

// packageKey is the package script a command runs. `npm test` and
// `npm run test` are the same script; the manager is not part of the key,
// because a recipe matches either. A workspace or filter is, because two
// packages are not the same script.
func packageKey(checkout string, words []string) (string, bool) {
	_, script := scriptOfCover(words)
	if script == "" || strings.HasPrefix(script, "-") {
		return "", false
	}
	if !explicitRun(words) && !scriptAlias(script) && !scriptDefined(checkout, words, script) {
		return "", false
	}
	scope := ""
	if value, _, ok := selector(words); ok {
		scope = value
	}
	return "pm\x00" + scope + "\x00" + script, true
}

// scriptAlias is the test script a package manager runs without `run`.
// Those are the names the suite check already accepts before it reads a manifest.
func scriptAlias(script string) bool {
	return script == "test" || script == "tests"
}

func explicitRun(words []string) bool {
	if len(words) < 2 {
		return false
	}
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "--":
			return false
		case scriptFlagValues[w]:
			i++
		case strings.HasPrefix(w, "-"):
		case w == "workspace" && baseName(words[0]) == "yarn":
			i++
		default:
			return w == "run" || w == "run-script"
		}
	}
	return false
}

func scriptDefined(checkout string, words []string, script string) bool {
	if checkout == "" || script == "" {
		return false
	}
	cover := newScriptCover(checkout)
	dir := scriptWorkspace(words)
	if !cover.manifestExists(dir) {
		return false
	}
	_, ok := cover.scriptsOf(dir)[script]
	return ok
}

// commandKindKey is a test runner, a check, or a build that is not a package script.
func commandKindKey(words []string) (string, bool) {
	b := baseName(words[0])
	switch b {
	case "go", "richgo":
		if len(words) > 1 && words[1] == "test" && directTestRunner(words) {
			return "go test", true
		}
		if b == "go" && len(words) > 1 && words[1] == "build" {
			return "go build", true
		}
	case "cargo":
		switch cargoSub(words) {
		case "test":
			if directTestRunner(words) {
				return "cargo test", true
			}
		case "nextest":
			if directTestRunner(words) {
				return "cargo nextest", true
			}
		case "build":
			return "cargo build", true
		case "check":
			return "cargo check", true
		}
	case "make", "gmake":
		target := makeTarget(words)
		if target == "" {
			return "", false
		}
		if checkNames[target] || target == "build" || target == "compile" || target == "test" || target == "tests" {
			return "make\x00" + target, true
		}
	case "just", "task":
		target := firstPlain(words[1:])
		if target == "" {
			return "", false
		}
		if checkNames[target] || target == "build" || target == "compile" || target == "test" || target == "tests" {
			return b + "\x00" + target, true
		}
	case "dotnet":
		if len(words) > 1 && words[1] == "build" {
			return "dotnet build", true
		}
		if len(words) > 1 && words[1] == "test" && directTestRunner(words) {
			return "dotnet test", true
		}
	case "tsc":
		if wordsContain(words, "-b") || wordsContain(words, "--build") {
			return "tsc build", true
		}
		return "tsc", true
	case "gradle", "gradlew", "mvn", "mvnw":
		if !directTestRunner(words) {
			return "", false
		}
		task := firstPlain(words[1:])
		if task == "" {
			return b, true
		}
		return b + "\x00" + task, true
	}
	if !directTestRunner(words) {
		return "", false
	}
	if pythonTool(b) {
		for i, w := range words {
			if w == "-m" && i+1 < len(words) {
				return "python\x00" + words[i+1], true
			}
		}
	}
	return "runner\x00" + b, true
}

// splitShell splits a command on && or on ; and newlines, and only when
// every separator is the same kind. A pipe, ||, a background &, a subshell,
// or command substitution cannot be named.
func splitShell(command string) (op string, parts []string, clean bool) {
	if strings.TrimSpace(command) == "" {
		return "", nil, false
	}
	var b strings.Builder
	quote := byte(0)
	flush := func() bool {
		s := strings.TrimSpace(b.String())
		b.Reset()
		if s == "" {
			return false
		}
		parts = append(parts, s)
		return true
	}
	for i := 0; i < len(command); i++ {
		c := command[i]
		if c == '\r' {
			continue
		}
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
		case '`', '(', ')':
			return "", nil, false
		case '$':
			if i+1 < len(command) && command[i+1] == '(' {
				return "", nil, false
			}
			b.WriteByte(c)
		case '|':
			return "", nil, false
		case '&':
			if i+1 < len(command) && command[i+1] == '&' {
				if op == ";" || !flush() {
					return "", nil, false
				}
				op = "&&"
				i++
				continue
			}
			// `2>&1` is a redirect, not a background command.
			if b.Len() > 0 && b.String()[b.Len()-1] == '>' {
				b.WriteByte(c)
				continue
			}
			return "", nil, false
		case ';', '\n':
			if op == "&&" || !flush() {
				return "", nil, false
			}
			op = ";"
		default:
			b.WriteByte(c)
		}
	}
	if quote != 0 {
		return "", nil, false
	}
	flush()
	if len(parts) == 0 {
		return "", nil, false
	}
	return op, parts, true
}
