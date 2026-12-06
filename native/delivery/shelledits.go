package delivery

import (
	"context"
	"io"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/contract"
)

const (
	maxShellChanged = 32
	// The scan deadline covers index range queries and file stats.
	shellScanBudget = 18 * time.Millisecond
	// Git runs only after a command changed indexed code. On a 10,000-file
	// Windows checkout one diff took 160-170 ms, nearly all process startup;
	// leave room for a busy machine, under one deadline for all Git reads.
	shellDiffBudget = 500 * time.Millisecond
)

// shellHunk is the text a worktree diff added and removed in one file.
// A blind shell write is checked against this, because the command itself
// did not contain the new bytes.
type shellHunk struct {
	added, removed string
}

// shellEdits runs once for the event's checkout, even with several shell
// commands in a batch. Hunks use today's line numbers. Files the command
// names are diffed even when the file index is missing or the file is not
// code, so a write of routes.json is still seen.
func shellEdits(ev contract.Event, env Environment) (ChangedLines, map[string]int64, map[string]shellHunk, bool) {
	if ev.ProjectID == "" || ev.Checkout == "" {
		return nil, nil, nil, true
	}
	targets, write, bounded := shellTargets(ev)
	if !write || !bounded {
		return nil, nil, nil, bounded
	}
	explicit := recentExplicitWrites(ev, env.Now)
	session := map[string]bool{}
	observed := map[string]int64{}
	for file := range env.Changed {
		if rel, ok := shellRelative(ev.Checkout, file); ok && rel != "." {
			session[rel] = true
		}
	}
	for file, mtime := range env.ShellMtimes {
		if rel, ok := shellRelative(ev.Checkout, file); ok && rel != "." {
			observed[rel] = mtime
			session[rel] = true
		}
	}
	if len(targets)+len(session)+len(explicit) == 0 {
		return nil, nil, nil, true
	}
	ix := openRescueIndex(env, ev)
	var files []indexFile
	complete := true
	if ix == nil {
		if len(explicit) == 0 {
			return nil, nil, nil, false
		}
	} else {
		defer closeRescueIndex(env, ix)
		ctx, cancel := context.WithTimeout(context.Background(), shellScanBudget)
		recent, ok := ix.RecentlyChangedCode(ctx, targets, slices.Collect(maps.Keys(session)), env.Now.Add(-shellCatchWindow), env.Now, maxShellChanged, observed)
		cancel()
		complete = ok
		files = make([]indexFile, len(recent))
		for i, file := range recent {
			files[i] = indexFile{path: file.Path, mtime: file.Mtime}
		}
	}
	seen := map[string]bool{}
	paths := make([]string, 0, len(files)+len(explicit))
	for _, file := range files {
		seen[file.path] = true
		paths = append(paths, file.path)
	}
	for _, rel := range explicit {
		if seen[rel] {
			continue
		}
		seen[rel] = true
		paths = append(paths, rel)
	}
	if len(paths) == 0 {
		return nil, nil, nil, complete
	}
	ctx, cancel := context.WithTimeout(context.Background(), shellDiffBudget)
	defer cancel()
	patch, whole, ok := capture.WorktreePatch(ctx, ev.Checkout, paths)
	if !ok || ctx.Err() != nil {
		return nil, nil, nil, false
	}
	edits, ok := diffSpans(patch)
	if !ok {
		return nil, nil, nil, false
	}
	hunks := diffHunkText(patch)
	for _, rel := range whole {
		edits[rel] = wholeFile()
		if text, read := readShellFile(ev.Checkout, rel); read {
			hunks[rel] = shellHunk{added: text}
		}
	}
	mtimes := map[string]int64{}
	for _, file := range files {
		full := filepath.Join(ev.Checkout, filepath.FromSlash(file.path))
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() || info.ModTime().UnixNano() != file.mtime {
			return nil, nil, nil, false // the worktree moved while Git read it
		}
		mtimes[full] = file.mtime
	}
	for _, rel := range explicit {
		full := filepath.Join(ev.Checkout, filepath.FromSlash(rel))
		if _, ok := mtimes[full]; ok {
			continue
		}
		info, err := os.Lstat(full)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		mtimes[full] = info.ModTime().UnixNano()
	}
	return edits, mtimes, hunks, true
}

type indexFile struct {
	path  string
	mtime int64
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

// diffSpans reads the new-file side of each hunk. A zero-length range
// denotes the gap between lines, so deleting the first body line doesn't
// count as touching the signature above it.
func diffSpans(patch string) (ChangedLines, bool) {
	changed := ChangedLines{}
	var rel string
	var newFile, inHunk bool
	for line := range strings.SplitSeq(patch, "\n") {
		line = strings.TrimSuffix(line, "\r")
		switch {
		case strings.HasPrefix(line, "diff --git "):
			rel, newFile, inHunk = "", false, false
		case !inHunk && line == "--- /dev/null":
			newFile = true
		case !inHunk && strings.HasPrefix(line, "+++ "):
			if line == "+++ /dev/null" {
				continue
			}
			var ok bool
			rel, ok = diffPath(line[4:])
			if !ok {
				return nil, false
			}
			if newFile {
				changed[rel] = wholeFile()
			}
		case strings.HasPrefix(line, "@@ "):
			inHunk = true
			span, ok := diffHunkSpan(line)
			if !ok {
				return nil, false
			}
			if rel != "" && !newFile {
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
