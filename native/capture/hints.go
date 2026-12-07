package capture

import (
	"path/filepath"
	"strings"

	"github.com/mex-memory/mex/native/internal/shellparse"
)

// ShellHintDirs is the checkout-relative directories a snapshot should
// search for new files when the full tree does not fit. Command directories
// come first, then files already touched this session, then the working set.
func ShellHintDirs(checkout, cwd string, commands, relDirs, seeds []string) []string {
	seen := map[string]bool{}
	var out []string
	add := func(rel string) {
		rel = strings.Trim(filepath.ToSlash(rel), "/")
		if rel == "" || rel == "." || seen[rel] || len(out) >= 32 {
			return
		}
		if strings.HasPrefix(rel, "../") || strings.Contains(rel, "/../") || !filepath.IsLocal(filepath.FromSlash(rel)) {
			return
		}
		seen[rel] = true
		out = append(out, rel)
	}
	for _, command := range commands {
		for _, dir := range shellparse.HintDirs(command, cwd) {
			add(dirUnder(checkout, dir))
		}
	}
	for _, dir := range relDirs {
		add(dir)
	}
	for _, dir := range seeds {
		add(dir)
	}
	return out
}

func dirUnder(checkout, dir string) string {
	if dir == "" {
		return ""
	}
	if filepath.IsAbs(dir) {
		rel, err := filepath.Rel(checkout, dir)
		if err != nil {
			return ""
		}
		return filepath.ToSlash(rel)
	}
	return filepath.ToSlash(dir)
}
