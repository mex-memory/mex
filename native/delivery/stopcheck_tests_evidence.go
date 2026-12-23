package delivery

import (
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
	"unicode"

	"github.com/mex-memory/mex/native/graph"
)

var testEvidence = sync.OnceValue(func() struct {
	js, py, goTest, assertion *regexp.Regexp
} {
	return struct {
		js, py, goTest, assertion *regexp.Regexp
	}{
		js:        regexp.MustCompile(`^\s*(?:(?:Deno\.)?test|it)(?:\.(?:only|concurrent))?\s*\(\s*['"\x60]([^'"\x60]+)['"\x60]\s*,`),
		py:        regexp.MustCompile(`^\s*(?:async\s+)?def\s+(test_[\w]+)\s*\(`),
		goTest:    regexp.MustCompile(`^func\s+(Test[^a-z\W]\w*)\s*\(`),
		assertion: regexp.MustCompile(`^\s*(?:(?:await\s+)?expect\s*\(\s*|assert\s+|(?:self\.)?assert(?:\.\w+|[A-Z]\w*)\s*\(\s*)(?:await\s+)?(?:[\w$]+\.)?([\w$]+)\s*\(`),
	}
})

// directTests requires both a runner's test filename and proof from the
// calling case. Graph edges alone also include fixtures, setup and helpers.
func directTests(view graph.View, symbols []graph.Symbol) (files, names []string) {
	for _, def := range symbols {
		tests, err := view.R.Tests(def.ID)
		if err != nil {
			return nil, nil
		}
		tests, _ = graph.KeepTests(tests, def.Name, view.R, view.Files, view.Src)
		best := 0
		var preferred []string
		for _, test := range tests {
			if test.Reach != graph.Direct || !targetsDefinition(view, test, def.Name) {
				continue
			}
			rank := testFilePreference(test.Test.Path, def)
			if rank > best {
				best, preferred = rank, nil
			}
			if rank == best && !contains(preferred, test.Test.Path) {
				preferred = append(preferred, test.Test.Path)
			}
		}
		if len(preferred) > 0 && !contains(names, def.Name) {
			names = append(names, def.Name)
		}
		for _, file := range preferred {
			if !contains(files, file) {
				files = append(files, file)
			}
		}
	}
	sort.Strings(files)
	return files, names
}

func targetsDefinition(view graph.View, link graph.TestLink, name string) bool {
	file := link.Test.Path
	base := strings.ToLower(path.Base(file))
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	rules := testEvidence()
	lines := view.Src(file)
	if link.Test.Start < 1 || link.Line < link.Test.Start || link.Line > len(lines) || link.Line > link.Test.End {
		return false
	}
	line := lines[link.Line-1]
	var header *regexp.Regexp
	switch ext {
	case ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs":
		if !strings.HasSuffix(stem, ".test") && !strings.HasSuffix(stem, ".spec") &&
			!strings.HasSuffix(stem, ".e2e-spec") && !strings.HasSuffix(stem, ".e2e") &&
			!strings.Contains("/"+file, "/__tests__/") {
			return false
		}
		if !graph.Anonymous(link.Test) {
			return false
		}
		header = rules.js
	case ".py":
		if !strings.HasPrefix(stem, "test_") && !strings.HasSuffix(stem, "_test") {
			return false
		}
		header = rules.py
	case ".go":
		if !strings.HasSuffix(stem, "_test") {
			return false
		}
		header = rules.goTest
	case ".cs", ".rs":
		return namesTarget(link.Test.Name, name) && invokes(line, name) &&
			attributedTest(lines, link.Test.Start-1, ext)
	default:
		return false
	}
	match := header.FindStringSubmatch(lines[link.Test.Start-1])
	if len(match) == 0 {
		return false
	}
	assertion := rules.assertion.FindStringSubmatch(line)
	if len(assertion) > 0 && assertion[1] == name {
		return true
	}
	// A target named by the case still needs a live invocation. A relocated
	// edge can otherwise land on an import, string or comment.
	return namesTarget(match[1], name) && invokes(line, name)
}

func attributedTest(lines []string, start int, ext string) bool {
	for i := start; i >= max(0, start-5); i-- {
		line := strings.TrimSpace(lines[i])
		if ext == ".rs" && (line == "#[test]" || line == "#[tokio::test]" || line == "#[async_std::test]") {
			return true
		}
		if ext == ".cs" {
			for _, attribute := range []string{"Fact", "Theory", "Test", "TestCase", "TestMethod", "DataTestMethod"} {
				if strings.HasPrefix(line, "["+attribute+"]") || strings.HasPrefix(line, "["+attribute+"(") {
					return true
				}
			}
		}
		if i < start && line != "" && !strings.HasPrefix(line, "[") && !strings.HasPrefix(line, "#[") {
			break
		}
	}
	return false
}

func invokes(line, name string) bool {
	at := strings.Index(line, name)
	for at >= 0 {
		before := strings.TrimSpace(line[:at])
		after := strings.TrimLeft(line[at+len(name):], " \t")
		if !strings.HasPrefix(before, "//") && !strings.HasPrefix(before, "#") &&
			!strings.HasPrefix(before, "*") && !strings.ContainsAny(before, "'\"`") &&
			(at == 0 || !identifierRune(rune(line[at-1]))) && strings.HasPrefix(after, "(") {
			return true
		}
		next := strings.Index(line[at+len(name):], name)
		if next < 0 {
			break
		}
		at += len(name) + next
	}
	return false
}

func identifierRune(r rune) bool {
	return r == '_' || r == '$' || unicode.IsLetter(r) || unicode.IsDigit(r)
}

func nameWords(name string) string {
	var words strings.Builder
	var prev rune
	for _, r := range name {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			words.WriteByte(' ')
		} else {
			if unicode.IsUpper(r) && unicode.IsLower(prev) {
				words.WriteByte(' ')
			}
			words.WriteRune(unicode.ToLower(r))
		}
		prev = r
	}
	return strings.Join(strings.Fields(words.String()), " ")
}

func namesTarget(label, target string) bool {
	label, target = nameWords(label), nameWords(target)
	// capfirst and cap_first are both used in case titles.
	return target != "" && (strings.Contains(" "+label+" ", " "+target+" ") ||
		strings.Contains(" "+label+" ", " "+strings.ReplaceAll(target, " ", "")+" "))
}

func testFilePreference(file string, def graph.Symbol) int {
	stem := strings.TrimSuffix(path.Base(file), path.Ext(file))
	stem = strings.TrimPrefix(stem, "test_")
	for _, suffix := range []string{".test", ".spec", ".e2e-spec", ".e2e", "_test"} {
		stem = strings.TrimSuffix(stem, suffix)
	}
	compact := func(name string) string { return strings.ReplaceAll(nameWords(name), " ", "") }
	if compact(stem) == compact(def.Name) {
		return 3
	}
	if compact(stem) == compact(strings.TrimSuffix(path.Base(def.Path), path.Ext(def.Path))) {
		return 2
	}
	return 1
}

// stopDefinitionEnd is a narrow fallback when the index dropped an edited
// definition. The broader graph relocation window is useful for finding
// references, but can overlap an entirely different definition.
func stopDefinitionEnd(lines []string, symbol graph.Symbol) (int, bool) {
	signature := lines[symbol.Start-1]
	line := strings.TrimSpace(signature)
	baseIndent := len(signature) - len(strings.TrimLeft(signature, " \t"))
	if path.Ext(symbol.Path) == ".py" {
		if !strings.HasPrefix(line, "def "+symbol.Name+"(") && !strings.HasPrefix(line, "async def "+symbol.Name+"(") {
			return 0, false
		}
		if !strings.HasSuffix(line, ":") {
			return symbol.Start, true
		}
		end := symbol.Start
		for i := symbol.Start; i < len(lines); i++ {
			trimmed := strings.TrimSpace(lines[i])
			if trimmed == "" || strings.HasPrefix(trimmed, "#") {
				continue
			}
			if len(lines[i])-len(strings.TrimLeft(lines[i], " \t")) <= baseIndent {
				break
			}
			end = i + 1
		}
		return end, true
	}
	extension := path.Ext(symbol.Path)
	languageDeclaration := extension == ".rs" && strings.Contains(line, "fn "+symbol.Name+"(") ||
		extension == ".cs" && invokes(line, symbol.Name)
	if !languageDeclaration && !strings.Contains(line, "function "+symbol.Name+"(") &&
		!strings.Contains(line, "func "+symbol.Name+"(") &&
		!strings.HasPrefix(line, symbol.Name+"(") &&
		!strings.HasPrefix(line, "const "+symbol.Name+" ") &&
		!strings.HasPrefix(line, "export const "+symbol.Name+" ") {
		return 0, false
	}
	firstBody := symbol.Start
	open := strings.HasSuffix(line, "{")
	if extension == ".cs" && symbol.Start < len(lines) && strings.TrimSpace(lines[symbol.Start]) == "{" {
		open = true
		firstBody++
	}
	if open {
		for i := firstBody; i < len(lines); i++ {
			trimmed := strings.TrimSpace(lines[i])
			if trimmed == "" {
				continue
			}
			if len(lines[i])-len(strings.TrimLeft(lines[i], " \t")) <= baseIndent {
				if trimmed == "}" || trimmed == "};" {
					return i + 1, true
				}
				break
			}
		}
	}
	return symbol.Start, true
}
