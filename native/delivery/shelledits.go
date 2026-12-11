package delivery

import (
	"context"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
)

const (
	maxShellChanged = 32
	// Git runs only after a command that might have written a file. On a
	// 10,000-file Windows checkout one diff took 160-170 ms, nearly all
	// process startup; leave room for a busy machine, under one deadline
	// for every Git read of that command.
	shellDiffBudgetDefault = 500 * time.Millisecond
)

// shellDiffBudget is a variable so behaviour tests on a loaded machine
// don't fail on Git's start-up time; see UseBehaviorTestBudget.
var shellDiffBudget = shellDiffBudgetDefault

// snapshotWorktree and diffTracked are the git reads a shell command may
// start. Tests replace them to prove a read-only command never does.
var (
	snapshotWorktree = capture.WorktreeSnapshot
	diffTracked      = capture.WorktreePatch
)

// shellHunk is the text a worktree diff added and removed in one file.
// A blind shell write is checked against this, because the command itself
// did not contain the new bytes.
type shellHunk struct {
	added, removed string
}

// shellEdits runs once for the event's checkout, even with several shell
// commands in a batch. Hunks use today's line numbers. Any command that is
// not proven read-only is diffed, not only the paths its text names, so a
// script that reads the path from an argument or a helper is still an edit.
// Each command is decided on its own: a branch checkout does not hide a
// script in the same event, and a stash or merge does, because the files
// it leaves cannot be told from the script's. A read-only command never
// starts git.
func shellEdits(ev contract.Event, env Environment) (ChangedLines, map[string]int64, map[string]shellHunk, bool) {
	if ev.ProjectID == "" || ev.Checkout == "" {
		return nil, nil, nil, true
	}
	commands := succeededShells(ev)
	if len(commands) == 0 || shellsAreReadOnly(commands) {
		return nil, nil, nil, true
	}
	now := env.Now
	if now.IsZero() {
		now = time.Now()
	}
	named := recentExplicitWrites(ev, now)
	discover := shellDiscovers(ev, commands)
	if !discover && len(named) == 0 {
		return nil, nil, nil, true
	}
	observed := map[string]int64{}
	for file, mtime := range env.ShellMtimes {
		if rel, ok := shellRelative(ev.Checkout, file); ok && rel != "." {
			observed[rel] = mtime
		}
	}
	beforeNamed := map[string]int64{}
	for _, rel := range named {
		info, err := os.Lstat(filepath.Join(ev.Checkout, filepath.FromSlash(rel)))
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		beforeNamed[rel] = info.ModTime().UnixNano()
	}
	ctx, cancel := context.WithTimeout(context.Background(), shellDiffBudget)
	defer cancel()
	started := time.Now()
	// Wide snapshot first: one diff covers every file, named or not. When it
	// cannot run, the paths the command itself names are still diffed.
	var patch string
	var untracked []string
	var ok bool
	if discover {
		if env.Worktree != nil {
			patch, untracked, ok = env.Worktree.Snapshot(ctx, ev.Checkout)
		} else {
			patch, untracked, ok = snapshotWorktree(ctx, ev.Checkout)
		}
	}
	if !ok {
		if len(named) == 0 || ctx.Err() != nil {
			return nil, nil, nil, false
		}
		var whole []string
		patch, whole, ok = diffTracked(ctx, ev.Checkout, named)
		if !ok || ctx.Err() != nil {
			return nil, nil, nil, false
		}
		untracked = whole
	}
	spans, spansOK := diffSpans(patch)
	if !spansOK {
		return nil, nil, nil, false
	}
	allHunks := diffHunkText(patch)
	for rel := range beforeNamed {
		info, err := os.Lstat(filepath.Join(ev.Checkout, filepath.FromSlash(rel)))
		if err != nil || !info.Mode().IsRegular() || info.ModTime().UnixNano() != beforeNamed[rel] {
			// The file changed while git was reading it. The diff and the
			// bytes on disk are not one version, so neither is safe to use.
			return nil, nil, nil, false
		}
	}
	var dirty []string
	seenDirty := map[string]bool{}
	for rel := range spans {
		seenDirty[rel] = true
		dirty = append(dirty, rel)
	}
	for _, rel := range untracked {
		if !seenDirty[rel] {
			dirty = append(dirty, rel)
		}
	}
	ix := openRescueIndex(env, ev)
	if ix != nil {
		defer closeRescueIndex(env, ix)
	}
	paths, _ := pickShellFiles(ev, env, ix, named, dirty, observed, now)
	edits := ChangedLines{}
	hunks := map[string]shellHunk{}
	mtimes := map[string]int64{}
	untrackedSet := map[string]bool{}
	for _, rel := range untracked {
		untrackedSet[filepath.ToSlash(rel)] = true
	}
	for _, rel := range paths {
		full := filepath.Join(ev.Checkout, filepath.FromSlash(rel))
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		// A discovered file touched while git was reading is not the version
		// the diff describes. A named file was already compared above.
		if _, namedFile := beforeNamed[rel]; !namedFile && info.ModTime().After(started) {
			continue
		}
		if span, found := spans[rel]; found && len(span) > 0 {
			edits[rel] = span
			hunks[rel] = allHunks[rel]
		} else if untrackedSet[rel] {
			edits[rel] = fileLineSpan(ev.Checkout, rel)
			if text, read := readShellFile(ev.Checkout, rel); read {
				hunks[rel] = shellHunk{added: text}
			}
		}
		mtimes[full] = info.ModTime().UnixNano()
	}
	return edits, mtimes, hunks, true
}

func succeededShells(ev contract.Event) []string {
	var out []string
	add := func(tool contract.Tool) {
		if tool.Name != contract.ToolShell || tool.Output == nil || !tool.Output.OK || tool.Output.Interrupted {
			return
		}
		if strings.TrimSpace(tool.Input.Command) == "" {
			return
		}
		out = append(out, tool.Input.Command)
	}
	if ev.Tool != nil {
		add(*ev.Tool)
	}
	for _, tool := range ev.Batch[:min(len(ev.Batch), 64)] {
		add(tool)
	}
	return out
}

func shellsAreReadOnly(commands []string) bool {
	for _, command := range commands {
		if !shellparse.ProvenReadOnly(command) {
			return false
		}
	}
	return true
}

func shellDiscovers(ev contract.Event, commands []string) bool {
	cwd := ev.Cwd
	if cwd == "" {
		cwd = ev.Checkout
	}
	discover, block := false, false
	for _, command := range commands {
		found, dirt := shellparse.Discover(command, cwd)
		if dirt {
			block = true
		}
		if found {
			discover = true
		}
	}
	return discover && !block
}

// pickShellFiles keeps files this command can have written. A file the
// session already recorded at the same bytes is left out. More files than
// the cap means a bulk change, not the agent writing each one: only paths
// the command itself names are kept.
func pickShellFiles(ev contract.Event, env Environment, ix *index.Reader, named, dirty []string, observed map[string]int64, now time.Time) ([]string, map[string]int64) {
	namedSet := map[string]bool{}
	for _, rel := range named {
		namedSet[rel] = true
	}
	since := now.Add(-shellCatchWindow)
	seen := map[string]bool{}
	before := map[string]int64{}
	var out []string
	add := func(rel string, mtime int64, have bool) {
		if rel == "" || rel == "." || seen[rel] || shellparse.Scratch(rel) || strings.HasSuffix(rel, "/") {
			return
		}
		if !filepath.IsLocal(filepath.FromSlash(rel)) {
			return
		}
		seen[rel] = true
		out = append(out, rel)
		if have {
			before[rel] = mtime
		}
	}
	fresh := 0
	for _, rel := range dirty {
		rel = filepath.ToSlash(rel)
		if namedSet[rel] || shellparse.Scratch(rel) {
			continue
		}
		full := filepath.Join(ev.Checkout, filepath.FromSlash(rel))
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		mod := info.ModTime()
		if mod.Before(since) || mod.After(now.Add(2*time.Second)) || observed[rel] == mod.UnixNano() {
			continue
		}
		if recordedEdit(ix, env, ev.Checkout, rel, since) {
			continue
		}
		fresh++
		if fresh > maxShellChanged {
			// The rest of the tree moved. Fall through to named files only.
			out, before, seen = nil, map[string]int64{}, map[string]bool{}
			break
		}
		add(rel, mod.UnixNano(), true)
	}
	for _, rel := range named {
		full := filepath.Join(ev.Checkout, filepath.FromSlash(rel))
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		add(rel, info.ModTime().UnixNano(), true)
	}
	return out, before
}

// recordedEdit reports a dirty file the edit tool already shifted, or one
// this session already attributed when there is no file index to say so.
// A script that writes the file again has a newer mtime than that shift.
func recordedEdit(ix *index.Reader, env Environment, checkout, rel string, since time.Time) bool {
	if ix != nil {
		if _, known := ix.TestFlag(rel); known {
			return !ix.RecentlyChanged(rel, since, 1<<62)
		}
		return false
	}
	full := filepath.Join(checkout, filepath.FromSlash(rel))
	if _, ok := env.Changed[full]; ok {
		return true
	}
	_, ok := env.Changed[filepath.ToSlash(full)]
	return ok
}

// recentExplicitWrites keeps a named write only when the file changed while
// this command could have been the one that wrote it.
func recentExplicitWrites(ev contract.Event, now time.Time) []string {
	if now.IsZero() {
		now = time.Now()
	}
	var out []string
	for _, rel := range explicitShellWrites(ev) {
		full := filepath.Join(ev.Checkout, filepath.FromSlash(rel))
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		mod := info.ModTime()
		if mod.Before(now.Add(-shellCatchWindow)) || mod.After(now.Add(2*time.Second)) {
			continue
		}
		out = append(out, rel)
	}
	return out
}

func readShellFile(checkout, rel string) (string, bool) {
	f, err := os.Open(filepath.Join(checkout, filepath.FromSlash(rel)))
	if err != nil {
		return "", false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, bumpOldBytes+1))
	if err != nil || len(data) > bumpOldBytes {
		return "", false
	}
	return string(data), true
}

func diffHunkText(patch string) map[string]shellHunk {
	out := map[string]shellHunk{}
	var rel string
	var added, removed strings.Builder
	flush := func() {
		if rel == "" {
			return
		}
		h := out[rel]
		if added.Len() > 0 {
			h.added += added.String()
		}
		if removed.Len() > 0 {
			h.removed += removed.String()
		}
		if len(h.added) > bumpOldBytes || len(h.removed) > bumpOldBytes {
			h = shellHunk{}
		}
		out[rel] = h
		added.Reset()
		removed.Reset()
	}
	for line := range strings.SplitSeq(patch, "\n") {
		line = strings.TrimSuffix(line, "\r")
		switch {
		case strings.HasPrefix(line, "diff --git "):
			flush()
			rel = ""
		case strings.HasPrefix(line, "+++ "):
			if p, ok := diffPath(line[4:]); ok {
				rel = p
			}
		case strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++"):
			added.WriteString(line[1:])
			added.WriteByte('\n')
		case strings.HasPrefix(line, "-") && !strings.HasPrefix(line, "---"):
			removed.WriteString(line[1:])
			removed.WriteByte('\n')
		}
	}
	flush()
	return out
}

func wholeFile() []LineSpan {
	return []LineSpan{{From: 1, To: math.MaxInt32}}
}

// fileLineSpan is every line of a file git is not tracking yet. A file too
// large to count keeps the unknown whole-file span, which end-of-turn checks
// skip rather than guess.
func fileLineSpan(checkout, rel string) []LineSpan {
	f, err := os.Open(filepath.Join(checkout, filepath.FromSlash(rel)))
	if err != nil {
		return wholeFile()
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, bumpOldBytes+1))
	if err != nil || len(data) > bumpOldBytes {
		return wholeFile()
	}
	if len(data) == 0 {
		return []LineSpan{{From: 1, To: 1}}
	}
	n := strings.Count(string(data), "\n")
	if data[len(data)-1] != '\n' {
		n++
	}
	if n < 1 {
		n = 1
	}
	return []LineSpan{{From: 1, To: n}}
}

// shellDiffViews is an edit for each file the post-command diff found that
// the command text did not name. Rules, follow-ups and the journal then see
// the same kind of write an Edit would.
func shellDiffViews(ev contract.Event, env Environment, have []toolView) []toolView {
	if len(env.shellChanges) == 0 {
		return nil
	}
	seen := map[string]bool{}
	for _, v := range have {
		if v.rel != "" && (v.name == contract.ToolEdit || v.name == contract.ToolWrite || v.name == contract.ToolPatch) {
			seen[v.rel] = true
		}
	}
	rels := make([]string, 0, len(env.shellChanges))
	for rel := range env.shellChanges {
		rels = append(rels, rel)
	}
	sort.Strings(rels)
	var out []toolView
	for _, rel := range rels {
		if seen[rel] {
			continue
		}
		gitRel := rel
		path := slash(filepath.Join(filepath.FromSlash(ev.Checkout), filepath.FromSlash(rel)))
		project, checkout := ev.ProjectID, ev.Checkout
		if env.Resolve != nil {
			project, checkout = env.Resolve(path, true)
			if checkout == "" {
				continue
			}
		}
		if r, ok := relTo(checkout, path); ok {
			rel = r
		}
		if seen[rel] {
			continue
		}
		seen[rel] = true
		h := env.shellHunks[gitRel]
		out = append(out, toolView{
			name: contract.ToolWrite, path: path, rel: rel,
			project: project, checkout: checkout,
			added: h.added, removed: h.removed, blind: true,
			output: &contract.ToolOutput{OK: true},
		})
	}
	return out
}

func shellLineChanges(checkout string, edits ChangedLines) ChangedLines {
	changed := ChangedLines{}
	for rel, spans := range edits {
		today := make([]LineSpan, 0, len(spans))
		for _, span := range spans {
			// A deletion has no new lines. Keep its location for tests.
			span.To = max(span.From, span.To)
			today = append(today, span)
		}
		changed[filepath.Join(checkout, filepath.FromSlash(rel))] = today
	}
	return changed
}

// StopShellSpans reuses a completed capture diff. Only new-side lines
// identify definitions. A deletion gap alone doesn't identify one.
func StopShellSpans(patch string) ChangedLines {
	changed, ok := diffSpans(patch)
	if !ok {
		return nil
	}
	for rel, spans := range changed {
		kept := spans[:0]
		for _, span := range spans {
			if span.From <= span.To {
				kept = append(kept, span)
			}
		}
		changed[rel] = kept
	}
	return changed
}

// diffSpans reads the new-file side of each hunk. A zero-length range
// denotes the gap between lines, so deleting the first body line doesn't
// count as touching the signature above it.
func diffSpans(patch string) (ChangedLines, bool) {
	changed := ChangedLines{}
	var rel string
	var inHunk bool
	for line := range strings.SplitSeq(patch, "\n") {
		line = strings.TrimSuffix(line, "\r")
		switch {
		case strings.HasPrefix(line, "diff --git "):
			rel, inHunk = "", false
		case !inHunk && strings.HasPrefix(line, "+++ "):
			if line == "+++ /dev/null" {
				continue
			}
			var ok bool
			rel, ok = diffPath(line[4:])
			if !ok {
				return nil, false
			}
		case strings.HasPrefix(line, "@@ "):
			inHunk = true
			span, ok := diffHunkSpan(line)
			if !ok {
				return nil, false
			}
			// A new file's hunks are its lines. An unknown whole-file span
			// would hide the edit from checks that need an exact range.
			if rel != "" {
				changed[rel] = append(changed[rel], span)
			}
		}
	}
	return changed, true
}

func diffPath(text string) (string, bool) {
	name := strings.TrimSuffix(text, "\t")
	if strings.HasPrefix(name, `"`) {
		var err error
		name, err = strconv.Unquote(name)
		if err != nil {
			return "", false
		}
	}
	rel, ok := strings.CutPrefix(name, "b/")
	return rel, ok && filepath.IsLocal(filepath.FromSlash(rel))
}

func diffHunkSpan(line string) (LineSpan, bool) {
	_, rest, ok := strings.Cut(line, " +")
	coords, tail, ended := strings.Cut(rest, " ")
	if !ok || !ended || !strings.HasPrefix(tail, "@@") {
		return LineSpan{}, false
	}
	start, length, counted := strings.Cut(coords, ",")
	if !counted {
		length = "1"
	}
	a, startErr := strconv.ParseUint(start, 10, 31)
	b, lengthErr := strconv.ParseUint(length, 10, 31)
	if startErr != nil || lengthErr != nil || a+b > math.MaxInt32 || (a == 0 && b != 0) {
		return LineSpan{}, false
	}
	if b == 0 {
		return LineSpan{From: int(a) + 1, To: int(a)}, true
	}
	return LineSpan{From: int(a), To: int(a + b - 1)}, true
}
