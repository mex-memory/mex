package hook

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/delivery"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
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
	file := changedPath(recordDirectory, ev)
	state := loadChanged(file)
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
	writeChanged(file, state)
}

func noteShellChanged(file string, changes delivery.ChangedLines, mtimes map[string]int64) {
	state := loadChanged(file)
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
	writeChanged(file, state)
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
	file := changedPath(directory, ev)
	state := loadChanged(file)
	state.StopEdits = append(state.StopEdits, edits...)
	if len(state.StopEdits) > maxStopEdits {
		state.StopEdits = state.StopEdits[len(state.StopEdits)-maxStopEdits:]
	}
	writeChanged(file, state)
}

func noteStopCaptureGap(ev contract.Event, directory string, now time.Time) {
	if ev.Agent != "claude-code" && ev.Agent != "codex" ||
		ev.Kind != contract.PostTool && ev.Kind != contract.PostToolFailure {
		return
	}
	file := changedPath(directory, ev)
	state := loadChanged(file)
	state.StopGap = &now
	writeChanged(file, state)
}

func writeChanged(file string, state changeState) {
	data, err := json.Marshal(state)
	if err != nil || os.MkdirAll(filepath.Dir(file), 0o700) != nil {
		return
	}
	var suffix [6]byte
	_, _ = rand.Read(suffix[:])
	tmp := file + "." + hex.EncodeToString(suffix[:]) + ".tmp"
	if os.WriteFile(tmp, data, 0o600) != nil {
		return
	}
	if os.Rename(tmp, file) != nil {
		_ = os.Remove(tmp)
	}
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
