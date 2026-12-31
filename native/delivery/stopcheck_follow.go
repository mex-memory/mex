package delivery

// A required file at Stop: the turn changed something in a rule's scope and
// did not add or update the file that rule names. The path lives on when.type
// "file" (a checkout-relative path or glob), which the light snapshot already
// keeps. The hook never runs git or any other repo command. A miss is one
// send-back, on the same once-per-rule budget as the other Stop checks.

import (
	"errors"
	"io"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/graph"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/scope"
	"github.com/mex-memory/mex/native/record"
)

const (
	// stopMaxFollows bounds the required-file rules one reason names.
	stopMaxFollows = 4
	// A stat walks one concrete directory, not the checkout.
	followWalkFiles = 64
	followWalkDepth = 4
)

// Learned follow-ups stay off until a fresh paid measurement shows each path
// is a file the review actually required, Stop would have fired only when
// that file was missing, and a person confirms fewer than 1 in 5 of at least
// 20 such follow-ups would have been wrong. Set MEX_LEARNED_FOLLOWUPS=1 only
// after that. Unset means off. Free follow-ups (changesets, a pull request
// template) are not learned, so they are not behind this switch.
func learnedFollowUps() bool {
	return os.Getenv("MEX_LEARNED_FOLLOWUPS") == "1"
}

func followFindings(ev contract.Event, snap *entries.Snapshot, turn stopTurn, state *bumpState, broadLearned func(*entries.Entry) bool, supported func(*entries.Item, string) bool, turnStart func() time.Time) []stopFinding {
	var out []stopFinding
	var touched map[string]bool
	for i := range snap.Items {
		it := &snap.Items[i]
		e := it.Entry
		if e == nil || e.Unsupported() || it.NeedsHintGate || state.Stopped[e.ID] {
			continue
		}
		if e.Kind != "procedure" && e.Kind != "rule" && e.Kind != "decision" {
			continue
		}
		if e.Learned() && !learnedFollowUps() {
			continue
		}
		required := fileTriggers(e)
		if len(required) == 0 {
			continue
		}
		edited := followEdited(it, turn, required)
		if len(edited) == 0 || broadLearned(e) {
			continue
		}
		var missing []string
		for _, g := range required {
			if e.Source.Type == "docs" && e.Source.Producer == "code-facts" && compiledChangelog(ev.Checkout, g.pattern) {
				continue
			}
			present, checked := touched[g.pattern]
			if !checked {
				present = requiredTouched(ev, turn, g, turnStart)
				if touched == nil {
					touched = make(map[string]bool)
				}
				touched[g.pattern] = present
			}
			if !present {
				missing = append(missing, g.pattern)
			}
		}
		if len(missing) == 0 || !supported(it, edited[0]) {
			continue
		}
		title := e.OneLine
		if title == "" {
			title = "A required file is missing"
		}
		out = append(out, stopFinding{
			rule: e.ID, files: edited, title: title, checkKind: "follow", proof: missing,
			line: followLine(title, edited, missing, e.ID, turn.editorOf(edited)),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].rule < out[j].rule })
	if len(out) > stopMaxFollows {
		out = out[:stopMaxFollows]
	}
	return out
}

func followLine(title string, edited, missing []string, id string, by editor) string {
	add := "Add one now."
	if len(missing) != 1 {
		add = "Add them now."
	}
	return by.edited("changed") + " " + namedFiles(edited) + ". " + title + " (" + namedFiles(missing) + "), and this turn didn't. " + add + " (" + id + ")"
}

type followGlob struct {
	pattern string
	re      *regexp.Regexp
}

// A cached template may predate fragment handling. Its light snapshot
// carries no quote, so check only concrete markers at the checkout root.
var changelogName = lazy(`(?i)^(?:docs/)?(?:changelog|history|changes)(?:\.(?:md|rst|txt))?$`)

func compiledChangelog(checkout, pattern string) bool {
	if !changelogName().MatchString(pattern) {
		return false
	}
	root, err := os.OpenRoot(checkout)
	if err != nil {
		return true
	}
	defer root.Close()
	for _, marker := range []string{".changelog", "changelog.d", "towncrier.toml"} {
		info, err := root.Lstat(marker)
		if err == nil && (info.IsDir() || marker == "towncrier.toml" && info.Mode().IsRegular()) {
			return true
		}
	}
	return false
}

func fileTriggers(e *entries.Entry) []followGlob {
	var out []followGlob
	seen := map[string]bool{}
	for _, w := range e.When {
		if w.Type != "file" {
			continue
		}
		pattern := cleanRel(w.Pattern)
		if pattern == "" || seen[pattern] {
			continue
		}
		re, err := scope.CompileGlob(pattern)
		if err != nil {
			continue
		}
		seen[pattern] = true
		out = append(out, followGlob{pattern: pattern, re: re})
	}
	return out
}

// followEdited is the turn's own content edits inside the rule, excluding
// tests, documentation, and a file that already satisfies the requirement.
func followEdited(it *entries.Item, turn stopTurn, required []followGlob) []string {
	var out []string
	for rel := range turn.proofEdits {
		rel = cleanRel(rel)
		if rel == "" || !inScope(it, rel) || graph.TestPath(rel) || shift.DocumentationPath(rel) || matchesFollow(required, rel) {
			continue
		}
		out = append(out, rel)
	}
	sort.Strings(out)
	return out
}

func matchesFollow(required []followGlob, rel string) bool {
	for _, g := range required {
		if g.re.MatchString(rel) {
			return true
		}
	}
	return false
}

// requiredTouched is true when this turn's journal edited a matching file,
// whatever wrote it, or a matching file is newer than the turn. A lookup that
// cannot be finished stays quiet rather than sending the agent back.
func requiredTouched(ev contract.Event, turn stopTurn, g followGlob, turnStart func() time.Time) bool {
	for rel := range turn.lastEdit {
		if g.re.MatchString(cleanRel(rel)) {
			return true
		}
	}
	newer, checked := fileNewSince(ev.Checkout, g.pattern, turnStart(), g.re)
	if !checked {
		return true
	}
	return newer
}

// fileNewSince stats one file, or the files under a glob's concrete directory.
// A glob with no directory prefix could match an unjournaled file anywhere.
// Stop stays quiet when confirming absence would require a checkout walk.
func fileNewSince(root, pattern string, since time.Time, re *regexp.Regexp) (newer, checked bool) {
	if since.IsZero() || root == "" || re == nil {
		return false, false
	}
	dir, wide := followDir(pattern)
	if wide {
		return false, false
	}
	base, err := os.OpenRoot(root)
	if err != nil {
		return false, false
	}
	defer base.Close()
	if !strings.ContainsAny(pattern, "*?[{") {
		return statNewer(base, pattern, since, re)
	}
	// Only a ** segment can consume an unbounded number of directories.
	depth := 0
	for segment := range strings.SplitSeq(pattern[len(dir)+1:], "/") {
		if segment == "**" {
			depth = 0
			break
		}
		depth++
	}
	seen := 0
	return walkNewer(base, dir, since, re, depth-1, 0, &seen)
}

func followDir(pattern string) (string, bool) {
	var keep []string
	for _, part := range strings.Split(pattern, "/") {
		if part == "" || strings.ContainsAny(part, "*?[{") {
			break
		}
		keep = append(keep, part)
	}
	if len(keep) == 0 {
		return "", true
	}
	return strings.Join(keep, "/"), false
}

func statNewer(base *os.Root, rel string, since time.Time, re *regexp.Regexp) (bool, bool) {
	info, err := base.Lstat(rel)
	if err != nil {
		if os.IsNotExist(err) {
			return false, true
		}
		return false, false
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || !re.MatchString(rel) {
		return false, true
	}
	return info.ModTime().After(since), true
}

func walkNewer(base *os.Root, dir string, since time.Time, re *regexp.Regexp, remaining, depth int, seen *int) (bool, bool) {
	if depth > followWalkDepth || *seen >= followWalkFiles {
		return false, false
	}
	name := dir
	if name == "" {
		name = "."
	}
	f, err := base.Open(name)
	if err != nil {
		if os.IsNotExist(err) {
			return false, true
		}
		return false, false
	}
	list, err := f.ReadDir(followWalkFiles + 1)
	f.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		return false, false
	}
	// A directory larger than the bound is unfinished. Stay quiet rather than
	// send the agent back for a file the walk did not reach.
	incomplete := len(list) > followWalkFiles-*seen
	for _, entry := range list {
		if *seen >= followWalkFiles {
			return false, false
		}
		rel := entry.Name()
		if dir != "" {
			rel = dir + "/" + rel
		}
		*seen++
		if entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		if entry.IsDir() {
			if remaining == 0 {
				continue
			}
			switch entry.Name() {
			case ".git", "node_modules", ".mex":
				continue
			}
			if depth+1 > followWalkDepth {
				return false, false
			}
			newer, checked := walkNewer(base, rel, since, re, remaining-1, depth+1, seen)
			if !checked || newer {
				return newer, checked
			}
			continue
		}
		if re.MatchString(rel) {
			if newer, checked := statNewer(base, rel, since, re); newer || !checked {
				return newer, checked
			}
		}
	}
	if incomplete {
		return false, false
	}
	return false, true
}

// followSatisfied settles a send-back once every missing file shows up later,
// in the journal or as a file newer than the send-back.
func followSatisfied(ev contract.Event, e record.SessionEvent, rows []record.JournalEntry) bool {
	if len(e.Proof) == 0 {
		return false
	}
	for _, pattern := range e.Proof {
		pattern = cleanRel(pattern)
		if pattern == "" {
			return false
		}
		re, err := scope.CompileGlob(pattern)
		if err != nil {
			return false
		}
		hit := false
		for _, row := range rows {
			if afterSessionEvent(row, e.Created) && row.Kind == "edit" && re.MatchString(cleanRel(row.Text)) {
				hit = true
				break
			}
		}
		if hit {
			continue
		}
		newer, checked := fileNewSince(ev.Checkout, pattern, e.Created, re)
		if !checked || !newer {
			return false
		}
	}
	return true
}
