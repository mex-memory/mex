package delivery

import (
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/mex-memory/mex/native/internal/shellparse"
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
	seen     map[string]bool
	reads    int
}

func newScriptCover(checkout string) *scriptCover {
	return &scriptCover{
		checkout: checkout,
		scripts:  map[string]map[string]string{},
		files:    map[string]string{},
		seen:     map[string]bool{},
	}
}

// commandCoversTests reports a command that already ran this checkout's tests:
// a full suite, or a package script whose body (or the local file it runs)
// invokes a test runner. A lint-only `check` script does not.
func commandCoversTests(segment string, c *scriptCover) bool {
	if fullTestCommand(segment) {
		return true
	}
	if c == nil || c.checkout == "" {
		return false
	}
	words := commandWords(segment)
	if len(words) == 0 {
		return false
	}
	if _, script := scriptOf(words); script != "" {
		return c.scriptRunsTests(scriptWorkspace(words), script, 0)
	}
	base := path.Base(words[0])
	if base == "node" || base == "nodejs" {
		if file := nodeScriptFile(words); file != "" {
			return c.fileRunsTests(file, 1)
		}
	}
	return false
}

func (c *scriptCover) scriptRunsTests(dir, name string, depth int) bool {
	if depth > 2 || name == "" || strings.HasPrefix(name, "-") {
		return false
	}
	key := dir + "\n" + name
	if c.seen[key] {
		return false
	}
	c.seen[key] = true
	body := strings.TrimSpace(c.scriptsOf(dir)[name])
	if body == "" {
		return false
	}
	for _, seg := range shellparse.Segments(body) {
		if runsTests(seg) {
			return true
		}
		words := commandWords(seg)
		if file := nodeScriptFile(words); file != "" && c.fileRunsTests(slashJoin(dir, file), depth+1) {
			return true
		}
		if _, script := scriptOf(words); script != "" {
			// `-w packages/api` is a checkout path, not a path inside this package.
			next := dir
			if ws := scriptWorkspace(words); ws != "" {
				next = ws
			}
			if c.scriptRunsTests(next, script, depth+1) {
				return true
			}
		}
	}
	return false
}

func (c *scriptCover) fileRunsTests(rel string, depth int) bool {
	if depth > 2 {
		return false
	}
	key := "file\n" + rel
	if c.seen[key] {
		return false
	}
	c.seen[key] = true
	text, ok := c.read(rel, 64<<10)
	return ok && runsTests(text)
}

func runsTests(text string) bool {
	if len(text) > 1<<16 {
		text = text[:1<<16]
	}
	return testCommand(text) || invokedTest.MatchString(text)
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
