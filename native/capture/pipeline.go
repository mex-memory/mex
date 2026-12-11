package capture

import (
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/mex-memory/mex/native/internal/shellparse"
)

// A pipeline's exit status is its last stage's: `npm test 2>&1 | tail -30`
// exits 0 when the tests fail. The journal must not record that as a pass.
// When every stage after the first only passes text through, the runner's
// own summary at the end of the output says how the command ended; anything
// else is unknown. `set -o pipefail` in the command makes the code trustworthy.

// summaryBytes bounds the output read for a runner summary.
const summaryBytes = 8 << 10

var passThrough = map[string]bool{
	"tail": true, "head": true, "grep": true, "egrep": true, "fgrep": true, "cat": true, "tee": true, "less": true, "more": true,
	"sort": true, "uniq": true, "wc": true, "select-object": true, "select": true, "select-string": true, "sls": true,
	"out-string": true, "ft": true, "fl": true,
}

// lastPipeline returns the stages of the command's last list element (split
// at ;, &&, || and newlines, outside quotes).
func lastPipeline(command string) (stages []string) {
	var quote byte
	escaped := false
	stageStart := 0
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
		switch {
		case c == '\'' || c == '"':
			quote = c
		case c == ';' || c == '\n':
			stages, stageStart = nil, i+1
		case (c == '&' || c == '|') && i+1 < len(command) && command[i+1] == c:
			stages, stageStart = nil, i+2
			i++
		case c == '|':
			stages = append(stages, strings.TrimSpace(command[stageStart:i]))
			stageStart = i + 1
			if i+1 < len(command) && command[i+1] == '&' { // bash `|&`
				stageStart, i = i+2, i+1
			}
		}
	}
	return append(stages, strings.TrimSpace(command[stageStart:]))
}

var pipefailRE = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`\bset\s+(?:-[a-zA-Z]*o\s+|-o\s+)pipefail\b|\bpipefail\b`)
})

// PipelineExit corrects a shell command's reported exit code for a pipeline:
// piped is true when the code came from the output's runner summary (or is
// unknown) rather than from the shell.
func PipelineExit(command, output string, code *int) (exit *int, piped bool) {
	stages := lastPipeline(command)
	if len(stages) < 2 || pipefailRE().MatchString(command) {
		return code, false
	}
	for _, s := range stages[1:] {
		f := strings.Fields(s)
		if len(f) == 0 {
			return nil, true
		}
		name := strings.TrimSuffix(strings.ToLower(f[0]), ".exe")
		if !passThrough[name] && !strings.HasPrefix(name, "format-") {
			return nil, true
		}
	}
	return runnerSummary(output), true
}

// summaryParts records a verdict only where a reporter or a lifecycle header
// identifies its source. An unlabelled summary from two possible sources
// says nothing about which check failed.
func summaryParts(command, output string) []int {
	if output == "" {
		return nil
	}
	parts := shellparse.OrderedParts(command)
	if len(parts) == 0 || parts[0].Text == shellparse.TruncatedPart {
		return nil
	}
	type source struct {
		part           int
		family, script string
	}
	var candidates []source
	for i, part := range parts {
		text := shellparse.WithoutRedirects(part.Text)
		words := shellparse.InvocationWords(part.Text)
		if len(words) == 0 || strings.HasPrefix(text, "#") || shellparse.ProvenReadOnly(text) {
			continue
		}
		program := programBase(words[0])
		if passThrough[program] || strings.HasPrefix(program, "format-") || !summaryCandidate(program, text) {
			continue
		}
		for len(words) > 1 && (programBase(words[0]) == "npx" || programBase(words[0]) == "command") {
			words = words[1:]
		}
		family, script := summaryFamily(words)
		candidates = append(candidates, source{i + 1, family, script})
	}
	if len(candidates) == 0 {
		return nil
	}
	if len(candidates) == 1 {
		if verdict := runnerSummary(output); verdict != nil {
			return []int{signedPart(candidates[0].part, *verdict != 0)}
		}
		return nil
	}
	if len(output) > summaryBytes {
		_, output, _ = strings.Cut(output[len(output)-summaryBytes:], "\n")
	}
	// npm gives its script a banner on stdout. Treat it as a boundary only
	// for serial npm scripts with distinct labels. Otherwise a direct or
	// concurrent runner could have printed inside that same block.
	scripts := make(map[string]int)
	for _, c := range candidates {
		if c.script == "" || scripts[c.script] != 0 {
			scripts = nil
			break
		}
		scripts[c.script] = c.part
	}
	for _, p := range parts {
		if p.Pipeline() || p.Before == "&" {
			scripts = nil
			break
		}
	}
	verdicts := make(map[int]bool)
	save := func(part int, failed bool) {
		if part != 0 {
			verdicts[part] = verdicts[part] || failed
		}
	}
	if scripts != nil {
		part := 0
		lastPart := 0
		start := 0
		labelled := make(map[int]bool)
		for offset := 0; offset < len(output); {
			line, _, newline := strings.Cut(output[offset:], "\n")
			fields := strings.Fields(line)
			if len(fields) == 3 && fields[0] == ">" && strings.LastIndex(fields[1], "@") > 0 {
				if verdict := runnerSummary(output[start:offset]); verdict != nil && part != 0 {
					labelled[part] = *verdict != 0
				}
				part = scripts[fields[2]]
				if part != 0 {
					if part <= lastPart {
						// A nested script can emit the same banner as a later
						// top-level command. The blocks then have no unique owner.
						labelled = nil
						break
					}
					lastPart = part
				}
				start = offset + len(line) + 1
			}
			if !newline {
				break
			}
			offset += len(line) + 1
		}
		if labelled != nil && start <= len(output) {
			if verdict := runnerSummary(output[start:]); verdict != nil {
				save(part, *verdict != 0)
			}
		}
		for part, failed := range labelled {
			save(part, failed)
		}
	}
	for _, family := range []string{"npm", "node", "js-test", "pytest", "go", "cargo", "tsc", "eslint"} {
		part := 0
		for _, c := range candidates {
			if c.family != "" && c.family != family && !(c.family == "npm" && family != "npm") {
				continue
			}
			if part != 0 {
				part = 0
				break
			}
			part = c.part
		}
		if part != 0 {
			if verdict := runnerSummaryFor(output, family); verdict != nil {
				save(part, *verdict != 0)
			}
		}
	}
	var out []int
	for _, c := range candidates {
		if failed, known := verdicts[c.part]; known {
			out = append(out, signedPart(c.part, failed))
		}
	}
	return out
}

func signedPart(part int, failed bool) int {
	if failed {
		return -part
	}
	return part
}

func summaryFamily(words []string) (family, script string) {
	switch program := programBase(words[0]); program {
	case "npm":
		return "npm", npmLifecycleName(words[1:])
	case "vitest", "jest":
		return "js-test", ""
	case "py.test", "pytest":
		return "pytest", ""
	case "tsc", "eslint":
		return program, ""
	case "go", "cargo":
		if len(words) > 1 && words[1] == "test" {
			return program, ""
		}
	case "node", "nodejs", "python", "python3", "py":
		for _, word := range words[1:] {
			switch programBase(word) {
			case "--test":
				return "node", ""
			case "vitest", "vitest.mjs", "jest", "jest.js":
				return "js-test", ""
			case "pytest":
				return "pytest", ""
			}
		}
	}
	return "", ""
}

func npmLifecycleName(args []string) string {
	run := false
	for len(args) > 0 {
		arg := args[0]
		args = args[1:]
		switch {
		case arg == "-w" || arg == "--workspace" || arg == "--prefix":
			if len(args) == 0 {
				return ""
			}
			args = args[1:]
		case strings.HasPrefix(arg, "--workspace=") || strings.HasPrefix(arg, "--prefix="):
		case !run && (arg == "run" || arg == "run-script"):
			run = true
		case arg == "test" || run && !strings.HasPrefix(arg, "-"):
			return arg
		default:
			return ""
		}
	}
	return ""
}

// summaryCandidate reports a part that can print a runner summary. File tools
// and interpreters running an ordinary script cannot; an interpreter whose
// words name a runner can.
func summaryCandidate(program, text string) bool {
	switch program {
	case "cd", "true", "false", "set", "sed", "set-content", "add-content",
		"cp", "mv", "rm", "mkdir", "touch", "chmod", "git", "copy", "move", "del":
		return false
	case "node", "nodejs", "bun", "deno", "python", "python3", "py", "ruby", "perl", "php":
		return summarySource(text)
	}
	return true
}

func summarySource(text string) bool {
	if shellparse.CheckLike(text) {
		return true
	}
	for _, w := range strings.Fields(shellparse.WithoutRedirects(text)) {
		switch programBase(w) {
		case "pytest", "py.test", "phpunit", "rspec", "gotestsum", "vitest", "jest", "mocha", "richgo":
			return true
		}
	}
	return false
}

func programBase(w string) string {
	w = strings.ReplaceAll(w, "\\", "/")
	if i := strings.LastIndex(w, "/"); i >= 0 {
		w = w[i+1:]
	}
	return strings.TrimSuffix(strings.ToLower(w), ".exe")
}

type summary struct {
	family  string
	re      *regexp.Regexp
	verdict func(m []string) (failed, known bool)
}

func always(failed bool) func([]string) (bool, bool) {
	return func([]string) (bool, bool) { return failed, true }
}

// summaries are anchored lines that known runners print last.
var summaries = sync.OnceValue(func() []summary {
	return []summary{
		// npm: a failing script prints `npm ERR!` (npm 6-9) or `npm error` (npm 10+), ELIFECYCLE included.
		{"npm", regexp.MustCompile(`(?m)^npm (?:ERR!|error) `), always(true)},
		// node --test's spec reporter lists failed tests (`✖ name (4ms)`) after its
		// summary, so that list is often all `| tail` keeps of a failing run.
		{"node", regexp.MustCompile(`(?m)^✖ failing tests:\s*$`), always(true)},
		{"node", regexp.MustCompile(`(?m)^\s*✖ .+ \(\d[\d.]*m?s\)\s*$`), always(true)},
		// node --test: TAP `# fail N`, spec `ℹ fail N`.
		{"node", regexp.MustCompile(`(?m)^(?:#|ℹ) fail (\d+)\s*$`), func(m []string) (bool, bool) { n, err := strconv.Atoi(m[1]); return n > 0, err == nil }},
		// vitest `Test Files  1 failed | 2 passed`, `Tests  3 passed`; jest `Tests:       1 failed, 2 passed, 3 total`.
		{"js-test", regexp.MustCompile(`(?m)^\s*(?:Test Files|Test Suites|Tests):?\s+(\d+ (?:failed|passed|skipped|todo)[^\n]*)$`), func(m []string) (bool, bool) {
			return strings.Contains(m[1], "failed"), strings.Contains(m[1], "failed") || strings.Contains(m[1], "passed")
		}},
		// pytest: `==== 1 failed, 2 passed in 0.12s ====`.
		{"pytest", regexp.MustCompile(`(?m)^=+ ([^=\n]*\bin [\d.]+s[^=\n]*) =+\s*$`), func(m []string) (bool, bool) {
			failed := strings.Contains(m[1], " failed") || strings.Contains(m[1], " error")
			return failed, failed || strings.Contains(m[1], " passed")
		}},
		// go test.
		{"go", regexp.MustCompile(`(?m)^(?:FAIL|--- FAIL:)[\s]`), always(true)},
		{"go", regexp.MustCompile(`(?m)^FAIL$`), always(true)},
		{"go", regexp.MustCompile(`(?m)^ok\s+\S+\s+(?:[\d.]+s|\(cached\))`), always(false)},
		// cargo test.
		{"cargo", regexp.MustCompile(`(?m)^test result: (ok|FAILED)\.`), func(m []string) (bool, bool) { return m[1] == "FAILED", true }},
		// tsc and eslint.
		{"tsc", regexp.MustCompile(`(?m)error TS\d+:`), always(true)},
		{"eslint", regexp.MustCompile(`(?m)^✖ \d+ problems?\b`), always(true)},
	}
})

// runnerSummary reads the last summary line a known runner printed: the last
// one wins, so `a | tail; b | tail` is judged by b. None found: unknown.
func runnerSummary(output string) *int {
	return runnerSummaryFor(output, "")
}

func runnerSummaryFor(output, family string) *int {
	if len(output) > summaryBytes {
		output = output[len(output)-summaryBytes:]
	}
	best, verdict := -1, false
	for _, s := range summaries() {
		if family != "" && family != s.family {
			continue
		}
		for _, idx := range s.re.FindAllStringSubmatchIndex(output, -1) {
			if idx[0] < best {
				continue
			}
			m := make([]string, len(idx)/2)
			for k := range m {
				if idx[2*k] >= 0 {
					m[k] = output[idx[2*k]:idx[2*k+1]]
				}
			}
			if failed, known := s.verdict(m); known {
				best, verdict = idx[0], failed
			}
		}
	}
	if best < 0 {
		return nil
	}
	code := 0
	if verdict {
		code = 1
	}
	return &code
}
