package hook

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/delivery"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/filelock"
	"github.com/mex-memory/mex/native/internal/shellparse"
	localrecord "github.com/mex-memory/mex/native/record"
)

// The lines a session's edits changed, for the card after a full test run.
// One small file per session in <record directory>/changed/<agent>/, written
// on edits and read for signature and test cards. It is kept whether or not
// the output levers are on. Files a week old go at the next session start.

const (
	changedMaxAge  = 7 * 24 * time.Hour
	maxShellMtimes = 64
	maxStopEdits   = 128
)

type changeState struct {
	Lines       delivery.ChangedLines `json:"lines"`
	ShellMtimes map[string]int64      `json:"shell_mtimes,omitempty"`
	StopEdits   []delivery.StopEdit   `json:"stop_edits,omitempty"`
	StopGap     *time.Time            `json:"stop_gap,omitempty"`
	// A subagent's commands and edits, for the main agent's Stop.
	Rows []delivery.SubagentRow `json:"rows,omitempty"`
	Seq  int64                  `json:"seq,omitempty"`
}

func changedPath(recordDirectory string, ev contract.Event) string {
	name := safeName(ev.SessionID)
	if ev.AgentID != "" {
		name += "." + safeName(ev.AgentID)
	}
	return filepath.Join(recordDirectory, "changed", safeName(ev.Agent), name+".json")
}

func loadChanged(file string) changeState {
	var state changeState
	if data, err := os.ReadFile(file); err == nil && len(data) <= 1<<20 {
		if json.Unmarshal(data, &state) == nil && state.Lines != nil {
			return state
		}
		// Older hooks wrote the line map without a session state wrapper.
		var legacy delivery.ChangedLines
		if json.Unmarshal(data, &legacy) == nil && legacy != nil {
			return changeState{Lines: legacy}
		}
	}
	return changeState{Lines: delivery.ChangedLines{}}
}

// noteChanged keeps ranges for cards and edit metadata for Stop's journal
// turn. A missing metadata update can't supply a range for a Stop finding.
func noteChanged(ev contract.Event, recordDirectory string, edits []fileEdit, now time.Time) {
	if len(edits) == 0 || recordDirectory == "" || ev.SessionID == "" {
		return
	}
	updateChanged(changedPath(recordDirectory, ev), func(state *changeState) {
		for _, edit := range edits {
			if edit.indexed {
				state.Lines.Apply(edit.path, edit.ranges, edit.placed)
			}
			if edit.rel != "" {
				if len(edit.ranges) > 64 {
					edit.ranges, edit.placed = nil, false
				}
				state.StopEdits = append(state.StopEdits, delivery.StopEdit{
					Path: edit.rel, At: now.UTC().Format(time.RFC3339Nano), Ranges: edit.ranges,
					Placed: edit.placed, Documentation: edit.documentation, Whole: edit.whole,
				})
			}
		}
		if len(state.StopEdits) > maxStopEdits {
			state.StopEdits = state.StopEdits[len(state.StopEdits)-maxStopEdits:]
		}
	})
	if ev.AgentID == "" {
		return
	}
	// Stop already merges this file's edits. The main session only needs the
	// paths, so a hand-in and a test card see the file the subagent changed.
	parent := ev
	parent.AgentID = ""
	updateChanged(changedPath(recordDirectory, parent), func(state *changeState) {
		for _, edit := range edits {
			if edit.indexed {
				state.Lines.Apply(edit.path, edit.ranges, edit.placed)
			}
		}
	})
}

func noteShellChanged(file string, changes delivery.ChangedLines, mtimes map[string]int64) {
	updateChanged(file, func(state *changeState) {
		state.Lines.RecordWorktreeDiff(changes)
		if state.ShellMtimes == nil {
			state.ShellMtimes = map[string]int64{}
		}
		for path, mtime := range mtimes {
			state.ShellMtimes[path] = mtime
		}
		for len(state.ShellMtimes) > maxShellMtimes {
			var oldest string
			for path, mtime := range state.ShellMtimes {
				if oldest == "" || mtime < state.ShellMtimes[oldest] {
					oldest = path
				}
			}
			delete(state.ShellMtimes, oldest)
		}
	})
}

func noteStopShellChanges(ev contract.Event, directory string, now time.Time, share *capture.Share) {
	if ev.Agent != "claude-code" && ev.Agent != "codex" || ev.Kind != contract.PostTool ||
		ev.Tool == nil || ev.Tool.Name != contract.ToolShell || !share.Ready() {
		return
	}
	// Ready guarantees this only reads the snapshot capture already took.
	patch, _, ok := share.Snapshot(context.Background(), ev.Checkout)
	if !ok || patch == "" {
		return
	}
	changed := delivery.StopShellSpans(patch)
	var edits []delivery.StopEdit
	seen := map[string]bool{}
	for _, write := range shellparse.IndexedWrites(ev.Tool.Input.Command, ev.Cwd) {
		rel, ok := capture.EditPath(ev.Checkout, write.Path)
		if !ok || seen[rel] || len(changed[rel]) == 0 || len(changed[rel]) > 64 {
			continue
		}
		seen[rel] = true
		edits = append(edits, delivery.StopEdit{Path: rel, At: now.UTC().Format(time.RFC3339Nano), ShellSpans: changed[rel]})
	}
	if len(edits) == 0 {
		return
	}
	updateChanged(changedPath(directory, ev), func(state *changeState) {
		state.StopEdits = append(state.StopEdits, edits...)
		if len(state.StopEdits) > maxStopEdits {
			state.StopEdits = state.StopEdits[len(state.StopEdits)-maxStopEdits:]
		}
	})
}

const (
	// maxSubagentFiles bounds the subagent edit files one Stop reads: those
	// written since the last Stop.
	maxSubagentFiles = 64
	// subagentFileSlack covers a write that started before the last Stop read
	// the files and finished after: such a file is read once more.
	subagentFileSlack = 2 * time.Second
	// maxSubagentRowBytes bounds the text of the rows one subagent keeps.
	maxSubagentRowBytes = 256 << 10
	maxSubagentRows     = 1024
	// changedLockWait bounds the wait for an edit file's lock.
	changedLockWait = 100 * time.Millisecond
)

// noteSubagentRows keeps a subagent's journal rows in its edit file, for the
// main agent's Stop. When the oldest must go to stay in bounds, or the lock
// can't be had, a capture gap keeps that Stop from judging a partial turn.
func noteSubagentRows(ev contract.Event, directory string, now time.Time) func(string, []localrecord.JournalRow) error {
	return func(ts string, rows []localrecord.JournalRow) error {
		ok := updateChanged(changedPath(directory, ev), func(state *changeState) {
			size := 0
			for _, r := range state.Rows {
				size += len(r.Row.Text) + len(r.Row.RunnerParts) + 64
			}
			for _, r := range rows {
				state.Seq++
				state.Rows = append(state.Rows, delivery.SubagentRow{Seq: state.Seq, TS: ts, Row: r})
				size += len(r.Text) + len(r.RunnerParts) + 64
			}
			for (size > maxSubagentRowBytes || len(state.Rows) > maxSubagentRows) && len(state.Rows) > 0 {
				size -= len(state.Rows[0].Row.Text) + len(state.Rows[0].Row.RunnerParts) + 64
				state.Rows = state.Rows[1:]
				state.StopGap = &now
			}
		})
		if !ok {
			return errors.New("subagent rows not kept")
		}
		return nil
	}
}

// stopChanges is what the main agent's Stop needs from the session's edit
// files: its own and every subagent's, with the subagents' rows. The main
// agent owns what its subagents changed. A capture gap in any of them keeps
// Stop quiet.
func stopChanges(recordDirectory string, ev contract.Event) changeState {
	main := changedPath(recordDirectory, ev)
	state := loadChanged(main)
	if ev.AgentID != "" {
		return state
	}
	// A file not written since the last Stop holds no row that Stop did not
	// read, so a session with many finished subagents keeps its checks.
	var since time.Time
	if last := delivery.LastStopAt(recordDirectory, ev); !last.IsZero() {
		since = last.Add(-subagentFileSlack)
	}
	entries, _ := os.ReadDir(filepath.Dir(main))
	prefix := safeName(ev.SessionID) + "."
	var files []string
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, prefix) || !strings.HasSuffix(name[len(prefix):], ".json") || !entry.Type().IsRegular() {
			continue
		}
		if !since.IsZero() {
			if info, err := entry.Info(); err == nil && info.ModTime().Before(since) {
				continue
			}
		}
		if len(files) == maxSubagentFiles {
			gap := time.Now()
			state.StopGap = &gap // too many changed to read: don't judge the turn
			return state
		}
		files = append(files, filepath.Join(filepath.Dir(main), name))
	}
	for _, file := range files {
		sub := loadChanged(file)
		key := strings.TrimSuffix(filepath.Base(file), ".json")
		for _, r := range sub.Rows {
			r.Agent = key
			state.Rows = append(state.Rows, r)
		}
		state.StopEdits = append(state.StopEdits, sub.StopEdits...)
		if sub.StopGap != nil && (state.StopGap == nil || sub.StopGap.After(*state.StopGap)) {
			state.StopGap = sub.StopGap
		}
	}
	return state
}

func noteStopCaptureGap(ev contract.Event, directory string, now time.Time) {
	if ev.Agent != "claude-code" && ev.Agent != "codex" ||
		ev.Kind != contract.PostTool && ev.Kind != contract.PostToolFailure {
		return
	}
	updateChanged(changedPath(directory, ev), func(state *changeState) { state.StopGap = &now })
}

// updateChanged changes one edit file under its lock: a subagent's parallel
// tool calls each add rows, and none may be lost. Without the lock in time
// the change is still made, as before, and false says so.
func updateChanged(file string, change func(*changeState)) bool {
	ctx, cancel := context.WithTimeout(context.Background(), changedLockWait)
	defer cancel()
	_ = os.MkdirAll(filepath.Dir(file), 0o700)
	lock, err := filelock.Lock(ctx, file)
	if err == nil {
		defer filelock.Unlock(lock)
	}
	state := loadChanged(file)
	change(&state)
	return writeChanged(file, state) && err == nil
}

func writeChanged(file string, state changeState) bool {
	data, err := json.Marshal(state)
	if err != nil || os.MkdirAll(filepath.Dir(file), 0o700) != nil {
		return false
	}
	var suffix [6]byte
	_, _ = rand.Read(suffix[:])
	tmp := file + "." + hex.EncodeToString(suffix[:]) + ".tmp"
	if os.WriteFile(tmp, data, 0o600) != nil {
		return false
	}
	if os.Rename(tmp, file) != nil {
		_ = os.Remove(tmp)
		return false
	}
	return true
}

// sessionEditPaths is the checkout-relative files this session changed,
// including a subagent's edits. Empty when nothing was written.
func sessionEditPaths(recordDirectory string, ev contract.Event) []string {
	if recordDirectory == "" || ev.SessionID == "" {
		return nil
	}
	return relativeEdits(ev.Checkout, stopChanges(recordDirectory, ev))
}

func relativeEdits(checkout string, state changeState) []string {
	seen := map[string]bool{}
	var out []string
	add := func(path string) {
		path = strings.TrimPrefix(filepath.ToSlash(path), "./")
		if path == "" || strings.Contains(path, "..") || seen[path] {
			return
		}
		seen[path] = true
		out = append(out, path)
	}
	for path := range state.Lines {
		if rel, ok := capture.EditPath(checkout, path); ok {
			add(rel)
		} else if !filepath.IsAbs(path) {
			add(path)
		}
	}
	for _, edit := range state.StopEdits {
		if rel, ok := capture.EditPath(checkout, edit.Path); ok {
			add(rel)
		} else if !filepath.IsAbs(edit.Path) {
			add(edit.Path)
		}
	}
	return out
}

func sessionChangedLines(recordDirectory string, ev contract.Event) delivery.ChangedLines {
	paths := sessionEditPaths(recordDirectory, ev)
	if len(paths) == 0 {
		return nil
	}
	lines := delivery.ChangedLines{}
	for _, path := range paths {
		lines[path] = nil
	}
	return lines
}

func handInEvent(ev contract.Event) bool {
	if ev.Kind == contract.Stop {
		return true
	}
	return ev.Kind == contract.PreTool && ev.Tool != nil && ev.Tool.Name == contract.ToolShell && shellparse.HandsIn(ev.Tool.Input.Command)
}

// attributedEdits is the files this session already recorded, so a later
// shell command does not journal them again as its own edits.
func attributedEdits(recordDirectory string, ev contract.Event) []string {
	if recordDirectory == "" || ev.Checkout == "" || ev.SessionID == "" || ev.Tool == nil || ev.Tool.Name != contract.ToolShell {
		return nil
	}
	if ev.Kind != contract.PostTool && ev.Kind != contract.PostToolFailure {
		return nil
	}
	var out []string
	state := loadChanged(changedPath(recordDirectory, ev))
	for path := range state.Lines {
		if rel, ok := capture.EditPath(ev.Checkout, path); ok {
			out = append(out, rel)
		}
	}
	if ev.Agent == "claude-code" || ev.Agent == "codex" {
		for _, edit := range state.StopEdits {
			out = append(out, edit.Path)
		}
	}
	return out
}

// sessionChanged loads edits only for events that can use them in a card.
func sessionChanged(ev contract.Event, recordDirectory string) changeState {
	if recordDirectory == "" || ev.SessionID == "" {
		return changeState{}
	}
	usesChanged := func(tool contract.Tool) bool {
		switch tool.Name {
		case contract.ToolShell, contract.ToolEdit, contract.ToolWrite, contract.ToolPatch:
			return true
		}
		return false
	}
	switch ev.Kind {
	case contract.PostTool, contract.PostToolFailure:
		if ev.Tool != nil && usesChanged(*ev.Tool) {
			return loadChanged(changedPath(recordDirectory, ev))
		}
	case contract.PostToolBatch:
		for _, tool := range ev.Batch[:min(len(ev.Batch), 64)] {
			if usesChanged(tool) {
				return loadChanged(changedPath(recordDirectory, ev))
			}
		}
	}
	return changeState{}
}

// pruneChanged removes week-old session files at a new session's start,
// and turn cursors past the journal's age.
func pruneChanged(ev contract.Event, recordDirectory string, now time.Time) {
	if ev.Kind != contract.SessionStart || (ev.Source != "" && ev.Source != "startup") || recordDirectory == "" {
		return
	}
	delivery.PruneStopCursors(recordDirectory, now)
	dir := filepath.Dir(changedPath(recordDirectory, ev))
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for i, e := range entries {
		if i >= 256 {
			return
		}
		if info, err := e.Info(); err == nil && info.Mode().IsRegular() && now.Sub(info.ModTime()) > changedMaxAge {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}
