package hook

import (
	"path/filepath"
	"strings"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/workset"
)

// prepareShellShare builds the one git snapshot for a hook call that has a
// shell command which might have written a file. Read-only commands get
// none, so they still start no git.
func prepareShellShare(ev contract.Event, recordDirectory string) *capture.Share {
	commands := hookShellCommands(ev)
	if len(commands) == 0 {
		return nil
	}
	share := &capture.Share{}
	share.SetDirs(shellHintDirs(ev, recordDirectory, commands, sessionChanged(ev, recordDirectory)))
	return share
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
