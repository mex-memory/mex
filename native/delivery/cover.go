package delivery

import (
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

// invokedTest is a test-runner flag written into a script. The hyphen after
// `--test` keeps `--test-reporter` and `--test-name-pattern` from matching.
var invokedTest = regexp.MustCompile(`(?:^|[^A-Za-z0-9_])--test(?:[^A-Za-z0-9_-]|$)`)

// scriptCover reads a few files in one stop to see whether a command already
// ran the tests. It never runs a command, and it ignores command output:
// agents trim that.
type scriptCover struct {
	checkout string
	scripts  map[string]map[string]string
	files    map[string]string
	memo     map[string]coverMemo
	notTests map[string]bool
	ws       []string
	wsListed bool
	reads    int
}

// coverMemo remembers a file or script already read. done is false while the
// read is in progress, so a cycle stops instead of following itself.
type coverMemo struct {
	done   bool
	covers bool
}

func newScriptCover(checkout string) *scriptCover {
	return &scriptCover{
		checkout: checkout,
		scripts:  map[string]map[string]string{},
		files:    map[string]string{},
		memo:     map[string]coverMemo{},
		notTests: map[string]bool{},
	}
}

// commandCoversTests reports a command that already ran this checkout's tests.
// A runner counts only as the command. A package script, Makefile target, or
// script file counts when its body runs one, within a few reads. A lint-only
// check does not, and neither does a script named test whose body only lints.
func commandCoversTests(segment string, c *scriptCover) bool {
	words := unwrapRunners(commandWords(segment))
	if len(words) == 0 || isEcho(words[0]) {
		return false
	}
	if directTestRunner(words) {
		return !commandNarrowed(words)
	}
	if c == nil || c.checkout == "" {
		return suiteFallback(words)
	}
	_, script := scriptOfCover(words)
	covers, known := c.follow(words, 0)
	if known {
		if !covers {
			c.notTests[segment] = true
			return false
		}
		// `npm test some.test.ts` names a file. The body running tests is not
		// the whole suite; a later check can match that file.
		if script != "" && commandNarrowed(words) {
			return false
		}
		return true
	}
	return suiteFallback(words)
}

// suiteFallback is the suite when nothing was read: `npm test` with no
// package.json, and not a script whose body we already know.
func suiteFallback(words []string) bool {
	if commandNarrowed(words) {
		return false
	}
	_, script := scriptOf(words)
	return script == "test" || script == "tests"
}

func (c *scriptCover) manifestExists(dir string) bool {
	c.scriptsOf(dir)
	rel := "package.json"
	if dir != "" {
		rel = dir + "/package.json"
	}
	return c.files[rel] != ""
}

func (c *scriptCover) scriptsOf(dir string) map[string]string {
	if s, ok := c.scripts[dir]; ok {
		return s
	}
	rel := "package.json"
	if dir != "" {
		rel = dir + "/package.json"
	}
	out := map[string]string{}
	if text, ok := c.read(rel, 1<<20); ok {
		var doc struct {
			Scripts map[string]json.RawMessage `json:"scripts"`
		}
		if json.Unmarshal([]byte(text), &doc) == nil {
			for name, raw := range doc.Scripts {
				var body string
				if json.Unmarshal(raw, &body) == nil {
					out[name] = body
				}
			}
		}
	}
	c.scripts[dir] = out
	return out
}

func (c *scriptCover) read(rel string, limit int64) (string, bool) {
	rel = strings.TrimPrefix(path.Clean(strings.ReplaceAll(rel, "\\", "/")), "./")
	if rel == "" || rel == "." || strings.HasPrefix(rel, "../") || strings.Contains(rel, "..") {
		return "", false
	}
	if text, ok := c.files[rel]; ok {
		return text, text != ""
	}
	if c.reads >= 8 {
		c.files[rel] = ""
		return "", false
	}
	full := filepath.Join(c.checkout, filepath.FromSlash(rel))
	back, err := filepath.Rel(c.checkout, full)
	if err != nil || strings.HasPrefix(back, "..") {
		c.files[rel] = ""
		return "", false
	}
	info, err := os.Lstat(full)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > limit {
		c.files[rel] = ""
		return "", false
	}
	b, err := os.ReadFile(full)
	c.reads++
	if err != nil {
		c.files[rel] = ""
		return "", false
	}
	text := string(b)
	c.files[rel] = text
	return text, true
}

// scriptWorkspace is the package directory a manager flag names, or "" for the root.
func scriptWorkspace(words []string) string {
	for i := 1; i < len(words); i++ {
		w := words[i]
		if !scriptFlagValues[w] {
			continue
		}
		if i+1 >= len(words) {
			return ""
		}
		i++
		switch w {
		case "-w", "--workspace", "--prefix", "--dir", "-C", "--cwd":
			dir := strings.TrimPrefix(path.Clean(strings.ReplaceAll(words[i], "\\", "/")), "./")
			if dir == "." || dir == "" || strings.Contains(dir, "..") || path.IsAbs(dir) {
				return ""
			}
			return dir
		}
	}
	return ""
}

// nodeScriptFile is the first local script `node` runs, ignoring flags.
func nodeScriptFile(words []string) string {
	if len(words) == 0 || (path.Base(words[0]) != "node" && path.Base(words[0]) != "nodejs") {
		return ""
	}
	for _, w := range words[1:] {
		if w == "--" || strings.HasPrefix(w, "-") {
			continue
		}
		file := strings.TrimPrefix(path.Clean(strings.ReplaceAll(w, "\\", "/")), "./")
		if file == "" || file == "." || strings.Contains(file, "..") || path.IsAbs(file) || path.Ext(file) == "" {
			return ""
		}
		return file
	}
	return ""
}

func slashJoin(dir, file string) string {
	file = strings.TrimPrefix(path.Clean(strings.ReplaceAll(file, "\\", "/")), "./")
	if dir == "" || strings.Contains(file, "/") {
		return file
	}
	return dir + "/" + file
}
