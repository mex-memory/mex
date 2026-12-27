package hook

import (
	"path/filepath"
	"sort"
	"strings"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/workset"
)

// prepareShellShare builds the one git snapshot for a hook call that has a
// shell command which might have written a file. Read-only commands get
// none, so they still start no git. Claude's journal and its rule check are
// two processes, so a call with a stable id is also written under the MEX
// home for the other process.
func prepareShellShare(ev contract.Event, recordDirectory, mexHome string) *capture.Share {
	commands := hookShellCommands(ev)
	if len(commands) == 0 {
		return nil
	}
	share := &capture.Share{}
	share.SetDirs(shellHintDirs(ev, recordDirectory, commands, sessionChanged(ev, recordDirectory)))
	if ev.Agent == "claude-code" {
		share.Keep(mexHome, shellCallKey(ev))
	}
	return share
}

// shellCallKey is the shell calls this event will snapshot.
// PostToolUse and PostToolBatch of one Bash call share its tool id. A batch
// of two shells is a different key, so it does not read either call's file.
// A missing or odd id is no key: each process reads git itself.
func shellCallKey(ev contract.Event) string {
	var ids []string
	bad := false
	add := func(tool contract.Tool) {
		if tool.Name != contract.ToolShell || tool.Output == nil || !tool.Output.OK || tool.Output.Interrupted || tool.Output.Background {
			return
		}
		command := strings.TrimSpace(tool.Input.Command)
		if command == "" || shellparse.ProvenReadOnly(command) {
			return
		}
		if !safeToolID(tool.UseID) {
			bad = true
			return
		}
		ids = append(ids, tool.UseID)
	}
	if ev.Tool != nil {
		add(*ev.Tool)
	}
	for _, tool := range ev.Batch[:min(len(ev.Batch), 64)] {
		add(tool)
	}
	if bad || len(ids) == 0 {
		return ""
	}
	sort.Strings(ids)
	var out []string
	for _, id := range ids {
		if len(out) > 0 && out[len(out)-1] == id {
			continue
		}
		out = append(out, id)
	}
	return strings.Join(out, "\n")
}

func safeToolID(id string) bool {
	if id == "" || len(id) > 128 {
		return false
	}
	for _, c := range id {
		if c > 127 || !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func hookShellCommands(ev contract.Event) []string {
	var out []string
	add := func(tool contract.Tool) {
		if tool.Name != contract.ToolShell || tool.Output == nil || !tool.Output.OK || tool.Output.Interrupted {
			return
		}
		command := strings.TrimSpace(tool.Input.Command)
		if command == "" || shellparse.ProvenReadOnly(command) {
			return
		}
		out = append(out, command)
	}
	if ev.Tool != nil {
		add(*ev.Tool)
	}
	for _, tool := range ev.Batch[:min(len(ev.Batch), 64)] {
		add(tool)
	}
	return out
}

func shellHintDirs(ev contract.Event, recordDirectory string, commands []string, changed changeState) []string {
	cwd := ev.Cwd
	if cwd == "" {
		cwd = ev.Checkout
	}
	var rels []string
	if ev.Checkout != "" {
		for path := range changed.Lines {
			rel, ok := capture.EditPath(ev.Checkout, path)
			if !ok {
				continue
			}
			dir := filepath.ToSlash(filepath.Dir(rel))
			if dir != "" && dir != "." {
				rels = append(rels, dir)
			}
		}
	}
	var seeds []string
	if recordDirectory != "" && ev.ProjectID != "" && ev.Checkout != "" {
		if ws := workset.Read(recordDirectory, ev.ProjectID, ev.Checkout); ws != nil {
			for _, path := range append(append([]string{}, ws.Seeds...), ws.Hops...) {
				dir := filepath.ToSlash(filepath.Dir(filepath.FromSlash(path)))
				if dir != "" && dir != "." {
					seeds = append(seeds, dir)
				}
			}
		}
	}
	return capture.ShellHintDirs(ev.Checkout, cwd, commands, rels, seeds)
}
