package delivery

import (
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

// armedBareRead caches one corroboration of a Codex bare-stdout exact read.
// It does not certify the shell command or change view confirmation.
type armedBareRead struct {
	done bool
	rel  string
}

func armedExactOrdinaryRule(it *entries.Item, rel string) bool {
	return it != nil && it.Entry != nil && it.Entry.Kind == "rule" && !it.Entry.Learned() &&
		len(it.Entry.When) == 0 && len(it.Entry.Scope) == 1 && it.Entry.Scope[0] == rel
}

func (p *armedBareRead) sees(ev contract.Event, g *group, v toolView) bool {
	if !p.done {
		p.done = true
		p.rel = corroborateArmedBareRead(ev, g)
	}
	return p.rel != "" && v.name == contract.ToolRead && v.unconfirmedShell && v.rel == p.rel
}

func corroborateArmedBareRead(ev contract.Event, g *group) string {
	if g == nil || ev.Agent != "codex" || ev.Kind != contract.PostTool || len(ev.Batch) != 0 ||
		ev.AgentID != "" || ev.Background || ev.Tool == nil || ev.Tool.Name != contract.ToolShell ||
		ev.Tool.Output == nil || g.project != ev.ProjectID || g.checkout != ev.Checkout {
		return ""
	}
	if rel, ok := relTo(g.checkout, ev.Cwd); !ok || rel != "" {
		return ""
	}
	var read *toolView
	for i := range g.views {
		if g.views[i].name != contract.ToolRead {
			continue
		}
		if read != nil {
			return ""
		}
		read = &g.views[i]
	}
	if read == nil {
		return ""
	}
	out := read.output
	if !read.unconfirmedShell || read.subagent || read.failed || read.blind || read.start != 1 || read.end != 0 ||
		read.project != g.project || read.checkout != g.checkout || out == nil || out != ev.Tool.Output ||
		!out.OK || out.Background || out.Interrupted || out.ExitCode != nil || !exitUnknown(out) ||
		len(out.Text) == 0 || len(out.Text) > 192<<10 || !plainDocPath(read.rel) || strings.HasPrefix(read.rel, "-") {
		return ""
	}
	if got, ok := relTo(read.checkout, read.path); !ok || got != read.rel {
		return ""
	}
	cmd := ev.Tool.Input.Command
	listed := false
	switch cmd {
	case "cat " + read.rel:
	default:
		dir := path.Dir(read.rel)
		if dir == "." || !plainDocPath(dir) || cmd != "ls "+dir+"; cat "+read.rel {
			return ""
		}
		listed = true
	}
	root, err := os.OpenRoot(filepath.FromSlash(g.checkout))
	if err != nil {
		return ""
	}
	defer root.Close()
	body := readAnchor(root, read.rel)
	if len(body) == 0 || strings.TrimSpace(string(body)) == "" {
		return ""
	}
	prefix := ""
	if listed {
		listing, ok := visibleDirListing(root, path.Dir(read.rel))
		if !ok {
			return ""
		}
		prefix = listing
	}
	if out.Text != prefix+string(body) {
		return ""
	}
	return read.rel
}

func visibleDirListing(root *os.Root, dir string) (string, bool) {
	if dir == "." || !plainDocPath(dir) {
		return "", false
	}
	var dirInfo os.FileInfo
	for d := dir; d != "."; d = path.Dir(d) {
		info, err := root.Lstat(d)
		if err != nil || !info.IsDir() {
			return "", false
		}
		if d == dir {
			dirInfo = info
		}
	}
	f, err := root.Open(dir)
	if err != nil {
		return "", false
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !opened.IsDir() || !os.SameFile(dirInfo, opened) {
		return "", false
	}
	ents, err := f.ReadDir(65)
	if err != nil || len(ents) > 64 {
		return "", false
	}
	var names []string
	for _, e := range ents {
		name := e.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		if !plainDocPath(name) {
			return "", false
		}
		names = append(names, name)
	}
	if len(names) == 0 {
		return "", false
	}
	sort.Strings(names)
	return strings.Join(names, "\n") + "\n", true
}
