package brief

import (
	"encoding/json"
	"fmt"
	"os"
	"path"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/delivery/entries"
)

// correctionHead leads the named corrections. An agent loads MEX's rule files
// before the first hook runs, so the old lines are already in its context; a
// line that only named a note id left them standing. Each correction quotes
// the line, so the agent can tell which one to drop, and says what is true now.
const correctionHead = "Correction: these lines in MEX's rule files no longer match the code. Don't follow them:"

// nativeUnchecked follows named corrections when a rule file MEX wrote no
// longer reads as MEX wrote it, so its lines can't be matched to notes.
const nativeUnchecked = "Correction: other lines in MEX's rule files may be out of date too. Check the current code before following them."

// overflowRoom is kept for the line that counts stale lines past the room,
// as the general line it replaces was.
const overflowRoom = 40

// overflowCorrection counts the stale lines that did not fit, and names them
// by the id each carries in the file while room lasts. It says nothing of any
// other line: every other line was checked and still holds.
func overflowCorrection(ids []string, room int) string {
	head := fmt.Sprintf("Correction: %d more lines in MEX's rule files no longer match the code; MEX is rebuilding those files.", len(ids))
	line := head + " Don't follow the lines marked "
	shown := 0
	for _, id := range ids {
		next := line
		if shown > 0 {
			next += ", "
		}
		next += "mex:" + id
		if TokenBound("\n"+next+fmt.Sprintf(" and %d more.", len(ids))) > room {
			break
		}
		line, shown = next, shown+1
	}
	if shown == 0 {
		return head
	}
	if shown < len(ids) {
		line += fmt.Sprintf(" and %d more", len(ids)-shown)
	}
	return line + "."
}

// quoteRunes bounds a quoted line. The quote only has to identify a line
// the agent already has, so a long note is cut at a word.
const quoteRunes = 100

func correctionQuote(line string) string {
	line = strings.TrimSpace(strings.TrimPrefix(normalizeFallbackText(line), "- "))
	if utf8.RuneCountInString(line) <= quoteRunes {
		return line
	}
	runes := []rune(line)[:quoteRunes]
	cut := string(runes)
	if i := strings.LastIndexByte(cut, ' '); i > quoteRunes/2 {
		cut = cut[:i]
	}
	// An odd backtick would turn the rest of the brief into code.
	if strings.Count(cut, "`")%2 == 1 {
		cut = cut[:strings.LastIndexByte(cut, '`')]
	}
	return strings.TrimRight(cut, " ,;:.") + "…"
}

func namedCorrection(quote, why string) string {
	return `- "` + correctionQuote(quote) + `": ` + why
}

// missingArea is the first folder or file an entry's scopes name that is
// gone from the checkout, as MissingScope tests it.
func missingArea(root *os.Root, scopes []string) string {
	for _, scope := range scopes {
		prefix := scope
		if i := strings.IndexAny(prefix, "*?[]{}"); i >= 0 {
			slash := strings.LastIndex(prefix[:i], "/")
			if slash < 0 {
				continue
			}
			prefix = prefix[:slash]
		}
		if !safePath(prefix) {
			continue
		}
		if _, err := root.Stat(prefix); err != nil {
			return prefix
		}
	}
	return ""
}

// scriptsGone is the package file and script names of an entry's checks
// that found the script missing.
func scriptsGone(e *entries.Entry, res check.Result) (file string, names []string) {
	for _, r := range res.Checks {
		if r.Status != check.Gone || r.Index < 0 || r.Index >= len(e.Checks) || (r.Kind != "command" && r.Kind != "key") {
			continue
		}
		target := e.Checks[r.Index].Target
		f, _ := target["file"].(string)
		ptr, _ := target["pointer"].(string)
		if !strings.HasPrefix(ptr, "/scripts/") || (file != "" && f != file) {
			continue
		}
		file = f
		names = append(names, strings.ReplaceAll(strings.ReplaceAll(strings.TrimPrefix(ptr, "/scripts/"), "~1", "/"), "~0", "~"))
	}
	return file, names
}

// currentScripts lists a package file's script names for the agent to pick
// from, when there are few enough to list.
func currentScripts(root *os.Root, file string) string {
	if path.Base(file) != "package.json" {
		return ""
	}
	data, err := readFile(root, file, 1<<20)
	if err != nil {
		return ""
	}
	var manifest struct {
		Scripts map[string]any `json:"scripts"`
	}
	if json.Unmarshal(data, &manifest) != nil {
		return ""
	}
	names := make([]string, 0, len(manifest.Scripts))
	for name := range manifest.Scripts {
		if !strings.ContainsAny(name, "`\n\r") && len(name) <= 64 {
			names = append(names, "`"+name+"`")
		}
	}
	if len(names) == 0 {
		return "it has no scripts now"
	}
	if len(names) > 10 {
		return "see its scripts for the current ones"
	}
	sort.Strings(names)
	return "its scripts now: " + strings.Join(names, ", ")
}

func valueText(v any) (string, bool) {
	switch v.(type) {
	case string, float64, int, int64, bool, json.Number:
		text := fmt.Sprint(v)
		if text == "" || len(text) > 60 || strings.ContainsAny(text, "`\n\r") {
			return "", false
		}
		return text, true
	}
	return "", false
}

// staleWhy says, in one plain clause, why a line no longer holds and what is
// true now when the checks read it. It never restates the old claim. A
// package file's current scripts are listed once per brief, in listed.
func staleWhy(root *os.Root, e *entries.Entry, res *check.Result, area string, listed map[string]bool) string {
	if area != "" {
		return "`" + area + "` no longer exists."
	}
	if e != nil && res != nil {
		if file, names := scriptsGone(e, *res); len(names) > 0 {
			quoted := make([]string, len(names))
			for i, name := range names {
				quoted[i] = "`" + name + "`"
			}
			noun := "script"
			if len(names) > 1 {
				noun = "scripts"
			}
			why := "`" + file + "` has no " + strings.Join(quoted, " or ") + " " + noun + " now"
			if current := currentScripts(root, file); current != "" && !listed[file] {
				listed[file] = true
				why += "; " + current
			}
			return why + "."
		}
		for _, r := range res.Checks {
			if r.Status != check.Fail || r.Index < 0 || r.Index >= len(e.Checks) {
				continue
			}
			target := e.Checks[r.Index].Target
			file, _ := target["file"].(string)
			symbol, _ := target["symbol"].(string)
			ptr, _ := target["pointer"].(string)
			now, ok := valueText(r.Now)
			switch {
			case !ok || file == "":
			case r.Kind == "value" && symbol != "":
				return fmt.Sprintf("`%s` in `%s` is now `%s`.", symbol, file, now)
			case r.Kind == "key" && strings.HasPrefix(ptr, "/scripts/"):
				name := strings.ReplaceAll(strings.ReplaceAll(strings.TrimPrefix(ptr, "/scripts/"), "~1", "/"), "~0", "~")
				if !strings.ContainsAny(name, "`\n\r") {
					return fmt.Sprintf("the `%s` script in `%s` now runs `%s`.", name, file, now)
				}
			}
		}
		for _, r := range res.Checks {
			if (r.Status == check.Fail || r.Status == check.Gone) && r.Reason != "" && !strings.ContainsAny(r.Reason, "`\n\r") {
				return r.Reason + "."
			}
		}
	}
	return "the code changed since; check it before relying on this."
}

// withinArea reports scopes that all lie inside one folder.
func withinArea(scopes []string, area string) bool {
	if len(scopes) == 0 {
		return false
	}
	for _, scope := range scopes {
		if scope != area && !strings.HasPrefix(scope, area+"/") {
			return false
		}
	}
	return true
}
